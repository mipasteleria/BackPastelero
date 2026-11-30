const GalletaSabor = require("../models/galletaSabor");

/**
 * Reglas del cobro con terminal, compartidas por la pantalla del
 * mostrador (que consulta) y el webhook (que recibe el aviso).
 *
 * Viven aquí y no en una de las dos rutas porque las dos vías tienen
 * que llegar exactamente al mismo resultado: si divergen, una venta
 * puede quedar cobrada por un lado y con el stock devuelto por el otro.
 */

/** Devuelve al inventario las galletas de una venta que no se cobró. */
async function devolverStock(items) {
  for (const it of (items || []).filter((i) => i.tipo === "galleta-ny")) {
    await GalletaSabor.updateOne({ _id: it.refId }, { $inc: { stock: it.cantidad } }).catch(() => {});
  }
}

/**
 * Traduce el estado de Mercado Pago al nuestro.
 *
 * `created` y `at_terminal` siguen siendo "pendiente": la orden está en
 * la terminal pero nadie ha pagado todavía. `action_required` también,
 * porque es la terminal pidiéndole algo al cliente (PIN, firma), no un
 * cobro perdido.
 */
function traducirEstadoMP(estado) {
  if (estado === "processed") return "pagada";
  if (estado === "expired") return "expirada";
  if (estado === "failed" || estado === "canceled" || estado === "refunded") return "fallida";
  return "pendiente";
}

/**
 * Aplica a la venta el estado que reporta Mercado Pago.
 *
 * Idempotente a propósito: el webhook reintenta cada 15 minutos si no
 * le respondemos a tiempo, y el mostrador consulta en paralelo. Si la
 * venta ya quedó en un estado final no se vuelve a tocar — sin eso, un
 * aviso tardío podría devolver stock de una venta ya cobrada, o cobrar
 * dos veces en el corte del día.
 */
async function aplicarEstadoMP(venta, orden) {
  if (venta.estadoCobro !== "pendiente") return venta;

  const nuevo = traducirEstadoMP(orden?.status);
  const pago = orden?.transactions?.payments?.[0];

  venta.pasarela.estadoMP = orden?.status || "";
  venta.pasarela.detalleMP = pago?.status_detail || orden?.status_detail || "";
  venta.pasarela.paymentId = pago?.id || venta.pasarela.paymentId || "";
  venta.pasarela.actualizadoAt = new Date();

  if (nuevo !== "pendiente") {
    venta.estadoCobro = nuevo;
    // El cobro no se hizo: la mercancía vuelve al inventario y la venta
    // queda cancelada, no colgada apartando stock.
    if (nuevo !== "pagada") {
      await devolverStock(venta.items);
      venta.cancelada = true;
      venta.canceladaMotivo = `Cobro ${nuevo} en la terminal (${orden?.status || "sin estado"})`;
      venta.canceladaAt = new Date();
    }
  }

  await venta.save();
  return venta;
}

module.exports = { devolverStock, traducirEstadoMP, aplicarEstadoMP };
