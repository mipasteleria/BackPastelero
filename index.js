const express = require("express");
require("dotenv").config();
const { Storage } = require("@google-cloud/storage");
const multer = require("multer");
const mongoose = require("mongoose");
const app = express();
const port = process.env.PORT || 3001;
const crypto = require("crypto");
const path = require("path");
const checkRoleToken = require("./src/middlewares/myRoleToken.js");
const { requireAuth } = checkRoleToken;
const mongoDB = require("./src/database/db.js");
const { startImagenesCleanupCron, runImagenesCleanup } = require("./src/jobs/imagenesCleanup");
const { startCotizacionRemindersCron, runCotizacionReminders } = require("./src/jobs/cotizacionReminders");
const { startAniversarioCotizacionCron, runAniversarioCotizacion } = require("./src/jobs/aniversarioCotizacion");
const usersRoutes = require("./src/routes/users.js");
const insumosRoutes = require("./src/routes/insumos.js");
const recetasRoutes = require("./src/routes/recetas");
const ingredientesRoutes = require("./src/routes/recetas/ingredientes");
const notificacionesRoutes = require("./src/routes/notificaciones");
const costsRoutes = require("./src/routes/costs.js");
const tecnicasCreativasRoutes = require("./src/routes/tecnicasCreativas.js");
const galletaSaboresRoutes = require("./src/routes/galletaSabores.js");
const galletaPedidosRoutes = require("./src/routes/galletaPedidos.js");
const calendarStatusRoutes = require("./src/routes/calendarStatus.js");
const homeConfigRoutes = require("./src/routes/homeConfig.js");
const postresRoutes = require("./src/routes/postres.js");
const postrePedidosRoutes = require("./src/routes/postrePedidos.js");
const resenasRoutes = require("./src/routes/resenas.js");
const cotizacionCatalogosRoutes = require("./src/routes/cotizacionCatalogos");
const cotizacionPersonalizadaRoutes = require("./src/routes/cotizacionPersonalizada.js");
const createCheckoutSession = require("./src/routes/create-payment-intent/server.js");
const stripeWebhook = require("./src/routes/create-payment-intent/webhook.js");
const sendConfirmationEmail = require("./src/routes/create-payment-intent/confirmationEmail.js");
const cors = require("cors");

// Lista blanca de orígenes permitidos. Se configura con ALLOWED_ORIGINS
// como CSV en el .env, p.ej.
//   ALLOWED_ORIGINS=https://front-pastelero.vercel.app,http://localhost:3000
// Sin credenciales cruzadas con origin:"*" (el navegador lo rechaza).
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "http://localhost:3000")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    // Permitir requests sin Origin (ej. curl, health checks del hosting)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error(`Origin not allowed by CORS: ${origin}`));
  },
  credentials: true,
  optionsSuccessStatus: 200,
};

const helmet = require("helmet");
const { authLimiter, sensitiveLimiter, globalLimiter, logForbidden } = require("./src/middlewares/security");

// Detrás del proxy de Vercel: necesario para que req.ip y el rate-limit
// resuelvan la IP real desde X-Forwarded-For.
app.set("trust proxy", 1);

// Cabeceras de seguridad (HSTS, X-Content-Type-Options, etc.). Se desactiva
// CSP por defecto para no romper recursos servidos desde GCS/Stripe.
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }));

app.use(cors(corsOptions));

// Rate-limit global suave + registro de accesos denegados (401/403).
app.use(globalLimiter);

// Renovación deslizante de sesión: refresca el token de quien está
// activo para que no lo saque a mitad del trabajo. Ver el middleware.
const { renovarTokenSiExpira } = require("./src/middlewares/renovarToken");
app.use(renovarTokenSiExpira);
app.use(logForbidden);

// Esperar a que MongoDB esté conectado antes de procesar requests.
// Sin esto, en Vercel un cold-start puede dejar la query en buffer hasta
// que excede los 10s del timeout de la función → 504. Mejor await la
// conexión (fail-fast a 8s, ver db.js) y devolver 503 claro si falla.
// /health se exime para que healthchecks no se bloqueen por DB.
app.use(async (req, res, next) => {
  if (req.path === "/health") return next();
  try {
    await mongoDB.ensureConnection();
    next();
  } catch (e) {
    console.error("[db middleware] connection failed:", e.message);
    res.status(503).json({ message: "Servicio temporalmente no disponible" });
  }
});

