require("dotenv").config();
const express = require("express");
const router = express.Router();
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const Postre = require("../models/postre");
const PostrePedido = require("../models/postrePedido");
const checkRoleToken = require("../middlewares/myRoleToken");
const { generarNumeroOrden } = require("../utils/orderNumber");
const { resolverZona, ZONAS } = require("../utils/zonasEnvio");
const { validarFechaHora, getSlotsValidos } = require("../utils/galletaSlots");
const { mountNotaInternaRoutes } = require("../utils/notaInternaRoute");
const { crearSesionSaldo, saldoDe, getDatosTransferencia } = require("../utils/pagoSaldo");

const FRONT_DOMAIN = process.env.FRONT_DOMAIN;

// Notas internas — mismo patrón que galletas/cotizaciones.
mountNotaInternaRoutes(router, PostrePedido, "Pedido de postre");

/**
 * Rutas de Pedidos de Postres (catálogo "Top postres").
 *
 * Flujo (análogo al de Galletas NY pero más simple — sin cajas ni stock):
 *   1. POST /checkout: valida items + entrega, crea pedido pending,
 *      crea Stripe Embedded Checkout Session con metadata.tipo = "postre".
 *   2. Webhook procesa checkout.session.completed:
 *        → marca estadoPago=paid, estado=confirmado
 *        → envía emails confirmación
 *        → crea evento en Calendar
 *      NO decrementa stock (los postres se hacen bajo pedido).
 *
 * Reutilizamos `validarFechaHora` y los `slots` de galletas porque la
 * regla de negocio es la misma (2 días hábiles, lun-sáb, mismos horarios).
 */

