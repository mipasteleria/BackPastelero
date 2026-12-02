const express = require("express");
const router = express.Router();
const VentaMostrador = require("../models/ventaMostrador");
const GalletaSabor = require("../models/galletaSabor");
const Postre = require("../models/postre");
const PostreMesa = require("../models/cotizacionCatalogos/postre");
const { costearPostreMesa } = require("../utils/costeoPostreMesa");
const { calcularEmpaque } = require("../utils/empaque");
const { costearRecetasDePostre } = require("../utils/recetasDePostre");
const Receta = require("../models/recetas/recetas");
const Cost = require("../models/costs");
const { generarNumeroOrden } = require("../utils/orderNumber");
const checkRoleToken = require("../middlewares/myRoleToken");
const mpPoint = require("../utils/mercadoPagoPoint");
const { devolverStock, aplicarEstadoMP } = require("../utils/cobroTerminal");

// El punto de venta lo operan admin y personal de mostrador.
const MOSTRADOR = checkRoleToken(["admin", "empleado"]);
// Reportes y cancelaciones: solo admin.
const SOLO_ADMIN = checkRoleToken("admin");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * GET /ventas-mostrador/catalogo — lo que se puede cobrar hoy.
 *
 * Devuelve nombre, precio y stock. NO devuelve costos: lo consulta la
 * pantalla que opera el personal de mostrador, que no debe verlos.
 */
router.get("/catalogo", MOSTRADOR, async (req, res) => {
  try {
    // Solo lo marcado para mostrador. `$ne: false` incluye los
    // documentos viejos que aún no tienen el campo.
    const enPOS = { activo: true, enPuntoDeVenta: { $ne: false } };

    const [galletas, postres, mesa, cfg] = await Promise.all([
      GalletaSabor.find(enPOS).select("slug nombre precio stock emoji imagen").sort({ orden: 1 }).lean(),
      Postre.find(enPOS).select("slug nombre precio imagenUrl categoria unidad").sort({ orden: 1 }).lean(),
      PostreMesa.find(enPOS).populate("recetaId").sort({ orden: 1 }),
      Cost.findOne().lean(),
    ]);

    const markup = cfg?.markupCotizacionesPct ?? cfg?.markupPostresPct ?? 60;

    // Los postres de mesa no guardan un precio plano: sale del costeo
    // (precio fijado a mano, o costo con su margen). Se calcula aquí y
    // se manda SOLO el precio — esta pantalla la opera el mostrador y
    // no debe ver costos.
    const mesaItems = [];
    for (const p of mesa) {
      const { total: costoEmpaque } = await calcularEmpaque(p.empaque);
      const { precioUnitario } = costearPostreMesa(p, markup, costoEmpaque);
      mesaItems.push({
        tipo: "postre-mesa", refId: p._id, slug: p.slug, nombre: p.nombre,
        precio: precioUnitario, stock: null, emoji: p.emoji || "🍰",
        imagen: p.imagenUrl || "",
      });
    }

    res.json({
      data: {
        galletas: galletas.map((g) => ({
          tipo: "galleta-ny", refId: g._id, slug: g.slug, nombre: g.nombre,
          precio: g.precio, stock: g.stock, emoji: g.emoji, imagen: g.imagen || "",
        })),
        postres: postres.map((p) => ({
          tipo: "postre", refId: p._id, slug: p.slug, nombre: p.nombre,
          precio: p.precio, stock: null, imagen: p.imagenUrl || "",
          categoria: p.categoria || "postre", unidad: p.unidad || "pieza",
        })),
        postresMesa: mesaItems,
      },
      // Le dice a la pantalla si puede mandarle el cobro a la terminal
      // o si hay que cobrarlo a mano en ella. Sin esto el mostrador no
      // sabría cuál de los dos flujos mostrar.
      terminalIntegrada: mpPoint.configurado(),
    });
  } catch (e) {
    console.error("[ventas-mostrador] catálogo:", e);
    res.status(500).json({ message: e.message });
  }
});