// IMPORTANTE: el webhook de Stripe debe recibir el body CRUDO para que la
// verificación de firma HMAC funcione. Se monta con express.raw ANTES de
// express.json(), que de lo contrario transformaría el buffer y rompería
// la firma. Cualquier otra ruta sigue usando JSON como siempre.
app.use("/webhook/stripe", express.raw({ type: "application/json" }), stripeWebhook);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Rate-limit reforzado en login y recuperación de contraseña (fuerza
// bruta / enumeración). Se aplica antes de montar el router de usuarios.
app.use("/users/login", authLimiter);
app.use("/users/forgot-password", authLimiter);
app.use("/users/reset-password", authLimiter);
app.use("/users", usersRoutes);
app.use("/insumos", insumosRoutes);
app.use("/recetas", recetasRoutes);
app.use("/recetas/ingredientes", ingredientesRoutes);
app.use("/checkout", createCheckoutSession);
app.use("/costs", costsRoutes);
app.use("/tecnicas", tecnicasCreativasRoutes);
app.use("/galletaSabores", galletaSaboresRoutes);
app.use("/galletaPedidos/orden", sensitiveLimiter);
app.use("/postrePedidos/orden", sensitiveLimiter);
app.use("/galletaPedidos", galletaPedidosRoutes);
app.use("/send-confirmation-email", sensitiveLimiter, sendConfirmationEmail);
app.use("/notificaciones", notificacionesRoutes);
app.use("/admin", calendarStatusRoutes);
app.use("/home-config", homeConfigRoutes);
app.use("/postres", postresRoutes);
app.use("/postrePedidos", postrePedidosRoutes);
app.use("/resenas", resenasRoutes);
app.use("/cotizacion-catalogos", cotizacionCatalogosRoutes);
app.use("/cotizacion-personalizada", cotizacionPersonalizadaRoutes);
app.use("/vintage-catalogos", require("./src/routes/vintage"));
app.use("/ventas-mostrador", require("./src/routes/ventasMostrador"));
// Avisos de la terminal Point. Público porque lo llama Mercado Pago;
// se defiende validando la firma `x-signature`, no con token.
app.use("/webhook/mercadopago", require("./src/routes/webhookMercadoPago"));
app.use("/vintage-pedidos", require("./src/routes/vintage/pedidos"));
app.use("/carrito", require("./src/routes/carritoUnificado"));
const cursosRoutes = require("./src/routes/cursos");
app.use("/cursos", cursosRoutes);
app.use("/", require("./src/routes/dashboardAgenda")); // /fechas-bloqueadas + /dashboard-agenda
app.use("/mis-pedidos", require("./src/routes/misPedidos"));

/**
 * GET /video-stream/:token/<path> — sirve los archivos HLS/DASH del bucket
 * privado. El token (firmado por /cursos/.../play) autoriza todo el prefijo
 * de salida de esa lección, y como los manifests usan rutas relativas, los
 * segmentos resuelven bajo el mismo token.
 */
app.get(/^\/video-stream\/([^/]+)\/(.+)$/, async (req, res) => {
  const [token, filePath] = [req.params[0], req.params[1]];
  if (!storage) return res.status(503).json({ error: "GCS no configurado" });
  if (!cursosRoutes.verificarAcceso(token, filePath)) {
    return res.status(403).json({ error: "Acceso no autorizado o expirado" });
  }
  try {
    const file = storage.bucket(bucketName).file(filePath);
    const [exists] = await file.exists();
    if (!exists) return res.status(404).json({ error: "No encontrado" });
    const ct = filePath.endsWith(".m3u8") ? "application/vnd.apple.mpegurl"
      : filePath.endsWith(".mpd") ? "application/dash+xml"
      : filePath.endsWith(".ts") ? "video/mp2t"
      : filePath.endsWith(".m4s") || filePath.endsWith(".mp4") ? "video/mp4"
      : filePath.endsWith(".vtt") ? "text/vtt"
      : "application/octet-stream";
    res.setHeader("Content-Type", ct);
    // Manifests cortos: no cachear (permiten rotar tokens); segmentos sí.
    res.setHeader("Cache-Control", /\.(m3u8|mpd)$/.test(filePath) ? "no-store" : "public, max-age=31536000, immutable");
    file.createReadStream()
      .on("error", (e) => { console.error("[video-stream]", e.message); if (!res.headersSent) res.status(500).end(); })
      .pipe(res);
  } catch (e) {
    console.error("[video-stream]", e.message);
    res.status(500).json({ error: e.message });
  }
});
app.get("/health", (req, res) => {
  res.json({ status: "ok", ts: Date.now() });
});

app.get("/", (req, res) => {
  res.send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Estás en Línea</title>
            <style>
                body {
                    display: flex;
                    justify-content: center;
                    align-items: center;
                    height: 100vh;
                    margin: 0;
                    background-color: #f0f4f8;
                    font-family: Arial, sans-serif;
                    text-align: center;
                }
                .container {
                    background-color: #ffffff;
                    border-radius: 8px;
                    box-shadow: 0 4px 8px rgba(0, 0, 0, 0.1);
                    padding: 20px;
                    max-width: 400px;
                    width: 100%;
                }
                h1 {
                    color: #333333;
                    margin-bottom: 20px;
                }
                p {
                    color: #555555;
                    font-size: 1.1em;
                }
                .button {
                    display: inline-block;
                    margin-top: 20px;
                    padding: 10px 20px;
                    background-color: #007bff;
                    color: #ffffff;
                    text-decoration: none;
                    border-radius: 4px;
                    font-size: 1em;
                    transition: background-color 0.3s ease;
                }
                .button:hover {
                    background-color: #0056b3;
                }
            </style>
        </head>
        <body>
            <div class="container">
                <h1>¡Estás en Línea!</h1>
                <p>Tu backend está funcionando correctamente. Si ves este mensaje, significa que todo está configurado bien.</p>
                <a href="/" class="button">Volver al Inicio</a>
            </div>
        </body>
        </html>
    `);
});

let storage = null;
const bucketName = process.env.BUCKET_NAME;
try {
  const gcsCredentials = process.env.GCS_CREDENTIALS ? JSON.parse(process.env.GCS_CREDENTIALS) : undefined;
  storage = new Storage({ projectId: process.env.PROJECT_ID, credentials: gcsCredentials });
} catch (e) {
  console.error("GCS init failed — uploads disabled:", e.message);
}

// Configuración de multer para usar Google Cloud Storage directamente.
// Validamos tipo (sólo imágenes web) y tamaño (8 MB por archivo, 5 archivos).
// Así evitamos que cualquiera suba un ejecutable o un archivo de 2 GB.
const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 8 * 1024 * 1024, // 8 MB
    files: 5,
  },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) return cb(null, true);
    cb(new Error("Tipo de archivo no permitido. Solo JPG, PNG, WEBP o GIF."));
  },
});

// Quien cotiza sin cuenta puede adjuntar UNA imagen de referencia. El
// límite más bajo acota el abuso de un endpoint que ya no pide sesión.
const uploadInvitado = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) return cb(null, true);
    cb(new Error("Tipo de archivo no permitido. Solo JPG, PNG, WEBP o GIF."));
  },
});

/**
 * Identifica al usuario si manda token, pero deja pasar a los invitados.
 * Lo usa /upload: la cotización se puede llenar sin cuenta, y el carril de
 * invitado es más restrictivo (ver uploadInvitado).
 */
function authOpcional(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (token) {
    try {
      req.user = require("jsonwebtoken").verify(token, process.env.JWT_SIGN);
    } catch (_) { /* token inválido → sigue como invitado */ }
  }
  next();
}

// Construye un nombre de archivo seguro para GCS: sólo basename (sin `../`),
// prefijo random para evitar que un segundo upload sobrescriba al primero,
// y extensión validada contra el mimetype.
function buildSafeFileName(file) {
  const ext = (path.extname(file.originalname) || "").toLowerCase().slice(0, 5);
  const base = path
    .basename(file.originalname, path.extname(file.originalname))
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 60);
  const rand = crypto.randomBytes(6).toString("hex");
  return `${Date.now()}-${rand}-${base}${ext}`;
}

/**
 * Sube un archivo a GCS y devuelve la URL para servirlo.
 *
 * IMPORTANTE: NO devolvemos la URL directa de GCS porque el bucket
 * `bucketpasteleria` está en modo Uniform IAM y no es público. En su
 * lugar devolvemos una URL que apunta al endpoint /file/:filename de
 * este mismo backend, que actúa como proxy autenticado vía service
 * account.
 *
 * Ventaja: la URL nunca expira y funciona aún con buckets privados.
 * Costo: cada request de imagen pasa por un function de Vercel (~ms).
 */
async function uploadFileToGCS(file, bucketName, req) {
  const bucket = storage.bucket(bucketName);
  const safeName = buildSafeFileName(file);
  const blob = bucket.file(safeName);
  // NO usamos gzip:true. Las imágenes (PNG/JPG/WEBP) ya están comprimidas
  // internamente, así que gzip encima no reduce nada y causa un bug
  // sutil al servir vía proxy: `metadata.size` reporta el tamaño comprimido,
  // `createReadStream()` descomprime al servir, y si seteamos Content-Length
  // con metadata.size el browser corta el stream a mitad → el PNG se ve
  // recortado horizontalmente.
  const blobStream = blob.createWriteStream({
    resumable: false,
    metadata: {
      contentType: file.mimetype,
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  return new Promise((resolve, reject) => {
    blobStream.on("error", reject);
    blobStream.on("finish", () => {
      // URL de nuestro proxy — funciona independientemente del modo IAM
      // del bucket. Si en el futuro hacen el bucket público pueden cambiar
      // este URL al patrón directo de GCS sin migrar datos.
      const protocol = req.headers["x-forwarded-proto"] || "https";
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const fileUrl = `${protocol}://${host}/file/${encodeURIComponent(safeName)}`;
      resolve({ message: "File uploaded successfully", fileUrl, fileName: safeName });
    });
    blobStream.end(file.buffer);
  });
}

