require("dotenv").config();
const express = require("express");
const router = express.Router();
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const GalletaSabor   = require("../models/galletaSabor");
const GalletaPedido  = require("../models/galletaPedido");
const checkRoleToken = require("../middlewares/myRoleToken");
const { generarNumeroOrden } = require("../utils/orderNumber");
const { resolverZona, ZONAS } = require("../utils/zonasEnvio");
const { validarFechaHora, getSlotsValidos } = require("../utils/galletaSlots");
const { createGalletaEvent, deleteEvent } = require("../utils/googleCalendar");
const { mountNotaInternaRoutes } = require("../utils/notaInternaRoute");
const { crearSesionSaldo, saldoDe, getDatosTransferencia } = require("../utils/pagoSaldo");

const FRONT_DOMAIN = process.env.FRONT_DOMAIN;

// Notas internas de admin (POST + DELETE en /:id/notas-internas/*).
// El front-end del cliente NUNCA debe leer este campo. El GET público
// /orden/:numeroOrden filtra el campo antes de responder.
mountNotaInternaRoutes(router, GalletaPedido, "Pedido");

/**
 * Rutas de Pedidos de Galletas NY.
 *
 * Flujo de checkout:
 *   1. Frontend POST /galletaPedidos/checkout con cart + cliente + entrega
 *   2. Server valida stock, fecha/hora, calcula totales, crea pedido pending
 *   3. Server crea Stripe Checkout Session con metadata.tipo = "galleta_ny"
 *   4. Webhook procesa el evento checkout.session.completed:
 *        → decrementa stock atómicamente
 *        → marca estadoPago=paid, estado=confirmado
 *        → manda email de confirmación
 *
 * El stock se decrementa SOLO al confirmarse el pago — así no se "bloquean"
 * piezas si el cliente abandona el checkout.
 */

// ── GET /galletaPedidos/zonas ───────────────────────────────────────
// Catálogo de zonas y tarifas. Público — el frontend lo usa para mostrar
// las opciones de envío y precios sin tener que codearlas duplicadas.
router.get("/zonas", (req, res) => {
  res.json({ message: "Zonas de envío", data: ZONAS });
});

// ── POST /galletaPedidos/cotizar-envio ──────────────────────────────
// Body: { colonia, municipio }. Devuelve la zona + costo.
// Público — se llama en vivo desde el checkout para mostrar el precio.
router.post("/cotizar-envio", (req, res) => {
  const { colonia, municipio } = req.body || {};
  if (!colonia && !municipio) {
    return res.status(400).json({ message: "Envía colonia y/o municipio" });
  }
  const zona = resolverZona({ colonia, municipio });
  res.json({ message: "Zona resuelta", data: zona });
});

// ── GET /galletaPedidos/slots ───────────────────────────────────────
// Devuelve los slots horarios disponibles según tipo de entrega.
// Query: ?tipo=recogida|envio
router.get("/slots", (req, res) => {
  const tipo = req.query.tipo === "envio" ? "envio" : "recogida";
  res.json({ message: "Slots disponibles", data: getSlotsValidos(tipo) });
});