// ── POST /postrePedidos/checkout ──────────────────────────────────
// Crea el pedido en estado pending y devuelve el clientSecret del
// Stripe Embedded Checkout. Público (no requiere login).
router.post("/checkout", async (req, res) => {
  try {
    const {
      cliente,
      items,                 // [{ postreId, cantidad }]
      tipoEntrega,
      fechaEntrega,
      horaEntrega,
      direccionEnvio,
      notas,
    } = req.body || {};

    // ── 1) Validaciones básicas ──
    if (!cliente?.nombre || !cliente?.email || !cliente?.telefono) {
      return res.status(400).json({ message: "Datos del cliente incompletos (nombre, email, teléfono)" });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: "Debes incluir al menos un postre" });
    }
    if (!["recogida", "envio"].includes(tipoEntrega)) {
      return res.status(400).json({ message: "tipoEntrega debe ser 'recogida' o 'envio'" });
    }

    // ── 2) Validar fecha + hora (reusa la lógica de galletas) ──
    const validacion = validarFechaHora({ fecha: fechaEntrega, hora: horaEntrega, tipoEntrega });
    if (!validacion.ok) {
      return res.status(400).json({ message: validacion.error });
    }
    if (await require("./dashboardAgenda").esFechaBloqueada(fechaEntrega)) {
      return res.status(409).json({ message: "Esa fecha no está disponible, elige otro día" });
    }

    // ── 3) Cargar postres referenciados (snapshot precio + nombre) ──
    const postreIds = [...new Set(items.map((it) => it.postreId).filter(Boolean))];
    if (postreIds.length === 0) {
      return res.status(400).json({ message: "Items inválidos: falta postreId" });
    }
    const postresDB = await Postre.find({ _id: { $in: postreIds }, activo: true });
    const postreMap = new Map(postresDB.map((p) => [String(p._id), p]));

    // ── 4) Validar cada item y construir snapshot ──
    const itemsNorm = [];
    let subtotalProductos = 0;
    for (const [idx, it] of items.entries()) {
      const p = postreMap.get(String(it.postreId));
      if (!p) {
        return res.status(400).json({ message: `Postre ${idx + 1} no disponible o eliminado` });
      }
      const cantidad = Number(it.cantidad);
      // Respeta unidad/mínimo/incremento del producto (ej. galletas
      // artesanales desde 6 piezas, o peso en múltiplos de 1/2 kg).
      const reglaCantidad = require("../utils/cantidadVenta").validarCantidad(p, cantidad);
      if (!reglaCantidad.ok) {
        return res.status(400).json({ message: reglaCantidad.error });
      }
      const precioUnitario = Number(p.precio);
      const subtotal = Math.round(precioUnitario * cantidad * 100) / 100;
      itemsNorm.push({
        postreId:       p._id,
        slug:           p.slug,
        nombre:         p.nombre,
        imagenUrl:      p.imagenUrl || "",
        precioUnitario,
        cantidad,
        subtotal,
      });
      subtotalProductos += subtotal;
    }
    subtotalProductos = Math.round(subtotalProductos * 100) / 100;

    // ── 5) Calcular costo de envío si aplica ──
    let costoEnvio = 0;
    let zonaResuelta = null;
    let direccionFinal = {};
    if (tipoEntrega === "envio") {
      if (!direccionEnvio?.calleNumero || !direccionEnvio?.colonia || !direccionEnvio?.municipio) {
        return res.status(400).json({ message: "Para envío necesitamos calle/número, colonia y municipio" });
      }
      zonaResuelta = resolverZona({
        colonia:   direccionEnvio.colonia,
        municipio: direccionEnvio.municipio,
      });
      if (!zonaResuelta || zonaResuelta.zona === "FUERA") {
        return res.status(400).json({ message: "No tenemos cobertura de envío en esa zona" });
      }
      costoEnvio = Number(zonaResuelta.costo) || 0;
      direccionFinal = {
        calleNumero:  direccionEnvio.calleNumero,
        colonia:      direccionEnvio.colonia,
        municipio:    direccionEnvio.municipio,
        referencias:  direccionEnvio.referencias || "",
        zona:         zonaResuelta.zona,
      };
    }

    const total = Math.round((subtotalProductos + costoEnvio) * 100) / 100;

    // ── 6) Generar número de orden ──
    const { numeroOrden, consecutivo } = await generarNumeroOrden("POS");

    // ── 7) Crear pedido pending ──
    const pedido = await PostrePedido.create({
      numeroOrden,
      consecutivo,
      cliente: {
        nombre:    cliente.nombre,
        email:     String(cliente.email).toLowerCase().trim(),
        telefono:  cliente.telefono,
        userId:    cliente.userId || null,
      },
      items: itemsNorm,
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

    // ── 8) Crear sesión de Stripe Embedded Checkout ──
    const lineItems = itemsNorm.map((it) => ({
      price_data: {
        currency: "mxn",
        product_data: {
          name: `${it.nombre} × ${it.cantidad}`,
        },
        unit_amount: Math.round(it.precioUnitario * 100),
      },
      quantity: it.cantidad,
    }));
    if (costoEnvio > 0) {
      lineItems.push({
        price_data: {
          currency: "mxn",
          product_data: { name: `Envío — ${zonaResuelta.nombre}` },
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
      return_url: `${FRONT_DOMAIN}/enduser/postres-confirmacion?session_id={CHECKOUT_SESSION_ID}`,
      customer_email: pedido.cliente.email,
      metadata: {
        tipo:        "postre",
        pedidoId:    String(pedido._id),
        numeroOrden: pedido.numeroOrden,
      },
    });

    pedido.stripeSessionId = session.id;
    await pedido.save();

    res.json({
      clientSecret: session.client_secret,
      numeroOrden:  pedido.numeroOrden,
      pedidoId:     pedido._id,
      total:        pedido.total,
    });
  } catch (error) {
    console.error("Error creando checkout postres:", error);
    res.status(500).json({ message: error.message || "Error creando el pedido" });
  }
});

// ── POST /postrePedidos/manual — admin: pedido encargado directo ───
/**
 * Captura un pedido que le encargaron a la pastelería fuera de la página
 * (WhatsApp, teléfono, mostrador) para que aparezca en la agenda.
 *
 * Diferencias a propósito con /checkout:
 *  - No pasa por Stripe. El cobro se registra tal como ocurrió.
 *  - No exige correo: muchas clientas solo dejan teléfono.
 *  - No aplica la regla de 2 días hábiles ni las fechas bloqueadas. Esas
 *    reglas existen para que un desconocido no comprometa a la pastelería;
 *    aquí quien captura es la dueña, que ya decidió que sí puede.
 */
router.post("/manual", checkRoleToken("admin"), async (req, res) => {
  try {
    const {
      cliente, items, tipoEntrega, fechaEntrega, horaEntrega,
      direccionEnvio, notas, costoEnvio: costoEnvioManual,
      anticipoMonto, anticipoMetodo,
    } = req.body || {};

    if (!cliente?.nombre || !cliente?.telefono) {
      return res.status(400).json({ message: "Necesitamos al menos nombre y teléfono de quien encarga" });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: "Agrega al menos un postre al pedido" });
    }
    if (!["recogida", "envio"].includes(tipoEntrega)) {
      return res.status(400).json({ message: "Indica si lo recoge o se lo llevas" });
    }
    if (!fechaEntrega) return res.status(400).json({ message: "Falta la fecha de entrega" });
    if (!horaEntrega)  return res.status(400).json({ message: "Falta la hora de entrega" });

    // Snapshot de nombre y precio: si mañana cambia el precio del postre,
    // este pedido conserva lo que se le cotizó a la clienta.
    const postreIds = [...new Set(items.map((it) => it.postreId).filter(Boolean))];
    const postresDB = await Postre.find({ _id: { $in: postreIds } });
    const postreMap = new Map(postresDB.map((p) => [String(p._id), p]));

    const itemsNorm = [];
    let subtotalProductos = 0;
    for (const [idx, it] of items.entries()) {
      const p = postreMap.get(String(it.postreId));
      if (!p) return res.status(400).json({ message: `El postre ${idx + 1} ya no existe en el catálogo` });
      const cantidad = Number(it.cantidad);
      if (!Number.isFinite(cantidad) || cantidad <= 0) {
        return res.status(400).json({ message: `Cantidad inválida en ${p.nombre}` });
      }
      // El precio se puede ajustar a mano: un encargo directo a veces lleva
      // un precio distinto al del catálogo (cortesía, mayoreo, cambio de
      // tamaño). Si no se manda, se usa el del catálogo.
      const precioUnitario = it.precioUnitario != null && Number(it.precioUnitario) >= 0
        ? Number(it.precioUnitario)
        : Number(p.precio);
      const subtotal = Math.round(precioUnitario * cantidad * 100) / 100;
      itemsNorm.push({ postreId: p._id, slug: p.slug, nombre: p.nombre, imagenUrl: p.imagenUrl || "", precioUnitario, cantidad, subtotal });
      subtotalProductos += subtotal;
    }
    subtotalProductos = Math.round(subtotalProductos * 100) / 100;

    // En un pedido manual el envío se cobra a criterio de la pastelería,
    // así que se acepta el monto capturado en vez de calcularlo por zona.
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

    const { numeroOrden, consecutivo } = await generarNumeroOrden("POS");

    const pedido = await PostrePedido.create({
      numeroOrden,
      consecutivo,
      origen: "manual",
      cliente: {
        nombre:   cliente.nombre,
        email:    cliente.email ? String(cliente.email).toLowerCase().trim() : "",
        telefono: cliente.telefono,
        userId:   cliente.userId || null,
      },
      items: itemsNorm,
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
      publicToken: require("crypto").randomBytes(16).toString("hex"),
    });

    // Que entre al calendario igual que un pedido de la página.
    try {
      const eventId = await require("../utils/googleCalendar").createPostreEvent(pedido);
      if (eventId) { pedido.calendarEventId = eventId; await pedido.save(); }
    } catch (e) {
      console.error("No se pudo crear el evento de calendario del pedido manual:", e.message);
    }

    res.status(201).json({
      message: "Pedido agendado",
      data: pedido,
      enlaceComprobante: `${FRONT_DOMAIN}/pedido/${pedido.publicToken}`,
    });
  } catch (error) {
    console.error("Error creando pedido manual de postres:", error);
    res.status(400).json({ message: error.message || "No se pudo agendar el pedido" });
  }
});

