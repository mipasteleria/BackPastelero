const mongoose = require("mongoose");

/**
 * Pedido de Postres.
 *
 * Patrón análogo a galletaPedido pero más simple:
 *  - No hay cajas: los items son postres individuales con cantidad.
 *  - No hay stock: los postres se hornean bajo pedido, así que el
 *    webhook NO decrementa nada (a diferencia del galletaPedido).
 *  - Misma regla de entrega: 2 días hábiles + no domingos.
 *  - Snapshot principle: guardamos snapshot del nombre y precio por item
 *    para que el histórico no se altere si el admin edita el postre después.
 */

// ── Sub-schema: item del pedido ──────────────────────────────────────
const itemSchema = new mongoose.Schema(
  {
    postreId:        { type: mongoose.Schema.Types.ObjectId, ref: "Postre", required: true },
    slug:            { type: String, required: true },
    nombre:          { type: String, required: true },          // snapshot
    precioUnitario:  { type: Number, required: true, min: 0 },  // snapshot
    // Snapshot de la foto, por la misma razón que el nombre y el precio: si
    // mañana se le cambia la imagen al postre del catálogo, el comprobante
    // que la clienta ya tiene abierto debe seguir mostrando lo que encargó.
    imagenUrl:       { type: String, default: "" },             // snapshot
    cantidad:        { type: Number, required: true, min: 1 },
    subtotal:        { type: Number, required: true, min: 0 },  // precioUnitario × cantidad
  },
  { _id: false }
);

// ── Sub-schema: dirección de envío (mismo shape que galletas) ────────
const direccionSchema = new mongoose.Schema(
  {
    calleNumero:  { type: String, default: "" },
    colonia:      { type: String, default: "" },
    municipio:    { type: String, default: "" },
    referencias:  { type: String, default: "" },
    zona:         { type: String, default: "" },
  },
  { _id: false }
);

const postrePedidoSchema = new mongoose.Schema(
  {
    // Número de orden global (formato distinto al de galletas para que en
    // el dashboard se distinga a simple vista). Único.
    numeroOrden:  { type: String, required: true, unique: true, index: true },
    consecutivo:  { type: Number, required: true },

    // De dónde salió el pedido. "web" = lo levantó el cliente y pagó con
    // Stripe. "manual" = se lo encargaron directo a la pastelería (WhatsApp,
    // teléfono, mostrador) y lo capturó el admin.
    origen: { type: String, enum: ["web", "manual"], default: "web", index: true },

    cliente: {
      nombre:    { type: String, required: true, trim: true },
      // En un pedido manual el correo no siempre existe: mucha clienta
      // encarga por WhatsApp y nunca da uno. Se le comparte el comprobante
      // por enlace, así que no se le puede exigir aquí.
      email: {
        type: String,
        lowercase: true,
        trim: true,
        default: "",
        required: [function () { return this.origen !== "manual"; }, "El correo es obligatorio"],
      },
      telefono:  { type: String, required: true, trim: true },
      userId:    { type: mongoose.Schema.Types.ObjectId, ref: "users", default: null },
    },

    items: {
      type: [itemSchema],
      required: true,
      validate: [(v) => v.length > 0, "Debe tener al menos un postre"],
    },

    subtotalProductos: { type: Number, required: true, min: 0 },
    costoEnvio:        { type: Number, default: 0, min: 0 },
    total:             { type: Number, required: true, min: 0 },

    tipoEntrega:   { type: String, required: true, enum: ["recogida", "envio"] },
    fechaEntrega:  { type: Date, required: true },
    horaEntrega:   { type: String, required: true },

    direccionEnvio: { type: direccionSchema, default: () => ({}) },

    notas: { type: String, default: "", maxlength: 500 },

    estadoPago: {
      type: String,
      enum: ["pending", "paid", "failed", "refunded"],
      default: "pending",
      index: true,
    },
    stripeSessionId:        { type: String, default: "" },
    stripePaymentIntentId:  { type: String, default: "" },

    /**
     * Cómo se cobró. Importa para los analíticos: la comisión de pasarela
     * solo se paga con tarjeta. Si se asume "stripe" para todo, un pedido
     * cobrado en efectivo inventa un gasto que nunca existió.
     */
    metodoPago: {
      type: String,
      enum: ["stripe", "efectivo", "transferencia", "terminal", ""],
      default: "",
    },

    /**
     * Anticipo de un pedido manual. `monto` 0 significa que no dio nada y
     * paga todo al entregar; `monto` igual al total significa que liquidó
     * al encargar. Lo que falta siempre es total − anticipo.monto.
     */
    anticipo: {
      monto:  { type: Number, default: 0, min: 0 },
      metodo: { type: String, enum: ["efectivo", "transferencia", "terminal", "stripe", ""], default: "" },
      fecha:  { type: Date, default: null },
    },

    /**
     * Token del comprobante público. Es lo que se le manda a la clienta por
     * WhatsApp para que vea su pedido registrado sin tener cuenta.
     */
    publicToken: { type: String, default: "", index: true },

    /**
     * Pagos del saldo hechos con tarjeta desde el comprobante.
     *
     * Existe por tres razones, no solo por registro:
     *  - Idempotencia: el webhook de Stripe puede repetirse, y `sessionId`
     *    es lo que impide abonar dos veces el mismo pago.
     *  - Comisión: un pedido puede tener anticipo en efectivo y saldo con
     *    tarjeta. Sin saber cuánto entró por cada vía, los analíticos le
     *    cobrarían comisión de pasarela al efectivo también.
     *  - Para la dueña, saber qué se pagó solo y qué cobró ella.
     */
    pagosEnLinea: [
      {
        _id: false,
        sessionId: { type: String, required: true },
        monto:     { type: Number, required: true, min: 0 },
        fecha:     { type: Date, default: Date.now },
      },
    ],

    estado: {
      type: String,
      enum: ["pendiente", "confirmado", "en_preparacion", "listo", "entregado", "cancelado"],
      default: "pendiente",
      index: true,
    },

    calendarEventId: { type: String, default: "" },

    notasInternas: {
      type: [require("./notaInternaSchema")],
      default: [],
    },
  },
  { timestamps: true }
);

postrePedidoSchema.index({ estado: 1, fechaEntrega: 1 });
postrePedidoSchema.index({ "cliente.email": 1, createdAt: -1 });

module.exports = mongoose.model("postrePedido", postrePedidoSchema);