// ── POST /galletaPedidos/checkout ───────────────────────────────────
// Crea el pedido en estado pending y devuelve la URL/clientSecret del
// checkout de Stripe. Público (no requiere login para recogida).
router.post("/checkout", async (req, res) => {
  try {
    const {
      cliente,        // { nombre, email, telefono, userId? }
      cajas,          // [{ tamano: "6"|"12", items: [{ saborSlug, cantidad }] }]
      tipoEntrega,    // "recogida" | "envio"
      fechaEntrega,   // ISO string
      horaEntrega,    // "HH:MM"
      direccionEnvio, // { calleNumero, colonia, municipio, referencias } — solo si envío
      notas,
    } = req.body || {};

    // ── 1) Validaciones básicas ──
    if (!cliente?.nombre || !cliente?.email || !cliente?.telefono) {
      return res.status(400).json({
        message: "Datos del cliente incompletos (nombre, email, teléfono)",
      });
    }
    if (!Array.isArray(cajas) || cajas.length === 0) {
      return res.status(400).json({ message: "Debes incluir al menos una caja" });
    }
    if (!["recogida", "envio"].includes(tipoEntrega)) {
      return res.status(400).json({ message: "tipoEntrega debe ser 'recogida' o 'envio'" });
    }

    // ── 2) Validar fecha + hora ──
    const validacion = validarFechaHora({
      fecha: fechaEntrega,
      hora: horaEntrega,
      tipoEntrega,
    });
    if (!validacion.ok) {
      return res.status(400).json({ message: validacion.error });
    }
    if (await require("../routes/dashboardAgenda").esFechaBloqueada(fechaEntrega)) {
      return res.status(409).json({ message: "Esa fecha no está disponible, elige otro día" });
    }

    // ── 3) Cargar todos los sabores referenciados (snapshot precio + nombre) ──
    const slugsUsados = new Set();
    cajas.forEach(c => (c.items || []).forEach(it => slugsUsados.add(it.saborSlug)));
    const saboresDB = await GalletaSabor.find({
      slug: { $in: [...slugsUsados] },
      activo: true,
    });
    const saborMap = Object.fromEntries(saboresDB.map(s => [s.slug, s]));

    // ── 4) Validar cada caja: tamaño exacto, items existen, stock suficiente ──
    const cajasNormalizadas = [];
    const stockNeeded = {}; // slug → cantidad total requerida en este pedido

    for (const [idx, caja] of cajas.entries()) {
      const tamanoNum = caja.tamano === "12" ? 12 : caja.tamano === "6" ? 6 : null;
      if (!tamanoNum) {
        return res.status(400).json({ message: `Caja ${idx + 1}: tamaño inválido` });
      }
      const items = Array.isArray(caja.items) ? caja.items : [];
      const totalPiezas = items.reduce((s, it) => s + (Number(it.cantidad) || 0), 0);
      if (totalPiezas !== tamanoNum) {
        return res.status(400).json({
          message: `Caja ${idx + 1}: debe contener exactamente ${tamanoNum} galletas (tiene ${totalPiezas})`,
        });
      }

      const itemsNorm = [];
      let subtotalCaja = 0;
      for (const it of items) {
        const s = saborMap[it.saborSlug];
        if (!s) {
          return res.status(400).json({
            message: `Sabor "${it.saborSlug}" no disponible`,
          });
        }
        const cant = Number(it.cantidad);
        if (!cant || cant < 1) {
          return res.status(400).json({
            message: `Cantidad inválida para "${s.nombre}"`,
          });
        }
        itemsNorm.push({
          saborSlug:      s.slug,
          saborNombre:    s.nombre,
          cantidad:       cant,
          precioUnitario: s.precio,
        });
        subtotalCaja += s.precio * cant;
        stockNeeded[s.slug] = (stockNeeded[s.slug] || 0) + cant;
      }

      // Sin descuentos automáticos — se reserva el campo para futuros
      // códigos promocionales aplicados por el admin.
      const descuento = 0;
      cajasNormalizadas.push({
        tamano:    caja.tamano,
        items:     itemsNorm,
        subtotal:  subtotalCaja,
        descuento,
        total:     subtotalCaja - descuento,
      });
    }

    // ── 5) Validar stock global suficiente ──
    for (const [slug, needed] of Object.entries(stockNeeded)) {
      const s = saborMap[slug];
      if (s.stock < needed) {
        return res.status(409).json({
          message: `Stock insuficiente para "${s.nombre}": solicitas ${needed}, hay ${s.stock}`,
          slug,
          disponible: s.stock,
          solicitado: needed,
        });
      }
    }

    // ── 6) Calcular costo de envío si aplica ──
    let costoEnvio = 0;
    let zonaResuelta = null;
    let direccionFinal = {};

    if (tipoEntrega === "envio") {
      if (!direccionEnvio?.calleNumero || !direccionEnvio?.colonia || !direccionEnvio?.municipio) {
        return res.status(400).json({
          message: "Para envío necesitamos calle/número, colonia y municipio",
        });
      }
      zonaResuelta = resolverZona({
        colonia:   direccionEnvio.colonia,
        municipio: direccionEnvio.municipio,
      });
      costoEnvio = zonaResuelta.costo;
      direccionFinal = {
        calleNumero:  direccionEnvio.calleNumero,
        colonia:      direccionEnvio.colonia,
        municipio:    direccionEnvio.municipio,
        referencias:  direccionEnvio.referencias || "",
        zona:         zonaResuelta.zona,
      };
    }

    const subtotalProductos = cajasNormalizadas.reduce((s, c) => s + c.total, 0);
    const total = subtotalProductos + costoEnvio;

    // ── 7) Generar número de orden ──
    const { numeroOrden, consecutivo } = await generarNumeroOrden("GNY");

    // ── 8) Crear pedido en estado pending ──
    const pedido = await GalletaPedido.create({
      numeroOrden,
      consecutivo,
      cliente: {
        nombre:    cliente.nombre,
        email:     String(cliente.email).toLowerCase().trim(),
        telefono:  cliente.telefono,
        userId:    cliente.userId || null,
      },
      cajas: cajasNormalizadas,
      subtotalProductos,
      costoEnvio,
      total,
      tipoEntrega,
      fechaEntrega: new Date(fechaEntrega),
      horaEntrega,
      direccionEnvio: direccionFinal,
      notas: (notas || "").slice(0, 500),
      estadoPago: "pending",
      estado:     "pendiente",
    });

    // ── 9) Crear sesión de Stripe ──
    const lineItems = [];
    cajasNormalizadas.forEach((caja, i) => {
      const tamanoLabel = caja.tamano === "12" ? "Docena" : "Media docena";
      const sabores = caja.items.map(it => `${it.cantidad}× ${it.saborNombre}`).join(", ");
      lineItems.push({
        price_data: {
          currency: "mxn",
          product_data: {
            name: `Caja ${i + 1} — ${tamanoLabel}`,
            description: sabores.slice(0, 200),
          },
          unit_amount: Math.round(caja.total * 100),
        },
        quantity: 1,
      });
    });
    if (costoEnvio > 0) {
      lineItems.push({
        price_data: {
          currency: "mxn",
          product_data: {
            name: `Envío — ${zonaResuelta.nombre}`,
          },
          unit_amount: Math.round(costoEnvio * 100),
        },
        quantity: 1,
      });
    }

    const session = await stripe.checkout.sessions.create({
      ui_mode: "embedded",
      locale: "es",
      line_items: lineItems,
      mode: "payment",
      return_url: `${FRONT_DOMAIN}/enduser/galletas-confirmacion?session_id={CHECKOUT_SESSION_ID}`,
      customer_email: pedido.cliente.email,
      metadata: {
        tipo:        "galleta_ny",
        pedidoId:    String(pedido._id),
        numeroOrden: pedido.numeroOrden,
      },
    });

    // Guardar referencia de Stripe en el pedido para luego matchear el webhook.
    pedido.stripeSessionId = session.id;
    await pedido.save();

    res.json({
      clientSecret: session.client_secret,
      numeroOrden:  pedido.numeroOrden,
      pedidoId:     pedido._id,
      total:        pedido.total,
    });
  } catch (error) {
    console.error("Error creando checkout galletas:", error);
    res.status(500).json({ message: error.message || "Error creando el pedido" });
  }
});

