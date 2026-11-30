const express = require("express");
const router = express.Router();
const VentaMostrador = require("../models/ventaMostrador");
const mpPoint = require("../utils/mercadoPagoPoint");
const { aplicarEstadoMP } = require("../utils/cobroTerminal");

/**
 * Webhook de Mercado Pago Point.
 *
 * Es la vía por la que el mostrador se entera de que el cliente pagó.
 * Público por necesidad — lo llama Mercado Pago, no un usuario nuestro —
 * así que la firma `x-signature` es la única puerta: sin validarla,
 * esto sería un botón abierto para marcar ventas como cobradas.
 *
 * Mercado Pago espera un 200 en menos de 22 segundos o reintenta cada
 * 15 minutos. Por eso nunca se le devuelve un 500 por un problema
 * nuestro de base de datos: eso solo provocaría reintentos infinitos de
 * algo que no va a mejorar solo.
 *
 * A diferencia del de Stripe, no necesita el body crudo: el manifest de
 * la firma se arma con el id, el request-id y el timestamp.
 */
router.post("/", async (req, res) => {
  try {
    const dataId = req.query["data.id"] || req.body?.data?.id;

    if (!mpPoint.firmaValida({
      xSignature: req.get("x-signature"),
      xRequestId: req.get("x-request-id"),
      dataId,
    })) {
      console.warn("[webhook mp] firma inválida, aviso descartado");
      return res.status(401).json({ message: "Firma inválida" });
    }

    const accion = req.body?.action || "";
    const orderId = req.body?.data?.id || dataId;
    if (!orderId) return res.status(200).json({ message: "Sin id, nada que hacer" });

    const venta = await VentaMostrador.findOne({ "pasarela.orderId": orderId });
    if (!venta) {
      // Puede ser un cobro hecho desde otro sistema con la misma cuenta.
      // No es un error nuestro: se acusa recibo para que no reintente.
      console.warn(`[webhook mp] ${accion}: orden ${orderId} sin venta asociada`);
      return res.status(200).json({ message: "Orden no reconocida" });
    }

    // El aviso dice qué pasó, pero el estado real se lee de la API: el
    // payload puede llegar fuera de orden, y lo que mueve stock y el
    // corte del día no debe depender de eso.
    const orden = await mpPoint.consultarOrden(orderId);
    await aplicarEstadoMP(venta, orden);

    res.status(200).json({ message: "Procesado" });
  } catch (e) {
    console.error("[webhook mp]", e.mp || e);
    // 200 a propósito: el reintento no arregla un error nuestro, y el
    // mostrador también consulta el estado por su cuenta.
    res.status(200).json({ message: "Recibido con error", error: e.message });
  }
});

module.exports = router;