// Subir imagen. Abierto a invitados (la cotización no exige cuenta), pero
// con rate-limit y, sin sesión, una sola imagen de hasta 5 MB.
// El fileFilter de multer rechaza tipos no permitidos; aquí capturamos el error
// y devolvemos 400 en lugar de 500 genérico.
app.post("/upload", sensitiveLimiter, authOpcional, (req, res, next) => {
  if (!storage) return res.status(503).json({ error: "File upload not configured" });
  const parser = req.user ? upload.array("files") : uploadInvitado.array("files");
  parser(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: "No files received" });
    }
    Promise.all(req.files.map((file) => uploadFileToGCS(file, bucketName, req)))
      .then((results) => res.status(200).json(results))
      .catch((e) => {
        console.error("Error uploading files:", e.message, e.code ?? "");
        res.status(500).json({ error: e.message || "Error uploading files" });
      });
  });
});

/**
 * GET /file/:filename — sirve archivos desde GCS como proxy.
 *
 * Funciona aún con buckets en modo Uniform IAM no-públicos: el backend
 * usa el service account (que sí tiene permiso de lectura) para leer
 * el archivo y lo retransmite al cliente con headers de cache agresivos.
 *
 * Validación: solo permite nombres de archivo seguros (los que genera
 * buildSafeFileName). Esto bloquea path traversal y consultas a archivos
 * que no se subieron por nuestra app.
 */