/** Costo unitario de un producto, para congelarlo en la venta. */
async function costoUnitarioDe(item, cfg) {
  try {
    if (item.tipo === "galleta-ny") {
      const g = await GalletaSabor.findById(item.refId).select("recetaId costoUnitarioSnapshot costoManual").lean();
      if (!g) return null;
      if (g.recetaId) {
        const r = await Receta.findById(g.recetaId).select("total_cost portions").lean();
        if (r?.portions > 0) return round2(r.total_cost / r.portions + (cfg?.costoBrandingPorGalleta || 0));
      }
      return g.costoUnitarioSnapshot ?? null;
    }
    if (item.tipo === "postre-mesa") {
      const p = await PostreMesa.findById(item.refId).populate("recetaId");
      if (!p) return null;
      const { total: costoEmpaque } = await calcularEmpaque(p.empaque);
      const markup = cfg?.markupCotizacionesPct ?? cfg?.markupPostresPct ?? 60;
      return costearPostreMesa(p, markup, costoEmpaque).costoUnitario;
    }
    if (item.tipo === "postre") {
      // Un postre puede salir de una receta o de varias (los surtidos),
      // así que el costo se resuelve con el mismo módulo que usa la
      // pantalla de costeo — si divergieran, el mostrador congelaría un
      // costo distinto del que ve el admin.
      const p = await Postre.findById(item.refId).select("recetaId cantidadReceta recetas costoEmpaque empaque").lean();
      if (!p) return null;
      const { costoMateriaPrima, renglones } = await costearRecetasDePostre(p, 0);
      if (renglones.length === 0) return null;
      const tieneRenglones = Array.isArray(p.empaque) && p.empaque.length > 0;
      const { total: empaqueRenglones } = tieneRenglones ? await calcularEmpaque(p.empaque) : { total: 0 };
      const empaque = tieneRenglones ? empaqueRenglones : (Number(p.costoEmpaque) || 0);
      return round2(costoMateriaPrima + (cfg?.costoBrandingPorPostre || 0) + empaque);
    }
  } catch (e) {
    console.error("[ventas-mostrador] costo:", e.message);
  }
  return null; // conceptos libres, o producto sin receta
}

/** Error con código HTTP, para no mezclar validación con 500s. */
class ErrorVenta extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Arma los renglones de la venta con precio y costo del SERVIDOR.
 *
 * El precio nunca se toma del navegador para productos de catálogo: si
 * viniera de ahí, cualquiera con la consola abierta podría cobrarse lo
 * que quisiera. Solo el concepto libre trae precio capturado a mano.
 */
async function armarItems(entrada, cfg) {
  const items = [];
  for (const it of entrada) {
    const cantidad = Math.max(1, Math.floor(Number(it.cantidad) || 0));
    if (it.tipo === "libre") {
      const precio = Number(it.precioUnitario);
      if (!Number.isFinite(precio) || precio < 0) {
        throw new ErrorVenta(400, "El concepto libre necesita un precio válido");
      }
      const nombre = String(it.nombre || "").trim();
      if (!nombre) throw new ErrorVenta(400, "El concepto libre necesita un nombre");
      items.push({ tipo: "libre", refId: null, slug: "", nombre, precioUnitario: round2(precio), cantidad, subtotal: round2(precio * cantidad), costoUnitario: null });
      continue;
    }

    // Los postres de mesa no tienen un campo `precio`: su precio sale
    // del costeo, igual que al cotizar. Se resuelve aquí para que el
    // mostrador cobre exactamente lo mismo.
    let doc;
    let precio;
    if (it.tipo === "postre-mesa") {
      const pm = await PostreMesa.findById(it.refId).populate("recetaId");
      if (!pm || pm.activo === false) {
        throw new ErrorVenta(400, `Producto no disponible: ${it.nombre || it.refId}`);
      }
      const { total: costoEmpaque } = await calcularEmpaque(pm.empaque);
      const markup = cfg?.markupCotizacionesPct ?? cfg?.markupPostresPct ?? 60;
      doc = pm;
      precio = costearPostreMesa(pm, markup, costoEmpaque).precioUnitario;
    } else {
      const Modelo = it.tipo === "galleta-ny" ? GalletaSabor : Postre;
      doc = await Modelo.findById(it.refId).lean();
      if (!doc || doc.activo === false) {
        throw new ErrorVenta(400, `Producto no disponible: ${it.nombre || it.refId}`);
      }
      precio = doc.precio;
    }

    const costoUnitario = await costoUnitarioDe({ tipo: it.tipo, refId: it.refId }, cfg);
    items.push({
      tipo: it.tipo, refId: doc._id, slug: doc.slug, nombre: doc.nombre,
      precioUnitario: round2(precio), cantidad,
      subtotal: round2(precio * cantidad), costoUnitario,
    });
  }
  return items;
}