/**
 * Arma y valida las cajas de un encargo directo.
 *
 * Diferencias a propósito con el checkout de la página:
 *  - Acepta cajas "sueltas": a veces se venden galletas por cantidad
 *    libre (una charola, 20 piezas) sin armar cajas de 6 ni de 12.
 *  - El precio por pieza se puede ajustar: un encargo directo a veces
 *    lleva otro precio (cortesía, mayoreo).
 *  - El stock NO bloquea. Quien captura es la dueña, que ya decidió que
 *    sí lo hace y va a hornear más. Se devuelven los faltantes para
 *    avisarle, no para frenarla.
 *
 * Devuelve { error } o { cajasNorm, subtotalProductos, stockNeeded, faltantes }.
 */
async function armarCajasManuales(cajas) {
  const slugsUsados = new Set();
  cajas.forEach((c) => (c.items || []).forEach((it) => slugsUsados.add(it.saborSlug)));
  const saboresDB = await GalletaSabor.find({ slug: { $in: [...slugsUsados] } });
  const saborMap = Object.fromEntries(saboresDB.map((s) => [s.slug, s]));

  const cajasNorm = [];
  const stockNeeded = {};

  for (const [idx, caja] of cajas.entries()) {
    const tamano = ["6", "12", "suelta"].includes(String(caja.tamano)) ? String(caja.tamano) : null;
    if (!tamano) return { error: `Caja ${idx + 1}: elige si es de 6, de 12 o galletas sueltas` };

    const items = Array.isArray(caja.items) ? caja.items : [];
    const totalPiezas = items.reduce((s, it) => s + (Number(it.cantidad) || 0), 0);
    if (totalPiezas < 1) return { error: `Caja ${idx + 1}: agrega al menos una galleta` };
    // La regla de "exactamente 6 o 12" solo aplica si se eligió ese
    // tamaño: es lo que hace que una caja sea una caja.
    if (tamano !== "suelta" && totalPiezas !== Number(tamano)) {
      return { error: `Caja ${idx + 1}: una caja de ${tamano} lleva exactamente ${tamano} galletas (tiene ${totalPiezas})` };
    }

    const itemsNorm = [];
    let subtotalCaja = 0;
    for (const it of items) {
      const s = saborMap[it.saborSlug];
      if (!s) return { error: `El sabor "${it.saborSlug}" ya no está en el catálogo` };
      const cant = Number(it.cantidad);
      if (!Number.isFinite(cant) || cant < 1) return { error: `Cantidad inválida en "${s.nombre}"` };
      const precioUnitario = it.precioUnitario != null && Number(it.precioUnitario) >= 0
        ? Number(it.precioUnitario)
        : Number(s.precio);
      itemsNorm.push({ saborSlug: s.slug, saborNombre: s.nombre, cantidad: cant, precioUnitario });
      subtotalCaja += precioUnitario * cant;
      stockNeeded[s.slug] = (stockNeeded[s.slug] || 0) + cant;
    }

    subtotalCaja = Math.round(subtotalCaja * 100) / 100;
    cajasNorm.push({ tamano, items: itemsNorm, subtotal: subtotalCaja, descuento: 0, total: subtotalCaja });
  }

  // Faltantes: informativo, nunca bloqueante.
  const faltantes = [];
  for (const [slug, needed] of Object.entries(stockNeeded)) {
    const s = saborMap[slug];
    if (s && s.stock < needed) {
      faltantes.push({ slug, nombre: s.nombre, faltan: needed - s.stock, hay: s.stock, necesita: needed });
    }
  }

  const subtotalProductos = Math.round(cajasNorm.reduce((s, c) => s + c.total, 0) * 100) / 100;
  return { cajasNorm, subtotalProductos, stockNeeded, faltantes };
}

