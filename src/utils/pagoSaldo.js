require("dotenv").config();
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

/**
 * Pago del saldo desde el comprobante público.
 *
 * Es una vía distinta del checkout normal y por eso vive aparte:
 *
 *  - El checkout normal COBRA EL PEDIDO ENTERO y, al confirmarse, lo da de
 *    alta: lo pone en "confirmado", manda el correo de bienvenida y crea
 *    el evento en el calendario. Ese pedido todavía no existía.
 *  - Este cobra SOLO LO QUE FALTA de un pedido que ya existe, ya está
 *    agendado y puede ya estar horneándose. Si reusara el flujo normal,
 *    duplicaría el evento del calendario y le mandaría a la clienta un
 *    segundo "tu pedido fue recibido" por algo que encargó hace semanas.
 *
 * El monto NUNCA viene del navegador: se calcula aquí, del pedido. El
 * comprobante es público, así que si el importe viniera del cliente,
 * cualquiera podría liquidar un pedido de $3,000 pagando $1.
 */

const FRONT_DOMAIN = (process.env.FRONT_DOMAIN || "https://www.pasteleriaelruisenor.com").replace(/\/$/, "");

/** Lo que falta por cobrar, nunca negativo. */
/**
 * Error que SÍ se le puede enseñar a la clienta.
 *
 * Existe para separar "tu pedido ya está pagado" —que ella necesita
 * leer— de lo que falle por dentro. Un error de Stripe o de la base
 * trae detalles técnicos, a veces parte de una llave, y eso no tiene
 * por qué aparecer en una página pública: ahí va un mensaje genérico.
 */
class ErrorVisible extends Error {
  constructor(mensaje, status = 400) {
    super(mensaje);
    this.visible = true;
    this.status = status;
  }
}

function saldoDe(pedido) {
  const abonado = Number(pedido?.anticipo?.monto || 0);
  return Math.max(0, Number(pedido?.total || 0) - abonado);
}

/**
 * Crea la sesión de Stripe para liquidar un pedido.
 *
 * Devuelve `{ url }` para mandar a la clienta a la página de Stripe. Se usa
 * checkout alojado (no embebido) a propósito: el comprobante es una página
 * pública sin sesión, y es preferible que los datos de la tarjeta se
 * capturen en el dominio de Stripe y no dentro de una página nuestra.
 *
 * @param {object}  pedido   Documento del pedido (postre o galleta).
 * @param {string}  tipo     "saldo_postre" | "saldo_galleta".
 * @param {string}  concepto Lo que verá en el cobro, ej. "Saldo de tu pedido".
 */
async function crearSesionSaldo(pedido, tipo, concepto) {
  const saldo = saldoDe(pedido);
  if (saldo <= 0) throw new ErrorVisible("Este pedido ya está pagado por completo.");
  if (pedido.estado === "cancelado") throw new ErrorVisible("Este pedido está cancelado.");

  const volver = `${FRONT_DOMAIN}/pedido/${pedido.publicToken}`;

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    locale: "es",
    line_items: [
      {
        price_data: {
          currency: "mxn",
          product_data: {
            name: `${concepto} ${pedido.numeroOrden}`,
            description: pedido.cliente?.nombre
              ? `A nombre de ${pedido.cliente.nombre}`
              : undefined,
          },
          // Stripe cobra en centavos. El redondeo evita que un total con
          // decimales raros (por una comisión o un descuento) genere un
          // importe fraccionario que Stripe rechaza.
          unit_amount: Math.round(saldo * 100),
        },
        quantity: 1,
      },
    ],
    // Las dos vuelven al comprobante: es la página que la clienta ya
    // conoce, y ahí verá el saldo actualizado sin tener que entender nada.
    success_url: `${volver}?pago=listo`,
    cancel_url: `${volver}?pago=cancelado`,
    metadata: {
      tipo,
      pedidoId:    String(pedido._id),
      numeroOrden: pedido.numeroOrden,
      // Se guarda lo que se esperaba cobrar. El webhook no confía en esto
      // para abonar (usa lo que Stripe dice que se cobró de verdad), pero
      // sirve para detectar en los registros si algo no cuadró.
      saldoEsperado: String(saldo),
    },
  });

  return { url: session.url, saldo };
}