/**
 * Descuenta stock de galletas, atómico.
 *
 * El filtro `stock: { $gte: cantidad }` hace que la resta solo se
 * aplique si alcanza; si otra caja vendió primero, no entra y se
 * devuelve el error en vez de dejar stock negativo.
 */
async function descontarStock(items) {
  const descontados = [];
  for (const it of items.filter((i) => i.tipo === "galleta-ny")) {
    const r = await GalletaSabor.updateOne(
      { _id: it.refId, stock: { $gte: it.cantidad } },
      { $inc: { stock: -it.cantidad } }
    );
    if (r.modifiedCount !== 1) {
      await devolverStock(descontados);
      throw new ErrorVenta(409, `Sin stock suficiente de ${it.nombre}`);
    }
    descontados.push(it);
  }
  return descontados;
}

/** Totales de la venta a partir de los renglones ya armados. */
function totalesDe(items, descuentoBruto) {
  const subtotal = round2(items.reduce((a, i) => a + i.subtotal, 0));
  const descuento = Math.max(0, round2(Number(descuentoBruto) || 0));
  return { subtotal, descuento, total: round2(Math.max(0, subtotal - descuento)) };
}

/**
 * POST /ventas-mostrador — registrar una venta ya cobrada.
 *
 * Efectivo en caja, o terminal operada a mano. El dinero ya entró, así
 * que la venta nace pagada. El cobro mandado a la terminal desde el
 * sistema va por /terminal/cobro, que es otra historia.
 */
router.post("/", MOSTRADOR, async (req, res) => {
  let descontados = [];
  try {
    const body = req.body || {};
    const entrada = Array.isArray(body.items) ? body.items : [];
    if (entrada.length === 0) {
      return res.status(400).json({ message: "La venta no tiene productos" });
    }
    if (!["efectivo", "terminal"].includes(body.metodoPago)) {
      return res.status(400).json({ message: "Método de pago inválido" });
    }

    const cfg = await Cost.findOne().lean();
    const items = await armarItems(entrada, cfg);
    const { subtotal, descuento, total } = totalesDe(items, body.descuento);

    if (body.metodoPago === "efectivo" && body.efectivoRecibido != null) {
      const recibido = Number(body.efectivoRecibido);
      if (Number.isFinite(recibido) && recibido < total) {
        return res.status(400).json({ message: "El efectivo recibido es menor que el total" });
      }
    }

    descontados = await descontarStock(items);
    const { numeroOrden, consecutivo } = await generarNumeroOrden("MOS");

    const venta = await VentaMostrador.create({
      numeroOrden, consecutivo, items, subtotal, descuento, total,
      metodoPago: body.metodoPago,
      estadoCobro: "pagada",
      efectivoRecibido: body.metodoPago === "efectivo" && body.efectivoRecibido != null ? round2(body.efectivoRecibido) : null,
      cambio: body.metodoPago === "efectivo" && body.efectivoRecibido != null ? round2(Number(body.efectivoRecibido) - total) : null,
      referencia: String(body.referencia || "").trim(),
      vendidoPor: req.user?._id || null,
      vendidoPorNombre: req.user?.name || "",
      clienteNombre: String(body.clienteNombre || "").trim(),
      notas: String(body.notas || "").trim(),
    });

    res.status(201).json({ message: "Venta registrada", data: venta });
  } catch (e) {
    // Si algo falló después de descontar, se devuelve el stock.
    await devolverStock(descontados);
    if (e instanceof ErrorVenta) return res.status(e.status).json({ message: e.message });
    console.error("[ventas-mostrador] crear:", e);
    res.status(400).json({ message: e.message });
  }
});

/* ═══════════ Cobro con terminal Mercado Pago Point ═══════════ */

/**
 * POST /ventas-mostrador/terminal/cobro — manda el cobro a la terminal.
 *
 * Al revés que una venta en efectivo, aquí la venta se crea ANTES del
 * pago: hay que apartar el stock mientras el cliente paga (si no, la
 * última galleta se puede vender dos veces) y el número de orden es lo
 * que liga nuestra venta con la orden de Mercado Pago.
 *
 * Queda en "pendiente" hasta que la terminal confirme por webhook.
 */