/**
 * Descuenta del inventario lo que se llevó el pedido.
 * Clamp en 0 como en el webhook: un stock negativo falsearía el inventario.
 */
async function descontarStock(stockNeeded) {
  for (const [slug, qty] of Object.entries(stockNeeded)) {
    const sabor = await GalletaSabor.findOneAndUpdate({ slug }, { $inc: { stock: -qty } }, { new: true });
    if (sabor && sabor.stock < 0) { sabor.stock = 0; await sabor.save(); }
  }
}

// ── POST /galletaPedidos/manual — admin: agendar un encargo directo ──
/**
 * Captura galletas que le encargaron a la pastelería fuera de la página
 * (WhatsApp, teléfono, mostrador) para que entren a la agenda.
 *
 * Igual que el de postres: no pasa por Stripe, no exige correo y no
 * aplica la regla de días hábiles ni las fechas bloqueadas — esas reglas
 * protegen a la pastelería de un desconocido, y aquí quien captura es la
 * dueña, que ya decidió que sí puede.
 *
 * A diferencia de los postres, aquí sí hay inventario: el stock se
 * descuenta al capturar, porque el encargo ya está comprometido. En la
 * página se descuenta hasta que Stripe cobra.
 */
router.post("/manual", checkRoleToken("admin"), async (req, res) => {
  try {
    const {
      cliente, cajas, tipoEntrega, fechaEntrega, horaEntrega,
      direccionEnvio, notas, costoEnvio: costoEnvioManual,
      anticipoMonto, anticipoMetodo,
    } = req.body || {};

    if (!cliente?.nombre || !cliente?.telefono) {
      return res.status(400).json({ message: "Necesitamos al menos nombre y teléfono de quien encarga" });
    }
    if (!Array.isArray(cajas) || cajas.length === 0) {
      return res.status(400).json({ message: "Agrega al menos una caja o unas galletas sueltas" });
    }
    if (!["recogida", "envio"].includes(tipoEntrega)) {
      return res.status(400).json({ message: "Indica si lo recoge o se lo llevas" });
    }
    if (!fechaEntrega) return res.status(400).json({ message: "Falta la fecha de entrega" });
    if (!horaEntrega)  return res.status(400).json({ message: "Falta la hora de entrega" });

    const armado = await armarCajasManuales(cajas);
    if (armado.error) return res.status(400).json({ message: armado.error });
    const { cajasNorm, subtotalProductos, stockNeeded, faltantes } = armado;

    // El envío se cobra a criterio de la pastelería, no por zona.
    let costoEnvio = 0;
    let direccionFinal = {};
    if (tipoEntrega === "envio") {
      costoEnvio = Math.max(0, Number(costoEnvioManual) || 0);
      direccionFinal = {
        calleNumero: direccionEnvio?.calleNumero || "",
        colonia:     direccionEnvio?.colonia || "",
        municipio:   direccionEnvio?.municipio || "",
        referencias: direccionEnvio?.referencias || "",
        zona:        direccionEnvio?.zona || "",
      };
    }

    const total = Math.round((subtotalProductos + costoEnvio) * 100) / 100;

    // El anticipo nunca puede pasar del total: si se captura de más, queda
    // un saldo negativo que el comprobante le mostraría a la clienta.
    const anticipo = Math.min(Math.max(0, Number(anticipoMonto) || 0), total);
    const metodo = ["efectivo", "transferencia", "terminal"].includes(anticipoMetodo) ? anticipoMetodo : "";
    if (anticipo > 0 && !metodo) {
      return res.status(400).json({ message: "Dinos con qué método pagó el anticipo" });
    }
    const liquidado = anticipo >= total && total > 0;

    const { numeroOrden, consecutivo } = await generarNumeroOrden("GNY");

    const pedido = await GalletaPedido.create({
      numeroOrden,
      consecutivo,
      origen: "manual",
      cliente: {
        nombre:   cliente.nombre,
        email:    cliente.email ? String(cliente.email).toLowerCase().trim() : "",
        telefono: cliente.telefono,
        userId:   cliente.userId || null,
      },
      cajas: cajasNorm,
      subtotalProductos,
      costoEnvio,
      total,
      tipoEntrega,
      fechaEntrega: new Date(fechaEntrega),
      horaEntrega,
      direccionEnvio: direccionFinal,
      notas: (notas || "").slice(0, 500),
      // Un anticipo parcial no es "pagado": queda pendiente para que el
      // saldo no se pierda de vista hasta que se liquide.
      estadoPago: liquidado ? "paid" : "pending",
      estado: "confirmado",
      metodoPago: metodo,
      anticipo: { monto: anticipo, metodo, fecha: anticipo > 0 ? new Date() : null },
      stockDescontado: true,
      publicToken: require("crypto").randomBytes(16).toString("hex"),
    });

    await descontarStock(stockNeeded);

    // Que entre al calendario igual que un pedido de la página.
    try {
      const eventId = await createGalletaEvent(pedido);
      if (eventId) { pedido.calendarEventId = eventId; await pedido.save(); }
    } catch (e) {
      console.error("No se pudo crear el evento de calendario del pedido manual de galletas:", e.message);
    }

    res.status(201).json({
      message: "Pedido agendado",
      data: pedido,
      enlaceComprobante: `${FRONT_DOMAIN}/pedido/${pedido.publicToken}`,
      faltantes,
    });
  } catch (error) {
    console.error("Error creando pedido manual de galletas:", error);
    res.status(400).json({ message: error.message || "No se pudo agendar el pedido" });
  }
});