/**
 * Abona al pedido un pago de saldo ya confirmado por Stripe.
 *
 * Idempotente por `sessionId`: Stripe reintenta los webhooks, y sin esta
 * guarda un mismo pago se abonaría dos veces y el pedido quedaría
 * "pagado de más" por dinero que entró una sola vez.
 *
 * Deliberadamente NO crea evento de calendario ni manda correo de
 * confirmación: el pedido ya existía y ya está agendado.
 */
async function acreditarSaldo(Model, session) {
  const pedidoId = session?.metadata?.pedidoId;
  if (!pedidoId) {
    console.warn(`[webhook saldo] session ${session.id} sin pedidoId`);
    return null;
  }

  const pedido = await Model.findById(pedidoId);
  if (!pedido) {
    console.warn(`[webhook saldo] pedido no encontrado: ${pedidoId}`);
    return null;
  }

  // Idempotencia: este pago ya se registró.
  if ((pedido.pagosEnLinea || []).some((p) => p.sessionId === session.id)) {
    return pedido;
  }

  // Lo que Stripe dice que se cobró de verdad, no lo que pedimos.
  const monto = Number(session.amount_total || 0) / 100;
  if (monto <= 0) {
    console.warn(`[webhook saldo] session ${session.id} sin importe`);
    return pedido;
  }

  pedido.pagosEnLinea.push({ sessionId: session.id, monto, fecha: new Date() });
  pedido.anticipo.monto = Number(pedido.anticipo.monto || 0) + monto;
  if (!pedido.anticipo.metodo) pedido.anticipo.metodo = "stripe";
  if (!pedido.anticipo.fecha)  pedido.anticipo.fecha  = new Date();

  if (pedido.anticipo.monto >= Number(pedido.total || 0) && Number(pedido.total || 0) > 0) {
    pedido.estadoPago = "paid";
  }

  await pedido.save();
  console.log(
    `[webhook saldo] ${pedido.numeroOrden}: +$${monto} → abonado $${pedido.anticipo.monto} de $${pedido.total}`
  );
  return pedido;
}

/**
 * Reparte lo cobrado de un pedido entre las vías por las que entró.
 *
 * Existe por un error de contabilidad concreto: un pedido con anticipo en
 * efectivo y saldo con tarjeta tiene un solo campo `metodoPago`, y usarlo
 * para todo el total le cobraría comisión de pasarela también al efectivo,
 * o se la perdonaría a la tarjeta. Aquí se separa lo que de verdad pasó
 * por Stripe de lo que cobró la dueña en mano.
 *
 * Devuelve `[{ metodo, monto }]`.
 */
function desglosarCobros(pedido) {
  const enLinea = (pedido.pagosEnLinea || []).reduce((s, p) => s + Number(p.monto || 0), 0);

  // Los pedidos de la página se cobraron completos por Stripe.
  if (pedido.origen !== "manual") {
    return [{ metodo: "stripe", monto: Number(pedido.total || 0) }];
  }

  const enMano = Math.max(0, Number(pedido.total || 0) - enLinea);
  const filas = [];
  if (enLinea > 0) filas.push({ metodo: "stripe", monto: enLinea });
  if (enMano > 0) {
    filas.push({ metodo: pedido.metodoPago || pedido.anticipo?.metodo || "efectivo", monto: enMano });
  }
  return filas;
}

/**
 * Datos de transferencia de la pastelería, si están listos para usarse.
 *
 * Devuelve `null` cuando no están configurados o están apagados. Quien
 * llame debe tratar ese `null` como "esta pastelería no recibe
 * transferencias por ahora" y no enseñar el botón: más vale no ofrecer
 * la opción que mandar a la clienta a una pantalla vacía.
 */
async function getDatosTransferencia() {
  const Cost = require("../models/costs");
  const cfg = await Cost.findOne().lean();
  const d = cfg?.datosTransferencia;
  if (!d || !d.activo) return null;
  // Los tres datos son indispensables para transferir. Con uno que
  // falte, la clienta no podría completar la operación.
  if (!d.banco || !d.titular || !d.clabe) return null;
  return { banco: d.banco, titular: d.titular, clabe: d.clabe, nota: d.nota || "" };
}

module.exports = {
  crearSesionSaldo, acreditarSaldo, saldoDe, desglosarCobros,
  ErrorVisible, getDatosTransferencia,
};