router.post("/terminal/cobro", MOSTRADOR, async (req, res) => {
  let descontados = [];
  let venta = null;
  try {
    if (!mpPoint.configurado()) {
      return res.status(503).json({
        message: "La terminal no está conectada al sistema. Cobra en la terminal y registra la venta a mano.",
      });
    }

    const body = req.body || {};
    const entrada = Array.isArray(body.items) ? body.items : [];
    if (entrada.length === 0) {
      return res.status(400).json({ message: "La venta no tiene productos" });
    }

    const cfg = await Cost.findOne().lean();
    const items = await armarItems(entrada, cfg);
    const { subtotal, descuento, total } = totalesDe(items, body.descuento);
    if (total <= 0) {
      return res.status(400).json({ message: "El total debe ser mayor a cero para cobrar con terminal" });
    }

    descontados = await descontarStock(items);
    const { numeroOrden, consecutivo } = await generarNumeroOrden("MOS");

    venta = await VentaMostrador.create({
      numeroOrden, consecutivo, items, subtotal, descuento, total,
      metodoPago: "terminal",
      estadoCobro: "pendiente",
      vendidoPor: req.user?._id || null,
      vendidoPorNombre: req.user?.name || "",
      clienteNombre: String(body.clienteNombre || "").trim(),
      notas: String(body.notas || "").trim(),
      pasarela: { proveedor: "mercadopago-point" },
    });

    const orden = await mpPoint.crearOrden({
      numeroOrden,
      total,
      descripcion: `Pastelería el Ruiseñor · ${numeroOrden}`,
    });

    venta.pasarela.orderId = orden?.id || "";
    venta.pasarela.paymentId = orden?.transactions?.payments?.[0]?.id || "";
    venta.pasarela.terminalId = process.env.MP_TERMINAL_ID || "";
    venta.pasarela.estadoMP = orden?.status || "";
    venta.pasarela.actualizadoAt = new Date();
    await venta.save();

    res.status(201).json({
      message: "Cobro enviado a la terminal",
      data: { ventaId: venta._id, numeroOrden, total, estadoCobro: "pendiente", orderId: venta.pasarela.orderId },
    });
  } catch (e) {
    // Si Mercado Pago no aceptó la orden, la venta no debe quedar
    // colgada apartando stock que nadie va a pagar.
    await devolverStock(descontados);
    if (venta) {
      venta.estadoCobro = "fallida";
      venta.cancelada = true;
      venta.canceladaMotivo = `No se pudo enviar a la terminal: ${e.message}`;
      venta.canceladaAt = new Date();
      await venta.save().catch(() => {});
    }
    if (e instanceof ErrorVenta) return res.status(e.status).json({ message: e.message });
    console.error("[ventas-mostrador] cobro terminal:", e.mp || e);
    res.status(502).json({ message: `No se pudo enviar el cobro a la terminal: ${e.message}` });
  }
});

/**
 * GET /ventas-mostrador/terminal/:id — ¿ya pagó?
 *
 * La pantalla del mostrador pregunta esto mientras espera. Aunque el
 * webhook es la vía principal, el mostrador no puede quedarse colgado
 * si el aviso se atrasa, así que mientras siga pendiente se consulta
 * también a Mercado Pago.
 */
router.get("/terminal/:id", MOSTRADOR, async (req, res) => {
  try {
    const venta = await VentaMostrador.findById(req.params.id);
    if (!venta) return res.status(404).json({ message: "Venta no encontrada" });

    if (venta.estadoCobro === "pendiente" && venta.pasarela?.orderId) {
      try {
        const orden = await mpPoint.consultarOrden(venta.pasarela.orderId);
        await aplicarEstadoMP(venta, orden);
      } catch (e) {
        // Que Mercado Pago no conteste no debe tumbar la pantalla: se
        // informa el último estado conocido y se vuelve a intentar.
        console.error("[ventas-mostrador] consultar orden:", e.message);
      }
    }

    res.json({
      data: {
        ventaId: venta._id,
        numeroOrden: venta.numeroOrden,
        total: venta.total,
        estadoCobro: venta.estadoCobro,
        estadoMP: venta.pasarela?.estadoMP || "",
        detalleMP: venta.pasarela?.detalleMP || "",
        cancelada: venta.cancelada,
      },
    });
  } catch (e) {
    console.error("[ventas-mostrador] estado terminal:", e);
    res.status(500).json({ message: e.message });
  }
});