app.get("/file/:filename", async (req, res) => {
  // Helper: setear no-cache en respuestas de error para evitar que
  // navegadores/CDN cacheen 403/404/500 transitorios (p.ej. durante un
  // deploy). El navegador podría memorizar el error por mucho tiempo si
  // por suerte le tocó una respuesta cacheable.
  const sendError = (status, msg) => {
    if (!res.headersSent) {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.status(status).json({ error: msg });
    }
  };

  if (!storage) return sendError(503, "GCS not configured");
  try {
    const { filename } = req.params;
    if (!/^[A-Za-z0-9._-]+$/.test(filename)) {
      return sendError(400, "Nombre de archivo inválido");
    }

    const file = storage.bucket(bucketName).file(filename);
    const [exists] = await file.exists();
    if (!exists) return sendError(404, "Archivo no encontrado");

    const [metadata] = await file.getMetadata();
    res.setHeader("Content-Type", metadata.contentType || "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    // NO seteamos Content-Length manualmente. Si el archivo está
    // gzipped en GCS (legacy de cuando uploadFileToGCS usaba gzip:true),
    // metadata.size es el comprimido pero createReadStream descomprime
    // al servir — el browser cortaría el stream al Content-Length
    // declarado y la imagen llegaría truncada. Dejamos que Express/Node
    // use Transfer-Encoding: chunked y el browser lee hasta EOF.

    file.createReadStream()
      .on("error", (e) => {
        console.error("[/file] stream error:", e.message);
        sendError(500, "Error sirviendo archivo");
      })
      .pipe(res);
  } catch (e) {
    console.error("[/file] error:", e.message);
    sendError(500, e.message);
  }
});

// Ver imagen (legacy — devuelve signed URL)
app.get("/image-url/:filename", async (req, res) => {
  try {
    const fileName = req.params.filename;
    const bucket = storage.bucket(bucketName);
    const file = bucket.file(fileName);

    const [url] = await file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + 60 * 60 * 1000, // 1 hora
    });

    res.status(200).json({ url });
  } catch (error) {
    console.error("Error generating signed URL:", error);
    res.status(500).json({ error: "Error generating signed URL" });
  }
});