// ── PUT /galletaPedidos/:id — admin: corregir un pedido ───────────
/**
 * Mismos dos niveles que en postres: un encargo directo se corrige
 * entero; uno de la página solo en entrega, dirección y notas, porque
 * sus cajas ya pasaron por Stripe.
 *
 * El enlace del comprobante no cambia y el anticipo no se reescribe: si
 * la corrección baja el total por debajo de lo abonado, el saldo queda
 * negativo y el comprobante lo dice como devolución.
 */
router.put("/:id", checkRoleToken("admin"), async (req, res) => {
  try {
    const pedido = await GalletaPedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    const {
      cliente, cajas, tipoEntrega, fechaEntrega, horaEntrega,
      direccionEnvio, notas, costoEnvio: costoEnvioManual,
    } = req.body || {};

    const esManual = pedido.origen === "manual";
    let faltantes = [];

    if (tipoEntrega !== undefined) {
      if (!["recogida", "envio"].includes(tipoEntrega)) {
        return res.status(400).json({ message: "Indica si lo recoge o se lo llevas" });
      }
      pedido.tipoEntrega = tipoEntrega;
    }
    if (fechaEntrega !== undefined) {
      const d = new Date(fechaEntrega);
      if (isNaN(d)) return res.status(400).json({ message: "La fecha de entrega no es válida" });
      pedido.fechaEntrega = d;
    }
    if (horaEntrega !== undefined) {
      if (!horaEntrega) return res.status(400).json({ message: "Falta la hora de entrega" });
      pedido.horaEntrega = horaEntrega;
    }
    if (notas !== undefined) pedido.notas = String(notas || "").slice(0, 500);

    if (pedido.tipoEntrega === "envio") {
      if (direccionEnvio !== undefined) {
        pedido.direccionEnvio = {
          calleNumero: direccionEnvio?.calleNumero || "",
          colonia:     direccionEnvio?.colonia || "",
          municipio:   direccionEnvio?.municipio || "",
          referencias: direccionEnvio?.referencias || "",
          zona:        direccionEnvio?.zona || "",
        };
      }
    } else {
      // Si pasó de envío a recogida, la dirección y su costo dejan de
      // aplicar: dejarlos pegados le cobraría un envío que no habrá.
      pedido.direccionEnvio = {};
      if (esManual) pedido.costoEnvio = 0;
    }

    if (cliente !== undefined) {
      if (cliente.nombre !== undefined) {
        if (!String(cliente.nombre).trim()) {
          return res.status(400).json({ message: "El pedido necesita el nombre de quien encarga" });
        }
        pedido.cliente.nombre = String(cliente.nombre).trim();
      }
      if (cliente.telefono !== undefined) {
        if (!String(cliente.telefono).trim()) {
          return res.status(400).json({ message: "El pedido necesita un teléfono de contacto" });
        }
        pedido.cliente.telefono = String(cliente.telefono).trim();
      }
      // En un pedido de la página el correo es la llave con la que la
      // clienta consulta su orden, así que ahí no se toca.
      if (esManual && cliente.email !== undefined) {
        pedido.cliente.email = String(cliente.email || "").toLowerCase().trim();
      }
    }

    if (cajas !== undefined) {
      if (!esManual) {
        return res.status(400).json({
          message: "Este pedido se pagó en la página, así que sus galletas no se pueden cambiar aquí. Corrige la entrega o las notas, o cancélalo y captura uno nuevo.",
        });
      }
      if (!Array.isArray(cajas) || cajas.length === 0) {
        return res.status(400).json({ message: "El pedido necesita al menos una caja" });
      }

      const armado = await armarCajasManuales(cajas);
      if (armado.error) return res.status(400).json({ message: armado.error });

      // El inventario se ajusta por la diferencia: lo que ya se había
      // descontado se devuelve y se descuenta lo nuevo. Sin esto, cada
      // corrección descontaría otra vez el pedido completo.
      if (pedido.stockDescontado) {
        const previo = {};
        pedido.cajas.forEach((c) => c.items.forEach((it) => {
          previo[it.saborSlug] = (previo[it.saborSlug] || 0) + it.cantidad;
        }));
        await descontarStock(Object.fromEntries(Object.entries(previo).map(([k, v]) => [k, -v])));
      }
      await descontarStock(armado.stockNeeded);

      pedido.cajas = armado.cajasNorm;
      pedido.subtotalProductos = armado.subtotalProductos;
      pedido.stockDescontado = true;
      faltantes = armado.faltantes;
    }

    if (esManual && pedido.tipoEntrega === "envio" && costoEnvioManual !== undefined) {
      pedido.costoEnvio = Math.max(0, Number(costoEnvioManual) || 0);
    }

    if (esManual) {
      pedido.total = Math.round((pedido.subtotalProductos + pedido.costoEnvio) * 100) / 100;
      const abonado = Number(pedido.anticipo?.monto) || 0;
      pedido.estadoPago = abonado >= pedido.total && pedido.total > 0 ? "paid" : "pending";
    }

    await pedido.save();

    // Calendario: no hay "actualizar" en el helper, así que se borra y se
    // crea de nuevo. Si falla, el pedido ya quedó guardado: lo que no puede
    // pasar es que una falla de Google tire la corrección.
    try {
      if (pedido.calendarEventId) await deleteEvent(pedido.calendarEventId);
      const eventId = await createGalletaEvent(pedido);
      pedido.calendarEventId = eventId || "";
      await pedido.save();
    } catch (e) {
      console.error("No se pudo actualizar el evento de calendario del pedido de galletas:", e.message);
    }

    const abonado = Number(pedido.anticipo?.monto) || 0;
    res.json({
      message: "Pedido corregido",
      data: pedido,
      saldo: Math.round((pedido.total - abonado) * 100) / 100,
      faltantes,
    });
  } catch (error) {
    console.error("Error corrigiendo pedido de galletas:", error);
    res.status(400).json({ message: error.message || "No se pudo corregir el pedido" });
  }
});