// ── PUT /postrePedidos/:id — admin: corregir un pedido ────────────
/**
 * Para cuando se capturó algo mal: la fecha, la cantidad, el nombre.
 *
 * Dos niveles a propósito:
 *  - Pedido manual: se puede corregir todo, porque el cobro lo lleva la
 *    pastelería y se ajusta igual de fácil.
 *  - Pedido de la página: solo entrega, dirección y notas. Los postres y
 *    los precios ya pasaron por Stripe; cambiarlos aquí dejaría el pedido
 *    diciendo un total que nunca se le cobró a la clienta.
 *
 * El enlace del comprobante NO cambia: si ya se lo mandó por WhatsApp,
 * esa clienta debe ver la corrección en el mismo enlace, no toparse con
 * un comprobante muerto.
 *
 * El anticipo tampoco se toca: el dinero que ya entró es un hecho. Si la
 * corrección baja el total por debajo de lo abonado, el saldo queda en
 * negativo y el comprobante lo dice como "te devolvemos", en vez de
 * desaparecer la diferencia por redondeo.
 */
router.put("/:id", checkRoleToken("admin"), async (req, res) => {
  try {
    const pedido = await PostrePedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    const {
      cliente, items, tipoEntrega, fechaEntrega, horaEntrega,
      direccionEnvio, notas, costoEnvio: costoEnvioManual,
    } = req.body || {};

    const esManual = pedido.origen === "manual";

    // ── Datos de entrega y notas: se corrigen en cualquier pedido ──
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
      // aplicar. Dejarlos pegados le cobraría un envío que no habrá.
      pedido.direccionEnvio = {};
      if (esManual) pedido.costoEnvio = 0;
    }

    // ── Cliente: en un pedido de la página el correo es la llave con la
    //    que la clienta consulta su orden, así que ahí no se toca. ──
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
      if (esManual && cliente.email !== undefined) {
        pedido.cliente.email = String(cliente.email || "").toLowerCase().trim();
      }
    }

    // ── Postres y precios: solo en pedidos manuales ──
    if (items !== undefined) {
      if (!esManual) {
        return res.status(400).json({
          message: "Este pedido se pagó en la página, así que sus productos no se pueden cambiar aquí. Corrige la entrega o las notas, o cancélalo y captura uno nuevo.",
        });
      }
      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: "El pedido necesita al menos un postre" });
      }

      const postreIds = [...new Set(items.map((it) => it.postreId).filter(Boolean))];
      const postresDB = await Postre.find({ _id: { $in: postreIds } });
      const postreMap = new Map(postresDB.map((p) => [String(p._id), p]));

      const itemsNorm = [];
      let subtotalProductos = 0;
      for (const [idx, it] of items.entries()) {
        const p = postreMap.get(String(it.postreId));
        if (!p) return res.status(400).json({ message: `El postre ${idx + 1} ya no existe en el catálogo` });
        const cantidad = Number(it.cantidad);
        if (!Number.isFinite(cantidad) || cantidad <= 0) {
          return res.status(400).json({ message: `Cantidad inválida en ${p.nombre}` });
        }
        const precioUnitario = it.precioUnitario != null && Number(it.precioUnitario) >= 0
          ? Number(it.precioUnitario)
          : Number(p.precio);
        const subtotal = Math.round(precioUnitario * cantidad * 100) / 100;
        itemsNorm.push({
          postreId: p._id, slug: p.slug, nombre: p.nombre,
          imagenUrl: p.imagenUrl || "", precioUnitario, cantidad, subtotal,
        });
        subtotalProductos += subtotal;
      }
      pedido.items = itemsNorm;
      pedido.subtotalProductos = Math.round(subtotalProductos * 100) / 100;
    }

    if (esManual && pedido.tipoEntrega === "envio" && costoEnvioManual !== undefined) {
      pedido.costoEnvio = Math.max(0, Number(costoEnvioManual) || 0);
    }

    // ── Recalcular total y estado de pago ──
    if (esManual) {
      pedido.total = Math.round((pedido.subtotalProductos + pedido.costoEnvio) * 100) / 100;
      const abonado = Number(pedido.anticipo?.monto) || 0;
      pedido.estadoPago = abonado >= pedido.total && pedido.total > 0 ? "paid" : "pending";
    }

    await pedido.save();

    // ── Calendario: rehacer el evento si cambió algo que se ve ahí ──
    // No hay "actualizar" en el helper, así que se borra y se crea de nuevo.
    // Si falla, el pedido ya quedó guardado: lo que no puede pasar es que
    // una falla de Google tire la corrección.
    try {
      const gcal = require("../utils/googleCalendar");
      if (pedido.calendarEventId) await gcal.deleteEvent(pedido.calendarEventId);
      const eventId = await gcal.createPostreEvent(pedido);
      pedido.calendarEventId = eventId || "";
      await pedido.save();
    } catch (e) {
      console.error("No se pudo actualizar el evento de calendario del pedido:", e.message);
    }

    const abonado = Number(pedido.anticipo?.monto) || 0;
    res.json({
      message: "Pedido corregido",
      data: pedido,
      saldo: Math.round((pedido.total - abonado) * 100) / 100,
    });
  } catch (error) {
    console.error("Error corrigiendo pedido de postres:", error);
    res.status(400).json({ message: error.message || "No se pudo corregir el pedido" });
  }
});

