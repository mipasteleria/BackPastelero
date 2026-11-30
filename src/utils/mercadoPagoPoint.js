const crypto = require("crypto");

/**
 * Cliente de Mercado Pago Point (terminal física del mostrador).
 *
 * Point tiene tres modos. El que sirve aquí es **PDV**: el sistema crea
 * la orden por API con el monto ya puesto y la terminal la levanta sola.
 * Nadie teclea cifras en la terminal, que es de donde salen los errores
 * de cobro. En STANDALONE la terminal cobra por su cuenta y el sistema
 * no se entera: ese es el modo en el que viene de fábrica.
 *
 * Solo Point Smart 1 y Smart 2 soportan PDV.
 *
 * Toda la plata se maneja en strings con dos decimales porque así lo
 * pide la API; mandar un float de JavaScript aquí es cómo se cobra
 * $10.000000000000002.
 */

const API = "https://api.mercadopago.com";

function token() {
  const t = process.env.MP_ACCESS_TOKEN;
  if (!t) throw new Error("Falta MP_ACCESS_TOKEN en el entorno");
  return t;
}

/** El id de terminal configurado para este mostrador. */
function terminalId() {
  const id = process.env.MP_TERMINAL_ID;
  if (!id) throw new Error("Falta MP_TERMINAL_ID en el entorno");
  return id;
}

/** ¿Está configurada la integración? Permite que el mostrador siga
 *  cobrando en modo manual mientras no lo esté. */
function configurado() {
  return Boolean(process.env.MP_ACCESS_TOKEN && process.env.MP_TERMINAL_ID);
}

async function llamar(metodo, ruta, { body, headers = {}, idempotencyKey } = {}) {
  const res = await fetch(`${API}${ruta}`, {
    method: metodo,
    headers: {
      Authorization: `Bearer ${token()}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "X-Idempotency-Key": idempotencyKey } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const texto = await res.text();
  let datos = null;
  try { datos = texto ? JSON.parse(texto) : null; } catch { datos = { raw: texto }; }

  if (!res.ok) {
    const err = new Error(datos?.message || datos?.error || `Mercado Pago respondió ${res.status}`);
    err.status = res.status;
    err.mp = datos;
    throw err;
  }
  return datos;
}

/** Monto tal como lo exige la API: string, punto decimal, 2 decimales. */
function montoMP(n) {
  return (Math.round(Number(n) * 100) / 100).toFixed(2);
}

/**
 * Manda el cobro a la terminal.
 *
 * `externalReference` es nuestro número de orden: es el hilo que une la
 * venta en nuestra base con la orden en Mercado Pago, y el que permite
 * reconciliar si algo se pierde en el camino. La API lo limita a 64
 * caracteres y solo letras, números, guion y guion bajo.
 */
async function crearOrden({ numeroOrden, total, descripcion, expiracion }) {
  return llamar("POST", "/v1/orders", {
    // La llave de idempotencia se deriva del número de orden, así que
    // un reintento por timeout no crea un segundo cobro.
    idempotencyKey: `venta-${numeroOrden}`,
    body: {
      type: "point",
      external_reference: String(numeroOrden).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64),
      description: String(descripcion || "Venta de mostrador").slice(0, 150),
      ...(expiracion ? { expiration_time: expiracion } : {}),
      transactions: { payments: [{ amount: montoMP(total) }] },
      config: {
        point: {
          terminal_id: terminalId(),
          print_on_terminal: "seller_ticket",
        },
      },
    },
  });
}

/** Estado actual de una orden. Solo funciona con orders de < 3 meses. */
async function consultarOrden(orderId) {
  return llamar("GET", `/v1/orders/${encodeURIComponent(orderId)}`);
}

/**
 * Pide cancelar el cobro.
 *
 * Importante para el mostrador: si la orden ya llegó a la terminal, la
 * API responde 202 y eso NO es confirmación — si el cliente ya pasó la
 * tarjeta, el cobro se hace de todos modos. La confirmación real llega
 * por webhook.
 */
async function cancelarOrden(orderId) {
  return llamar("POST", `/v1/orders/${encodeURIComponent(orderId)}/cancel`, {
    // Sin esta cabecera, cancelar una orden que ya tomó la terminal
    // devuelve 409.
    headers: { "x-allow-cancelable-status": "at_terminal" },
  });
}

/**
 * Reembolso. Sin `monto` es total.
 * Solo aplica a pagos con tarjeta y hasta 90 días después del cobro.
 */
async function reembolsarOrden(orderId, { paymentId, monto } = {}) {
  const parcial = paymentId && monto != null;
  return llamar("POST", `/v1/orders/${encodeURIComponent(orderId)}/refund`, {
    idempotencyKey: `refund-${orderId}-${parcial ? montoMP(monto) : "total"}`,
    ...(parcial ? { body: { transactions: [{ id: paymentId, amount: montoMP(monto) }] } } : {}),
  });
}

/** Terminales de la cuenta, con su modo de operación. */
async function listarTerminales() {
  return llamar("GET", "/terminals/v1/list");
}

/** Prende el modo PDV (o SELF_SERVICE) en una terminal. */
async function setModoOperacion(id, modo = "PDV") {
  return llamar("PATCH", "/terminals/v1/setup", {
    body: { terminals: [{ id, operating_mode: modo }] },
  });
}

/**
 * Valida la firma del webhook.
 *
 * Sin esto, el endpoint es un botón público para marcar ventas como
 * pagadas: cualquiera que sepa la URL podría mandar un POST diciendo
 * que una orden se pagó. La cabecera llega como `ts=...,v1=...` y el
 * manifest se arma con el id, el request-id y el timestamp.
 */
function firmaValida({ xSignature, xRequestId, dataId }) {
  const secreto = process.env.MP_WEBHOOK_SECRET;
  if (!secreto) return false;
  if (!xSignature || !dataId) return false;

  const partes = Object.fromEntries(
    String(xSignature).split(",").map((p) => {
      const i = p.indexOf("=");
      return i === -1 ? ["", ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    })
  );
  const ts = partes.ts;
  const v1 = partes.v1;
  if (!ts || !v1) return false;

  const manifest = `id:${String(dataId).toLowerCase()};request-id:${xRequestId || ""};ts:${ts};`;
  const esperado = crypto.createHmac("sha256", secreto).update(manifest).digest("hex");

  // Comparación en tiempo constante: una comparación normal filtra por
  // cuánto tarda en fallar.
  const a = Buffer.from(esperado, "utf8");
  const b = Buffer.from(String(v1), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  configurado,
  crearOrden,
  consultarOrden,
  cancelarOrden,
  reembolsarOrden,
  listarTerminales,
  setModoOperacion,
  firmaValida,
  montoMP,
};