// ── PATCH /galletaPedidos/:id/pago — admin: registrar el saldo ─────
// Para cuando la clienta liquida al recoger.
router.patch("/:id/pago", checkRoleToken("admin"), async (req, res) => {
  try {
    const { monto, metodo } = req.body || {};
    const pedido = await GalletaPedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    const abonado = Number(pedido.anticipo?.monto) || 0;
    const porCobrar = Math.round((pedido.total - abonado) * 100) / 100;
    const abono = monto != null ? Math.min(Math.max(0, Number(monto) || 0), porCobrar) : porCobrar;

    if (!["efectivo", "transferencia", "terminal"].includes(metodo)) {
      return res.status(400).json({ message: "Dinos con qué método te pagó" });
    }
    if (abono <= 0) return res.status(400).json({ message: "Este pedido ya no tiene saldo por cobrar" });

    pedido.anticipo.monto = Math.round((abonado + abono) * 100) / 100;
    pedido.anticipo.metodo = metodo;
    pedido.anticipo.fecha = new Date();
    pedido.metodoPago = metodo;
    if (pedido.anticipo.monto >= pedido.total) pedido.estadoPago = "paid";
    await pedido.save();

    res.json({
      message: "Pago registrado",
      data: pedido,
      saldo: Math.round((pedido.total - pedido.anticipo.monto) * 100) / 100,
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// ── PATCH /galletaPedidos/:id/anticipo — admin: corregir lo capturado ──
/**
 * Corrige el monto del anticipo cuando se capturó mal. Ver la ruta
 * gemela en postrePedidos: /pago SUMA dinero que entró, /anticipo
 * REEMPLAZA una cifra equivocada. Son dos hechos distintos y mezclarlos
 * registraría cobros que nunca ocurrieron.
 */
router.patch("/:id/anticipo", checkRoleToken("admin"), async (req, res) => {
  try {
    const { monto, metodo } = req.body || {};
    const pedido = await GalletaPedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    const nuevo = Math.round(Math.max(0, Number(monto) || 0) * 100) / 100;
    if (!Number.isFinite(nuevo)) {
      return res.status(400).json({ message: "El monto del anticipo no es válido" });
    }
    if (nuevo > 0 && !["efectivo", "transferencia", "terminal"].includes(metodo)) {
      return res.status(400).json({ message: "Dinos con qué método te pagó" });
    }

    pedido.anticipo = {
      monto: nuevo,
      metodo: nuevo > 0 ? metodo : "",
      fecha: nuevo > 0 ? (pedido.anticipo?.fecha || new Date()) : null,
    };
    pedido.metodoPago = nuevo > 0 ? metodo : "";
    pedido.estadoPago = nuevo >= pedido.total && pedido.total > 0 ? "paid" : "pending";
    await pedido.save();

    res.json({
      message: "Anticipo corregido",
      data: pedido,
      saldo: Math.round((pedido.total - nuevo) * 100) / 100,
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// ── GET /galletaPedidos/public/:token — comprobante para la clienta ──
/**
 * Lo que se abre desde el enlace de WhatsApp. Whitelist estricta: la
 * clienta ve su pedido, nunca notas internas ni costos.
 */
/**
 * GET /public/:token/datos-transferencia — los datos para transferir.
 *
 * Gemela de la de postres: los datos solo viajan cuando la clienta
 * toca el botón, y solo si el pedido debe dinero.
 */
router.get("/public/:token/datos-transferencia", async (req, res) => {
  try {
    const token = String(req.params.token || "");
    if (token.length < 16) return res.status(404).json({ message: "Comprobante no encontrado" });
    const p = await GalletaPedido.findOne({ publicToken: token });
    if (!p) return res.status(404).json({ message: "Comprobante no encontrado" });
    if (saldoDe(p) <= 0 || p.estado === "cancelado") {
      return res.status(400).json({ message: "Este pedido no tiene saldo pendiente." });
    }
    const datos = await getDatosTransferencia();
    if (!datos) return res.status(404).json({ message: "No disponible" });
    res.json({ data: datos });
  } catch (e) {
    console.error("Error entregando datos de transferencia (galletas):", e);
    res.status(500).json({ message: "No pudimos mostrarte los datos. Escríbenos por WhatsApp." });
  }
});

/**
 * POST /public/:token/pagar-saldo — liquidar en línea desde el comprobante.
 * Gemela de la de postres; ver `src/utils/pagoSaldo.js` para el porqué de
 * que el importe no venga nunca del navegador.
 */
router.post("/public/:token/pagar-saldo", async (req, res) => {
  try {
    const token = String(req.params.token || "");
    if (token.length < 16) return res.status(404).json({ message: "Comprobante no encontrado" });
    const p = await GalletaPedido.findOne({ publicToken: token });
    if (!p) return res.status(404).json({ message: "Comprobante no encontrado" });

    const { url, saldo } = await crearSesionSaldo(p, "saldo_galleta", "Saldo de tu pedido");
    res.json({ url, saldo });
  } catch (e) {
    console.error("Error creando pago de saldo (galletas):", e);
    // Solo los mensajes marcados como visibles salen tal cual. Lo demás
    // (Stripe, la base) puede traer detalles internos, y esta página es
    // pública: ahí va un mensaje que la clienta pueda accionar.
    res.status(e.visible ? e.status : 500).json({
      message: e.visible ? e.message : "No pudimos abrir el pago. Escríbenos por WhatsApp y lo resolvemos.",
    });
  }
});

router.get("/public/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "");
    if (token.length < 16) return res.status(404).json({ message: "Comprobante no encontrado" });
    const p = await GalletaPedido.findOne({ publicToken: token });
    if (!p) return res.status(404).json({ message: "Comprobante no encontrado" });

    const abonado = Number(p.anticipo?.monto) || 0;
    res.json({
      data: {
        tipo: "galletas",
        numeroOrden: p.numeroOrden,
        estado: p.estado,
        cliente: { nombre: p.cliente?.nombre || "" },
        // El comprobante se lee en el teléfono: se aplana cada caja a un
        // renglón con sus sabores, en vez de una tabla anidada.
        items: (p.cajas || []).map((c) => ({
          nombre: c.tamano === "suelta"
            ? "Galletas"
            : `Caja de ${c.tamano}`,
          detalle: (c.items || []).map((it) => `${it.cantidad}× ${it.saborNombre}`).join(", "),
          cantidad: (c.items || []).reduce((s, it) => s + it.cantidad, 0),
          subtotal: c.total,
        })),
        subtotalProductos: p.subtotalProductos,
        costoEnvio: p.costoEnvio,
        total: p.total,
        anticipo: abonado,
        saldo: Math.round((p.total - abonado) * 100) / 100,
        // Solo el sí/no, nunca los datos: el comprobante necesita saber si
        // ofrecer el botón, y los datos se piden aparte al tocarlo.
        hayTransferencia: Boolean(await getDatosTransferencia()),
        tipoEntrega: p.tipoEntrega,
        fechaEntrega: p.fechaEntrega,
        horaEntrega: p.horaEntrega,
        direccionEnvio: p.tipoEntrega === "envio" ? p.direccionEnvio : null,
        notas: p.notas,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ── GET /galletaPedidos/orden/:numeroOrden ──────────────────────────
// Cualquiera con el número de orden puede consultar su estado (no expone
// info sensible — solo lo necesario para el cliente: detalle, estado,
// fecha de entrega).
router.get("/orden/:numeroOrden", async (req, res) => {
  try {
    // Prueba de propiedad: exige el email del pedido. Sin esto, los números
    // de orden (secuenciales) permitirían enumerar y cosechar datos y
    // domicilios de toda la clientela. El admin autenticado puede omitirlo.
    let isAdmin = false;
    const token = req.headers.authorization?.split(" ")[1];
    if (token) { try { isAdmin = require("jsonwebtoken").verify(token, process.env.JWT_SIGN)?.role === "admin"; } catch {} }

    const pedido = await GalletaPedido.findOne({ numeroOrden: req.params.numeroOrden });
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    if (!isAdmin) {
      const emailQuery = String(req.query.email || "").trim().toLowerCase();
      const emailPedido = String(pedido.cliente?.email || "").trim().toLowerCase();
      if (!emailQuery || emailQuery !== emailPedido) {
        return res.status(403).json({ message: "Para ver este pedido, confirma el correo con el que se hizo." });
      }
    }

    // Filtrar campos sensibles
    const safe = {
      numeroOrden:       pedido.numeroOrden,
      cliente:           { nombre: pedido.cliente.nombre },
      cajas:             pedido.cajas,
      subtotalProductos: pedido.subtotalProductos,
      costoEnvio:        pedido.costoEnvio,
      total:             pedido.total,
      tipoEntrega:       pedido.tipoEntrega,
      fechaEntrega:      pedido.fechaEntrega,
      horaEntrega:       pedido.horaEntrega,
      direccionEnvio:    pedido.direccionEnvio,
      estadoPago:        pedido.estadoPago,
      estado:            pedido.estado,
      createdAt:         pedido.createdAt,
    };
    res.json({ message: "Pedido", data: safe });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ── GET /galletaPedidos — admin: listar todos ──────────────────────
// Query: ?estado=confirmado|pendiente|... ?desde=ISO ?hasta=ISO
router.get("/", checkRoleToken("admin"), async (req, res) => {
  try {
    const filter = {};
    if (req.query.estado)     filter.estado     = req.query.estado;
    if (req.query.estadoPago) filter.estadoPago = req.query.estadoPago;
    if (req.query.desde || req.query.hasta) {
      filter.fechaEntrega = {};
      if (req.query.desde) filter.fechaEntrega.$gte = new Date(req.query.desde);
      if (req.query.hasta) filter.fechaEntrega.$lte = new Date(req.query.hasta);
    }
    const pedidos = await GalletaPedido.find(filter)
      .sort({ createdAt: -1 })
      .limit(Number(req.query.limit) || 200);
    res.json({ message: "Pedidos", data: pedidos });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ── GET /galletaPedidos/:id — admin: detalle ───────────────────────
router.get("/:id", checkRoleToken("admin"), async (req, res) => {
  try {
    const pedido = await GalletaPedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });
    res.json({ message: "Pedido", data: pedido });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ── PATCH /galletaPedidos/:id/estado — admin: cambiar estado ───────
// Side effects sobre Google Calendar:
//   - Si se cancela y existe evento en Calendar → se elimina
//   - Si se confirma y NO existe evento (vino por flujo manual) → se crea
const ESTADOS_VALIDOS = ["pendiente", "confirmado", "en_preparacion", "listo", "entregado", "cancelado"];
router.patch("/:id/estado", checkRoleToken("admin"), async (req, res) => {
  try {
    const { estado } = req.body || {};
    if (!ESTADOS_VALIDOS.includes(estado)) {
      return res.status(400).json({ message: `Estado debe ser uno de: ${ESTADOS_VALIDOS.join(", ")}` });
    }
    const pedidoActual = await GalletaPedido.findById(req.params.id);
    if (!pedidoActual) return res.status(404).json({ message: "Pedido no encontrado" });

    const estadoAnterior = pedidoActual.estado;
    pedidoActual.estado = estado;
    await pedidoActual.save();

    // ── Sincronizar Google Calendar (sin bloquear la respuesta) ──
    // Cancelado → borrar evento si existe
    if (estado === "cancelado" && pedidoActual.calendarEventId) {
      deleteEvent(pedidoActual.calendarEventId)
        .then(async () => {
          await GalletaPedido.findByIdAndUpdate(pedidoActual._id, {
            $set: { calendarEventId: "" },
          });
        })
        .catch(e => console.error("[gcal] error en delete async:", e.message));
    }
    // Confirmado y aún sin evento → crearlo
    else if (
      ["confirmado", "en_preparacion", "listo"].includes(estado) &&
      !pedidoActual.calendarEventId &&
      pedidoActual.estadoPago === "paid"
    ) {
      createGalletaEvent(pedidoActual)
        .then(async (eventId) => {
          if (eventId) {
            await GalletaPedido.findByIdAndUpdate(pedidoActual._id, {
              $set: { calendarEventId: eventId },
            });
          }
        })
        .catch(e => console.error("[gcal] error en create async:", e.message));
    }

    res.json({ message: "Estado actualizado", data: pedidoActual });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