/**
 * POST /jobs/cleanup-imagenes — dispara la limpieza de imágenes de
 * cotizaciones personalizadas. Pensado para Vercel Cron (donde node-cron
 * no corre de forma confiable). Protegido por CRON_SECRET: se acepta
 * vía header `Authorization: Bearer <secret>` o `?secret=<secret>`.
 * Acepta GET (Vercel Cron sólo hace GET) y POST.
 */
app.all("/jobs/cleanup-imagenes", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const provided =
    req.headers.authorization?.replace(/^Bearer\s+/i, "") || req.query.secret;
  if (!secret || provided !== secret) {
    return res.status(401).json({ error: "No autorizado" });
  }
  try {
    const result = await runImagenesCleanup();
    res.json({ message: "Limpieza ejecutada", ...result });
  } catch (e) {
    console.error("[/jobs/cleanup-imagenes] error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Recordatorios de cotización activa (7 y 3 días antes del evento) — Vercel Cron.
app.all("/jobs/recordatorios-cotizacion", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const provided =
    req.headers.authorization?.replace(/^Bearer\s+/i, "") || req.query.secret;
  if (!secret || provided !== secret) {
    return res.status(401).json({ error: "No autorizado" });
  }
  try {
    const result = await runCotizacionReminders();
    res.json({ message: "Recordatorios ejecutados", ...result });
  } catch (e) {
    console.error("[/jobs/recordatorios-cotizacion] error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Correo de aniversario de cotización (1 año después) — Vercel Cron.
app.all("/jobs/aniversario-cotizacion", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const provided =
    req.headers.authorization?.replace(/^Bearer\s+/i, "") || req.query.secret;
  if (!secret || provided !== secret) {
    return res.status(401).json({ error: "No autorizado" });
  }
  try {
    const enviados = await runAniversarioCotizacion();
    res.json({ message: "Aniversarios ejecutados", enviados });
  } catch (e) {
    console.error("[/jobs/aniversario-cotizacion] error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).send({ message: "Something broke!" });
});

// En Vercel (serverless) la conexión se inicia al cargar el módulo y se
// exporta el app directamente. En local se usa app.listen() como siempre.
if (!process.env.VERCEL) {
  mongoDB.connect
    .then((message) => {
      console.log(message);
      startImagenesCleanupCron();
      startCotizacionRemindersCron();
      startAniversarioCotizacionCron();
      app.listen(port, () => {
        console.log("Server is listening on port", port);
      });
    })
    .catch((error) => {
      console.error("Error connecting to MongoDB:", error);
    });
}

module.exports = app;