// ── PATCH /postrePedidos/:id/pago — admin: registrar el saldo ──────
// Para cuando la clienta liquida al recoger. Deja el pedido en "paid" y
// guarda con qué pagó el resto.
router.patch("/:id/pago", checkRoleToken("admin"), async (req, res) => {
  try {
    const { monto, metodo } = req.body || {};
    const pedido = await PostrePedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    const abonado = Number(pedido.anticipo?.monto) || 0;
    const porCobrar = Math.round((pedido.total - abonado) * 100) / 100;
    const abono = monto != null ? Math.min(Math.max(0, Number(monto) || 0), porCobrar) : porCobrar;

    if (!["efectivo", "transferencia", "terminal"].includes(metodo)) {
      return res.status(400).json({ message: "Indica con qué método pagó" });
    }

    pedido.anticipo = {
      monto: Math.round((abonado + abono) * 100) / 100,
      metodo,
      fecha: pedido.anticipo?.fecha || new Date(),
    };
    pedido.metodoPago = metodo;
    if (pedido.anticipo.monto >= pedido.total) pedido.estadoPago = "paid";
    await pedido.save();

    res.json({ message: "Pago registrado", data: pedido });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// ── PATCH /postrePedidos/:id/anticipo — admin: corregir lo capturado ──
/**
 * Corrige el monto del anticipo cuando se capturó mal.
 *
 * Es distinto de /pago a propósito, aunque toquen el mismo campo:
 *  - /pago SUMA dinero que acaba de entrar.
 *  - /anticipo REEMPLAZA la cifra porque la anterior estaba equivocada.
 * Si fueran la misma ruta, un error de dedo al corregir se registraría
 * como un cobro que nunca ocurrió, y al revés.
 *
 * No se recorta al total: si de verdad le pagó de más, el saldo queda
 * negativo y el comprobante lo dice como devolución. Recortarlo en
 * silencio escondería dinero que la clienta sí entregó.
 */
router.patch("/:id/anticipo", checkRoleToken("admin"), async (req, res) => {
  try {
    const { monto, metodo } = req.body || {};
    const pedido = await PostrePedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    const nuevo = Math.round(Math.max(0, Number(monto) || 0) * 100) / 100;
    if (!Number.isFinite(nuevo)) {
      return res.status(400).json({ message: "El monto del anticipo no es válido" });
    }
    // El método solo hace falta si hay dinero de por medio. Corregir a 0
    // significa "en realidad no me dio nada", y entonces no hubo método.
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

// ── GET /postrePedidos/public/:token — comprobante para la clienta ──
/**
 * Lo que se abre desde el enlace de WhatsApp. Whitelist estricta: la
 * clienta ve su pedido, nunca notas internas ni costos.
 */
/**
 * GET /public/:token/datos-transferencia — los datos para transferir.
 *
 * En ruta aparte, y no dentro del comprobante, por decisión de la dueña:
 * los datos solo viajan cuando la clienta toca el botón. Así no quedan
 * en el comprobante impreso ni en la respuesta que se carga sola al
 * abrir el enlace.
 *
 * Solo responde si ese pedido DEBE dinero: no tiene sentido dar datos
 * bancarios para algo que ya está pagado.
 */
router.get("/public/:token/datos-transferencia", async (req, res) => {
  try {
    const token = String(req.params.token || "");
    if (token.length < 16) return res.status(404).json({ message: "Comprobante no encontrado" });
    const p = await PostrePedido.findOne({ publicToken: token });
    if (!p) return res.status(404).json({ message: "Comprobante no encontrado" });
    if (saldoDe(p) <= 0 || p.estado === "cancelado") {
      return res.status(400).json({ message: "Este pedido no tiene saldo pendiente." });
    }
    const datos = await getDatosTransferencia();
    if (!datos) return res.status(404).json({ message: "No disponible" });
    res.json({ data: datos });
  } catch (e) {
    console.error("Error entregando datos de transferencia (postre):", e);
    res.status(500).json({ message: "No pudimos mostrarte los datos. Escríbenos por WhatsApp." });
  }
});

/**
 * POST /public/:token/pagar-saldo — liquidar en línea desde el comprobante.
 *
 * Sin sesión a propósito: quien tiene el enlace es la clienta, y pedirle
 * una cuenta para pagarte sería ponerle un trámite enfrente justo cuando
 * quiere darte dinero. Que alguien más con el enlace pague un pedido ajeno
 * no es un riesgo: el dinero llega a la pastelería igual.
 *
 * Lo que sí importa es que el IMPORTE no venga del navegador. Se calcula
 * del pedido en `crearSesionSaldo`.
 */
router.post("/public/:token/pagar-saldo", async (req, res) => {
  try {
    const token = String(req.params.token || "");
    if (token.length < 16) return res.status(404).json({ message: "Comprobante no encontrado" });
    const p = await PostrePedido.findOne({ publicToken: token });
    if (!p) return res.status(404).json({ message: "Comprobante no encontrado" });

    const { url, saldo } = await crearSesionSaldo(p, "saldo_postre", "Saldo de tu pedido");
    res.json({ url, saldo });
  } catch (e) {
    console.error("Error creando pago de saldo (postre):", e);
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
    const p = await PostrePedido.findOne({ publicToken: token });
    if (!p) return res.status(404).json({ message: "Comprobante no encontrado" });

    const abonado = Number(p.anticipo?.monto) || 0;

    // Los pedidos levantados antes de que se guardara la foto no traen
    // snapshot, así que para esos se busca la del catálogo. Es una sola
    // consulta y solo cuando hace falta: no vale la pena dejar sin imagen
    // los pedidos que ya estaban capturados.
    const sinFoto = (p.items || []).filter((it) => !it.imagenUrl && it.postreId);
    let fotos = new Map();
    if (sinFoto.length) {
      const catalogo = await Postre.find(
        { _id: { $in: sinFoto.map((it) => it.postreId) } },
        "imagenUrl"
      ).lean();
      fotos = new Map(catalogo.map((c) => [String(c._id), c.imagenUrl || ""]));
    }

    res.json({
      data: {
        numeroOrden: p.numeroOrden,
        estado: p.estado,
        cliente: { nombre: p.cliente?.nombre || "" },
        items: (p.items || []).map((it) => ({
          nombre: it.nombre, cantidad: it.cantidad,
          imagenUrl: it.imagenUrl || fotos.get(String(it.postreId)) || "",
          precioUnitario: it.precioUnitario, subtotal: it.subtotal,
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

// ── GET /postrePedidos/orden/:numeroOrden — público ────────────────
// Cualquiera con el número de orden puede consultar su estado. Whitelist
// de campos — no expone notasInternas ni datos sensibles del cliente.
router.get("/orden/:numeroOrden", async (req, res) => {
  try {
    // Prueba de propiedad por email (ver galletaPedidos): evita enumeración
    // de pedidos por número de orden. El admin autenticado puede omitirlo.
    let isAdmin = false;
    const token = req.headers.authorization?.split(" ")[1];
    if (token) { try { isAdmin = require("jsonwebtoken").verify(token, process.env.JWT_SIGN)?.role === "admin"; } catch {} }

    const pedido = await PostrePedido.findOne({ numeroOrden: req.params.numeroOrden });
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });

    if (!isAdmin) {
      const emailQuery = String(req.query.email || "").trim().toLowerCase();
      const emailPedido = String(pedido.cliente?.email || "").trim().toLowerCase();
      if (!emailQuery || emailQuery !== emailPedido) {
        return res.status(403).json({ message: "Para ver este pedido, confirma el correo con el que se hizo." });
      }
    }

    const safe = {
      numeroOrden:       pedido.numeroOrden,
      cliente:           { nombre: pedido.cliente.nombre },
      items:             pedido.items,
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

// ── GET /postrePedidos — admin: listar todos ───────────────────────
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
    const pedidos = await PostrePedido.find(filter)
      .sort({ createdAt: -1 })
      .limit(Number(req.query.limit) || 200);
    res.json({ message: "Pedidos", data: pedidos });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ── GET /postrePedidos/:id — admin: detalle ────────────────────────
router.get("/:id", checkRoleToken("admin"), async (req, res) => {
  try {
    const pedido = await PostrePedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });
    res.json({ message: "Pedido", data: pedido });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ── PATCH /postrePedidos/:id/estado — admin: cambiar estado ────────
const ESTADOS_VALIDOS = ["pendiente", "confirmado", "en_preparacion", "listo", "entregado", "cancelado"];
router.patch("/:id/estado", checkRoleToken("admin"), async (req, res) => {
  try {
    const { estado } = req.body || {};
    if (!ESTADOS_VALIDOS.includes(estado)) {
      return res.status(400).json({ message: `Estado debe ser uno de: ${ESTADOS_VALIDOS.join(", ")}` });
    }
    const pedido = await PostrePedido.findById(req.params.id);
    if (!pedido) return res.status(404).json({ message: "Pedido no encontrado" });
    pedido.estado = estado;
    await pedido.save();
    res.json({ message: "Estado actualizado", data: pedido });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