/**
 * POST /ventas-mostrador/terminal/:id/cancelar — bajar el cobro.
 *
 * Ojo en el mostrador: si el cliente ya pasó la tarjeta, esto NO lo
 * detiene. Mercado Pago acepta la solicitud (202) pero el cobro puede
 * completarse igual, y la confirmación real llega por webhook. Por eso
 * la respuesta dice si quedó cancelado de verdad o solo solicitado.
 */
router.post("/terminal/:id/cancelar", MOSTRADOR, async (req, res) => {
  try {
    const venta = await VentaMostrador.findById(req.params.id);
    if (!venta) return res.status(404).json({ message: "Venta no encontrada" });
    if (venta.estadoCobro !== "pendiente") {
      return res.status(409).json({ message: `Ese cobro ya está ${venta.estadoCobro}` });
    }
    if (!venta.pasarela?.orderId) {
      return res.status(400).json({ message: "Esa venta no tiene una orden en la terminal" });
    }

    await mpPoint.cancelarOrden(venta.pasarela.orderId);
    const orden = await mpPoint.consultarOrden(venta.pasarela.orderId).catch(() => null);
    if (orden) await aplicarEstadoMP(venta, orden);

    const confirmada = venta.estadoCobro !== "pendiente";
    res.json({
      message: confirmada
        ? "Cobro cancelado"
        : "Cancelación solicitada. Si el cliente ya pasó la tarjeta, el cobro puede completarse: confirma en la terminal.",
      data: { estadoCobro: venta.estadoCobro, confirmada },
    });
  } catch (e) {
    console.error("[ventas-mostrador] cancelar terminal:", e.mp || e);
    res.status(502).json({ message: `No se pudo cancelar: ${e.message}` });
  }
});

/**
 * GET /ventas-mostrador — ventas de un día (default hoy).
 * El personal de mostrador ve las suyas; el admin ve todas.
 */
router.get("/", MOSTRADOR, async (req, res) => {
  try {
    const dia = /^\d{4}-\d{2}-\d{2}$/.test(req.query.dia || "")
      ? req.query.dia
      : new Date().toISOString().slice(0, 10);
    const ini = new Date(`${dia}T00:00:00.000Z`);
    const fin = new Date(ini); fin.setUTCDate(fin.getUTCDate() + 1);

    const filtro = { createdAt: { $gte: ini, $lt: fin } };
    if (req.user?.role !== "admin") filtro.vendidoPor = req.user?._id;

    const ventas = await VentaMostrador.find(filtro).sort({ createdAt: -1 }).lean();
    // Al corte solo entra lo cobrado. Una venta con terminal que sigue
    // "pendiente" es un cliente con la tarjeta en la mano: todavía no
    // es dinero. Las viejas no traen el campo, y eran todas cobradas.
    const vivas = ventas.filter((v) => !v.cancelada && (v.estadoCobro ?? "pagada") === "pagada");

    res.json({
      data: ventas,
      corte: {
        dia,
        ventas: vivas.length,
        efectivo: round2(vivas.filter((v) => v.metodoPago === "efectivo").reduce((a, v) => a + v.total, 0)),
        terminal: round2(vivas.filter((v) => v.metodoPago === "terminal").reduce((a, v) => a + v.total, 0)),
        total: round2(vivas.reduce((a, v) => a + v.total, 0)),
      },
    });
  } catch (e) {
    console.error("[ventas-mostrador] listar:", e);
    res.status(500).json({ message: e.message });
  }
});

/**
 * PUT /ventas-mostrador/:id/cancelar — solo admin.
 * No borra: marca cancelada y regresa el stock.
 */
router.put("/:id/cancelar", SOLO_ADMIN, async (req, res) => {
  try {
    const venta = await VentaMostrador.findById(req.params.id);
    if (!venta) return res.status(404).json({ message: "Venta no encontrada" });
    if (venta.cancelada) return res.status(400).json({ message: "Esa venta ya estaba cancelada" });

    for (const it of venta.items.filter((i) => i.tipo === "galleta-ny")) {
      await GalletaSabor.updateOne({ _id: it.refId }, { $inc: { stock: it.cantidad } });
    }

    venta.cancelada = true;
    venta.canceladaMotivo = String(req.body?.motivo || "").trim();
    venta.canceladaAt = new Date();
    await venta.save();

    res.json({ message: "Venta cancelada y stock devuelto", data: venta });
  } catch (e) {
    console.error("[ventas-mostrador] cancelar:", e);
    res.status(400).json({ message: e.message });
  }
});

module.exports = router;
