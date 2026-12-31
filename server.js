const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");
const { DeviceConfigStore, writeJsonAtomic, configError } = require("./device-config-store");
const { panelMobileHtml } = require("./panel-mobile");
const vendingV2 = require("./vending-v2");

const app = express();

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (req.method === "GET" && ["/admin", "/admin/vending", "/cliente"].includes(req.path)) {
    const send = res.send.bind(res);
    res.send = body => send(res.statusCode === 200 && typeof body === "string" && body.includes("</body>")
      ? body.replace("</body>", `${panelMobileHtml(req.path.startsWith("/admin") ? "admin" : "client")}</body>`) : body);
  }
  next();
});

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "https://evetec-api.onrender.com";

const MP_CLIENT_ID = process.env.MP_CLIENT_ID || "";
const MP_CLIENT_SECRET = process.env.MP_CLIENT_SECRET || "";
const EVETEC_MP_TOKEN = process.env.MERCADO_PAGO_ACCESS_TOKEN || process.env.MP_ACCESS_TOKEN || "";
const COMISION_EVETEC_PORCENTAJE = Number(process.env.COMISION_EVETEC || 15);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_USERNAME = normalizarUsuarioCliente(process.env.ADMIN_USERNAME || "Admin2");
const CLIENT_SESSION_SECRET = process.env.CLIENT_SESSION_SECRET || ADMIN_PASSWORD;
const DEVICE_API_KEY = process.env.DEVICE_API_KEY || "";
const VENDING_DEVICE_API_KEY = process.env.VENDING_DEVICE_API_KEY || DEVICE_API_KEY;
const PROTOTYPE_DEVICE_ID = "ASPIRADORA_BASIC_001";
const PLUSH_DEVICE_ID = "PELUCHE_001";
const VENDING_DEVICE_ID = "EXPENDEDORA_001";
const MAX_PARTICIPANTS = 8;
const PARTICIPANT_NUMBERS = Array.from({ length: MAX_PARTICIPANTS }, (_, index) => index + 1);

const DATA_FILE = process.env.DATA_FILE || "evetec-timers-data.json";
const DATABASE_URL = process.env.DATABASE_URL || "";
let databasePool = null;
let databaseReady = false;
let databaseSaveTimer = null;
let localSnapshotLoaded = false;
let databaseWriteQueue = Promise.resolve();
let configStore = new DeviceConfigStore({ persistentRequired: Boolean(DATABASE_URL) || process.env.RENDER === "true" });
const REDIRECT_URI = `${PUBLIC_BASE_URL}/oauth/callback`;
const oauthStates = new Map();
const oauthWriteQueues = new Map();

function huellaSolicitudOauth(request) {
  return crypto.createHash("sha256").update(String(request?.shareToken || "")).digest("hex");
}

function errorStatusOauth(error) {
  return Number(error.status || error.statusCode) === 410 ? 410 : 503;
}

function crearEstadoOauth(deviceId, participantId, request) {
  const secret = CLIENT_SESSION_SECRET || MP_CLIENT_SECRET;
  if (!secret) throw new Error("Falta la clave para proteger la vinculación.");
  const body = Buffer.from(JSON.stringify({
    deviceId, participantId: participantId || "", exp: Date.now() + 10 * 60 * 1000,
    nonce: crypto.randomBytes(16).toString("hex"), requestFingerprint: huellaSolicitudOauth(request)
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function leerEstadoOauth(token) {
  try {
    const [body, signature, extra] = String(token || "").split(".");
    if (!signature) {
      const legacy = oauthStates.get(String(token || ""));
      if (!legacy || legacy.expiresAt < Date.now()) return null;
      return { ...legacy, exp: legacy.expiresAt, legacy: true };
    }
    if (extra || body.length > 2048) return null;
    const secret = CLIENT_SESSION_SECRET || MP_CLIENT_SECRET;
    if (!secret) return null;
    const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
    if (!comparacionSegura(signature, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.deviceId || !payload.nonce || !payload.requestFingerprint ||
        !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return payload;
  } catch (_) { return null; }
}

function solicitudOauthVigente(device, state) {
  if (!device || !state || state.exp < Date.now()) return false;
  const participantId = String(state.participantId || "").toLowerCase();
  const request = participantId ? device.participantLinkRequest : device.ownerLinkRequest;
  if (!request?.shareToken || (participantId && request.participantId !== participantId)) return false;
  if (state.legacy) {
    // A cached old-format state is accepted only for the still-current request.
    return new Date(request.requestedAt || 0).getTime() <= Number(state.expiresAt) - 10 * 60 * 1000;
  }
  return comparacionSegura(state.requestFingerprint, huellaSolicitudOauth(request));
}

function guardarVinculacionEquipo(deviceId, update) {
  const previousQueue = oauthWriteQueues.get(deviceId) || Promise.resolve();
  const operation = previousQueue.catch(() => {}).then(async () => {
    const keys = ["participantes", "cantidadParticipantes", "comisionEvetecPorcentaje", "pagadorComisionMp", "modoCobro",
      "participantLinkRequest", "ownerLinkRequest", "ownerAccessToken", "ownerRefreshToken", "ownerAccessTokenExpiresAt",
      "ownerUserId", "ownerLinked", "ownerEmail"];
    let result;
    let patch;
    let participantPatches;
    const merge = current => {
      const merged = { ...current, ...patch };
      if (participantPatches) merged.participantes = current.participantes.map(participant => ({
        ...participant, ...(participantPatches.get(participant.id) || {})
      }));
      return merged;
    };
    await guardarDatosConfirmado({
      snapshot: () => {
        // Build the candidate only when its PostgreSQL write reaches the queue.
        // Heartbeats continue to see and save the last confirmed credentials.
        const current = asegurarDevice(deviceId);
        const candidate = structuredClone(current);
        result = update(candidate);
        patch = Object.fromEntries(keys.filter(key => key !== "participantes" &&
          JSON.stringify(candidate[key]) !== JSON.stringify(current[key])).map(key => [key, candidate[key]]));
        participantPatches = new Map();
        for (const participant of candidate.participantes) {
          const previous = current.participantes.find(item => item.id === participant.id) || {};
          const changes = Object.fromEntries(Object.entries(participant).filter(([key, value]) =>
            JSON.stringify(value) !== JSON.stringify(previous[key])));
          if (Object.keys(changes).length) participantPatches.set(participant.id, changes);
        }
        return snapshotDatos({ [deviceId]: merge(current) });
      },
      publish: () => {
        const current = asegurarDevice(deviceId);
        // Do not replace a whole device: a concurrent price change or token
        // refresh can complete while this database request is in flight.
        Object.assign(current, merge(current));
      }
    });
    return result;
  });
  oauthWriteQueues.set(deviceId, operation);
  operation.finally(() => { if (oauthWriteQueues.get(deviceId) === operation) oauthWriteQueues.delete(deviceId); }).catch(() => {});
  return operation;
}

function invalidarOauthParticipante(deviceId, participantId) {
  const normalizedDeviceId = String(deviceId || "").trim().toUpperCase();
  const normalizedParticipantId = String(participantId || "").trim().toLowerCase();
  let invalidated = 0;
  for (const [stateToken, stateData] of oauthStates) {
    if (
      String(stateData?.deviceId || "").trim().toUpperCase() === normalizedDeviceId &&
      String(stateData?.participantId || "").trim().toLowerCase() === normalizedParticipantId
    ) {
      oauthStates.delete(stateToken);
      invalidated++;
    }
  }
  return invalidated;
}

function comparacionSegura(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) {
    return res.status(503).send("Panel administrativo deshabilitado: falta ADMIN_PASSWORD.");
  }

  if (leerSesionAdmin(req)) return next();

  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
      const split = decoded.indexOf(":");
      const password = split >= 0 ? decoded.slice(split + 1) : "";
      if (comparacionSegura(password, ADMIN_PASSWORD)) return next();
    } catch (_) {}
  }

  res.set("WWW-Authenticate", 'Basic realm="EVETEC Admin", charset="UTF-8"');
  return res.status(401).send("Autenticacion requerida.");
}

function requireDevice(req, res, next) {
  if (!DEVICE_API_KEY) return next(); // Compatibilidad del prototipo; configurar en produccion.
  if (comparacionSegura(req.get("x-device-key"), DEVICE_API_KEY)) return next();
  return res.status(401).json({ ok: false, error: "device_unauthorized" });
}

app.use("/admin", requireAdmin);

function statsIniciales() {
  return {
    totalRecaudado: 0,
    pagosAprobados: 0,
    segundosVendidos: 0,
    tiempoMotor: 0,
    comisionesMp: 0,
    netoDespuesMp: 0,
    creditosVendidos: 0,
    motorMsVendidos: 0,
    ultimosPagos: []
  };
}

function requireVendingDevice(req, res, next) {
  if (!VENDING_DEVICE_API_KEY) return res.status(503).json({ ok: false, error: "vending_device_key_not_configured" });
  if (comparacionSegura(req.get("x-device-key"), VENDING_DEVICE_API_KEY)) return next();
  return res.status(401).json({ ok: false, error: "device_unauthorized" });
}

function firmarAutorizacionVending(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", CLIENT_SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function leerAutorizacionVending(token) {
  try {
    const [body, signature] = String(token || "").split(".");
    const expected = crypto.createHmac("sha256", CLIENT_SESSION_SECRET).update(body).digest("base64url");
    if (!comparacionSegura(signature, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || Date.now() > Number(payload.exp)) return null;
    return payload;
  } catch (_) { return null; }
}

function catalogoVendingInicial() {
  const destacados = ["91", "92", "93", "94"];
  const normales = ["11","12","13","14","15","16","17","18","21","22","23","24","25","26","27","28","31","32","33","34","35","36","37","38","41","42","43","44","45","46","47","48"];
  return [...destacados, ...normales].map((codigo, index) => ({
    slot: index + 1,
    productId: `PRODUCTO_${codigo}`,
    codigo,
    nombre: `Producto ${codigo}`,
    monto: 1000,
    imagenUrl: "",
    color: ["#F43F5E", "#F59E0B", "#0EA5E9", "#8B5CF6"][index % 4],
    stock: 10,
    activo: true
  }));
}

let configGlobal = {
  activo: true,
  mensajeGlobalActivo: true,
  mensajeGlobal: "Sistema listo para usar",
  moneda: "ARS",

  premium: {
    planes: [
      { id: "P1", nombre: "1m 30s", segundos: 90, monto: 100, montoBase: 100, descripcion: "Limpieza rápida" },
      { id: "P2", nombre: "3m", segundos: 180, monto: 250, montoBase: 250, descripcion: "Auto chico / retoque" },
      { id: "P3", nombre: "5m", segundos: 300, monto: 400, montoBase: 400, descripcion: "Limpieza completa" }
    ],
    preciosExtra: [
      { id: "E1", nombre: "+30s", segundos: 30, monto: 50, montoBase: 50, descripcion: "Tiempo extra corto" },
      { id: "E2", nombre: "+1m", segundos: 60, monto: 90, montoBase: 90, descripcion: "Tiempo extra" },
      { id: "E3", nombre: "+2m", segundos: 120, monto: 160, montoBase: 160, descripcion: "Tiempo extra extendido" }
    ],
    promoGlobal: {
      activa: false,
      id: "PROMO",
      nombre: "PROMO GLOBAL",
      segundos: 240,
      monto: 300,
      montoBase: 300,
      descripcion: "Promo especial"
    }
  },

  basic: {
    activo: true,
    nombre: "Inflado de neumaticos",
    segundos: 240,
    preinicioHabilitado: true,
    preinicioSegundos: 15,
    monto: 1,
    montoBase: 1,
    descripcion: "Inflador de autos por 4 minutos"
  },

  gachapon: {
    activo: true,
    nombre: "Gachapon",
    titulo: "GACHAPON",
    mensaje: "Tu sorpresa te espera",
    instruccion: "Toca una opcion",
    modo_activacion: "tiempo",
    segundos_por_jugada: 30,
    pulso_motor_ms: 10000,
    pausa_premios_ms: 650,
    planes: [
      { id: "G1", creditos: 1, nombre: "1 CREDITO", etiqueta: "Elegir y pagar", monto: 1000, montoBase: 1000, giro_ms: 10000, descripcion: "Un premio" },
      { id: "G2", creditos: 2, nombre: "2 CREDITOS", etiqueta: "Promo 5% OFF", monto: 1800, montoBase: 1800, giro_ms: 20000, descripcion: "Dos premios" },
      { id: "G3", creditos: 3, nombre: "3 CREDITOS", etiqueta: "Mejor valor", monto: 2500, montoBase: 2500, giro_ms: 30000, descripcion: "Tres premios" }
    ]
  },

  arcade: {
    activo: true,
    nombre: "Galaga QR",
    titulo: "GALAGA QR",
    mensaje: "Inserta creditos con Mercado Pago",
    creditosPorPartida: 1,
    planes: [
      { id: "A1", creditos: 1, nombre: "1 CREDITO", etiqueta: "1 partida", monto: 500, montoBase: 500, descripcion: "Una partida" },
      { id: "A3", creditos: 3, nombre: "3 CREDITOS", etiqueta: "Pack arcade", monto: 1200, montoBase: 1200, descripcion: "Tres partidas" },
      { id: "A5", creditos: 5, nombre: "5 CREDITOS", etiqueta: "Mejor valor", monto: 1800, montoBase: 1800, descripcion: "Cinco partidas" }
    ]
  }
};

function nuevoDevice(tipo = "premium") {
  return {
    tipo,
    activo: true,
    online: false,
    modoMantenimiento: false,
    mensajeMantenimiento: "Equipo fuera de servicio por mantenimiento",
    ultimaConexion: null,

    ownerLinked: false,
    ownerAccessToken: null,
    ownerRefreshToken: null,
    ownerUserId: null,
    ownerEmail: "",

    comisionEvetecPorcentaje: COMISION_EVETEC_PORCENTAJE,
    modoCobro: "owner_commission",
    registroVentasHabilitado: true,
    salesResetGeneration: 0,
    salesResetAtEpoch: 0,
    salesResetLocalFloor: 0,
    participantes: PARTICIPANT_NUMBERS.map(index => ({
      id: `p${index}`,
      nombre: index === 1 ? "EVETEC" : "",
      porcentaje: index === 1 ? 100 : 0
    })),
    cantidadParticipantes: 1,
    pagadorComisionMp: "proportional",
    configuracionServicio: null,
    configuracionGachapon: null,
    configuracionVending: tipo === "vending" ? {
      nombre: "Expendedora EVETEC",
      version: 1,
      productos: catalogoVendingInicial()
    } : null,
    paisOperacion: "AR",

    stats: statsIniciales()
  };
}

async function fetchConTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const clientLoginAttempts = new Map();

function normalizarUsuarioCliente(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 48);
}

function hashPasswordCliente(password, salt = crypto.randomBytes(16).toString("hex")) {
  return { salt, hash: crypto.scryptSync(String(password), salt, 64).toString("hex") };
}

function verificarPasswordCliente(password, account) {
  if (!account?.passwordSalt || !account?.passwordHash) return false;
  const candidate = crypto.scryptSync(String(password), account.passwordSalt, 64).toString("hex");
  return comparacionSegura(candidate, account.passwordHash);
}

function cookiesDe(req) {
  return Object.fromEntries(String(req.headers.cookie || "").split(";").map(part => {
    const index = part.indexOf("=");
    if (index < 0) return ["", ""];
    try { return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1))]; }
    catch (_) { return ["", ""]; }
  }).filter(([key]) => key));
}

function firmarSesionAdmin(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", CLIENT_SESSION_SECRET).update(`admin.${body}`).digest("base64url");
  return `${body}.${signature}`;
}

function leerSesionAdmin(req) {
  if (!CLIENT_SESSION_SECRET || !ADMIN_PASSWORD) return null;
  const token = cookiesDe(req).evetec_admin_session || "";
  const split = token.lastIndexOf(".");
  if (split < 1) return null;
  const body = token.slice(0, split);
  const signature = token.slice(split + 1);
  const expected = crypto.createHmac("sha256", CLIENT_SESSION_SECRET).update(`admin.${body}`).digest("base64url");
  if (!comparacionSegura(signature, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return payload.role === "admin" && Number(payload.exp || 0) >= Date.now() ? payload : null;
  } catch (_) {
    return null;
  }
}

function firmarSesionCliente(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", CLIENT_SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function leerSesionCliente(req) {
  if (!CLIENT_SESSION_SECRET) return null;
  const token = cookiesDe(req).evetec_client_session || "";
  const split = token.lastIndexOf(".");
  if (split < 1) return null;
  const body = token.slice(0, split);
  const signature = token.slice(split + 1);
  const expected = crypto.createHmac("sha256", CLIENT_SESSION_SECRET).update(body).digest("base64url");
  if (!comparacionSegura(signature, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const account = clientAccounts[normalizarUsuarioCliente(payload.u)];
    if (!account?.active || Number(payload.exp || 0) < Date.now() || Number(payload.v || 0) !== Number(account.sessionVersion || 1)) return null;
    return { account, csrf: String(payload.csrf || "") };
  } catch (_) {
    return null;
  }
}

function requireClient(req, res, next) {
  const session = leerSesionCliente(req);
  if (!session) {
    if (req.path.includes("live-stats")) return res.status(401).json({ ok: false, error: "session_expired" });
    return res.redirect(`/cliente/login?next=${encodeURIComponent(req.originalUrl || "/cliente")}`);
  }
  req.clientAccount = session.account;
  req.clientCsrf = session.csrf;
  next();
}

function verificarCsrfCliente(req, res, next) {
  const token = req.headers["x-csrf-token"] || (req.body && !Buffer.isBuffer(req.body) ? req.body.csrf : "");
  if (comparacionSegura(token, req.clientCsrf)) return next();
  return res.status(403).send("La sesión cambió. Volvé al panel e intentá nuevamente.");
}

function nuevoPrototypeDevice() {
  return {
    ...nuevoDevice("basic"),
    modoCobro: "evetec"
  };
}

let devices = {
  [PROTOTYPE_DEVICE_ID]: nuevoPrototypeDevice()
};

let pagosCreados = {};
let usageEvents = {};
let clientAccounts = {};

function escaparHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;");
}

function formatoDinero(n) {
  return Number(n || 0).toLocaleString("es-AR");
}

function formatoTiempo(segundos) {
  segundos = Number(segundos || 0);
  const h = Math.floor(segundos / 3600);
  const m = Math.floor((segundos % 3600) / 60);
  const s = segundos % 60;

  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function claseTipoDevice(tipo) {
  if (tipo === "basic") return "basic";
  if (tipo === "gachapon") return "gachapon";
  if (tipo === "arcade") return "arcade";
  if (tipo === "vending") return "vending";
  return "premium";
}

function etiquetaTipoDevice(tipo) {
  if (tipo === "basic") return "BASICO";
  if (tipo === "gachapon") return "GACHAPON";
  if (tipo === "arcade") return "ARCADE";
  if (tipo === "vending") return "EXPENDEDORA";
  return "PREMIUM";
}

function detectarTipoDevice(deviceId) {
  const id = String(deviceId || "").toUpperCase();

  if (id.includes("EXPENDEDORA") || id.includes("VENDING")) return "vending";

  if (id.includes("GALAGA") || id.includes("GAME") || id.includes("ARCADE")) {
    return "arcade";
  }

  if (id.includes("GACHAPON") || id.includes("GACHA") || id.includes("PELUCHE") ||
      id.includes("PLUSH") || id.includes("GARRA")) {
    return "gachapon";
  }

  if (id.includes("BASIC") || id.includes("SIMPLE") || id.includes("BASICO") ||
      id.includes("INFLADOR")) {
    return "basic";
  }

  return "premium";
}

function limpiarDevicesMigrados(obj) {
  const migrated = {};
  if (obj && typeof obj === "object") {
    for (const [rawId, value] of Object.entries(obj)) {
      const id = String(rawId || "").trim().toUpperCase();
      if (!id || !value || typeof value !== "object") continue;
      migrated[id] = value;
    }
  }
  if (!migrated[PROTOTYPE_DEVICE_ID]) migrated[PROTOTYPE_DEVICE_ID] = nuevoPrototypeDevice();
  return migrated;
}

function asegurarEstructuraConfig() {
  if (!configGlobal.premium) {
    configGlobal.premium = {
      planes: configGlobal.planes || [
        { id: "P1", nombre: "1m 30s", segundos: 90, monto: 100, montoBase: 100, descripcion: "Limpieza rápida" },
        { id: "P2", nombre: "3m", segundos: 180, monto: 250, montoBase: 250, descripcion: "Auto chico / retoque" },
        { id: "P3", nombre: "5m", segundos: 300, monto: 400, montoBase: 400, descripcion: "Limpieza completa" }
      ],
      preciosExtra: configGlobal.preciosExtra || [
        { id: "E1", nombre: "+30s", segundos: 30, monto: 50, montoBase: 50, descripcion: "Tiempo extra corto" },
        { id: "E2", nombre: "+1m", segundos: 60, monto: 90, montoBase: 90, descripcion: "Tiempo extra" },
        { id: "E3", nombre: "+2m", segundos: 120, monto: 160, montoBase: 160, descripcion: "Tiempo extra extendido" }
      ],
      promoGlobal: configGlobal.promoGlobal || {
        activa: false,
        id: "PROMO",
        nombre: "PROMO GLOBAL",
        segundos: 240,
        monto: 300,
        montoBase: 300,
        descripcion: "Promo especial"
      }
    };
  }

  if (!configGlobal.basic) {
    configGlobal.basic = {
      activo: true,
      nombre: "Inflado de neumaticos",
      segundos: 240,
      preinicioHabilitado: true,
      preinicioSegundos: 15,
      monto: 10,
      montoBase: 10,
      descripcion: "Inflador de autos por 4 minutos"
    };
  }
  if (!Number.isFinite(Number(configGlobal.basic.preinicioSegundos))) {
    configGlobal.basic.preinicioSegundos = 15;
  }
  if (typeof configGlobal.basic.preinicioHabilitado !== "boolean") {
    configGlobal.basic.preinicioHabilitado = true;
  }

  if (!configGlobal.gachapon) {
    configGlobal.gachapon = {
      activo: true,
      nombre: "Gachapon",
      titulo: "GACHAPON",
      mensaje: "Tu sorpresa te espera",
      instruccion: "Toca una opcion",
      pulso_motor_ms: 10000,
      pausa_premios_ms: 650,
      planes: [
        { id: "G1", creditos: 1, nombre: "1 CREDITO", etiqueta: "Elegir y pagar", monto: 1000, montoBase: 1000, giro_ms: 10000, descripcion: "Un premio" },
        { id: "G2", creditos: 2, nombre: "2 CREDITOS", etiqueta: "Promo 5% OFF", monto: 1800, montoBase: 1800, giro_ms: 20000, descripcion: "Dos premios" },
        { id: "G3", creditos: 3, nombre: "3 CREDITOS", etiqueta: "Mejor valor", monto: 2500, montoBase: 2500, giro_ms: 30000, descripcion: "Tres premios" }
      ]
    };
  }

  if (!configGlobal.arcade) {
    configGlobal.arcade = {
      activo: true,
      nombre: "Galaga QR",
      titulo: "GALAGA QR",
      mensaje: "Inserta creditos con Mercado Pago",
      creditosPorPartida: 1,
      planes: [
        { id: "A1", creditos: 1, nombre: "1 CREDITO", etiqueta: "1 partida", monto: 500, montoBase: 500, descripcion: "Una partida" },
        { id: "A3", creditos: 3, nombre: "3 CREDITOS", etiqueta: "Pack arcade", monto: 1200, montoBase: 1200, descripcion: "Tres partidas" },
        { id: "A5", creditos: 5, nombre: "5 CREDITOS", etiqueta: "Mejor valor", monto: 1800, montoBase: 1800, descripcion: "Cinco partidas" }
      ]
    };
  }

  if (!Array.isArray(configGlobal.gachapon.planes)) configGlobal.gachapon.planes = [];
  for (let i = 0; i < 3; i++) {
    if (!configGlobal.gachapon.planes[i]) {
      configGlobal.gachapon.planes[i] = { id: `G${i + 1}`, creditos: i + 1, nombre: `${i + 1} CREDITO`, etiqueta: "Elegir", monto: 1000 * (i + 1), montoBase: 1000 * (i + 1), giro_ms: 10000 * (i + 1), descripcion: "" };
    }
    const gp = configGlobal.gachapon.planes[i];
    if (!gp.id) gp.id = `G${i + 1}`;
    if (!gp.creditos) gp.creditos = i + 1;
    if (!gp.nombre) gp.nombre = `${gp.creditos} CREDITO${gp.creditos > 1 ? "S" : ""}`;
    if (!gp.etiqueta) gp.etiqueta = "Elegir y pagar";
    if (!gp.monto) gp.monto = 1000 * (i + 1);
    if (!gp.montoBase) gp.montoBase = gp.monto;
    if (!gp.giro_ms) gp.giro_ms = 10000 * (i + 1);
    if (typeof gp.descripcion === "undefined") gp.descripcion = "";
  }

  if (!Array.isArray(configGlobal.arcade.planes)) configGlobal.arcade.planes = [];
  for (let i = 0; i < 3; i++) {
    if (!configGlobal.arcade.planes[i]) {
      const creditos = i === 0 ? 1 : (i === 1 ? 3 : 5);
      configGlobal.arcade.planes[i] = { id: `A${creditos}`, creditos, nombre: `${creditos} CREDITO${creditos > 1 ? "S" : ""}`, etiqueta: "Jugar", monto: 500 * creditos, montoBase: 500 * creditos, descripcion: "" };
    }
    const ap = configGlobal.arcade.planes[i];
    if (!ap.id) ap.id = `A${i + 1}`;
    if (!ap.creditos) ap.creditos = i + 1;
    if (!ap.nombre) ap.nombre = `${ap.creditos} CREDITO${ap.creditos > 1 ? "S" : ""}`;
    if (!ap.etiqueta) ap.etiqueta = "Jugar";
    if (!ap.monto) ap.monto = 500 * Number(ap.creditos || 1);
    if (!ap.montoBase) ap.montoBase = ap.monto;
    if (typeof ap.descripcion === "undefined") ap.descripcion = "";
  }
  if (!configGlobal.arcade.creditosPorPartida) configGlobal.arcade.creditosPorPartida = 1;
  if (!configGlobal.arcade.nombre) configGlobal.arcade.nombre = "Galaga QR";
  if (!configGlobal.arcade.titulo) configGlobal.arcade.titulo = "GALAGA QR";
  if (!configGlobal.arcade.mensaje) configGlobal.arcade.mensaje = "Inserta creditos con Mercado Pago";

  delete configGlobal.planes;
  delete configGlobal.preciosExtra;
  delete configGlobal.promoGlobal;
}

function snapshotDatos(deviceOverrides = {}) {
  return { devices: { ...devices, ...deviceOverrides }, pagosCreados, usageEvents, configGlobal, clientAccounts };
}

function guardarDatos() {
  try {
    writeJsonAtomic(DATA_FILE, snapshotDatos());
  } catch (err) {
    console.error("Error guardando datos:", err.message);
  }
  if (databaseReady && databasePool) {
    if (databaseSaveTimer) return;
    databaseSaveTimer = setTimeout(async () => {
      databaseSaveTimer = null;
      databaseWriteQueue = databaseWriteQueue.catch(() => {}).then(() => {
        // Capture after earlier confirmed writes have published, never before
        // waiting: an old heartbeat must not overwrite a later OAuth commit.
        const payload = JSON.stringify(snapshotDatos());
        return databasePool.query(
          `INSERT INTO evetec_state (id, payload, updated_at) VALUES ('main', $1::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`, [payload]
        );
      });
      try {
        await databaseWriteQueue;
      } catch (err) {
        console.error("Error guardando PostgreSQL:", err.message);
      }
    }, 250);
  }
}

function campoConfiguracion(d) {
  return d.tipo === "gachapon" ? "configuracionGachapon" : d.tipo === "vending" ? "configuracionVending" : "configuracionServicio";
}

async function guardarDatosConfirmado({ snapshot = snapshotDatos, publish = () => {} } = {}) {
  if (databaseSaveTimer) { clearTimeout(databaseSaveTimer); databaseSaveTimer = null; }
  const operation = databaseWriteQueue.catch(() => {}).then(async () => {
    if (!databaseReady || !databasePool) {
      if (DATABASE_URL || process.env.RENDER === "true") throw configError("La base de datos no está disponible. Intentá nuevamente.");
      writeJsonAtomic(DATA_FILE, snapshot());
      publish();
      return;
    }
    const payload = JSON.stringify(snapshot());
    await databasePool.query(
      `INSERT INTO evetec_state (id, payload, updated_at) VALUES ('main', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`, [payload]
    );
    // Publish before this queue turn is released so queued heartbeat snapshots
    // can only observe the confirmed version. A failed query publishes nothing.
    publish();
    try { writeJsonAtomic(DATA_FILE, snapshotDatos()); }
    catch (error) { console.error("No se pudo actualizar el respaldo local:", error.message); }
  });
  databaseWriteQueue = operation;
  await operation;
}

async function guardarConfiguracionEquipo(deviceId, candidate, { expectedRevision, operational = {} } = {}) {
  const id = String(deviceId).trim().toUpperCase();
  const copy = JSON.parse(JSON.stringify(candidate));
  return configStore.enqueue(id, async () => {
    const d = asegurarDevice(id);
    const currentRevision = Number(d.configRevision || 0);
    if (expectedRevision !== undefined && String(expectedRevision) !== String(currentRevision)) {
      throw configError("La configuración cambió desde otra sesión. Volvé a cargarla antes de guardar.", 409);
    }
    const field = campoConfiguracion(d);
    const flags = Object.fromEntries(["activo", "modoMantenimiento"].filter(key => typeof operational[key] === "boolean").map(key => [key, operational[key]]));
    const payload = { tipo: d.tipo, [field]: copy, activo: flags.activo ?? d.activo, modoMantenimiento: flags.modoMantenimiento ?? d.modoMantenimiento };
    if (!configStore.pool) {
      configStore.saveLocal = (value, revision) => writeJsonAtomic(DATA_FILE, {
        devices: { ...devices, [id]: { ...d, ...value, configRevision: revision } },
        pagosCreados, usageEvents, configGlobal, clientAccounts
      });
    }
    let revision;
    try { revision = await configStore.save(id, payload, currentRevision); }
    catch (error) {
      if (error.status === 409) {
        try {
          const result = await configStore.pool.query("SELECT revision, payload FROM evetec_device_config WHERE device_id = $1", [id]);
          if (result.rows[0]) Object.assign(asegurarDevice(id), result.rows[0].payload, { configRevision: Number(result.rows[0].revision) });
        } catch (_) {}
        throw error;
      }
      console.error("Error persistiendo configuración del equipo:", error.message);
      throw configError("No se pudo confirmar el guardado en la base de datos. Intentá nuevamente.");
    }
    // Publicar al dispositivo solo después de confirmar la escritura.
    const target = asegurarDevice(id);
    Object.assign(target, payload, { configRevision: revision });
    guardarDatos();
    return revision;
  });
}

async function guardarCuentaClienteDb(account, originalUsername = "") {
  if (!databaseReady || !databasePool || !account?.username) return;
  const original = normalizarUsuarioCliente(originalUsername);
  if (original && original !== account.username) {
    await databasePool.query("DELETE FROM evetec_client_accounts WHERE username = $1", [original]);
  }
  await databasePool.query(
    `INSERT INTO evetec_client_accounts (username, payload, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (username) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
    [account.username, JSON.stringify(account)]
  );
}

function aplicarSnapshot(data) {
  if (!data || typeof data !== "object") return;
  if (data.configGlobal) {
    configGlobal = { ...configGlobal, ...data.configGlobal };
    asegurarEstructuraConfig();
  }
  if (data.devices) devices = limpiarDevicesMigrados(data.devices);
  if (data.pagosCreados) pagosCreados = data.pagosCreados;
  if (data.usageEvents && typeof data.usageEvents === "object") usageEvents = data.usageEvents;
  if (data.clientAccounts && typeof data.clientAccounts === "object") {
    clientAccounts = Object.fromEntries(Object.entries(data.clientAccounts).map(([key, value]) => {
      const username = normalizarUsuarioCliente(value?.username || key);
      return [username, {
        ...value,
        username,
        displayName: String(value?.displayName || username).slice(0, 60),
        deviceIds: Array.isArray(value?.deviceIds) ? [...new Set(value.deviceIds.map(id => String(id || "").trim().toUpperCase()).filter(Boolean))] : [],
        active: value?.active !== false,
        sessionVersion: Math.max(1, Number(value?.sessionVersion || 1))
      }];
    }).filter(([username]) => username));
  }
}

function cargarDatos() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;

    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));

    aplicarSnapshot(data);
    localSnapshotLoaded = Boolean(data.devices && typeof data.devices === "object");

    if (!devices[PROTOTYPE_DEVICE_ID]) {
      devices[PROTOTYPE_DEVICE_ID] = nuevoPrototypeDevice();
    }

    console.log("Datos EVETEC cargados");
  } catch (err) {
    console.error("Error cargando datos:", err.message);
  }
}

asegurarEstructuraConfig();
cargarDatos();
asegurarEstructuraConfig();
if (deduplicarEventosUso()) guardarDatos();
asegurarDevice(PROTOTYPE_DEVICE_ID);
asegurarDevice(PLUSH_DEVICE_ID);
asegurarDevice(VENDING_DEVICE_ID);

function asegurarDevice(deviceId) {
  const id = String(deviceId || "ASPIRADORA_001").trim().toUpperCase() || "ASPIRADORA_001";

  if (!devices[id]) {
    devices[id] = nuevoDevice(detectarTipoDevice(id));
    if (id.includes("PELUCHE")) devices[id].modoCobro = "evetec";
  }

  const d = devices[id];

  if (!d.tipo) d.tipo = detectarTipoDevice(id);
  if (typeof d.activo === "undefined") d.activo = true;
  if (typeof d.online === "undefined") d.online = false;
  if (typeof d.modoMantenimiento === "undefined") d.modoMantenimiento = false;
  if (typeof d.mensajeMantenimiento === "undefined") d.mensajeMantenimiento = "Equipo fuera de servicio por mantenimiento";

  if (typeof d.ownerLinked === "undefined") d.ownerLinked = false;
  if (typeof d.ownerAccessToken === "undefined") d.ownerAccessToken = null;
  if (typeof d.ownerRefreshToken === "undefined") d.ownerRefreshToken = null;
  if (typeof d.ownerUserId === "undefined") d.ownerUserId = null;
  if (typeof d.ownerEmail === "undefined") d.ownerEmail = "";

  if (typeof d.comisionEvetecPorcentaje === "undefined") {
    d.comisionEvetecPorcentaje = COMISION_EVETEC_PORCENTAJE;
  }

  if (!d.modoCobro) d.modoCobro = "owner_commission";
  if (typeof d.registroVentasHabilitado === "undefined") d.registroVentasHabilitado = true;
  if (!Number.isFinite(Number(d.salesResetGeneration))) d.salesResetGeneration = 0;
  if (!Number.isFinite(Number(d.salesResetAtEpoch))) d.salesResetAtEpoch = 0;
  if (!Number.isFinite(Number(d.salesResetLocalFloor))) d.salesResetLocalFloor = 0;
  if (!Array.isArray(d.participantes)) d.participantes = [];
  const participantesSinConfigurar = d.participantes.length === 0;
  d.participantes = PARTICIPANT_NUMBERS.map(number => {
    const index = number - 1;
    const source = d.participantes[index] || {};
    return {
      id: `p${index + 1}`,
      nombre: index === 0 ? "EVETEC" : String(typeof source.nombre === "undefined"
        ? (participantesSinConfigurar && index === 0 ? "EVETEC" : "")
        : source.nombre).slice(0, 40),
      porcentaje: Math.max(0, Math.min(100, Number(
        typeof source.porcentaje === "undefined"
          ? (participantesSinConfigurar && index === 0 ? 100 : 0)
          : source.porcentaje
      ))),
      linked: index === 0 ? true : Boolean(source.linked && source.accessToken),
      accessToken: index === 0 ? null : (source.accessToken || null),
      refreshToken: index === 0 ? null : (source.refreshToken || null),
      userId: index === 0 ? null : (source.userId || null),
      email: index === 0 ? "" : String(source.email || "").slice(0, 100)
    };
  });
  const participantesActivos = d.participantes.filter(p => p.nombre && Number(p.porcentaje) > 0).length;
  d.cantidadParticipantes = Math.max(1, Math.min(MAX_PARTICIPANTS, Number(d.cantidadParticipantes || participantesActivos || 1)));
  // Regla comercial global: la comisión de Mercado Pago siempre se reparte
  // en la misma proporción que la participación de cada integrante.
  d.pagadorComisionMp = "proportional";
  if (!Number.isFinite(Number(configGlobal.gachapon.cantidad_opciones))) {
    configGlobal.gachapon.cantidad_opciones = 3;
  }
  if (!Number.isFinite(Number(d.backupConfirmedCount))) d.backupConfirmedCount = 0;
  if (typeof d.backupConfirmedAt === "undefined") d.backupConfirmedAt = null;
  if (!d.participantLinkRequest || typeof d.participantLinkRequest !== "object") d.participantLinkRequest = null;
  if (!d.configuracionServicio || typeof d.configuracionServicio !== "object") {
    d.configuracionServicio = { ...configGlobal.basic };
  }
  d.configuracionServicio = {
    ...configGlobal.basic,
    ...d.configuracionServicio
  };
  if (d.tipo === "gachapon") {
    const defaults = JSON.parse(JSON.stringify(configGlobal.gachapon));
    if (!d.configuracionGachapon || typeof d.configuracionGachapon !== "object") {
      d.configuracionGachapon = defaults;
      if (id.includes("PELUCHE")) {
        d.configuracionGachapon.nombre = "Máquina de Peluches 1";
        d.configuracionGachapon.titulo = "ATRAPÁ TU PELUCHE";
        d.configuracionGachapon.mensaje = "Elegí tus jugadas y pagá con QR";
        d.configuracionGachapon.instruccion = "Elegí una opción";
        d.configuracionGachapon.modo_activacion = "tiempo";
        d.configuracionGachapon.segundos_por_jugada = 30;
        d.configuracionGachapon.pulso_motor_ms = 500;
        d.configuracionGachapon.pausa_premios_ms = 650;
      }
    }
    d.configuracionGachapon = {
      ...defaults,
      ...d.configuracionGachapon,
      planes: [0, 1, 2].map(index => ({
        ...defaults.planes[index],
        ...(d.configuracionGachapon.planes?.[index] || {}),
        id: `G${index + 1}`,
        creditos: index + 1
      }))
    };
    d.configuracionGachapon.cantidad_opciones = Math.max(1, Math.min(3,
      Number(d.configuracionGachapon.cantidad_opciones || 3)));
    if (!["tiempo", "pulsos"].includes(d.configuracionGachapon.modo_activacion)) {
      d.configuracionGachapon.modo_activacion = "tiempo";
    }
    d.configuracionGachapon.segundos_por_jugada = Math.max(1, Math.min(600,
      Number(d.configuracionGachapon.segundos_por_jugada || 30)));
  }
  if (d.tipo === "vending") {
    if (!d.configuracionVending || typeof d.configuracionVending !== "object") {
      d.configuracionVending = { nombre: "Expendedora EVETEC", version: 1, productos: catalogoVendingInicial() };
    }
    const defaults = catalogoVendingInicial();
    const existing = Array.isArray(d.configuracionVending.productos) ? d.configuracionVending.productos : [];
    d.configuracionVending.nombre = String(d.configuracionVending.nombre || "Expendedora EVETEC").slice(0, 60);
    d.configuracionVending.version = Math.max(1, Number(d.configuracionVending.version || 1));
    d.configuracionVending.productos = defaults.map((fallback, index) => {
      const product = existing[index] || {};
      const codigo = /^[1-9]{2}$/.test(String(product.codigo || "")) ? String(product.codigo) : fallback.codigo;
      return {
        ...fallback,
        ...product,
        slot: index + 1,
        productId: String(product.productId || `PRODUCTO_${codigo}`).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40),
        codigo,
        nombre: String(product.nombre || fallback.nombre).slice(0, 40),
        monto: Math.max(1, Number(product.monto || fallback.monto)),
        imagenUrl: String(product.imagenUrl || "").slice(0, 500),
        color: /^#[0-9A-F]{6}$/i.test(String(product.color || "")) ? String(product.color).toUpperCase() : fallback.color,
        stock: Math.max(0, Math.floor(Number(product.stock ?? fallback.stock))),
        activo: product.activo !== false
      };
    });
  }
  if (!['AR', 'BR'].includes(d.paisOperacion)) d.paisOperacion = 'AR';
  if (!d.stats) d.stats = statsIniciales();
  if (!Array.isArray(d.stats.ultimosPagos)) d.stats.ultimosPagos = [];
  if (d.tipo === "arcade" && typeof d.arcadeCredits === "undefined") d.arcadeCredits = 0;

  return d;
}

async function iniciarPersistencia() {
  if (!DATABASE_URL) {
    console.warn("Persistencia: archivo local solamente. Configure DATABASE_URL para conservar datos entre despliegues.");
    return;
  }
  try {
    databasePool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 15000, max: 5 });
    databasePool.on("error", error => console.error("Conexión PostgreSQL interrumpida:", error.message));
    await databasePool.query(`CREATE TABLE IF NOT EXISTS evetec_state (
      id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await databasePool.query(`CREATE TABLE IF NOT EXISTS evetec_client_accounts (
      username TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await databasePool.query(`CREATE TABLE IF NOT EXISTS evetec_vending_images (
      device_id TEXT NOT NULL,
      slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 36),
      mime_type TEXT NOT NULL,
      image_data BYTEA NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (device_id, slot)
    )`);
    const result = await databasePool.query("SELECT payload FROM evetec_state WHERE id = 'main'");
    if (result.rows[0]?.payload) {
      aplicarSnapshot(result.rows[0].payload);
      asegurarEstructuraConfig();
      asegurarDevice(PROTOTYPE_DEVICE_ID);
      asegurarDevice(PLUSH_DEVICE_ID);
      asegurarDevice(VENDING_DEVICE_ID);
      deduplicarEventosUso();
      console.log("Datos EVETEC restaurados desde PostgreSQL");
    }
    const clientResult = await databasePool.query("SELECT username, payload FROM evetec_client_accounts ORDER BY username");
    if (clientResult.rows.length) {
      aplicarSnapshot({ clientAccounts: Object.fromEntries(clientResult.rows.map(row => [row.username, row.payload])) });
      console.log(`Cuentas de clientes restauradas: ${clientResult.rows.length}`);
    } else if (Object.keys(clientAccounts).length) {
      for (const account of Object.values(clientAccounts)) {
        await databasePool.query(
          `INSERT INTO evetec_client_accounts (username, payload, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (username) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
          [account.username, JSON.stringify(account)]
        );
      }
    }
    const persistentConfig = new DeviceConfigStore({ pool: databasePool, persistentRequired: true });
    await persistentConfig.initialize();
    for (const row of await persistentConfig.load()) {
      const id = String(row.device_id).toUpperCase();
      const payload = row.payload || {};
      if (!devices[id] && ["basic", "gachapon", "premium", "arcade", "vending"].includes(payload.tipo)) devices[id] = nuevoDevice(payload.tipo);
      const d = asegurarDevice(id);
      const field = campoConfiguracion(d);
      // Stock and image revisions also change outside the general settings form.
      if (payload[field] && typeof payload[field] === "object" && (d.tipo !== "vending" ||
          Number(payload[field].version || 0) > Number(d[field]?.version || 0))) d[field] = payload[field];
      for (const key of ["activo", "modoMantenimiento"]) if (typeof payload[key] === "boolean") d[key] = payload[key];
      d.configRevision = Number(row.revision);
    }
    configStore = persistentConfig;
    databaseReady = true;
    guardarDatos();
  } catch (err) {
    databaseReady = false;
    console.error("PostgreSQL no disponible; continúa el respaldo local:", err.message);
  }
}

function configuracionServicioDevice(deviceId) {
  return asegurarDevice(deviceId).configuracionServicio;
}

function configuracionGachaponDevice(deviceId) {
  const d = asegurarDevice(deviceId);
  return d.configuracionGachapon || configGlobal.gachapon;
}

function nombreVisibleDevice(deviceId) {
  const d = asegurarDevice(deviceId);
  if (d.tipo === "vending") return d.configuracionVending?.nombre || "Expendedora EVETEC";
  return d.tipo === "gachapon"
    ? configuracionGachaponDevice(deviceId).nombre
    : d.configuracionServicio?.nombre;
}

function monedaDevice(deviceId) {
  return asegurarDevice(deviceId).paisOperacion === "BR" ? "BRL" : "ARS";
}

function calcularDistribucion(deviceId, monto, comisionMp) {
  const d = asegurarDevice(deviceId);
  const participantes = d.participantes.filter(p => p.nombre && Number(p.porcentaje) > 0);
  const grossCents = Math.max(0, Math.round(Number(monto || 0) * 100));
  const feeCents = Math.max(0, Math.round(Number(comisionMp || 0) * 100));
  if (!participantes.length) return [];

  const result = participantes.map(p => ({
    id: p.id,
    nombre: p.nombre,
    porcentaje: Number(p.porcentaje),
    monto_cents: Math.round(grossCents * Number(p.porcentaje) / 100)
  }));
  const grossDifference = grossCents - result.reduce((sum, p) => sum + p.monto_cents, 0);
  result[result.length - 1].monto_cents += grossDifference;

  let assignedFee = 0;
  result.forEach((p, index) => {
    const participantFee = index === result.length - 1
      ? feeCents - assignedFee
      : Math.round(feeCents * p.porcentaje / 100);
    p.comision_mp_cents = participantFee;
    p.neto_cents = p.monto_cents - participantFee;
    assignedFee += participantFee;
  });
  return result;
}

function eventosUsoDevice(deviceId) {
  const id = String(deviceId || "").trim().toUpperCase();
  return Object.values(usageEvents)
    .filter(e => e && e.device_id === id)
    .sort((a, b) => Number(a.approved_epoch || 0) - Number(b.approved_epoch || 0));
}

function deduplicarEventosUso() {
  let cambios = 0;
  const eventos = Object.entries(usageEvents).filter(([, event]) => event && event.device_id);
  for (const [externalKey, externalEvent] of eventos) {
    const devicePrefix = `${String(externalEvent.device_id).toUpperCase()}_`;
    if (!String(externalKey).toUpperCase().startsWith(devicePrefix)) continue;
    const duplicate = eventos.find(([candidateKey, candidate]) =>
      /^\d+$/.test(String(candidateKey)) &&
      candidate.device_id === externalEvent.device_id &&
      Number(candidate.approved_epoch || 0) === Number(externalEvent.approved_epoch || 0) &&
      Number(candidate.amount_cents || 0) === Number(externalEvent.amount_cents || 0) &&
      Number(candidate.sold_seconds || 0) === Number(externalEvent.sold_seconds || 0)
    );
    if (!duplicate) continue;
    const [paymentKey, paymentEvent] = duplicate;
    usageEvents[externalKey] = {
      ...paymentEvent,
      ...externalEvent,
      event_id: externalKey,
      payment_id: paymentKey,
      started_epoch: Math.max(Number(paymentEvent.started_epoch || 0), Number(externalEvent.started_epoch || 0)),
      finished_epoch: Math.max(Number(paymentEvent.finished_epoch || 0), Number(externalEvent.finished_epoch || 0)),
      actual_seconds: Math.max(Number(paymentEvent.actual_seconds || 0), Number(externalEvent.actual_seconds || 0)),
      completed: paymentEvent.completed !== false || externalEvent.completed !== false,
      mp_fee_cents: Math.max(Number(paymentEvent.mp_fee_cents || 0), Number(externalEvent.mp_fee_cents || 0)),
      net_received_cents: Math.max(Number(paymentEvent.net_received_cents || 0), Number(externalEvent.net_received_cents || 0)),
      participants: externalEvent.participants?.length ? externalEvent.participants : (paymentEvent.participants || [])
    };
    delete usageEvents[paymentKey];
    cambios++;
  }
  if (cambios) console.log(`LEDGER: ${cambios} registro(s) duplicado(s) consolidados`);
  return cambios;
}

function statsDesdeUso(deviceId) {
  const events = eventosUsoDevice(deviceId);
  const baseline = asegurarDevice(deviceId).ledgerBaseline || {};
  const total = events.reduce((acc, e) => {
    acc.totalRecaudado += Number(e.amount_cents || 0) / 100;
    acc.segundosVendidos += Number(e.sold_seconds || 0);
    acc.tiempoMotor += Number(e.actual_seconds || 0);
    acc.comisionesMp += Number(e.mp_fee_cents || 0) / 100;
    acc.netoDespuesMp += (Number(e.amount_cents || 0) - Number(e.mp_fee_cents || 0)) / 100;
    acc.gananciaEvetec += Number(e.evetec_cents || 0) / 100;
    acc.gananciaDuenio += Number(e.owner_cents || 0) / 100;
    for (const participant of (Array.isArray(e.participants) ? e.participants : [])) {
      const id = String(participant.id || "unknown");
      if (!acc.participantTotals[id]) acc.participantTotals[id] = 0;
      acc.participantTotals[id] += Number(participant.neto_cents || 0) / 100;
    }
    if (e.completed === false) acc.interrumpidos += 1;
    return acc;
  }, {
    totalRecaudado: Number(baseline.totalRecaudado || 0),
    pagosAprobados: Number(baseline.pagosAprobados || 0) + events.length,
    segundosVendidos: Number(baseline.segundosVendidos || 0),
    tiempoMotor: Number(baseline.tiempoMotor || 0),
    comisionesMp: 0,
    netoDespuesMp: 0,
    gananciaEvetec: 0,
    gananciaDuenio: 0,
    interrumpidos: 0,
    participantTotals: {},
    ultimosPagos: []
  });
  total.ultimosPagos = events.slice(-30).reverse().map(e => ({
    payment_id: e.payment_id || e.event_id,
    monto: Number(e.amount_cents || 0) / 100,
    segundos: Number(e.sold_seconds || 0),
    actual_seconds: Number(e.actual_seconds || 0),
    fecha: e.approved_epoch ? new Date(Number(e.approved_epoch) * 1000).toISOString() : null,
    completed: e.completed !== false
  }));
  return total;
}
function aplicarDescuento(monto, descuento) {
  return Math.max(1, Math.round(Number(monto) * (1 - Number(descuento) / 100)));
}

function generarQRMatrix(texto) {
  const qr = QRCode.create(texto, { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  const data = qr.modules.data;

  let matrix = "";

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      matrix += data[y * size + x] ? "1" : "0";
    }
  }

  return {
    qr_size: size,
    qr_matrix: matrix
  };
}

function estadoOperativo(deviceId) {
  const d = asegurarDevice(deviceId);

  if (!configGlobal.activo) {
    return {
      ok: false,
      motivo: "sistema_desactivado",
      mensaje: "Sistema desactivado temporalmente"
    };
  }

  if (!d.activo || d.modoMantenimiento) {
    return {
      ok: false,
      motivo: "mantenimiento",
      mensaje: d.mensajeMantenimiento || "Equipo en mantenimiento"
    };
  }

  if (d.tipo === "basic" && !configGlobal.basic.activo) {
    return {
      ok: false,
      motivo: "basic_desactivado",
      mensaje: "Sistema básico desactivado temporalmente"
    };
  }

  if (d.tipo === "gachapon" && !configuracionGachaponDevice(deviceId).activo) {
    return {
      ok: false,
      motivo: "gachapon_desactivado",
      mensaje: "Gachapon desactivado temporalmente"
    };
  }

  if (d.tipo === "arcade" && !configGlobal.arcade.activo) {
    return {
      ok: false,
      motivo: "arcade_desactivado",
      mensaje: "Arcade desactivado temporalmente"
    };
  }

  return {
    ok: true,
    motivo: "ok",
    mensaje: "OK"
  };
}

function obtenerTokenParaCobrar(deviceId) {
  const d = asegurarDevice(deviceId);

  // La expendedora puede operar de inmediato con la cuenta EVETEC mientras
  // todavía no tenga una cuenta de propietario vinculada. Los demás módulos
  // conservan exactamente su política de cobro actual.
  if (d.modoCobro === "evetec" || (d.tipo === "vending" && !cuentaExternaLista(d))) {
    return {
      token: EVETEC_MP_TOKEN,
      refreshToken: null,
      usandoOwner: false,
      cuentaCobro: "evetec"
    };
  }

  const participantOwner = participantePrincipalParaCobro(d);
  if ((d.modoCobro === "owner_direct" || d.modoCobro === "owner_commission") && participantOwner) {
    return {
      token: participantOwner.accessToken,
      refreshToken: participantOwner.refreshToken || null,
      usandoOwner: true,
      cuentaCobro: participantOwner.id,
      participantId: participantOwner.id
    };
  }

  if ((d.modoCobro === "owner_direct" || d.modoCobro === "owner_commission") &&
      d.ownerLinked && d.ownerAccessToken) {
    return {
      token: d.ownerAccessToken,
      refreshToken: d.ownerRefreshToken || null,
      usandoOwner: true,
      cuentaCobro: "owner",
      participantId: null
    };
  }

  return {
    token: null,
    refreshToken: null,
    usandoOwner: false,
    cuentaCobro: "owner_required"
  };
}

const mpRefreshInFlight = new Map();

async function renovarCredencialMercadoPago(deviceId, credential) {
  if (!credential?.refreshToken || !MP_CLIENT_ID || !MP_CLIENT_SECRET) return null;
  const id = String(deviceId || "").trim().toUpperCase();
  const refreshKey = `${id}:${credential.cuentaCobro || "owner"}`;
  if (mpRefreshInFlight.has(refreshKey)) return mpRefreshInFlight.get(refreshKey);

  const refreshPromise = (async () => {
    const d = asegurarDevice(id);
    const target = credential.participantId
      ? d.participantes.find(participant => participant.id === credential.participantId)
      : d;
    const currentRefreshToken = credential.participantId ? target?.refreshToken : d.ownerRefreshToken;
    if (!target || !currentRefreshToken) return null;

    const response = await fetchConTimeout("https://api.mercadopago.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: MP_CLIENT_ID,
        client_secret: MP_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: currentRefreshToken
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      console.error("No se pudo renovar OAuth Mercado Pago:", response.status, data.message || data.error || "respuesta inválida");
      return null;
    }

    if (credential.participantId) {
      target.accessToken = data.access_token;
      target.refreshToken = data.refresh_token || currentRefreshToken;
      target.accessTokenExpiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null;
      target.linked = true;
    } else {
      d.ownerAccessToken = data.access_token;
      d.ownerRefreshToken = data.refresh_token || currentRefreshToken;
      d.ownerAccessTokenExpiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null;
      d.ownerLinked = true;
    }
    guardarDatos();
    return data.access_token;
  })().finally(() => mpRefreshInFlight.delete(refreshKey));

  mpRefreshInFlight.set(refreshKey, refreshPromise);
  return refreshPromise;
}

async function fetchMercadoPagoAutorizado(deviceId, url, options, credential) {
  const currentCredential = credential || obtenerTokenParaCobrar(deviceId);
  const request = token => fetchConTimeout(url, {
    ...options,
    headers: {
      ...(options?.headers || {}),
      Authorization: `Bearer ${token}`
    }
  });

  let response = await request(currentCredential.token);
  if (response.status !== 401 || !currentCredential.refreshToken) return response;

  const renewedToken = await renovarCredencialMercadoPago(deviceId, currentCredential);
  if (!renewedToken) return response;
  response = await request(renewedToken);
  return response;
}

function participantePrincipalParaCobro(device) {
  if (!device || !Array.isArray(device.participantes)) return null;
  return device.participantes.find(participant =>
    participant.id !== "p1" &&
    participant.nombre &&
    Number(participant.porcentaje) > 0 &&
    participant.linked &&
    participant.accessToken
  ) || null;
}

function cuentaExternaLista(device) {
  return Boolean(participantePrincipalParaCobro(device) ||
    (device && device.ownerLinked && device.ownerAccessToken));
}

function calcularComision(deviceId, monto, usandoOwner) {
  const d = asegurarDevice(deviceId);

  if (!usandoOwner) return 0;
  if (d.modoCobro === "owner_direct") return 0;

  const porcentaje = Number(d.comisionEvetecPorcentaje || 0);

  return Math.max(0, Math.round(Number(monto) * porcentaje) / 100);
}

function listaPlanesPremium() {
  const lista = [...configGlobal.premium.planes];

  if (configGlobal.premium.promoGlobal && configGlobal.premium.promoGlobal.activa) {
    lista.push(configGlobal.premium.promoGlobal);
  }

  return lista;
}

function buscarPlanPremium(body) {
  const tipo = String(body.tipo || body.modo || "normal").toLowerCase();
  const planId = String(body.plan_id || body.id || "").toUpperCase();
  const segundos = Number(body.segundos || 0);

  let origen = "normal";
  let candidatos = listaPlanesPremium();

  if (tipo.includes("extra")) {
    origen = "extra";
    candidatos = configGlobal.premium.preciosExtra;
  }

  let plan = candidatos.find(p => String(p.id).toUpperCase() === planId);

  if (!plan && segundos > 0) {
    plan = candidatos.find(p => Number(p.segundos) === segundos);
  }

  if (!plan) {
    plan = candidatos[0];
  }

  return {
    ...plan,
    origen
  };
}

function buscarPlanGachapon(body, deviceId) {
  const cfg = configuracionGachaponDevice(deviceId || body.device_id || body.deviceId);
  const planes = (cfg.planes || []).slice(0, cfg.cantidad_opciones || 3);
  const planIndexRaw = body.plan_index ?? body.planIndex;
  const planIndex = Number(planIndexRaw);
  const planId = String(body.plan_id || body.id || "").toUpperCase();
  const creditos = Number(body.creditos || 0);

  let plan = null;

  if (Number.isFinite(planIndex) && planIndex >= 0 && planIndex < planes.length) {
    plan = planes[planIndex];
  }

  if (!plan && planId) {
    plan = planes.find(p => String(p.id || "").toUpperCase() === planId);
  }

  if (!plan && creditos > 0) {
    plan = planes.find(p => Number(p.creditos) === creditos);
  }

  if (!plan) plan = planes[0];

  return { ...plan };
}

function buscarPlanArcade(body) {
  const planes = configGlobal.arcade.planes || [];
  const planIndexRaw = body.plan_index ?? body.planIndex;
  const planIndex = Number(planIndexRaw);
  const planId = String(body.plan_id || body.id || "").toUpperCase();
  const creditos = Number(body.creditos || 0);

  let plan = null;

  if (Number.isFinite(planIndex) && planIndex >= 0 && planIndex < planes.length) {
    plan = planes[planIndex];
  }

  if (!plan && planId) {
    plan = planes.find(p => String(p.id || "").toUpperCase() === planId);
  }

  if (!plan && creditos > 0) {
    plan = planes.find(p => Number(p.creditos) === creditos);
  }

  if (!plan) plan = planes[0];

  return { ...plan };
}

function normalizarPedidoPago(body) {
  const device_id = String(body.device_id || body.deviceId || "ASPIRADORA_001").toUpperCase();
  const d = asegurarDevice(device_id);

  if (d.tipo === "vending") {
    const productId = String(body.product_id || body.productId || "");
    const producto = d.configuracionVending.productos.find(product =>
      product.productId === productId && product.activo && Number(product.stock) > 0);
    if (!producto) throw new Error("Producto no disponible");
    return {
      device_id,
      modoSistema: "vending",
      plan_id: producto.productId,
      plan_nombre: producto.nombre,
      origen: "vending",
      monto: Number(producto.monto),
      segundos: 1,
      product_id: producto.productId,
      vend_code: producto.codigo
    };
  }

  if (d.tipo === "arcade" || String(body.tipo || body.modo || "").toLowerCase().includes("arcade") || String(body.tipo || body.modo || "").toLowerCase().includes("galaga")) {
    const plan = buscarPlanArcade(body);

    return {
      device_id,
      modoSistema: "arcade",
      plan_id: plan.id || `A${plan.creditos || 1}`,
      plan_nombre: plan.nombre || `${plan.creditos || 1} CREDITO`,
      origen: "arcade",
      monto: Number(plan.monto || plan.precio || body.monto || 500),
      segundos: 1,
      motor_ms: 0,
      creditos: Number(plan.creditos || body.creditos || 1),
      etiqueta: plan.etiqueta || ""
    };
  }

  if (d.tipo === "gachapon" || String(body.tipo || body.modo || "").toLowerCase().includes("gachapon")) {
    const cfg = configuracionGachaponDevice(device_id);
    const plan = buscarPlanGachapon(body, device_id);
    const pulseMs = Math.max(100, Math.min(10000, Number(cfg.pulso_motor_ms || 500)));
    const creditos = Math.max(1, Math.min(3, Number(plan.creditos || body.creditos || 1)));
    const activationMode = cfg.modo_activacion === "pulsos" ? "pulsos" : "tiempo";
    const secondsPerPlay = Math.max(1, Math.min(600, Number(cfg.segundos_por_jugada || 30)));

    return {
      device_id,
      modoSistema: "gachapon",
      plan_id: plan.id || `G${plan.creditos || 1}`,
      plan_nombre: plan.nombre || `${plan.creditos || 1} CREDITO`,
      origen: "gachapon",
      monto: Number(plan.monto || plan.precio || body.monto || 1000),
      segundos: activationMode === "tiempo"
        ? creditos * secondsPerPlay
        : Math.max(1, Math.ceil((creditos * pulseMs + Math.max(0, creditos - 1) * Number(cfg.pausa_premios_ms || 650)) / 1000)),
      motor_ms: pulseMs,
      creditos,
      modo_activacion: activationMode,
      segundos_por_jugada: secondsPerPlay,
      etiqueta: plan.etiqueta || ""
    };
  }

  if (d.tipo === "basic") {
    const cfg = configuracionServicioDevice(device_id);
    return {
      device_id,
      modoSistema: "basic",
      plan_id: "BASIC",
      plan_nombre: cfg.nombre || "Uso básico",
      origen: "basic",
      monto: Number(cfg.monto),
      segundos: Number(cfg.segundos)
    };
  }

  const plan = buscarPlanPremium(body);

  return {
    device_id,
    modoSistema: "premium",
    plan_id: plan.id,
    plan_nombre: plan.nombre,
    origen: plan.origen,
    monto: Number(plan.monto),
    segundos: Number(plan.segundos)
  };
}

// =====================================================
// API ESP32 CONFIG
// =====================================================

app.get("/config/:deviceId", (req, res) => {
  res.set("Cache-Control", "no-store");
  const deviceId = String(req.params.deviceId || "ASPIRADORA_001").toUpperCase();
  const d = asegurarDevice(deviceId);

  d.online = true;
  d.ultimaConexion = new Date().toISOString();

  guardarDatos();

  const operativo = estadoOperativo(deviceId);

  if (d.tipo === "gachapon") {
    const g = configuracionGachaponDevice(deviceId);
    const cantidadOpciones = Math.max(1, Math.min(3, Number(g.cantidad_opciones || 3)));
    return res.json({
      ok: true,
      tipo: "gachapon",
      activo: operativo.ok,
      motivo: operativo.motivo,
      mantenimiento: Boolean(d.modoMantenimiento),
      mensaje: operativo.ok ? (g.mensaje ?? configGlobal.mensajeGlobal) : operativo.mensaje,
      nombre: g.nombre || "Gachapon",
      titulo: g.titulo || "GACHAPON",
      instruccion: g.instruccion || "Toca una opcion",
      cantidad_opciones: cantidadOpciones,
      modo_activacion: g.modo_activacion === "pulsos" ? "pulsos" : "tiempo",
      segundos_por_jugada: Math.max(1, Math.min(600, Number(g.segundos_por_jugada || 30))),
      pulso_motor_ms: Number(g.pulso_motor_ms || 500),
      pausa_premios_ms: Number(g.pausa_premios_ms || 650),
      giro1_ms: Number(g.planes?.[0]?.giro_ms || 10000),
      giro2_ms: Number(g.planes?.[1]?.giro_ms || 20000),
      giro3_ms: Number(g.planes?.[2]?.giro_ms || 30000),
      motor_plan1_ms: Number(g.planes?.[0]?.giro_ms || 10000),
      motor_plan2_ms: Number(g.planes?.[1]?.giro_ms || 20000),
      motor_plan3_ms: Number(g.planes?.[2]?.giro_ms || 30000),
      precio1: Number(g.planes?.[0]?.monto || 1000),
      precio2: Number(g.planes?.[1]?.monto || 1800),
      precio3: Number(g.planes?.[2]?.monto || 2500),
      planes: (g.planes || []).slice(0, cantidadOpciones).map(p => ({
        id: p.id,
        creditos: Number(p.creditos || 1),
        nombre: p.nombre,
        etiqueta: p.etiqueta,
        monto: Number(p.monto || 0),
        precio: Number(p.monto || 0),
        giro_ms: Number(g.pulso_motor_ms || 500),
        tiempo_giro_ms: Number(g.pulso_motor_ms || 500),
        motor_ms: Number(g.pulso_motor_ms || 500),
        descripcion: p.descripcion || ""
      })),
      ownerLinked: cuentaExternaLista(d),
      evetecAccountReady: Boolean(EVETEC_MP_TOKEN),
      modoCobro: d.modoCobro,
      registro_ventas_habilitado: d.registroVentasHabilitado !== false,
      sales_reset_generation: Number(d.salesResetGeneration || 0),
      participant_link_pending: d.participantLinkRequest ? {
        participant_id: d.participantLinkRequest.participantId,
        alias: d.participantLinkRequest.alias,
        request_id: d.participantLinkRequest.requestedAt || ""
      } : null,
      comisionEvetecPorcentaje: d.comisionEvetecPorcentaje,
      serverTime: new Date().toISOString()
    });
  }

  if (d.tipo === "basic") {
    const cfg = configuracionServicioDevice(deviceId);
    return res.json({
      ok: true,
      tipo: "basic",
      activo: operativo.ok,
      motivo: operativo.motivo,
      mensaje: operativo.ok ? (cfg.mensaje ?? configGlobal.mensajeGlobal) : operativo.mensaje,
      precio: Number(cfg.monto),
      monto: Number(cfg.monto),
      segundos: Number(cfg.segundos),
      preinicio_habilitado: cfg.preinicioHabilitado !== false,
      preinicio_segundos: Number(cfg.preinicioSegundos ?? 15),
      nombre: cfg.nombre,
      descripcion: cfg.descripcion,
      ownerLinked: cuentaExternaLista(d),
      evetecAccountReady: Boolean(EVETEC_MP_TOKEN),
      modoCobro: d.modoCobro,
      registro_ventas_habilitado: d.registroVentasHabilitado !== false,
      sales_reset_generation: Number(d.salesResetGeneration || 0),
      participantes: d.participantes.map(p => ({
        id: p.id,
        nombre: p.nombre,
        porcentaje: p.porcentaje,
        linked: p.id === "p1" ? Boolean(EVETEC_MP_TOKEN) : Boolean(p.linked && p.accessToken),
        userId: p.userId || null
      })),
      pagador_comision_mp: d.pagadorComisionMp,
      cantidad_participantes: d.cantidadParticipantes,
      participant_link_pending: d.participantLinkRequest ? {
        participant_id: d.participantLinkRequest.participantId,
        alias: d.participantLinkRequest.alias,
        request_id: d.participantLinkRequest.requestedAt || ""
      } : null,
      mantenimiento: d.modoMantenimiento,
      serverTime: new Date().toISOString()
    });
  }

  if (d.tipo === "arcade") {
    const a = configGlobal.arcade;
    return res.json({
      ok: true,
      tipo: "arcade",
      activo: operativo.ok,
      motivo: operativo.motivo,
      mantenimiento: Boolean(d.modoMantenimiento),
      mensaje: operativo.ok ? (a.mensaje || "Inserta creditos con Mercado Pago") : operativo.mensaje,
      nombre: a.nombre || "Galaga QR",
      titulo: a.titulo || "GALAGA QR",
      instruccion: "Toca un pack y paga con QR",
      creditosPorPartida: Number(a.creditosPorPartida || 1),
      creditosDisponibles: Number(d.arcadeCredits || 0),
      planes: (a.planes || []).slice(0, 3).map(p => ({
        id: p.id,
        creditos: Number(p.creditos || 1),
        nombre: p.nombre,
        etiqueta: p.etiqueta,
        monto: Number(p.monto || 0),
        precio: Number(p.monto || 0),
        descripcion: p.descripcion || ""
      })),
      ownerLinked: cuentaExternaLista(d),
      modoCobro: d.modoCobro,
      comisionEvetecPorcentaje: d.comisionEvetecPorcentaje,
      serverTime: new Date().toISOString()
    });
  }

  res.json({
    ok: true,
    tipo: "premium",
    activo: operativo.ok,
    motivo: operativo.motivo,
    mensaje: operativo.ok ? configGlobal.mensajeGlobal : operativo.mensaje,
    mensajeGlobal: {
      activo: configGlobal.mensajeGlobalActivo,
      texto: configGlobal.mensajeGlobal
    },
    planes: configGlobal.premium.planes,
    preciosExtra: configGlobal.premium.preciosExtra,
    promoGlobal: configGlobal.premium.promoGlobal.activa ? configGlobal.premium.promoGlobal : null,
    promoGlobalEspecial: configGlobal.premium.promoGlobal.activa ? configGlobal.premium.promoGlobal : null,
    ownerLinked: cuentaExternaLista(d),
    modoCobro: d.modoCobro,
    comisionEvetecPorcentaje: d.comisionEvetecPorcentaje,
    mantenimiento: Boolean(d.modoMantenimiento),
    serverTime: new Date().toISOString()
  });
});

app.post("/heartbeat", (req, res) => {
  const deviceId = String(req.body.device_id || req.body.deviceId || "ASPIRADORA_001").toUpperCase();
  const d = asegurarDevice(deviceId);

  d.online = true;
  d.ultimaConexion = new Date().toISOString();
  d.telemetria = {
    firmware: String(req.body.firmware || d.telemetria?.firmware || ""),
    ssid: String(req.body.ssid || d.telemetria?.ssid || "").slice(0, 64),
    rssi: Number(req.body.rssi ?? d.telemetria?.rssi ?? 0),
    ip: String(req.body.ip || d.telemetria?.ip || "").slice(0, 48),
    uptimeSeconds: Number(req.body.uptime_seconds ?? d.telemetria?.uptimeSeconds ?? 0),
    freeHeap: Number(req.body.free_heap ?? d.telemetria?.freeHeap ?? 0),
    localSales: Number(req.body.local_sales ?? d.telemetria?.localSales ?? 0),
    receivedAt: new Date().toISOString()
  };
  if (Number(d.salesResetGeneration || 0) && d.telemetria.localSales < Number(d.salesResetLocalFloor || 0)) {
    d.salesResetLocalFloor = Math.max(0, d.telemetria.localSales);
  }

  guardarDatos();

  const operativo = estadoOperativo(deviceId);

  res.json({
    ok: true,
    activo: operativo.ok,
    motivo: operativo.motivo,
    mensaje: operativo.mensaje,
    tipo: d.tipo
  });
});

// =====================================================
// LOG DE PAGOS DESDE ESP32
// =====================================================

app.post("/device/payment-log", requireDevice, (req, res) => {
  try {
    const device_id = String(req.body.device_id || req.body.deviceId || "ASPIRADORA_001").toUpperCase();
    const monto = Number(req.body.monto || 0);
    const segundos = Number(req.body.segundos || 0);
    const creditos = Number(req.body.creditos || 0);
    const motorMs = Number(req.body.motor_ms || req.body.motorMs || 0);
    const fecha = req.body.fecha || new Date().toISOString();

    const d = asegurarDevice(device_id);

    d.stats.totalRecaudado += monto;
    d.stats.pagosAprobados += 1;
    d.stats.segundosVendidos += segundos;
    d.stats.tiempoMotor += segundos;
    d.stats.creditosVendidos = Number(d.stats.creditosVendidos || 0) + creditos;
    d.stats.motorMsVendidos = Number(d.stats.motorMsVendidos || 0) + motorMs;

    d.stats.ultimosPagos.unshift({
      monto,
      segundos,
      creditos,
      motor_ms: motorMs,
      fecha,
      tipo: d.tipo
    });

    d.stats.ultimosPagos = d.stats.ultimosPagos.slice(0, 30);

    guardarDatos();

    console.log("PAGO LOG:", device_id, "$" + monto, segundos + "s");

    res.json({
      ok: true,
      stats: d.stats
    });

  } catch (err) {
    console.error("Error payment-log:", err.message);
    res.json({
      ok: false,
      error: err.message
    });
  }
});
// =====================================================
// MERCADO PAGO - CREAR PAGO
// =====================================================

async function crearPagoMercadoPago(pedido) {
  const d = asegurarDevice(pedido.device_id);
  const operativo = estadoOperativo(pedido.device_id);

  if (!operativo.ok) {
    throw new Error(operativo.mensaje);
  }

  const credential = obtenerTokenParaCobrar(pedido.device_id);
  const { token, usandoOwner } = credential;

  if (!token) {
    throw new Error("Falta token Mercado Pago");
  }

  if (!pedido.monto || pedido.monto <= 0) {
    throw new Error("Monto inválido");
  }

  if (pedido.modoSistema !== "gachapon" && (!pedido.segundos || pedido.segundos <= 0)) {
    throw new Error("Tiempo inválido");
  }

  const external_reference = `${pedido.device_id}_${pedido.modoSistema}_${Date.now()}`;
  const comision = calcularComision(pedido.device_id, pedido.monto, usandoOwner);
  const netoDuenioEstimado = Math.max(0, Number(pedido.monto) - comision);
  const moneda = monedaDevice(pedido.device_id);

  const body = {
    items: [
      {
        title: `${pedido.plan_nombre} - ${pedido.device_id}`,
        quantity: 1,
        currency_id: moneda,
        unit_price: Number(pedido.monto)
      }
    ],
    external_reference,
    metadata: {
      device_id: pedido.device_id,
      tipo: pedido.modoSistema,
      plan_id: pedido.plan_id,
      plan_nombre: pedido.plan_nombre,
      origen: pedido.origen,
      segundos: pedido.segundos,
      motor_ms: pedido.motor_ms || 0,
      creditos: pedido.creditos || 0,
      modo_activacion: pedido.modo_activacion || "",
      segundos_por_jugada: pedido.segundos_por_jugada || 0,
      product_id: pedido.product_id || "",
      vend_code: pedido.vend_code || "",
      monto_total: pedido.monto,
      comision_evetec: comision,
      neto_duenio_estimado: netoDuenioEstimado,
      modo_cobro: d.modoCobro,
      owner_linked: Boolean(d.ownerLinked)
    },
    expires: true,
    expiration_date_from: new Date().toISOString(),
    expiration_date_to: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  };

  if (comision > 0) {
    body.marketplace_fee = comision;
  }

  const r = await fetchMercadoPagoAutorizado(pedido.device_id, "https://api.mercadopago.com/checkout/preferences", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  }, credential);

  const data = await r.json();

  if (!r.ok) {
    console.error("Mercado Pago error:", data);
    throw new Error(data.message || "Error creando pago Mercado Pago");
  }

  const link = data.init_point || data.sandbox_init_point;

  if (!link) {
    throw new Error("Mercado Pago no devolvió link de pago");
  }

  pagosCreados[external_reference] = {
    preference_id: data.id,
    external_reference,
    device_id: pedido.device_id,
    tipo: pedido.modoSistema,
    origen: pedido.origen,
    plan_id: pedido.plan_id,
    plan_nombre: pedido.plan_nombre,
    monto: pedido.monto,
    segundos: pedido.segundos,
    motor_ms: pedido.motor_ms || 0,
    creditos: pedido.creditos || 0,
    modo_activacion: pedido.modo_activacion || "",
    segundos_por_jugada: pedido.segundos_por_jugada || 0,
    product_id: pedido.product_id || "",
    vend_code: pedido.vend_code || "",
    comisionEvetec: comision,
    netoDuenioEstimado,
    modoCobro: d.modoCobro,
    moneda,
    usandoOwner,
    estado: "pending",
    link,
    creado: new Date().toISOString()
  };

  if (data.id) {
    pagosCreados[data.id] = pagosCreados[external_reference];
  }

  guardarDatos();

  return {
    id: external_reference,
    preference_id: data.id,
    external_reference,
    link,
    monto: pedido.monto,
    segundos: pedido.segundos,
    motor_ms: pedido.motor_ms || 0,
    creditos: pedido.creditos || 0,
    modo_activacion: pedido.modo_activacion || "",
    segundos_por_jugada: pedido.segundos_por_jugada || 0
  };
}

app.post("/crear-pago", async (req, res) => {
  try {
    const pedido = normalizarPedidoPago(req.body);
    const pago = await crearPagoMercadoPago(pedido);

    // Respuesta liviana: el ESP32 genera el QR local desde el link.
    res.json({
      ok: true,
      payment_id: pago.id,
      id: pago.id,
      preference_id: pago.preference_id,
      external_reference: pago.external_reference,
      link: pago.link,
      monto: pago.monto,
      segundos: pago.segundos,
      motor_ms: pago.motor_ms || 0,
      creditos: pago.creditos || 0,
      modo_activacion: pago.modo_activacion || "",
      segundos_por_jugada: pago.segundos_por_jugada || 0,
      tipo: pedido.modoSistema
    });

  } catch (err) {
    console.error("Error /crear-pago:", err.message);

    res.json({
      ok: false,
      error: err.message
    });
  }
});

// Alias por compatibilidad para equipos básicos
app.post("/basic/crear-pago", async (req, res) => {
  req.body.device_id = req.body.device_id || req.body.deviceId || "ASPIRADORA_BASIC_001";

  try {
    const pedido = normalizarPedidoPago(req.body);
    const pago = await crearPagoMercadoPago(pedido);

    res.json({
      ok: true,
      payment_id: pago.id,
      id: pago.id,
      preference_id: pago.preference_id,
      external_reference: pago.external_reference,
      link: pago.link,
      monto: pago.monto,
      segundos: pago.segundos,
      motor_ms: pago.motor_ms || 0,
      creditos: pago.creditos || 0,
      tipo: pedido.modoSistema
    });

  } catch (err) {
    console.error("Error /basic/crear-pago:", err.message);

    res.json({
      ok: false,
      error: err.message
    });
  }
});

app.get("/qr-data", async (req, res) => {
  try {
    const text = String(req.query.text || "");
    if (!text) {
      return res.json({ ok: false, error: "Falta texto para QR" });
    }

    const dataUrl = await QRCode.toDataURL(text, {
      errorCorrectionLevel: "M",
      margin: 1,
      scale: 8
    });

    res.json({ ok: true, dataUrl });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post("/arcade/claim-payment", async (req, res) => {
  try {
    const id = req.body.id || req.body.payment_id || req.body.paymentId;
    if (!id) {
      return res.json({ ok: false, estado: "pending", error: "sin_id", creditos: 0 });
    }

    const estado = await buscarEstadoMercadoPago(id);
    const pagoLocal = pagosCreados[id] || pagosCreados[estado.payment_id];

    if (estado.estado !== "approved") {
      return res.json({
        ok: false,
        estado: estado.estado,
        status: estado.status,
        detalle: estado.detalle,
        creditos: 0
      });
    }

    if (!pagoLocal) {
      return res.json({ ok: false, estado: "approved", error: "pago_no_encontrado", creditos: 0 });
    }

    if (pagoLocal.arcadeClaimed) {
      return res.json({ ok: true, estado: "approved", alreadyClaimed: true, creditos: 0 });
    }

    pagoLocal.arcadeClaimed = true;
    pagoLocal.estado = "approved";
    pagoLocal.actualizado = new Date().toISOString();

    const creditos = Number(pagoLocal.creditos || estado.creditos || 0);
    const monto = Number(pagoLocal.monto || estado.monto || 0);
    const device_id = pagoLocal.device_id || "GALAGA_001";
    const d = asegurarDevice(device_id);

    d.arcadeCredits = Number(d.arcadeCredits || 0) + creditos;
    d.stats.totalRecaudado += monto;
    d.stats.pagosAprobados += 1;
    d.stats.segundosVendidos += Number(pagoLocal.segundos || 0);
    d.stats.creditosVendidos = Number(d.stats.creditosVendidos || 0) + creditos;
    d.stats.ultimosPagos.unshift({
      monto,
      segundos: Number(pagoLocal.segundos || 0),
      creditos,
      motor_ms: 0,
      fecha: new Date().toISOString(),
      tipo: "arcade"
    });
    d.stats.ultimosPagos = d.stats.ultimosPagos.slice(0, 30);

    guardarDatos();

    res.json({
      ok: true,
      estado: "approved",
      creditos,
      creditosDisponibles: Number(d.arcadeCredits || 0),
      monto,
      device_id
    });
  } catch (err) {
    console.error("Error /arcade/claim-payment:", err.message);
    res.json({ ok: false, estado: "pending", error: err.message, creditos: 0 });
  }
});

app.get("/arcade/state/:deviceId", (req, res) => {
  const device_id = String(req.params.deviceId || "GALAGA_001").toUpperCase();
  const d = asegurarDevice(device_id);
  const operativo = estadoOperativo(device_id);

  res.json({
    ok: true,
    activo: operativo.ok,
    motivo: operativo.motivo,
    mensaje: operativo.mensaje,
    device_id,
    creditos: Number(d.arcadeCredits || 0),
    creditosPorPartida: Number(configGlobal.arcade.creditosPorPartida || 1)
  });
});

app.post("/arcade/consume-credit", (req, res) => {
  const device_id = String(req.body.device_id || req.body.deviceId || "GALAGA_001").toUpperCase();
  const d = asegurarDevice(device_id);
  const operativo = estadoOperativo(device_id);
  const costo = Math.max(1, Number(configGlobal.arcade.creditosPorPartida || 1));

  if (!operativo.ok) {
    return res.json({ ok: false, creditos: Number(d.arcadeCredits || 0), error: operativo.mensaje });
  }

  if (Number(d.arcadeCredits || 0) < costo) {
    return res.json({ ok: false, creditos: Number(d.arcadeCredits || 0), error: "creditos_insuficientes" });
  }

  d.arcadeCredits = Number(d.arcadeCredits || 0) - costo;
  guardarDatos();

  res.json({ ok: true, creditos: Number(d.arcadeCredits || 0), costo });
});

// =====================================================
// MERCADO PAGO - ESTADO DEL PAGO
// =====================================================

async function buscarEstadoMercadoPago(id) {
  const pagoLocal = pagosCreados[id];
  const deviceId = pagoLocal?.device_id;

  const credential = deviceId
    ? obtenerTokenParaCobrar(deviceId)
    : { token: EVETEC_MP_TOKEN, refreshToken: null };
  const { token } = credential;

  if (!token) {
    return {
      estado: "pending",
      status: "pending",
      detalle: "sin_token",
      segundos: pagoLocal?.segundos || 0,
      monto: pagoLocal?.monto || 0,
      tipo: pagoLocal?.tipo || "unknown"
    };
  }

  const externalRef = pagoLocal?.external_reference || id;

  try {
    const url =
      "https://api.mercadopago.com/v1/payments/search" +
      `?external_reference=${encodeURIComponent(externalRef)}` +
      `&sort=date_created&criteria=desc`;

    const r = deviceId
      ? await fetchMercadoPagoAutorizado(deviceId, url, {}, credential)
      : await fetchConTimeout(url, { headers: { Authorization: `Bearer ${token}` } });

    const data = await r.json();

    if (r.ok && Array.isArray(data.results) && data.results.length > 0) {
      const pago = data.results[0];

      const estado = pago.status || "pending";
      const detalle = pago.status_detail || "";
      const referenciaValida = String(pago.external_reference || "") === String(externalRef);
      const montoEsperado = Number(pagoLocal?.monto || 0);
      const montoValido = montoEsperado > 0 &&
        Math.abs(Number(pago.transaction_amount || 0) - montoEsperado) < 0.001;
      const monedaValida = String(pago.currency_id || "") === String(pagoLocal?.moneda || (deviceId ? monedaDevice(deviceId) : "ARS"));
      const verificado = referenciaValida && montoValido && monedaValida;
      const estadoSeguro = estado === "approved" && !verificado ? "invalid" : estado;
      const feeDetails = Array.isArray(pago.fee_details) ? pago.fee_details.map(fee => ({
        type: String(fee.type || "unknown"),
        amount: Number(fee.amount || 0),
        fee_payer: String(fee.fee_payer || "collector")
      })) : [];
      const marketplaceFeeActual = feeDetails
        .filter(fee => fee.type === "marketplace_fee" || fee.type === "application_fee")
        .reduce((sum, fee) => sum + fee.amount, 0);
      let mpFeeActual = feeDetails
        .filter(fee => fee.type !== "marketplace_fee" && fee.type !== "application_fee" && fee.fee_payer !== "payer")
        .reduce((sum, fee) => sum + fee.amount, 0);
      const netReceivedAmount = Number(pago.transaction_details?.net_received_amount || 0);
      if (mpFeeActual <= 0 && netReceivedAmount > 0) {
        mpFeeActual = Math.max(0, Number(pago.transaction_amount || 0) - netReceivedAmount - marketplaceFeeActual);
      }

      if (pagoLocal) {
        pagoLocal.estado = estadoSeguro;
        pagoLocal.payment_id = pago.id;
        pagoLocal.detalle = detalle;
        pagoLocal.verificado = verificado;
        pagoLocal.comisionMpReal = mpFeeActual;
        pagoLocal.comisionMarketplaceReal = marketplaceFeeActual;
        pagoLocal.netoRecibidoMp = netReceivedAmount;
        pagoLocal.feeDetails = feeDetails;
        pagoLocal.actualizado = new Date().toISOString();
        guardarDatos();
      }

      return {
        estado: estadoSeguro,
        status: estadoSeguro,
        detalle,
        payment_id: pago.id,
        verificado,
        external_reference: pago.external_reference || "",
        moneda: pago.currency_id || "",
        monto_verificado: Number(pago.transaction_amount || 0),
        comision_mp_real: mpFeeActual,
        comision_marketplace_real: marketplaceFeeActual,
        neto_recibido_mp: netReceivedAmount,
        fee_details: feeDetails,
        segundos: pagoLocal?.segundos || pago.metadata?.segundos || 0,
        motor_ms: pagoLocal?.motor_ms || pago.metadata?.motor_ms || 0,
        creditos: pagoLocal?.creditos || pago.metadata?.creditos || 0,
        monto: pagoLocal?.monto || pago.metadata?.monto_total || 0,
        tipo: pagoLocal?.tipo || pago.metadata?.tipo || "unknown"
      };
    }
  } catch (err) {
    console.error("Error consultando pago:", err.message);
  }

  return {
    estado: pagoLocal?.estado || "pending",
    status: pagoLocal?.estado || "pending",
    detalle: pagoLocal ? "esperando_pago" : "no_encontrado",
    segundos: pagoLocal?.segundos || 0,
    motor_ms: pagoLocal?.motor_ms || 0,
    creditos: pagoLocal?.creditos || 0,
    monto: pagoLocal?.monto || 0,
    tipo: pagoLocal?.tipo || "unknown"
  };
}

app.get("/estado/:paymentId", async (req, res) => {
  try {
    const estado = await buscarEstadoMercadoPago(req.params.paymentId);
    res.json(estado);
  } catch (err) {
    console.error("Error /estado:", err.message);

    res.json({
      estado: "pending",
      status: "pending",
      detalle: "error_server",
      segundos: 0,
      monto: 0
    });
  }
});

// Alias para INO básico si consulta por query
app.get("/estado-pago", async (req, res) => {
  try {
    const id = req.query.id || req.query.payment_id || req.query.paymentId;

    if (!id) {
      return res.json({
        estado: "pending",
        status: "pending",
        detalle: "sin_id",
        segundos: 0,
        monto: 0
      });
    }

    const estado = await buscarEstadoMercadoPago(id);
    res.json(estado);

  } catch (err) {
    console.error("Error /estado-pago:", err.message);

    res.json({
      estado: "pending",
      status: "pending",
      detalle: "error_server",
      segundos: 0,
      monto: 0
    });
  }
});

function registrarPagoVerificado(pagoLocal, paymentId) {
  if (!pagoLocal || pagoLocal.estadisticasRegistradas) return;

  const d = asegurarDevice(pagoLocal.device_id);
  const monto = Number(pagoLocal.monto || 0);
  const segundos = Number(pagoLocal.segundos || 0);
  const creditos = Number(pagoLocal.creditos || 0);
  const motorMs = Number(pagoLocal.motor_ms || 0);

  d.stats.totalRecaudado += monto;
  d.stats.pagosAprobados += 1;
  d.stats.segundosVendidos += segundos;
  d.stats.tiempoMotor += segundos;
  d.stats.comisionesMp = Number(d.stats.comisionesMp || 0) + Number(pagoLocal.comisionMpReal || 0);
  d.stats.netoDespuesMp = Number(d.stats.netoDespuesMp || 0) + monto - Number(pagoLocal.comisionMpReal || 0);
  d.stats.creditosVendidos = Number(d.stats.creditosVendidos || 0) + creditos;
  d.stats.motorMsVendidos = Number(d.stats.motorMsVendidos || 0) + motorMs;
  d.stats.ultimosPagos.unshift({
    payment_id: paymentId || pagoLocal.payment_id || null,
    monto,
    segundos,
    creditos,
    motor_ms: motorMs,
    fecha: new Date().toISOString(),
    tipo: d.tipo
  });
  d.stats.ultimosPagos = d.stats.ultimosPagos.slice(0, 30);
  pagoLocal.estadisticasRegistradas = true;
}

app.post("/device/claim-payment", requireDevice, async (req, res) => {
  try {
    const deviceId = String(req.body.device_id || req.body.deviceId || "").trim().toUpperCase();
    const id = String(req.body.payment_id || req.body.paymentId || req.body.id || "").trim();
    const pagoLocal = pagosCreados[id];

    if (!deviceId || !id || !pagoLocal || pagoLocal.device_id !== deviceId) {
      return res.status(404).json({ ok: false, activate: false, status: "not_found" });
    }

    const creadoMs = Date.parse(pagoLocal.creado || "");
    if (!Number.isFinite(creadoMs) || Date.now() - creadoMs > 20 * 60 * 1000) {
      return res.json({ ok: true, activate: false, status: "expired" });
    }

    const estado = await buscarEstadoMercadoPago(id);
    if (estado.estado !== "approved" || !estado.verificado) {
      return res.json({
        ok: true,
        activate: false,
        status: estado.estado || "pending",
        detail: estado.detalle || ""
      });
    }

    if (pagoLocal.consumidoAt) {
      return res.json({
        ok: true,
        activate: false,
        status: "consumed",
        consumed_at: pagoLocal.consumidoAt
      });
    }

    pagoLocal.consumidoAt = new Date().toISOString();
    pagoLocal.consumidoPor = deviceId;
    const registrarVenta = asegurarDevice(deviceId).registroVentasHabilitado !== false;
    const distribucion = calcularDistribucion(deviceId, pagoLocal.monto, estado.comision_mp_real);
    pagoLocal.distribucion = distribucion;
    if (registrarVenta) {
      const d = asegurarDevice(deviceId);
      if (!d.ledgerBaseline && eventosUsoDevice(deviceId).length === 0) {
        d.ledgerBaseline = {
          totalRecaudado: Number(d.stats?.totalRecaudado || 0),
          pagosAprobados: Number(d.stats?.pagosAprobados || 0),
          segundosVendidos: Number(d.stats?.segundosVendidos || 0),
          tiempoMotor: Number(d.stats?.tiempoMotor || 0)
        };
      }
      // Un pago tiene dos identificadores: nuestra referencia externa y el ID
      // numérico de Mercado Pago. El equipo conoce la referencia externa, por
      // lo que esa debe ser la clave canónica en ambos lados para no sumar dos veces.
      const eventId = String(pagoLocal.external_reference || id);
      usageEvents[eventId] = {
        event_id: eventId,
        payment_id: String(estado.payment_id || ""),
        device_id: deviceId,
        approved_epoch: Math.floor(Date.now() / 1000),
        started_epoch: 0,
        finished_epoch: 0,
        amount_cents: Math.round(Number(pagoLocal.monto || 0) * 100),
        sold_seconds: Math.max(1, Math.min(3600, Number(pagoLocal.segundos || 0))),
        actual_seconds: 0,
        evetec_cents: Math.round(Number(pagoLocal.usandoOwner ? pagoLocal.comisionEvetec || 0 : pagoLocal.monto || 0) * 100),
        owner_cents: Math.round(Number(pagoLocal.usandoOwner ? pagoLocal.netoDuenioEstimado || 0 : 0) * 100),
        mp_fee_cents: Math.round(Number(estado.comision_mp_real || 0) * 100),
        net_received_cents: Math.round(Number(estado.neto_recibido_mp || 0) * 100),
        participants: distribucion,
        mode: pagoLocal.modoCobro || "evetec",
        completed: false,
        synced_at: new Date().toISOString()
      };
      registrarPagoVerificado(pagoLocal, estado.payment_id);
    }
    else pagoLocal.registroOmitidoPorModoPrueba = true;
    guardarDatos();

    return res.json({
      ok: true,
      activate: true,
      status: "approved",
      event_id: String(pagoLocal.external_reference || id),
      payment_id: estado.payment_id,
      monto: Number(pagoLocal.monto || 0),
      segundos: Math.max(1, Math.min(3600, Number(pagoLocal.segundos || 0))),
      creditos: Math.max(1, Math.min(3, Number(pagoLocal.creditos || 1))),
      motor_ms: Math.max(100, Math.min(10000, Number(pagoLocal.motor_ms || 500))),
      modo_activacion: pagoLocal.modo_activacion === "pulsos" ? "pulsos" : "tiempo",
      segundos_por_jugada: Math.max(1, Math.min(600, Number(pagoLocal.segundos_por_jugada || 30))),
      approved_epoch: Math.floor(Date.now() / 1000),
      modo_cobro: pagoLocal.modoCobro || "evetec",
      comision_evetec: Number(pagoLocal.comisionEvetec || 0),
      neto_duenio: Number(pagoLocal.usandoOwner ? pagoLocal.netoDuenioEstimado || 0 : 0),
      ganancia_evetec: Number(pagoLocal.usandoOwner ? pagoLocal.comisionEvetec || 0 : pagoLocal.monto || 0),
      registrar_venta: registrarVenta,
      comision_mp_real: Number(estado.comision_mp_real || 0),
      neto_recibido_mp: Number(estado.neto_recibido_mp || 0),
      participantes: distribucion
    });
  } catch (err) {
    console.error("Error /device/claim-payment:", err.message);
    return res.status(500).json({ ok: false, activate: false, status: "server_error" });
  }
});

app.get("/device/usage-status/:deviceId", requireDevice, (req, res) => {
  const deviceId = String(req.params.deviceId || "").trim().toUpperCase();
  const d = asegurarDevice(deviceId);
  const events = eventosUsoDevice(deviceId);
  const latest = events.length ? events[events.length - 1].event_id : "";
  res.json({
    ok: true,
    count: Math.max(0, Number(d.salesResetLocalFloor || 0)) + events.length,
    latest_event_id: latest,
    sales_reset_generation: Number(d.salesResetGeneration || 0),
    server_epoch: Math.floor(Date.now() / 1000)
  });
});

app.post("/device/usage-sync", requireDevice, (req, res) => {
  const deviceId = String(req.body.device_id || req.body.deviceId || "").trim().toUpperCase();
  const incoming = Array.isArray(req.body.events) ? req.body.events.slice(0, 20) : [];
  if (!deviceId || !devices[deviceId]) {
    return res.status(404).json({ ok: false, error: "device_not_found" });
  }

  const d = asegurarDevice(deviceId);
  if (incoming.length && !d.ledgerBaseline && eventosUsoDevice(deviceId).length === 0) {
    const incomingAmount = incoming.reduce((n, e) => n + Number(e.amount_cents || 0) / 100, 0);
    const incomingSeconds = incoming.reduce((n, e) => n + Number(e.sold_seconds || 0), 0);
    d.ledgerBaseline = {
      totalRecaudado: Math.max(0, Number(d.stats?.totalRecaudado || 0) - incomingAmount),
      pagosAprobados: Math.max(0, Number(d.stats?.pagosAprobados || 0) - incoming.length),
      segundosVendidos: Math.max(0, Number(d.stats?.segundosVendidos || 0) - incomingSeconds),
      tiempoMotor: Math.max(0, Number(d.stats?.tiempoMotor || 0) - incomingSeconds)
    };
  }

  let accepted = 0;
  let updated = 0;
  for (const source of incoming) {
    const eventId = String(source.event_id || source.payment_id || "").trim().slice(0, 120);
    if (!eventId) continue;
    const approvedEpoch = Math.max(0, Math.round(Number(source.approved_epoch || 0)));
    if (Number(d.salesResetAtEpoch || 0) && approvedEpoch <= Number(d.salesResetAtEpoch)) continue;
    const existing = usageEvents[eventId];
    if (existing && existing.device_id !== deviceId) continue;
    const amountCents = Math.max(0, Math.round(Number(source.amount_cents || 0)));
    const evetecCents = Math.max(0, Math.min(amountCents, Math.round(Number(source.evetec_cents || 0))));
    const ownerCents = Math.max(0, Math.min(amountCents, Math.round(Number(source.owner_cents || 0))));
    const normalized = {
      event_id: eventId,
      payment_id: String(source.payment_id || eventId).slice(0, 120),
      device_id: deviceId,
      approved_epoch: approvedEpoch,
      started_epoch: Math.max(0, Math.round(Number(source.started_epoch || 0))),
      finished_epoch: Math.max(0, Math.round(Number(source.finished_epoch || 0))),
      amount_cents: amountCents,
      sold_seconds: Math.max(0, Math.min(86400, Math.round(Number(source.sold_seconds || 0)))),
      actual_seconds: Math.max(0, Math.min(86400, Math.round(Number(source.actual_seconds || 0)))),
      evetec_cents: evetecCents,
      owner_cents: ownerCents,
      mp_fee_cents: Math.max(0, Math.round(Number(source.mp_fee_cents || 0))),
      net_received_cents: Math.round(Number(source.net_received_cents || 0)),
      participants: (Array.isArray(source.participants) ? source.participants : []).slice(0, MAX_PARTICIPANTS).map((p, index) => ({
        id: String(p.id || `p${index + 1}`).slice(0, 10),
        nombre: String(p.nombre || `Participante ${index + 1}`).slice(0, 40),
        porcentaje: Math.max(0, Math.min(100, Number(p.porcentaje || 0))),
        monto_cents: Math.round(Number(p.monto_cents || 0)),
        comision_mp_cents: Math.max(0, Math.round(Number(p.comision_mp_cents || 0))),
        neto_cents: Math.round(Number(p.neto_cents || 0))
      })),
      mode: String(source.mode || "evetec").slice(0, 30),
      completed: source.completed !== false,
      synced_at: new Date().toISOString()
    };
    if (existing) {
      if (!normalized.approved_epoch) normalized.approved_epoch = Number(existing.approved_epoch || 0);
      if (!normalized.mp_fee_cents && Number(existing.mp_fee_cents || 0) > 0) normalized.mp_fee_cents = existing.mp_fee_cents;
      if (!normalized.net_received_cents && Number(existing.net_received_cents || 0) > 0) normalized.net_received_cents = existing.net_received_cents;
      if (!normalized.participants.length && Array.isArray(existing.participants)) normalized.participants = existing.participants;
      updated += 1;
    } else {
      accepted += 1;
    }
    usageEvents[eventId] = normalized;
  }
  if (accepted || updated) guardarDatos();
  const events = eventosUsoDevice(deviceId);
  res.json({
    ok: true,
    accepted,
    updated,
    count: events.length,
    latest_event_id: events.length ? events[events.length - 1].event_id : ""
  });
});

// =====================================================
// OAUTH MERCADO PAGO - VINCULAR DUEÑO
// =====================================================

app.get("/oauth/link/:deviceId", async (req, res) => {
  try {
    const deviceId = String(req.params.deviceId || "").toUpperCase();
    const device = asegurarDevice(deviceId);

    if (!MP_CLIENT_ID) {
      return res.json({
        ok: false,
        error: "Falta MP_CLIENT_ID",
        qr_size: 0,
        qr_matrix: ""
      });
    }

    if (!device.ownerLinkRequest?.shareToken) {
      await guardarVinculacionEquipo(deviceId, d => {
        d.ownerLinkRequest = { shareToken: crypto.randomBytes(24).toString("hex"), requestedAt: new Date().toISOString() };
      });
    }
    // Keep the URL short enough for the version-12 QR encoded by existing firmware.
    const url = `${PUBLIC_BASE_URL}/vincular-dueno/${encodeURIComponent(deviceId)}/${encodeURIComponent(device.ownerLinkRequest.shareToken)}`;

    const qr = generarQRMatrix(url);

    res.json({
      ok: true,
      url,
      qr_size: qr.qr_size,
      qr_matrix: qr.qr_matrix
    });
  } catch (err) {
    res.status(503).json({
      ok: false,
      error: "No se pudo confirmar la solicitud de vinculación. Intentá nuevamente.",
      qr_size: 0,
      qr_matrix: ""
    });
  }
});

app.get("/vincular-dueno/:deviceId/:shareToken", (req, res) => {
  const deviceId = String(req.params.deviceId || "").trim().toUpperCase();
  const shareToken = String(req.params.shareToken || "");
  const request = devices[deviceId]?.ownerLinkRequest;
  if (!request?.shareToken || !comparacionSegura(shareToken, request.shareToken)) {
    return res.status(410).send("<h2>Vinculación no disponible</h2><p>El enlace fue cancelado, reemplazado o ya se utilizó.</p>");
  }
  if (!MP_CLIENT_ID) return res.status(503).send("<h2>Vinculación temporalmente no disponible</h2>");
  let stateToken;
  try { stateToken = crearEstadoOauth(deviceId, "", request); }
  catch (_) { return res.status(503).send("<h2>Vinculación temporalmente no disponible</h2>"); }
  return res.redirect("https://auth.mercadopago.com.ar/authorization" +
    `?response_type=code&client_id=${encodeURIComponent(MP_CLIENT_ID)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&state=${encodeURIComponent(stateToken)}`);
});

app.get("/oauth/participant-link/:deviceId/:participantId", async (req, res) => {
  try {
    const deviceId = String(req.params.deviceId || "").trim().toUpperCase();
    const participantId = String(req.params.participantId || "").trim().toLowerCase();
    const d = asegurarDevice(deviceId);
    const participant = d.participantes.find(p => p.id === participantId);
    if (!participant || participantId === "p1") {
      return res.status(404).json({ ok: false, error: "participante_invalido" });
    }
    if (d.participantLinkRequest?.participantId !== participantId) {
      return res.status(410).json({ ok: false, error: "vinculacion_cancelada", qr_size: 0, qr_matrix: "" });
    }
    if (!MP_CLIENT_ID) return res.status(503).json({ ok: false, error: "Falta MP_CLIENT_ID" });
    if (!d.participantLinkRequest.shareToken) {
      await guardarVinculacionEquipo(deviceId, current => {
        if (current.participantLinkRequest?.participantId !== participantId) throw configError("Vinculación cancelada.", 410);
        current.participantLinkRequest.shareToken = crypto.randomBytes(24).toString("hex");
      });
    }
    const url = `${PUBLIC_BASE_URL}/vincular/${encodeURIComponent(deviceId)}/${encodeURIComponent(participantId)}/${encodeURIComponent(d.participantLinkRequest.shareToken)}`;
    const qr = generarQRMatrix(url);
    res.json({
      ok: true,
      url,
      alias: participant.nombre || participantId,
      participant_id: participantId,
      qr_size: qr.qr_size,
      qr_matrix: qr.qr_matrix
    });
  } catch (err) {
    res.status(errorStatusOauth(err)).json({ ok: false, error: "No se pudo confirmar la solicitud de vinculación. Intentá nuevamente." });
  }
});

app.get("/vincular/:deviceId/:participantId/:shareToken", (req, res) => {
  const deviceId = String(req.params.deviceId || "").trim().toUpperCase();
  const participantId = String(req.params.participantId || "").trim().toLowerCase();
  const shareToken = String(req.params.shareToken || "").trim();
  const d = asegurarDevice(deviceId);
  const request = d.participantLinkRequest;
  const valid = request?.participantId === participantId &&
    shareToken.length >= 32 &&
    request.shareToken === shareToken;
  if (!valid) {
    return res.status(410).send("<h2>Vinculación no disponible</h2><p>El enlace fue cancelado, reemplazado o ya se utilizó.</p>");
  }
  if (!MP_CLIENT_ID) return res.status(503).send("<h2>Vinculación temporalmente no disponible</h2>");

  let stateToken;
  try { stateToken = crearEstadoOauth(deviceId, participantId, request); }
  catch (_) { return res.status(503).send("<h2>Vinculación temporalmente no disponible</h2>"); }
  const authorizationUrl =
    "https://auth.mercadopago.com.ar/authorization" +
    `?response_type=code` +
    `&client_id=${encodeURIComponent(MP_CLIENT_ID)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&state=${encodeURIComponent(stateToken)}`;
  res.redirect(authorizationUrl);
});

app.get("/oauth/callback", async (req, res) => {
  const code = req.query.code;
  const stateToken = String(req.query.state || "");
  const stateData = leerEstadoOauth(stateToken);
  oauthStates.delete(stateToken);
  const deviceId = stateData
    ? String(stateData.deviceId || "").toUpperCase()
    : "";
  const participantId = stateData
    ? String(stateData.participantId || "").toLowerCase()
    : "";

  const currentDevice = devices[deviceId];
  if (!deviceId || !solicitudOauthVigente(currentDevice, stateData)) {
    return res.status(410).send("<h2>Vinculación no disponible</h2><p>El enlace fue cancelado, reemplazado, ya se utilizó o venció. Volvé a abrir el enlace actual.</p>");
  }
  if (!code) return res.status(400).send("<h2>Vinculación no completada</h2><p>No se recibió la autorización de Mercado Pago. Podés volver a abrir el enlace para intentarlo nuevamente.</p>");

  try {
    const r = await fetchConTimeout("https://api.mercadopago.com/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: MP_CLIENT_ID,
        client_secret: MP_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI
      })
    });

    const data = await r.json();

    if (!r.ok) {
      console.error("Error OAuth Mercado Pago:", data);

      return res.status(502).send(`
        <h2>Sistema</h2>
        <p>Error vinculando cuenta Mercado Pago.</p>
        <pre>${escaparHtml(JSON.stringify(data, null, 2))}</pre>
      `);
    }

    if (!data.access_token) throw new Error("Mercado Pago no devolvió una autorización válida.");
    const linkedName = await guardarVinculacionEquipo(deviceId, d => {
      if (!solicitudOauthVigente(d, stateData)) throw configError("La solicitud fue cancelada o reemplazada durante la autorización.", 410);
      if (participantId) {
        const participant = d.participantes.find(p => p.id === participantId);
        if (!participant || participantId === "p1") throw new Error("Participante inválido");
        participant.accessToken = data.access_token;
        participant.refreshToken = data.refresh_token || null;
        participant.accessTokenExpiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null;
        participant.userId = data.user_id || null;
        participant.linked = true;
        d.participantLinkRequest = null;
        return participant.nombre || participantId;
      }
      d.ownerAccessToken = data.access_token;
      d.ownerRefreshToken = data.refresh_token || null;
      d.ownerAccessTokenExpiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null;
      d.ownerUserId = data.user_id || null;
      d.ownerLinked = true;
      d.ownerLinkRequest = null;
      return "Cuenta dueña";
    });

    res.send(`
      <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: Arial; background:#050816; color:white; padding:30px; }
          .box { max-width:560px; margin:auto; background:#111827; border:1px solid #22d3ee; border-radius:16px; padding:22px; }
          h1 { color:#22c55e; }
        </style>
      </head>
      <body>
        <div class="box">
          <h1>Cuenta vinculada correctamente</h1>
          <p><b>${escaparHtml(linkedName)}</b> quedó vinculado al módulo <b>${escaparHtml(deviceId)}</b>.</p>
          <p>Ya podés cerrar esta página.</p>
        </div>
      </body>
      </html>
    `);

  } catch (err) {
    console.error("Error /oauth/callback:", err);

    res.status(errorStatusOauth(err)).send(`
      <h2>Sistema</h2>
      <p>Error interno vinculando cuenta.</p>
      <pre>${escaparHtml(err.message)}</pre>
    `);
  }
});

app.post("/unlink-owner/:deviceId", requireAdmin, async (req, res) => {
  if (String(req.body.confirmation || "").trim().toUpperCase() !== "DESVINCULAR") {
    return res.status(400).send("Confirmación requerida. La cuenta no fue modificada.");
  }
  const deviceId = String(req.params.deviceId || "").trim().toUpperCase();
  try {
    await guardarVinculacionEquipo(deviceId, d => {
      d.ownerLinked = false;
      d.ownerAccessToken = null;
      d.ownerRefreshToken = null;
      d.ownerUserId = null;
      d.ownerEmail = "";
      d.ownerLinkRequest = null;
    });
    invalidarOauthParticipante(deviceId, "");
  } catch (_) { return res.status(503).send("No se pudo confirmar la desvinculación. Intentá nuevamente."); }

  res.redirect(`/admin?device=${encodeURIComponent(String(req.params.deviceId || "").toUpperCase())}`);
});

app.get("/owner-status/:deviceId", (req, res) => {
  const d = asegurarDevice(req.params.deviceId);
  const participantOwner = participantePrincipalParaCobro(d);

  res.json({
    ok: true,
    linked: cuentaExternaLista(d),
    ownerUserId: participantOwner?.userId || d.ownerUserId || null,
    tipo: d.tipo,
    modoCobro: d.modoCobro,
    comisionEvetecPorcentaje: d.comisionEvetecPorcentaje
  });
});

app.get("/galaga", (req, res) => {
  asegurarDevice("GALAGA_001");
  const arcade = configGlobal.arcade;
  const planes = (arcade.planes || []).slice(0, 3);

  res.send(`<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escaparHtml(arcade.titulo || "GALAGA QR")}</title>
  <style>
    *{box-sizing:border-box} html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#05070d;color:#f8fafc;font-family:Arial,Helvetica,sans-serif}
    body{display:grid;place-items:center}
    .shell{position:relative;width:100vw;height:100vh;background:radial-gradient(circle at 50% 18%,#17324e 0,#07101f 38%,#02040a 100%)}
    canvas{display:block;width:100%;height:100%;image-rendering:pixelated}
    .hud{position:absolute;inset:0;pointer-events:none;padding:14px;display:flex;justify-content:space-between;align-items:flex-start;font-weight:800;text-shadow:0 2px 8px #000}
    .hud div{background:rgba(1,8,18,.58);border:1px solid rgba(125,211,252,.28);border-radius:8px;padding:8px 10px}
    .center{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none}
    .panel{width:min(560px,92vw);background:rgba(2,8,23,.88);border:1px solid rgba(56,189,248,.45);border-radius:8px;padding:18px;box-shadow:0 24px 80px rgba(0,0,0,.5);text-align:center;pointer-events:auto}
    h1{margin:0 0 6px;font-size:36px;letter-spacing:0;color:#facc15} p{margin:8px 0;color:#cbd5e1}
    .plans{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px}
    button{border:0;border-radius:8px;background:#22d3ee;color:#001018;font-weight:900;padding:12px 10px;cursor:pointer}
    button.secondary{background:#111827;color:#e2e8f0;border:1px solid #334155}
    button.start{background:#22c55e;color:#02140a;font-size:18px;margin-top:12px;width:100%}
    button:disabled{opacity:.45;cursor:not-allowed}
    .small{font-size:13px;color:#94a3b8}.qr{width:min(280px,70vw);height:min(280px,70vw);background:white;margin:12px auto;padding:10px;border-radius:8px}
    .qr img{width:100%;height:100%;display:block}.hidden{display:none}.status{min-height:22px;color:#facc15;font-weight:800}
    @media (max-width:620px){.plans{grid-template-columns:1fr} h1{font-size:28px}.hud{font-size:13px;padding:8px}.hud div{padding:6px 7px}}
  </style>
</head>
<body>
  <div class="shell">
    <canvas id="game" width="480" height="720"></canvas>
    <div class="hud">
      <div>PUNTOS <span id="score">0</span></div>
      <div>CREDITOS <span id="credits">0</span></div>
      <div>VIDAS <span id="lives">3</span></div>
    </div>
    <div class="center" id="menu">
      <div class="panel">
        <h1>${escaparHtml(arcade.titulo || "GALAGA QR")}</h1>
        <p>${escaparHtml(arcade.mensaje || "Inserta creditos con Mercado Pago")}</p>
        <p class="small">Joystick USB: mover con eje horizontal, disparar con boton 0. Teclado: flechas/A-D y Espacio.</p>
        <button class="start" id="startBtn">JUGAR (${Number(arcade.creditosPorPartida || 1)} CREDITO)</button>
        <div class="plans">
          ${planes.map((p, i) => `<button data-plan="${i}">${escaparHtml(p.nombre || (p.creditos + " CREDITOS"))}<br>$${formatoDinero(p.monto)}<br><span class="small">${escaparHtml(p.etiqueta || "")}</span></button>`).join("")}
        </div>
        <p class="status" id="payStatus"></p>
      </div>
    </div>
    <div class="center hidden" id="payModal">
      <div class="panel">
        <h1>PAGAR QR</h1>
        <p id="payTitle">Escanea y paga</p>
        <div class="qr" id="qrBox"></div>
        <p class="status" id="qrStatus">Esperando pago...</p>
        <button class="secondary" id="closePay">Cerrar</button>
      </div>
    </div>
  </div>
  <script>
  (function(){
    const DEVICE_ID = 'GALAGA_001';
    const COST = ${Number(arcade.creditosPorPartida || 1)};
    const canvas = document.getElementById('game');
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    const scoreEl = document.getElementById('score');
    const creditsEl = document.getElementById('credits');
    const livesEl = document.getElementById('lives');
    const menu = document.getElementById('menu');
    const payModal = document.getElementById('payModal');
    const qrBox = document.getElementById('qrBox');
    const qrStatus = document.getElementById('qrStatus');
    const payTitle = document.getElementById('payTitle');
    const payStatus = document.getElementById('payStatus');
    const keys = {};
    let credits = 0;
    let score = 0, lives = 3, level = 1, playing = false, over = false;
    let stars = [], enemies = [], bullets = [], enemyBullets = [], particles = [];
    let player = {x:W/2,y:H-64,w:34,h:34,cool:0,inv:0};
    let pollTimer = null, lastShot = false;

    function saveCredits(){ creditsEl.textContent = credits; }
    async function refreshCredits(){
      try {
        const state = await fetch('/arcade/state/' + DEVICE_ID).then(x=>x.json());
        credits = Number(state.creditos || 0);
        saveCredits();
      } catch (err) {}
    }
    function rnd(a,b){ return a + Math.random() * (b-a); }
    function resetStars(){ stars = Array.from({length:90}, () => ({x:rnd(0,W), y:rnd(0,H), z:rnd(.4,1.8)})); }
    function spawnWave(){
      enemies = [];
      const rows = Math.min(5, 3 + Math.floor(level/2));
      const cols = 8;
      for(let r=0;r<rows;r++){
        for(let c=0;c<cols;c++){
          enemies.push({x:54+c*52,y:64+r*42,baseX:54+c*52,baseY:64+r*42,w:28,h:24,hp:r===0?2:1,t:r*9+c*3,diving:false});
        }
      }
    }
    async function newGame(){
      const consume = await fetch('/arcade/consume-credit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({device_id:DEVICE_ID})}).then(x=>x.json()).catch(err => ({ok:false,error:err.message}));
      if(!consume.ok){ credits = Number(consume.creditos || credits || 0); saveCredits(); payStatus.textContent = consume.error === 'creditos_insuficientes' ? 'Faltan creditos' : (consume.error || 'No se pudo iniciar'); return; }
      credits = Number(consume.creditos || 0); saveCredits();
      score = 0; lives = 3; level = 1; playing = true; over = false;
      player = {x:W/2,y:H-64,w:34,h:34,cool:0,inv:80};
      bullets = []; enemyBullets = []; particles = [];
      spawnWave(); menu.classList.add('hidden'); updateHud();
    }
    function updateHud(){ scoreEl.textContent = score; livesEl.textContent = lives; creditsEl.textContent = credits; }
    function hit(a,b){ return Math.abs(a.x-b.x)*2 < (a.w+b.w) && Math.abs(a.y-b.y)*2 < (a.h+b.h); }
    function boom(x,y,color){
      for(let i=0;i<12;i++) particles.push({x,y,vx:rnd(-3,3),vy:rnd(-3,3),life:rnd(18,36),color});
    }
    function input(){
      let move = 0, fire = false;
      if(keys.ArrowLeft || keys.KeyA) move -= 1;
      if(keys.ArrowRight || keys.KeyD) move += 1;
      if(keys.Space || keys.Enter) fire = true;
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      for(const pad of pads){
        if(!pad) continue;
        const ax = pad.axes[0] || 0;
        if(Math.abs(ax) > .22) move += ax;
        fire = fire || (pad.buttons[0] && pad.buttons[0].pressed) || (pad.buttons[1] && pad.buttons[1].pressed);
      }
      player.x += Math.max(-1, Math.min(1, move)) * 6.2;
      player.x = Math.max(22, Math.min(W-22, player.x));
      if(fire && !lastShot && player.cool <= 0 && playing){
        bullets.push({x:player.x,y:player.y-22,w:5,h:16,vy:-9});
        player.cool = 10;
      }
      lastShot = fire;
    }
    function update(){
      stars.forEach(s => { s.y += s.z * (playing ? 2.2 : 1); if(s.y > H){s.y=0;s.x=rnd(0,W);} });
      if(!playing) return;
      input();
      if(player.cool>0) player.cool--; if(player.inv>0) player.inv--;
      bullets.forEach(b => b.y += b.vy); bullets = bullets.filter(b => b.y > -30);
      enemyBullets.forEach(b => b.y += b.vy); enemyBullets = enemyBullets.filter(b => b.y < H+40);
      const wave = Math.sin(Date.now()/520) * (20 + level*2);
      enemies.forEach(e => {
        e.t += .04;
        e.x = e.baseX + wave + Math.sin(e.t) * 10;
        e.y = e.baseY + Math.sin(e.t*.7) * 8;
        if(Math.random() < 0.0018 + level*0.0007) enemyBullets.push({x:e.x,y:e.y+18,w:6,h:14,vy:3.1+level*.25});
      });
      for(const b of bullets){
        for(const e of enemies){
          if(!e.dead && hit(b,e)){
            b.dead = true; e.hp--; boom(b.x,b.y,'#fde047');
            if(e.hp <= 0){ e.dead = true; score += 120 + level*15; boom(e.x,e.y,'#fb7185'); }
            break;
          }
        }
      }
      bullets = bullets.filter(b => !b.dead);
      enemies = enemies.filter(e => !e.dead);
      for(const b of enemyBullets){
        if(player.inv <= 0 && hit(player,b)){
          b.dead = true; lives--; player.inv = 110; boom(player.x,player.y,'#38bdf8');
          if(lives <= 0){ playing = false; over = true; menu.classList.remove('hidden'); payStatus.textContent = 'Fin de partida. Puntos: ' + score; }
        }
      }
      enemyBullets = enemyBullets.filter(b => !b.dead);
      particles.forEach(p => {p.x+=p.vx;p.y+=p.vy;p.vy+=.04;p.life--;});
      particles = particles.filter(p => p.life > 0);
      if(enemies.length === 0){ level++; spawnWave(); player.inv = 70; }
      updateHud();
    }
    function drawShip(x,y,blink){
      if(blink && Math.floor(Date.now()/90)%2) return;
      ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.moveTo(x,y-22); ctx.lineTo(x-18,y+18); ctx.lineTo(x,y+10); ctx.lineTo(x+18,y+18); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#facc15'; ctx.fillRect(x-5,y-4,10,14);
    }
    function draw(){
      ctx.clearRect(0,0,W,H);
      ctx.fillStyle = '#020617'; ctx.fillRect(0,0,W,H);
      stars.forEach(s => { ctx.fillStyle = s.z > 1.2 ? '#e0f2fe' : '#64748b'; ctx.fillRect(s.x,s.y,s.z*1.6,s.z*1.6); });
      ctx.strokeStyle = 'rgba(34,211,238,.18)'; for(let y=0;y<H;y+=48){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(W,y);ctx.stroke();}
      enemies.forEach(e => {
        ctx.fillStyle = e.hp > 1 ? '#f97316' : '#a78bfa';
        ctx.beginPath(); ctx.ellipse(e.x,e.y,17,12,0,0,Math.PI*2); ctx.fill();
        ctx.fillStyle = '#22c55e'; ctx.fillRect(e.x-18,e.y+4,36,6);
        ctx.fillStyle = '#020617'; ctx.fillRect(e.x-7,e.y-3,5,5); ctx.fillRect(e.x+3,e.y-3,5,5);
      });
      ctx.fillStyle = '#f8fafc'; bullets.forEach(b => ctx.fillRect(b.x-2,b.y-8,b.w,b.h));
      ctx.fillStyle = '#fb7185'; enemyBullets.forEach(b => ctx.fillRect(b.x-3,b.y-7,b.w,b.h));
      drawShip(player.x, player.y, player.inv > 0);
      particles.forEach(p => { ctx.globalAlpha = Math.max(0,p.life/36); ctx.fillStyle=p.color; ctx.fillRect(p.x,p.y,4,4); ctx.globalAlpha=1; });
      if(!playing){
        ctx.fillStyle = 'rgba(2,6,23,.65)'; ctx.fillRect(0,0,W,H);
        ctx.fillStyle = '#facc15'; ctx.font = 'bold 34px Arial'; ctx.textAlign = 'center'; ctx.fillText(over ? 'GAME OVER' : 'READY?', W/2, H/2-42);
        ctx.fillStyle = '#e2e8f0'; ctx.font = '18px Arial'; ctx.fillText('Paga por QR o presiona JUGAR si tienes creditos', W/2, H/2);
      }
    }
    function loop(){ update(); draw(); requestAnimationFrame(loop); }
    async function buy(planIndex){
      payStatus.textContent = 'Creando pago...';
      const r = await fetch('/crear-pago',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({device_id:DEVICE_ID,tipo:'arcade',plan_index:planIndex})});
      const data = await r.json();
      if(!data.ok){ payStatus.textContent = data.error || 'No se pudo crear el pago'; return; }
      payTitle.textContent = 'Paga $' + data.monto + ' y recibes ' + data.creditos + ' credito(s)';
      qrBox.innerHTML = '';
      const qr = await fetch('/qr-data?text=' + encodeURIComponent(data.link)).then(x=>x.json());
      if(qr.ok){ qrBox.innerHTML = '<img alt="QR Mercado Pago" src="' + qr.dataUrl + '">'; }
      qrStatus.textContent = 'Escanea el QR. Se acredita automatico al aprobar.';
      payModal.classList.remove('hidden');
      clearInterval(pollTimer);
      pollTimer = setInterval(async () => {
        const claim = await fetch('/arcade/claim-payment',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:data.payment_id})}).then(x=>x.json());
        if(claim.ok && claim.creditos > 0){
          credits = Number(claim.creditosDisponibles ?? (credits + Number(claim.creditos || 0))); saveCredits();
          qrStatus.textContent = 'Pago aprobado. Creditos cargados.';
          payStatus.textContent = 'Creditos agregados: +' + claim.creditos;
          clearInterval(pollTimer); setTimeout(()=>payModal.classList.add('hidden'),1200);
        } else if(claim.estado && claim.estado !== 'pending'){
          qrStatus.textContent = 'Estado: ' + claim.estado;
        }
      }, 3000);
    }
    document.addEventListener('keydown', e => { keys[e.code]=true; if((e.code==='Enter'||e.code==='Space') && !playing && menu.classList.contains('hidden')===false) newGame(); });
    document.addEventListener('keyup', e => keys[e.code]=false);
    document.getElementById('startBtn').addEventListener('click', newGame);
    document.querySelectorAll('[data-plan]').forEach(btn => btn.addEventListener('click', () => buy(Number(btn.dataset.plan))));
    document.getElementById('closePay').addEventListener('click', () => { payModal.classList.add('hidden'); clearInterval(pollTimer); });
    window.addEventListener('gamepadconnected', e => { payStatus.textContent = 'Joystick conectado: ' + e.gamepad.id; });
    resetStars(); refreshCredits(); updateHud(); loop();
  })();
  </script>
</body>
</html>`);
});
// =====================================================
// PORTAL LIMITADO PARA CLIENTES
// =====================================================

function cookieSesionCliente(req, token, maxAgeSeconds) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  return `evetec_client_session=${encodeURIComponent(token)}; Path=/cliente; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function cookieSesionAdmin(req, token, maxAgeSeconds) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  return `evetec_admin_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function htmlLoginUnificado(error = "", next = "") {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ingresar · EVETEC</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at top,#15344b,#06111e 55%);font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#edf8ff}.login{width:min(92vw,430px);background:#0d1d2c;border:1px solid #28445d;border-radius:22px;padding:32px;box-shadow:0 30px 80px #0008}.brand{color:#39d8e7;font-weight:900;letter-spacing:.16em;font-size:13px}h1{margin:8px 0 6px;font-size:30px}p{color:#9cb2c6;margin:0 0 24px}.field{display:grid;gap:7px;margin:14px 0}label{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#a9c1d5;font-weight:800}input{width:100%;padding:13px;border-radius:11px;border:1px solid #35516a;background:#081521;color:white;font-size:16px}button{width:100%;border:0;border-radius:11px;padding:14px;background:#35d5e4;color:#03202a;font-weight:900;font-size:15px;cursor:pointer;margin-top:8px}.error{background:#4a1d29;border:1px solid #923649;color:#ffc2ca;padding:11px;border-radius:10px;margin:15px 0}.note{font-size:12px;color:#7892a8;margin-top:16px;text-align:center}</style></head><body><main class="login"><div class="brand">EVETEC</div><h1>Acceso a la plataforma</h1><p>Usá tus credenciales. Te llevaremos automáticamente al panel que corresponda.</p>${error ? `<div class="error">${escaparHtml(error)}</div>` : ""}<form method="POST" action="/login"><input type="hidden" name="next" value="${escaparHtml(String(next || "").slice(0,200))}"><div class="field"><label>Usuario</label><input name="username" autocomplete="username" required autofocus></div><div class="field"><label>Contraseña</label><input type="password" name="password" autocomplete="current-password" required></div><button type="submit">Ingresar</button></form><div class="note">Administradores y clientes utilizan este mismo acceso.</div></main></body></html>`;
}

app.get("/login", (req, res) => {
  if (leerSesionAdmin(req)) return res.redirect("/admin");
  res.send(htmlLoginUnificado(req.query.error ? "Usuario o contraseña incorrectos." : "", req.query.next));
});

app.post("/login", (req, res) => {
  if (!CLIENT_SESSION_SECRET) return res.status(503).send("Acceso no configurado.");
  const username = normalizarUsuarioCliente(req.body.username);
  const password = String(req.body.password || "");
  if ((username === "admin" || username === ADMIN_USERNAME) && comparacionSegura(password, ADMIN_PASSWORD)) {
    const token = firmarSesionAdmin({ role: "admin", exp: Date.now() + 12 * 60 * 60 * 1000 });
    res.set("Set-Cookie", cookieSesionAdmin(req, token, 12 * 60 * 60));
    return res.redirect("/admin");
  }
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now();
  const attempts = clientLoginAttempts.get(ip) || { count: 0, since: now };
  if (now - attempts.since > 15 * 60 * 1000) Object.assign(attempts, { count: 0, since: now });
  if (attempts.count >= 8) return res.status(429).send("Demasiados intentos. Esperá 15 minutos.");
  const account = clientAccounts[username];
  if (!account?.active || !verificarPasswordCliente(password, account)) {
    attempts.count++;
    clientLoginAttempts.set(ip, attempts);
    return res.redirect("/login?error=1");
  }
  clientLoginAttempts.delete(ip);
  const csrf = crypto.randomBytes(18).toString("base64url");
  const token = firmarSesionCliente({ u: username, v: Number(account.sessionVersion || 1), csrf, exp: now + 12 * 60 * 60 * 1000 });
  res.set("Set-Cookie", cookieSesionCliente(req, token, 12 * 60 * 60));
  const requestedNext = String(req.body.next || "");
  res.redirect(requestedNext.startsWith("/cliente") && !requestedNext.startsWith("//") ? requestedNext : "/cliente");
});

app.get("/logout", (req, res) => {
  res.set("Set-Cookie", [cookieSesionAdmin(req, "", 0), cookieSesionCliente(req, "", 0)]);
  res.redirect("/login");
});

function payloadEstadisticasCliente(deviceId) {
  const d = asegurarDevice(deviceId);
  const usageList = eventosUsoDevice(deviceId);
  const stats = usageList.length ? statsDesdeUso(deviceId) : (d.stats || statsIniciales());
  const total = Number(stats.totalRecaudado || 0);
  const participantCount = Math.max(1, Math.min(MAX_PARTICIPANTS, Number(d.cantidadParticipantes || 1)));
  return {
    ok: true,
    online: Boolean(d.online),
    ultimaConexion: d.ultimaConexion || null,
    firmware: d.telemetria?.firmware || "Sin informar",
    ssid: d.telemetria?.ssid || "-",
    rssi: Number(d.telemetria?.rssi || 0),
    totalRecaudado: total,
    pagosAprobados: Number(stats.pagosAprobados || 0),
    segundosVendidos: Number(stats.segundosVendidos || 0),
    tiempoMotor: Number(stats.tiempoMotor || 0),
    comisionesMp: Number(stats.comisionesMp || 0),
    netoDespuesMp: Number(stats.netoDespuesMp || 0),
    tasaMpEfectiva: total > 0 ? Number(stats.comisionesMp || 0) * 100 / total : 0,
    participantTotals: stats.participantTotals || {},
    participants: d.participantes.slice(0, participantCount).filter(p => p.nombre && Number(p.porcentaje) > 0).map(p => ({ id: p.id, nombre: p.nombre, porcentaje: Number(p.porcentaje), total: Number(stats.participantTotals?.[p.id] || 0) }))
  };
}

app.get("/cliente/login", (req, res) => {
  if (leerSesionCliente(req)) return res.redirect("/cliente");
  const next = String(req.query.next || "/cliente");
  res.redirect(`/login?next=${encodeURIComponent(next)}${req.query.error ? "&error=1" : ""}`);
});

app.post("/cliente/login", (req, res) => {
  if (!CLIENT_SESSION_SECRET) return res.status(503).send("Acceso de clientes no configurado.");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now();
  const attempts = clientLoginAttempts.get(ip) || { count: 0, since: now };
  if (now - attempts.since > 15 * 60 * 1000) Object.assign(attempts, { count: 0, since: now });
  if (attempts.count >= 8) return res.status(429).send("Demasiados intentos. Esperá 15 minutos.");
  const username = normalizarUsuarioCliente(req.body.username);
  const account = clientAccounts[username];
  if (!account?.active || !verificarPasswordCliente(req.body.password, account)) {
    attempts.count++;
    clientLoginAttempts.set(ip, attempts);
    return res.redirect("/cliente/login?error=1");
  }
  clientLoginAttempts.delete(ip);
  const csrf = crypto.randomBytes(18).toString("base64url");
  const token = firmarSesionCliente({ u: username, v: Number(account.sessionVersion || 1), csrf, exp: now + 12 * 60 * 60 * 1000 });
  res.set("Set-Cookie", cookieSesionCliente(req, token, 12 * 60 * 60));
  const next = String(req.body.next || "/cliente");
  res.redirect(next.startsWith("/cliente") && !next.startsWith("//") ? next : "/cliente");
});

app.use("/cliente", (req, res, next) => req.path === "/login" ? next() : requireClient(req, res, next));

app.post("/cliente/logout", verificarCsrfCliente, (req, res) => {
  res.set("Set-Cookie", cookieSesionCliente(req, "", 0));
  res.redirect("/cliente/login");
});

function editorImagenVendingHtml() {
  return `<style>
    .vending-crop[hidden]{display:none}.vending-crop{position:fixed;inset:0;z-index:10000;display:grid;place-items:center;padding:18px;background:rgba(2,8,23,.86);backdrop-filter:blur(9px)}
    .vending-crop-card{width:min(470px,100%);padding:20px;border:1px solid #31516c;border-radius:24px;background:linear-gradient(155deg,#12283d,#081522);box-shadow:0 28px 90px rgba(0,0,0,.55);color:#f5f8fc}
    .vending-crop-card h3{margin:0 0 6px;font-size:23px}.vending-crop-card p{margin:0 0 14px;color:#a9bac9;line-height:1.4}
    .vending-crop-stage{position:relative;width:min(360px,100%);margin:auto;aspect-ratio:1;overflow:hidden;border:3px solid #28c7e2;border-radius:18px;background:#fff;box-shadow:0 0 0 6px rgba(40,199,226,.12)}
    .vending-crop-stage canvas{display:block;width:100%;height:100%;cursor:grab;touch-action:none}.vending-crop-stage canvas:active{cursor:grabbing}
    .vending-crop-grid{pointer-events:none;position:absolute;inset:0;background:linear-gradient(90deg,transparent 33.1%,rgba(255,255,255,.45) 33.3%,transparent 33.6%,transparent 66.3%,rgba(255,255,255,.45) 66.6%,transparent 66.9%),linear-gradient(0deg,transparent 33.1%,rgba(255,255,255,.45) 33.3%,transparent 33.6%,transparent 66.3%,rgba(255,255,255,.45) 66.6%,transparent 66.9%)}
    .vending-crop-zoom{display:grid;grid-template-columns:auto 1fr;align-items:center;gap:12px;margin:18px 0 14px;color:#a9bac9}.vending-crop-zoom input{accent-color:#28c7e2}
    .vending-crop-actions{display:grid;grid-template-columns:1fr 1.35fr;gap:10px}.vending-crop-actions button{min-height:48px;margin:0;border:0;border-radius:13px;font:700 15px Segoe UI,Arial,sans-serif;cursor:pointer}
    .vending-crop-cancel{background:#20354a;color:#dce8f3}.vending-crop-use{background:#28c7e2;color:#021319}.vending-crop-tip{text-align:center;font-size:12px;color:#86a0b5;margin-top:10px}
  </style>
  <div class="vending-crop" id="vending-crop" hidden role="dialog" aria-modal="true" aria-labelledby="vending-crop-title">
    <section class="vending-crop-card"><h3 id="vending-crop-title">Ubicá el producto</h3><p>Arrastrá la fotografía y ajustá el zoom hasta dejar el encuadre como querés que aparezca en la máquina.</p>
      <div class="vending-crop-stage"><canvas id="vending-crop-canvas" width="360" height="360"></canvas><div class="vending-crop-grid"></div></div>
      <label class="vending-crop-zoom"><span>Zoom</span><input id="vending-crop-zoom" type="range" min="100" max="300" value="100" step="1"></label>
      <div class="vending-crop-actions"><button type="button" class="vending-crop-cancel" id="vending-crop-cancel">Cancelar</button><button type="button" class="vending-crop-use" id="vending-crop-use">Usar esta posición</button></div>
      <div class="vending-crop-tip">La imagen final se optimiza a 192 × 192 para cargar rápido.</div>
    </section>
  </div>
  <script>
    window.editarImagenVending = async function(file) {
      if (!file || !file.type.startsWith('image/') || file.size > 10 * 1024 * 1024) throw new Error('Elegí una imagen PNG, JPG o WebP menor a 10 MB');
      const bitmap = await createImageBitmap(file);
      const modal = document.getElementById('vending-crop'), canvas = document.getElementById('vending-crop-canvas');
      const zoomControl = document.getElementById('vending-crop-zoom'), cancelButton = document.getElementById('vending-crop-cancel'), useButton = document.getElementById('vending-crop-use');
      const ctx = canvas.getContext('2d'); let zoom = 1, offsetX = 0, offsetY = 0, dragging = false, pointerX = 0, pointerY = 0, settled = false;
      const baseScale = Math.max(canvas.width / bitmap.width, canvas.height / bitmap.height);
      function geometry() {
        const scale = baseScale * zoom, width = bitmap.width * scale, height = bitmap.height * scale;
        const maxX = Math.max(0, (width - canvas.width) / 2), maxY = Math.max(0, (height - canvas.height) / 2);
        offsetX = Math.max(-maxX, Math.min(maxX, offsetX)); offsetY = Math.max(-maxY, Math.min(maxY, offsetY));
        return { width, height, x:(canvas.width-width)/2+offsetX, y:(canvas.height-height)/2+offsetY };
      }
      function draw() { const g=geometry(); ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(bitmap,g.x,g.y,g.width,g.height); }
      function movementScale() { const rect=canvas.getBoundingClientRect(); return rect.width ? canvas.width/rect.width : 1; }
      canvas.onpointerdown = event => { dragging=true;pointerX=event.clientX;pointerY=event.clientY;canvas.setPointerCapture(event.pointerId); };
      canvas.onpointermove = event => { if(!dragging)return;const factor=movementScale();offsetX+=(event.clientX-pointerX)*factor;offsetY+=(event.clientY-pointerY)*factor;pointerX=event.clientX;pointerY=event.clientY;draw(); };
      canvas.onpointerup = canvas.onpointercancel = () => { dragging=false; };
      canvas.onwheel = event => { event.preventDefault();zoom=Math.max(1,Math.min(3,zoom+(event.deltaY<0?.08:-.08)));zoomControl.value=String(Math.round(zoom*100));draw(); };
      zoomControl.value='100';zoomControl.oninput=()=>{zoom=Number(zoomControl.value)/100;draw();};
      modal.hidden=false; document.body.style.overflow='hidden'; draw();
      return await new Promise(resolve => {
        function cleanup(value) { if(settled)return;settled=true;modal.hidden=true;document.body.style.overflow='';canvas.onpointerdown=canvas.onpointermove=canvas.onpointerup=canvas.onpointercancel=canvas.onwheel=null;document.removeEventListener('keydown',onKey);bitmap.close();resolve(value); }
        function onKey(event){if(event.key==='Escape')cleanup(null)}
        cancelButton.onclick=()=>cleanup(null);modal.onclick=event=>{if(event.target===modal)cleanup(null)};document.addEventListener('keydown',onKey);
        useButton.onclick=()=>{const g=geometry(),size=192,out=document.createElement('canvas');out.width=size;out.height=size;const outCtx=out.getContext('2d'),ratio=size/canvas.width;outCtx.fillStyle='#fff';outCtx.fillRect(0,0,size,size);outCtx.imageSmoothingEnabled=true;outCtx.imageSmoothingQuality='high';outCtx.drawImage(bitmap,g.x*ratio,g.y*ratio,g.width*ratio,g.height*ratio);out.toBlob(blob=>{if(blob)cleanup(blob);else cleanup(null)},'image/png');};
      });
    };
  </script>`;
}

function renderProductosVendingCliente(deviceId, cfg, csrf) {
  const cards = cfg.productos.map((product, index) => `<article class="client-product">
    <div class="client-preview" style="--accent:${escaparHtml(product.color)}">${product.imagenUrl ? `<img src="${escaparHtml(product.imagenUrl)}" alt="${escaparHtml(product.nombre)}">` : escaparHtml(product.codigo)}</div>
    <div class="client-fields">
      <label>Producto<input name="name_${index}" value="${escaparHtml(product.nombre)}" maxlength="40" required></label>
      <div class="client-row"><label>Código físico<input value="${escaparHtml(product.codigo)}" disabled title="Sólo EVETEC puede modificar este código"></label><label>Precio ARS<input name="price_${index}" type="number" min="1" step="0.01" value="${Number(product.monto)}" required></label></div>
      <label>Stock<input name="stock_${index}" type="number" min="0" step="1" value="${Number(product.stock)}"></label>
      <label>Nueva imagen<input type="file" accept="image/png,image/jpeg,image/webp" data-client-upload="${index + 1}"></label>
      <small data-client-upload-status="${index + 1}">Al elegirla podrás encuadrarla y ajustar el zoom</small>
      <label class="client-check"><input name="enabled_${index}" type="checkbox" data-client-availability="${index + 1}" ${product.activo && Number(product.stock) > 0 ? "checked" : ""}> <span>${product.activo && Number(product.stock) > 0 ? "Disponible" : "Fuera de venta"}</span></label>
    </div></article>`).join("");
  return `${editorImagenVendingHtml()}<style>.client-products{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;max-height:72vh;overflow:auto;padding:3px}.client-product{display:grid;grid-template-columns:150px 1fr;gap:14px;padding:14px;border:1px solid var(--line);border-radius:16px;background:#071522}.client-preview{width:150px;height:150px;display:grid;place-items:center;overflow:hidden;border-radius:14px;background:var(--accent,#17324b);font-size:30px;font-weight:900}.client-preview img{width:100%;height:100%;object-fit:cover}.client-fields{display:grid;gap:9px}.client-row{display:grid;grid-template-columns:1fr 1fr;gap:9px}.client-check{display:flex;align-items:center;gap:8px}.client-check input{width:20px;height:20px}@media(max-width:1050px){.client-products{grid-template-columns:1fr}}@media(max-width:560px){.client-product{grid-template-columns:1fr}.client-preview{width:100%;height:auto;aspect-ratio:1}.client-row{grid-template-columns:1fr}}</style><h2>Productos, precios e imágenes</h2><p class="muted">Los cambios llegan automáticamente a la tableta. El código físico es de sólo lectura y únicamente puede cambiarlo EVETEC.</p>
    <form method="POST" action="/cliente/device/${encodeURIComponent(deviceId)}/update"><input type="hidden" name="csrf" value="${escaparHtml(csrf)}"><div class="client-products">${cards}</div><button>Guardar y actualizar tableta</button></form>
    <script>
    document.querySelectorAll('[data-client-upload]').forEach(input=>input.addEventListener('change',async()=>{
      const file=input.files&&input.files[0];if(!file)return;const slot=input.dataset.clientUpload;
      const status=document.querySelector('[data-client-upload-status="'+slot+'"]');input.disabled=true;status.textContent='Preparando editor...';
      try{const image=await window.editarImagenVending(file);if(!image){status.textContent='Cambio de imagen cancelado';input.disabled=false;input.value='';return}status.textContent='Subiendo '+Math.ceil(image.size/1024)+' KB...';
        const response=await fetch('/cliente/device/${encodeURIComponent(deviceId)}/vending-image/'+slot,{method:'PUT',headers:{'Content-Type':'image/png','X-CSRF-Token':'${escaparHtml(csrf)}'},body:image});
        const data=await response.json().catch(()=>({}));if(!response.ok||!data.ok)throw new Error(data.error||'No se pudo guardar');
        status.textContent='Imagen optimizada y guardada';const preview=input.closest('.client-product').querySelector('.client-preview');
        preview.innerHTML='<img alt="Vista previa">';preview.querySelector('img').src=URL.createObjectURL(image);input.disabled=false;input.value='';
      }catch(error){input.disabled=false;input.value='';status.textContent=error.message}
    }));
    document.querySelectorAll('[data-client-availability]').forEach(input=>input.addEventListener('change',async()=>{
      const stock=Number(input.closest('.client-product').querySelector('input[name^="stock_"]').value)||0;
      if(input.checked&&stock<=0){input.checked=false;alert('Cargá un stock mayor a cero antes de habilitar el producto.');return}
      input.disabled=true;try{const response=await fetch('/cliente/device/${encodeURIComponent(deviceId)}/vending-availability/'+input.dataset.clientAvailability,{method:'PUT',headers:{'Content-Type':'application/json','X-CSRF-Token':'${escaparHtml(csrf)}'},body:JSON.stringify({enabled:input.checked})});const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.error||'No se pudo actualizar');input.parentElement.querySelector('span').textContent=input.checked?'Disponible':'Fuera de venta'}catch(error){input.checked=!input.checked;alert(error.message)}finally{input.disabled=false}
    }))</script>`;
}

app.get("/cliente", (req, res) => {
  const allowedIds = req.clientAccount.deviceIds.filter(id => devices[id]);
  if (!allowedIds.length) return res.status(403).send("Esta cuenta todavía no tiene equipos asignados. Contactá a EVETEC.");
  const requested = String(req.query.device || "").trim().toUpperCase();
  const id = allowedIds.includes(requested) ? requested : allowedIds[0];
  const d = asegurarDevice(id);
  const cfg = d.tipo === "vending" ? d.configuracionVending : d.tipo === "gachapon" ? configuracionGachaponDevice(id) : configuracionServicioDevice(id);
  const live = payloadEstadisticasCliente(id);
  const events = eventosUsoDevice(id).slice(-30).reverse();
  const tabs = allowedIds.map(deviceId => `<a class="tab ${deviceId === id ? "active" : ""}" href="/cliente?device=${encodeURIComponent(deviceId)}"><i class="${devices[deviceId].online ? "on" : ""}"></i><span>${escaparHtml(nombreVisibleDevice(deviceId) || deviceId)}</span><small>${escaparHtml(deviceId)}</small></a>`).join("");
  const participantCards = live.participants.map(p => `<div class="card stat"><span>${escaparHtml(p.nombre)} · ${p.porcentaje.toLocaleString("es-AR", {maximumFractionDigits:2})}%</span><b data-participant="${escaparHtml(p.id)}">$${formatoDinero(p.total)}</b><small>neto acumulado, comisión MP proporcional</small></div>`).join("");
  const configRevisionField = `<input type="hidden" name="configRevision" value="${Number(d.configRevision || 0)}">`;
  const savedNotice = req.query.saved === "1" ? `<p role="status" style="color:var(--green)">Cambios guardados correctamente. El equipo los recibirá cuando esté conectado.</p>` : "";
  const configForm = d.tipo === "vending" ? renderProductosVendingCliente(id, cfg, req.clientCsrf) : `${savedNotice}${d.tipo === "gachapon" ? `
    <h2>Precios, tiempo y textos</h2>
    <p class="muted">Podés personalizar este equipo. El reparto y la cuenta de cobro los administra EVETEC.</p>
    <form method="POST" action="/cliente/device/${encodeURIComponent(id)}/update">
      <input type="hidden" name="csrf" value="${escaparHtml(req.clientCsrf)}">${configRevisionField}
      <div class="grid">
        <label style="grid-column:1/-1">Texto principal del equipo<input name="nombre" maxlength="60" value="${escaparHtml(cfg.nombre)}" required></label>
        <label style="grid-column:1/-1">Título en pantalla<input name="titulo" maxlength="40" value="${escaparHtml(cfg.titulo ?? "")}"></label>
        <label style="grid-column:1/-1">Mensaje<input name="mensaje" maxlength="100" value="${escaparHtml(cfg.mensaje ?? configGlobal.mensajeGlobal)}"></label>
        <label>Segundos por jugada<input name="segundosPorJugada" type="number" min="1" max="600" step="1" value="${Number(cfg.segundos_por_jugada ?? 30)}" required></label>
        ${cfg.planes.slice(0, Number(cfg.cantidad_opciones || 3)).map((plan,index)=>`<label>Precio · ${index+1} jugada${index ? "s" : ""}<input name="monto${index}" type="number" min="1" step="0.01" value="${Number(plan.monto)}" required></label>`).join("")}
      </div>
      <button>Guardar cambios</button>
    </form>` : `
    <h2>Precio, duración y textos</h2>
    <p class="muted">Podés personalizar este equipo. El reparto y la cuenta de cobro los administra EVETEC.</p>
    <form method="POST" action="/cliente/device/${encodeURIComponent(id)}/update">
      <input type="hidden" name="csrf" value="${escaparHtml(req.clientCsrf)}">${configRevisionField}
      <div class="grid">
        <label style="grid-column:1/-1">Texto principal del equipo<input name="nombre" maxlength="60" value="${escaparHtml(cfg.nombre)}" required></label>
        <label style="grid-column:1/-1">Descripción<input name="descripcion" maxlength="120" value="${escaparHtml(cfg.descripcion ?? "")}"></label>
        <label style="grid-column:1/-1">Mensaje<input name="mensaje" maxlength="100" value="${escaparHtml(cfg.mensaje ?? configGlobal.mensajeGlobal)}"></label>
        <label>Precio (ARS)<input name="monto" type="number" min="1" step="0.01" value="${Number(cfg.monto)}" required></label>
        <label>Minutos<input name="minutos" type="number" min="0" max="60" step="1" value="${Math.floor(Number(cfg.segundos)/60)}" required></label>
        <label>Segundos<input name="segundosServicio" type="number" min="0" max="59" step="1" value="${Number(cfg.segundos)%60}" required></label>
      </div>
      <button>Guardar cambios</button>
    </form>`}`;
  const rows = events.map(e => `<tr><td>${e.approved_epoch ? new Date(Number(e.approved_epoch)*1000).toLocaleString("es-AR") : "-"}</td><td>$${formatoDinero(Number(e.amount_cents||0)/100)}</td><td>$${formatoDinero(Number(e.mp_fee_cents||0)/100)}</td><td>${formatoTiempo(e.sold_seconds)}</td><td>${formatoTiempo(e.actual_seconds)}</td><td>${e.completed === false ? "Interrumpido" : "Completado"}</td></tr>`).join("");
  res.set("Cache-Control", "no-store");
  res.send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escaparHtml(cfg.nombre)} · EVETEC</title><style>:root{--bg:#06111e;--panel:#0d1d2c;--line:#29445c;--cyan:#35d5e4;--muted:#9bb1c4;--green:#31d17c;--yellow:#ffc84b}*{box-sizing:border-box}body{margin:0;background:linear-gradient(145deg,#071522,#04101b);color:#edf8ff;font-family:system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:1220px;margin:auto;padding:22px}.top{display:flex;justify-content:space-between;gap:16px;align-items:center;margin:18px 0}.brand{color:var(--cyan);font-size:12px;font-weight:900;letter-spacing:.16em}h1{margin:4px 0;font-size:clamp(26px,4vw,42px)}h2{margin-top:0}.muted,small{color:var(--muted)}.status{padding:10px 14px;border:1px solid var(--line);border-radius:999px;font-weight:800}.status i,.tab i{display:inline-block;width:9px;height:9px;border-radius:50%;background:#e95064;margin-right:7px}.status i.on,.tab i.on{background:var(--green);box-shadow:0 0 10px var(--green)}.tabs{display:flex;gap:9px;overflow:auto}.tab{min-width:190px;padding:12px;border:1px solid var(--line);border-radius:13px;color:white;text-decoration:none;display:grid;grid-template-columns:14px 1fr}.tab small{grid-column:2}.tab.active{border-color:var(--cyan);background:#113047}.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:13px;margin:18px 0}.card{background:var(--panel);border:1px solid var(--line);border-radius:17px;padding:20px}.stat span{display:block;color:#a9c2d6;text-transform:uppercase;font-size:11px;font-weight:850;letter-spacing:.07em}.stat b{font-size:28px;display:block;margin:8px 0}.columns{display:grid;grid-template-columns:1.2fr .8fr;gap:14px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:11px}label{display:grid;gap:7px;color:#a9c2d6;font-size:12px;text-transform:uppercase;font-weight:800}input{padding:12px;border-radius:10px;border:1px solid #35516a;background:#071522;color:white;font-size:17px}button{border:0;border-radius:10px;padding:12px 16px;background:var(--cyan);color:#03202a;font-weight:900;cursor:pointer;margin-top:14px}.readonly{display:flex;justify-content:space-between;gap:10px;border-bottom:1px solid var(--line);padding:10px 0}.table{overflow:auto;margin-top:14px}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:11px;border-bottom:1px solid var(--line);white-space:nowrap}th{color:var(--muted);font-size:11px;text-transform:uppercase}.logout{background:transparent;color:#bcd0df;border:1px solid var(--line);margin:0}@media(max-width:850px){.stats{grid-template-columns:repeat(2,1fr)}.columns{grid-template-columns:1fr}}@media(max-width:560px){main{padding:14px}.top{align-items:flex-start}.grid{grid-template-columns:1fr}.stats{gap:8px}.card{padding:15px}}</style></head><body><main><div class="tabs">${tabs}</div><header class="top"><div><div class="brand">EVETEC · PORTAL DEL CLIENTE</div><h1>${escaparHtml(cfg.nombre)}</h1><div class="muted">${escaparHtml(req.clientAccount.displayName)} · ${escaparHtml(id)}</div></div><form method="POST" action="/cliente/logout"><input type="hidden" name="csrf" value="${escaparHtml(req.clientCsrf)}"><button class="logout">Salir</button></form></header><div class="status"><i id="online-dot" class="${live.online ? "on" : ""}"></i><span id="online-label">${live.online ? "Equipo online" : "Equipo offline"}</span></div><section class="stats"><div class="card stat"><span>Recaudado</span><b id="total">$${formatoDinero(live.totalRecaudado)}</b></div><div class="card stat"><span>Pagos aprobados</span><b id="payments">${live.pagosAprobados}</b></div><div class="card stat"><span>Tiempo vendido</span><b id="sold">${formatoTiempo(live.segundosVendidos)}</b></div><div class="card stat"><span>Uso real</span><b id="used">${formatoTiempo(live.tiempoMotor)}</b></div>${participantCards}<div class="card stat"><span>Comisión MP real</span><b id="fees">$${formatoDinero(live.comisionesMp)}</b></div><div class="card stat"><span>Tasa efectiva MP</span><b id="rate">${live.tasaMpEfectiva.toLocaleString("es-AR",{minimumFractionDigits:2,maximumFractionDigits:2})}%</b></div><div class="card stat"><span>Neto tras MP</span><b id="net">$${formatoDinero(live.netoDespuesMp)}</b></div></section><section class="columns"><div class="card">${configForm}</div><aside class="card"><h2>Estado del equipo</h2><div class="readonly"><span>Última conexión</span><b id="last-seen">${live.ultimaConexion ? new Date(live.ultimaConexion).toLocaleString("es-AR") : "Nunca"}</b></div><div class="readonly"><span>Firmware</span><b>${escaparHtml(live.firmware)}</b></div><div class="readonly"><span>WiFi / señal</span><b>${escaparHtml(live.ssid)} ${live.rssi ? `(${live.rssi} dBm)` : ""}</b></div><div class="readonly"><span>Reparto</span><b>Solo lectura</b></div><p class="muted">Los porcentajes, vinculaciones y la cuenta receptora son administrados por EVETEC. Las cifras reflejan los pagos confirmados y sincronizados.</p></aside></section><section class="card" style="margin-top:14px"><h2>Servicios confirmados</h2><div class="table"><table><thead><tr><th>Fecha</th><th>Monto</th><th>Comisión MP</th><th>Vendido</th><th>Uso real</th><th>Estado</th></tr></thead><tbody>${rows || `<tr><td colspan="6">Todavía no hay servicios registrados.</td></tr>`}</tbody></table></div></section><script>const money=n=>'$'+Number(n||0).toLocaleString('es-AR',{maximumFractionDigits:2});const time=n=>{n=Number(n||0);const h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return h?h+'h '+m+'m':m?m+'m '+s+'s':s+'s'};async function refresh(){try{const r=await fetch('/cliente/device/${encodeURIComponent(id)}/live-stats',{cache:'no-store'});if(!r.ok)return;const x=await r.json();document.getElementById('online-dot').classList.toggle('on',x.online);document.getElementById('online-label').textContent=x.online?'Equipo online':'Equipo offline';document.getElementById('total').textContent=money(x.totalRecaudado);document.getElementById('payments').textContent=x.pagosAprobados;document.getElementById('sold').textContent=time(x.segundosVendidos);document.getElementById('used').textContent=time(x.tiempoMotor);document.getElementById('fees').textContent=money(x.comisionesMp);document.getElementById('net').textContent=money(x.netoDespuesMp);document.getElementById('rate').textContent=Number(x.tasaMpEfectiva).toLocaleString('es-AR',{minimumFractionDigits:2,maximumFractionDigits:2})+'%';document.getElementById('last-seen').textContent=x.ultimaConexion?new Date(x.ultimaConexion).toLocaleString('es-AR'):'Nunca';document.querySelectorAll('[data-participant]').forEach(el=>el.textContent=money(x.participantTotals[el.dataset.participant]||0))}catch(_){}}setInterval(refresh,5000)</script></main></body></html>`);
});

app.get("/cliente/device/:deviceId/live-stats", (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  if (!req.clientAccount.deviceIds.includes(id) || !devices[id]) return res.status(403).json({ ok: false, error: "device_forbidden" });
  res.set("Cache-Control", "no-store");
  res.json(payloadEstadisticasCliente(id));
});

app.put("/cliente/device/:deviceId/vending-image/:slot", express.raw({
  type: ["image/png", "image/jpeg", "image/webp"], limit: "700kb"
}), verificarCsrfCliente, async (req, res) => {
  try {
    const id = String(req.params.deviceId || "").trim().toUpperCase();
    const slot = Number(req.params.slot);
    if (!req.clientAccount.deviceIds.includes(id) || !devices[id]) return res.status(403).json({ ok: false, error: "Equipo no autorizado" });
    const d = asegurarDevice(id);
    if (d.tipo !== "vending" || !Number.isInteger(slot) || slot < 1 || slot > 36) return res.status(404).json({ ok: false, error: "Producto no encontrado" });
    if (!databaseReady || !databasePool) return res.status(503).json({ ok: false, error: "La base persistente no está disponible" });
    const mimeType = String(req.headers["content-type"] || "").split(";", 1)[0].toLowerCase();
    if (!mimeImagenVendingValido(req.body, mimeType)) return res.status(415).json({ ok: false, error: "Imagen inválida" });
    await databasePool.query(
      `INSERT INTO evetec_vending_images (device_id, slot, mime_type, image_data, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (device_id, slot) DO UPDATE SET mime_type = EXCLUDED.mime_type, image_data = EXCLUDED.image_data, updated_at = NOW()`,
      [id, slot, mimeType, req.body]
    );
    d.configuracionVending.version = Number(d.configuracionVending.version || 0) + 1;
    d.configuracionVending.productos[slot - 1].imagenUrl = `${PUBLIC_BASE_URL}/vending/image/${encodeURIComponent(id)}/${slot}?v=${d.configuracionVending.version}`;
    guardarDatos();
    res.json({ ok: true, slot, version: d.configuracionVending.version });
  } catch (err) {
    console.error("Error guardando imagen desde portal cliente:", err.message);
    res.status(500).json({ ok: false, error: "No se pudo guardar la imagen" });
  }
});

app.put("/cliente/device/:deviceId/vending-availability/:slot", verificarCsrfCliente, (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const slot = Number(req.params.slot);
  if (!req.clientAccount.deviceIds.includes(id) || !devices[id]) return res.status(403).json({ ok: false, error: "Equipo no autorizado" });
  const d = asegurarDevice(id);
  const product = d.tipo === "vending" && Number.isInteger(slot) ? d.configuracionVending.productos[slot - 1] : null;
  if (!product) return res.status(404).json({ ok: false, error: "Producto no encontrado" });
  const enabled = req.body.enabled === true;
  if (enabled && Number(product.stock) <= 0) return res.status(409).json({ ok: false, error: "Agregá stock antes de habilitar este producto" });
  product.activo = enabled;
  d.configuracionVending.version = Number(d.configuracionVending.version || 0) + 1;
  guardarDatos();
  res.json({ ok: true, slot, enabled: product.activo, version: d.configuracionVending.version });
});

app.post("/cliente/device/:deviceId/update", verificarCsrfCliente, async (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  if (!req.clientAccount.deviceIds.includes(id) || !devices[id]) return res.status(403).send("Equipo no autorizado.");
  if (devices[id].tipo === "vending") {
    const d = asegurarDevice(id);
    if (d.tipo === "vending") {
      const cfg = d.configuracionVending;
      cfg.productos.forEach((product, index) => {
        product.nombre = String(req.body[`name_${index}`] || product.nombre).trim().slice(0, 40) || product.nombre;
        const amount = Number(req.body[`price_${index}`]);
        const stock = Number(req.body[`stock_${index}`]);
        if (Number.isFinite(amount) && amount > 0) product.monto = Math.round(amount * 100) / 100;
        if (Number.isFinite(stock)) product.stock = Math.max(0, Math.floor(stock));
        product.activo = product.stock > 0 && req.body[`enabled_${index}`] === "on";
        // Physical code and productId are intentionally never read from this form.
      });
      cfg.version = Number(cfg.version || 0) + 1;
    }
    guardarDatos();
    return res.redirect(`/cliente?device=${encodeURIComponent(id)}`);
  }
  try {
    const d = asegurarDevice(id);
    const invalid = message => { throw Object.assign(new Error(message), { status: 400 }); };
    if (!["basic", "gachapon"].includes(d.tipo)) invalid("La configuración de este tipo de equipo debe realizarla EVETEC.");
    const cfg = d.tipo === "gachapon" ? configuracionGachaponDevice(id) : configuracionServicioDevice(id);
    const nextConfig = JSON.parse(JSON.stringify(cfg));
    const present = field => Object.prototype.hasOwnProperty.call(req.body, field);
    const numberField = (field, label, min, max, integer = false) => {
      if (!present(field)) return undefined;
      const raw = req.body[field];
      if (!["string", "number"].includes(typeof raw) || (typeof raw === "string" && !raw.trim())) invalid(`Completá ${label}.`);
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
        invalid(`${label} debe ser ${integer ? "un número entero" : "un número"} entre ${min} y ${max}.`);
      }
      return value;
    };
    const textField = (field, label, max, required = false) => {
      if (!present(field)) return;
      if (typeof req.body[field] !== "string") invalid(`${label} no es válido.`);
      const value = req.body[field].trim();
      if (value.length > max || (required && !value)) invalid(`${label} debe tener ${required ? "entre 1 y" : "como máximo"} ${max} caracteres.`);
      nextConfig[field] = value;
    };
    // Solo se copian los campos comerciales y de texto permitidos al cliente.
    // Destinatarios, credenciales y porcentajes nunca se toman del formulario.
    textField("nombre", "El texto principal", 60, true);
    textField("mensaje", "El mensaje", 100);
    if (d.tipo === "gachapon") {
      textField("titulo", "El título", 40);
      const seconds = numberField("segundosPorJugada", "Los segundos por jugada", 1, 600, true);
      if (seconds !== undefined) nextConfig.segundos_por_jugada = seconds;
      for (let index = 0; index < Number(cfg.cantidad_opciones || 3); index++) {
        const amount = numberField(`monto${index}`, `El precio de ${index + 1} jugada${index ? "s" : ""}`, 1, 100000000);
        if (amount !== undefined) nextConfig.planes[index].monto = Math.round(amount * 100) / 100;
      }
    } else {
      textField("descripcion", "La descripción", 120);
      const amount = numberField("monto", "El precio", 1, 100000000);
      if (amount !== undefined) nextConfig.monto = Math.round(amount * 100) / 100;
      const minutes = numberField("minutos", "Los minutos", 0, 60, true);
      const seconds = numberField("segundosServicio", "Los segundos", 0, 59, true);
      if (minutes !== undefined || seconds !== undefined) {
        const duration = (minutes ?? Math.floor(Number(cfg.segundos) / 60)) * 60 + (seconds ?? Number(cfg.segundos) % 60);
        if (duration < 1 || duration > 3600) invalid("La duración total debe estar entre 1 segundo y 60 minutos.");
        nextConfig.segundos = duration;
      }
    }
    await guardarConfiguracionEquipo(id, nextConfig, { expectedRevision: req.body.configRevision });
    res.redirect(`/cliente?device=${encodeURIComponent(id)}&saved=1`);
  } catch (error) {
    const requestedStatus = Number(error.status || error.statusCode);
    const status = [400, 409, 503].includes(requestedStatus) ? requestedStatus : 503;
    const message = [400, 409].includes(status) ? error.message : "No se pudo confirmar el guardado. Los cambios no se informarán como guardados hasta que el almacenamiento esté disponible. Intentá nuevamente.";
    if (status === 503) console.error("No se pudo guardar la configuración del cliente:", error.message);
    res.status(status).send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>No se guardaron los cambios · EVETEC</title></head><body style="font:17px system-ui;max-width:650px;margin:60px auto;padding:20px"><h1>No se guardaron los cambios</h1><p>${escaparHtml(message)}</p><p><a href="/cliente?device=${encodeURIComponent(id)}">Volver a cargar la configuración actual</a></p></body></html>`);
  }
});

// =====================================================
// ADMIN
// =====================================================

app.get("/", (req, res) => {
  res.redirect("/login");
});

app.get("/admin", (req, res) => {
  res.set("Cache-Control", "no-store");
  const requestedId = String(req.query.device || "").trim().toUpperCase();
  const deviceIds = Object.keys(devices).sort();
  const id = requestedId && devices[requestedId] ? requestedId : (devices[PROTOTYPE_DEVICE_ID] ? PROTOTYPE_DEVICE_ID : deviceIds[0]);
  const d = asegurarDevice(id);
  if (d.tipo === "vending") return res.redirect(`/admin/vending?device=${encodeURIComponent(id)}`);
  const cfg = d.tipo === "gachapon" ? configuracionGachaponDevice(id) : configuracionServicioDevice(id);
  const usageList = eventosUsoDevice(id);
  const stats = usageList.length ? statsDesdeUso(id) : (d.stats || statsIniciales());
  const ultimoPago = stats.ultimosPagos?.[0] || null;
  const ultimaConexion = d.ultimaConexion
    ? new Date(d.ultimaConexion).toLocaleString("es-AR")
    : "Nunca";
  const pagos = usageList.slice(-30).reverse();
  const backupConfirmedCount = Math.max(0, Number(d.backupConfirmedCount || 0));
  const paymentsSinceBackup = Math.max(0, usageList.length - backupConfirmedCount);
  const backupDue = paymentsSinceBackup >= 4000;
  const backupProgress = Math.min(100, (paymentsSinceBackup / 4000) * 100);
  const distributionError = String(req.query.dist_error || "");
  const participantCount = Math.max(1, Math.min(MAX_PARTICIPANTS, Number(d.cantidadParticipantes || 1)));
  const chargingParticipant = participantePrincipalParaCobro(d);
  const externalAccountReady = cuentaExternaLista(d);
  const paymentAccountReady = d.modoCobro === "evetec" ? Boolean(EVETEC_MP_TOKEN) : externalAccountReady;
  const paymentAccountName = d.modoCobro === "evetec"
    ? "EVETEC"
    : (chargingParticipant?.nombre || (d.ownerLinked ? "Cuenta dueña" : "Sin asignar"));
  const paymentAccountUserId = chargingParticipant?.userId || d.ownerUserId || null;
  const paymentAccountEmail = chargingParticipant?.email || d.ownerEmail || "";
  const participantRows = d.participantes.map((p, index) => {
    const linked = Boolean(p.linked && p.accessToken);
    const pending = index > 0 && d.participantLinkRequest?.participantId === p.id;
    const invitationUrl = pending && d.participantLinkRequest?.shareToken
      ? `${PUBLIC_BASE_URL}/vincular/${encodeURIComponent(id)}/${encodeURIComponent(p.id)}/${encodeURIComponent(d.participantLinkRequest.shareToken)}`
      : "";
    const accountControls = index === 0
      ? `<span class="pill ${EVETEC_MP_TOKEN ? "success" : "warning"}">${EVETEC_MP_TOKEN ? "Cuenta base lista" : "Falta credencial"}</span>`
      : `${pending
          ? `<span class="pill warning">QR pendiente: ${escaparHtml(d.participantLinkRequest.alias || p.nombre || p.id)}</span>`
          : `<span class="pill ${linked ? "success" : "muted"}">${linked ? "Cuenta vinculada" : "Sin vincular"}</span>`}
        <button class="mini-btn" type="button" data-participant-link="${p.id}">${pending ? "Reemplazar QR" : (linked ? "Cambiar cuenta" : "Generar QR")}</button>
        ${pending && invitationUrl ? `<button class="mini-btn" type="button" data-participant-share="${escaparHtml(invitationUrl)}">Copiar / enviar enlace</button>` : ""}
        ${pending ? `<button class="mini-btn danger-mini" type="button" data-participant-cancel="${p.id}">Cancelar QR</button>` : ""}
        ${linked ? `<button class="mini-btn danger-mini" type="button" data-participant-unlink="${p.id}">Desvincular cuenta</button>` : ""}`;
    return `
      <div class="participant-row" data-participant-row="${index + 1}" ${index >= participantCount ? "hidden" : ""}>
        <span class="participant-number">${index + 1}</span>
        <input name="participant_name_${index + 1}" maxlength="40" placeholder="Nombre del coparticipante" value="${escaparHtml(index === 0 ? "EVETEC" : p.nombre)}" ${index === 0 ? "readonly aria-label=\"EVETEC, participante fijo\"" : ""}>
        <div class="percent-input"><input name="participant_pct_${index + 1}" type="number" min="0" max="100" step="0.01" value="${Number(p.porcentaje)}"><span>%</span></div>
        <b>$${formatoDinero(Number(stats.participantTotals?.[p.id] || 0))}</b>
        <div class="participant-account">${accountControls}</div>
      </div>`;
  }).join("");
  const activeParticipantStats = d.participantes
    .slice(0, participantCount)
    .filter(participant => participant.nombre && Number(participant.porcentaje) > 0);
  const participantStatCards = activeParticipantStats.map(participant => `
      <div class="card stat"><span class="label">Ganancia ${escaparHtml(participant.nombre)}</span><b data-participant-total="${escaparHtml(participant.id)}">$${formatoDinero(Number(stats.participantTotals?.[participant.id] || 0))}</b><small>${Number(participant.porcentaje).toLocaleString("es-AR", { maximumFractionDigits: 2 })}% · comisión MP proporcional</small></div>`).join("");
  const mpEffectiveRate = Number(stats.totalRecaudado || 0) > 0
    ? Number(stats.comisionesMp || 0) * 100 / Number(stats.totalRecaudado || 0)
    : 0;
  const deviceTabs = deviceIds.map(deviceId => {
    const tabDevice = asegurarDevice(deviceId);
    const href = tabDevice.tipo === "vending" ? `/admin/vending?device=${encodeURIComponent(deviceId)}` : `/admin?device=${encodeURIComponent(deviceId)}`;
    return `<a class="device-tab ${deviceId === id ? "active" : ""}" href="${href}"><span class="tab-dot ${tabDevice.online ? "online-dot" : ""}"></span><span>${escaparHtml(nombreVisibleDevice(deviceId) || deviceId)}</span><small>${escaparHtml(deviceId)}</small></a>`;
  }).join("");
  const clientAccountRows = Object.values(clientAccounts).sort((a, b) => a.displayName.localeCompare(b.displayName)).map(account => `
    <tr>
      <td><b>${escaparHtml(account.displayName)}</b><br><span class="hint">${escaparHtml(account.username)}</span></td>
      <td>${account.deviceIds.map(deviceId => `<span class="pill muted">${escaparHtml(devices[deviceId] ? (nombreVisibleDevice(deviceId) || deviceId) : deviceId)}</span>`).join(" ") || "Sin equipos"}</td>
      <td><span class="pill ${account.active ? "success" : "warning"}">${account.active ? "Habilitado" : "Suspendido"}</span></td>
      <td><button class="mini-btn" type="button" data-client-edit="${escaparHtml(account.username)}" data-client-name="${escaparHtml(account.displayName)}" data-client-devices="${escaparHtml(account.deviceIds.join(","))}">Editar / clave nueva</button><form method="POST" action="/admin/client-account/toggle" style="display:inline"><input type="hidden" name="username" value="${escaparHtml(account.username)}"><button class="mini-btn ${account.active ? "danger-mini" : ""}" type="submit">${account.active ? "Suspender" : "Habilitar"}</button></form></td>
    </tr>`).join("");

  let pagosHtml = pagos.map(p => `
    <tr>
      <td>${escaparHtml(p.approved_epoch ? new Date(Number(p.approved_epoch) * 1000).toLocaleString("es-AR") : "Sin fecha")}</td>
      <td>${escaparHtml(p.payment_id || p.event_id || "-")}</td>
      <td>$${formatoDinero(Number(p.amount_cents || 0) / 100)}</td>
      <td>$${formatoDinero(Number(p.mp_fee_cents || 0) / 100)}</td>
      <td>${Number(p.amount_cents || 0) > 0 ? (Number(p.mp_fee_cents || 0) * 100 / Number(p.amount_cents)).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0,00"}%</td>
      <td>$${formatoDinero((Number(p.amount_cents || 0) - Number(p.mp_fee_cents || 0)) / 100)}</td>
      <td>${formatoTiempo(p.sold_seconds)}</td>
      <td>${formatoTiempo(p.actual_seconds)}</td>
      <td><span class="pill ${p.completed === false ? "warning" : "success"}">${p.completed === false ? "Interrumpido" : "Completado"}</span></td>
    </tr>
  `).join("");

  if (!pagosHtml) pagosHtml = `<tr><td colspan="9" class="empty">Todavía no hay servicios sincronizados desde este equipo.</td></tr>`;

  const serviceConfigHtml = d.tipo === "gachapon" ? `
        <h2>Configuración de la máquina de peluches</h2>
        <form method="POST" action="/admin/device/${encodeURIComponent(id)}/update">
          <input type="hidden" name="serviceForm" value="1">
          <input type="hidden" name="configRevision" value="${Number(d.configRevision || 0)}">
          <div class="switches">
            <label class="check"><input type="checkbox" name="activo" ${d.activo && cfg.activo ? "checked" : ""}> Equipo habilitado</label>
            <label class="check"><input type="checkbox" name="mantenimiento" ${d.modoMantenimiento ? "checked" : ""}> Modo mantenimiento</label>
          </div>
          <div class="form-grid">
            <div class="field wide"><label>Nombre visible y de la pestaña</label><input name="nombre" value="${escaparHtml(cfg.nombre)}" maxlength="60" required></div>
            <div class="field"><label>Opciones visibles</label><select name="cantidadOpciones">${[1,2,3].map(n => `<option value="${n}" ${Number(cfg.cantidad_opciones || 3) === n ? "selected" : ""}>${n} opción${n > 1 ? "es" : ""}</option>`).join("")}</select></div>
            <div class="field"><label>Funcionamiento del relé</label><select name="modoActivacion"><option value="tiempo" ${cfg.modo_activacion !== "pulsos" ? "selected" : ""}>Tiempo por jugada + botón START</option><option value="pulsos" ${cfg.modo_activacion === "pulsos" ? "selected" : ""}>Pulsos automáticos para cargar créditos</option></select></div>
            <div class="field"><label>Segundos encendido por jugada</label><input name="segundosPorJugada" type="number" min="1" max="600" step="1" value="${Number(cfg.segundos_por_jugada || 30)}" required></div>
            <div class="field"><label>Duración de cada pulso (ms)</label><input name="pulsoMotorMs" type="number" min="100" max="10000" step="50" value="${Number(cfg.pulso_motor_ms || 500)}" required></div>
            <div class="field"><label>Pausa entre pulsos (ms)</label><input name="pausaPremiosMs" type="number" min="0" max="10000" step="50" value="${Number(cfg.pausa_premios_ms || 650)}" required></div>
            <div class="field"><label>Título en pantalla</label><input name="titulo" value="${escaparHtml(cfg.titulo ?? "ATRAPÁ TU PELUCHE")}" maxlength="40"></div>
            <div class="field wide"><label>Mensaje</label><input name="mensaje" value="${escaparHtml(cfg.mensaje ?? "Elegí tus jugadas y pagá con QR")}" maxlength="100"></div>
          </div>
          <h3>Precios por cantidad de jugadas</h3>
          <div class="plan-grid">${[0,1,2].map(index => { const p = cfg.planes[index]; return `<div class="plan-card"><b>${index + 1} jugada${index ? "s" : ""}</b><label>Precio (ARS)<input name="monto${index}" type="number" min="1" step="0.01" value="${Number(p.monto)}" required></label><label>Texto breve<input name="etiqueta${index}" value="${escaparHtml(p.etiqueta || "Elegir y pagar")}" maxlength="28"></label></div>`; }).join("")}</div>
          <p class="hint"><b>Tiempo por jugada:</b> el pago deja créditos disponibles; cada START consume uno y mantiene el relé encendido durante los segundos indicados. <b>Pulsos:</b> el pago envía automáticamente un pulso por crédito para que la electrónica original administre las partidas.</p>
          <div class="actions"><button class="btn primary" type="submit">Guardar cambios</button></div>
        </form>` : `
        <h2>Configuración del servicio</h2>
        <form method="POST" action="/admin/device/${encodeURIComponent(id)}/update">
          <input type="hidden" name="serviceForm" value="1">
          <input type="hidden" name="configRevision" value="${Number(d.configRevision || 0)}">
          <div class="switches">
            <label class="check"><input type="checkbox" name="activo" ${d.activo && cfg.activo ? "checked" : ""}> Equipo habilitado</label>
            <label class="check"><input type="checkbox" name="mantenimiento" ${d.modoMantenimiento ? "checked" : ""}> Modo mantenimiento</label>
            <label class="check"><input type="checkbox" name="preinicioHabilitado" ${cfg.preinicioHabilitado !== false ? "checked" : ""}> Espera antes de encender</label>
          </div>
          <div class="form-grid">
            <div class="field wide"><label>Nombre visible</label><input name="nombre" value="${escaparHtml(cfg.nombre)}" maxlength="60" required></div>
            <div class="field"><label>Precio (ARS)</label><input name="monto" type="number" min="1" step="0.01" value="${Number(cfg.monto)}" required></div>
            <div class="field"><label>Duración: minutos</label><input name="minutos" type="number" min="0" max="60" value="${Math.floor(Number(cfg.segundos) / 60)}" required></div>
            <div class="field"><label>Duración: segundos</label><input name="segundosServicio" type="number" min="0" max="59" value="${Number(cfg.segundos) % 60}" required></div>
            <div class="field"><label>Espera antes de encender (segundos)</label><input name="preinicioSegundos" type="number" min="0" max="120" value="${Number(cfg.preinicioSegundos)}" required></div>
            <div class="field wide"><label>Descripción</label><input name="descripcion" value="${escaparHtml(cfg.descripcion)}" maxlength="120"></div>
            <div class="field wide"><label>Mensaje</label><input name="mensaje" value="${escaparHtml(cfg.mensaje ?? configGlobal.mensajeGlobal)}" maxlength="100"></div>
          </div>
          <div class="actions"><button class="btn primary" type="submit">Guardar cambios</button></div>
        </form>`;

  res.send(`<!doctype html>
  <html lang="es">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>EVETEC | Gestión de módulos</title>
    <style>
      :root{color-scheme:dark;--bg:#07111f;--panel:#101d2d;--panel2:#142438;--line:#263a50;--text:#f4f8fb;--muted:#91a4b7;--cyan:#27d3e2;--green:#38d987;--red:#ff6474;--yellow:#ffc857}
      *{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:radial-gradient(circle at 80% 0,#12324a 0,transparent 34%),var(--bg);color:var(--text);font:15px Inter,Segoe UI,Arial,sans-serif}
      main{width:min(1120px,calc(100% - 32px));margin:auto;padding:34px 0 60px}.top{display:flex;justify-content:space-between;gap:24px;align-items:center;margin-bottom:24px}
      .brand{font-size:13px;letter-spacing:.22em;color:var(--cyan);font-weight:800}.top h1{margin:7px 0 5px;font-size:clamp(27px,4vw,42px)}.sub,.hint{color:var(--muted)}
      .status{display:flex;align-items:center;gap:9px;background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:10px 15px;font-weight:700}.dot{width:9px;height:9px;border-radius:50%;background:${d.online ? "var(--green)" : "var(--red)"};box-shadow:0 0 12px currentColor}
      .stats,.columns{display:grid;gap:16px}.stats{grid-template-columns:repeat(4,1fr);margin-bottom:16px}.columns{grid-template-columns:1.25fr .75fr}.card{background:linear-gradient(145deg,var(--panel),#0c1826);border:1px solid var(--line);border-radius:18px;padding:22px;box-shadow:0 16px 45px #0004}.stat b{display:block;font-size:25px;margin-top:8px}.stat small{display:block;margin-top:8px;color:var(--muted);font-size:11px}.label{font-size:12px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);font-weight:700}
      h2{margin:0 0 18px;font-size:20px}h3{margin:25px 0 12px;color:var(--cyan);font-size:14px;text-transform:uppercase;letter-spacing:.08em}.form-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:15px}.field{display:flex;flex-direction:column;gap:7px}.wide{grid-column:1/-1}label{font-weight:650}input,select{width:100%;background:#091522;color:var(--text);border:1px solid var(--line);border-radius:10px;padding:11px 12px;font:inherit;outline:none}input:focus,select:focus{border-color:var(--cyan)}
      .switches{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:20px}.check{display:flex;align-items:center;gap:9px;background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:11px 13px}.check input{width:auto;margin:0}.actions{display:flex;flex-wrap:wrap;gap:9px;margin-top:20px}.btn{display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:10px;padding:11px 15px;text-decoration:none;font-weight:800;cursor:pointer}.primary{background:var(--cyan);color:#03141a}.secondary{background:#20344a;color:var(--text);border:1px solid #34506d}.danger{background:#421d29;color:#ffb3bc;border:1px solid #7b3041}
      .owner{background:var(--panel2);border:1px solid var(--line);border-radius:14px;padding:16px}.owner-line{display:flex;justify-content:space-between;gap:12px;margin:8px 0}.pill{display:inline-block;border-radius:999px;padding:4px 9px;font-size:12px;font-weight:800}.success{background:#123d2d;color:#70f0ad}.muted{background:#293746;color:#b9c7d5}.warning{background:#493b18;color:#ffe08a}
      .backup{margin-bottom:16px;border-color:${backupDue ? "var(--yellow)" : "var(--line)"};background:${backupDue ? "linear-gradient(145deg,#352c14,#171b20)" : "linear-gradient(145deg,var(--panel),#0c1826)"}}.backup-head{display:flex;justify-content:space-between;align-items:flex-start;gap:18px}.backup h2{margin-bottom:7px}.progress{height:10px;border-radius:999px;background:#07111f;overflow:hidden;margin-top:16px}.progress span{display:block;height:100%;width:${backupProgress}%;background:${backupDue ? "var(--yellow)" : "var(--cyan)"};border-radius:inherit}.backup-alert{color:var(--yellow);font-weight:850}
      .test-mode{display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:16px;border-color:${d.registroVentasHabilitado !== false ? "#216846" : "var(--yellow)"};background:${d.registroVentasHabilitado !== false ? "linear-gradient(145deg,#102a22,#0c1826)" : "linear-gradient(145deg,#352c14,#171b20)"}}.test-mode h2{margin-bottom:6px}.test-mode form{flex:0 0 auto}.test-mode .btn{min-width:210px}@media(max-width:650px){.test-mode{align-items:stretch;flex-direction:column}.test-mode form,.test-mode .btn{width:100%}}
      .distribution{margin-bottom:16px}.participant-head,.participant-row{display:grid;grid-template-columns:34px minmax(150px,1fr) 120px 125px minmax(190px,auto);gap:10px;align-items:center}.participant-head{color:var(--muted);font-size:11px;text-transform:uppercase;font-weight:800;padding:0 0 7px}.participant-row{margin:8px 0}.participant-number{width:28px;height:28px;display:grid;place-items:center;border-radius:50%;background:var(--panel2);color:var(--cyan);font-weight:900}.percent-input{position:relative}.percent-input input{padding-right:32px}.percent-input span{position:absolute;right:12px;top:12px;color:var(--muted)}.distribution-note{border-left:3px solid var(--yellow);padding:10px 13px;margin-top:17px;background:#493b1833;color:#ffe7a7}.form-error{background:#4d1d26;border:1px solid #8f3445;color:#ffc1c8;padding:12px;border-radius:10px;margin-bottom:14px}.participant-account{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.mini-btn{border:1px solid #34506d;background:#20344a;color:var(--text);padding:7px 9px;border-radius:8px;font-weight:750;cursor:pointer}.danger-mini{background:#421d29;color:#ffb3bc;border-color:#7b3041}
      .device-tabs{display:flex;gap:10px;overflow:auto;margin:0 0 18px;padding:3px}.device-tab{min-width:205px;display:grid;grid-template-columns:10px 1fr;gap:2px 9px;align-items:center;padding:12px 14px;border:1px solid var(--line);border-radius:13px;background:#0b1725;color:var(--text);text-decoration:none}.device-tab.active{border-color:var(--cyan);background:#123047;box-shadow:0 0 0 1px #27d3e244}.device-tab small{grid-column:2;color:var(--muted);font-size:10px}.tab-dot{width:8px;height:8px;border-radius:50%;background:var(--red)}.online-dot{background:var(--green);box-shadow:0 0 9px var(--green)}.participant-picker{display:flex;align-items:center;justify-content:space-between;gap:16px;background:var(--panel2);padding:14px;border-radius:12px;margin:16px 0}.participant-picker select{width:150px}.mp-rate{color:var(--yellow)!important}.country-note{margin-top:16px;padding:14px;border:1px solid #31516c;border-radius:12px;background:#0a2032}.country-note b{color:var(--cyan)}
      details.module-add{margin-top:16px}details.module-add summary{cursor:pointer;font-weight:800;color:var(--cyan)}.new-device-form{display:grid;grid-template-columns:1fr 180px auto;gap:10px;margin-top:16px;align-items:end}
      .plan-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.plan-card{display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid var(--line);border-radius:13px;background:var(--panel2)}.plan-card>b{color:var(--cyan);font-size:16px}.plan-card label{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--muted)}
      table{width:100%;border-collapse:collapse}th,td{padding:12px 10px;border-bottom:1px solid var(--line);text-align:left}th{color:var(--muted);font-size:12px;text-transform:uppercase}.table-wrap{overflow:auto}.empty{text-align:center;color:var(--muted);padding:25px}.footer{margin-top:14px;color:var(--muted);font-size:12px}
      @media(max-width:900px){.stats{grid-template-columns:repeat(2,1fr)}.columns{grid-template-columns:1fr}.top{align-items:flex-start;flex-direction:column}.participant-head{display:none}.participant-row{grid-template-columns:34px 1fr 110px}.participant-row>b,.participant-account{grid-column:2/-1}.new-device-form{grid-template-columns:1fr}}@media(max-width:650px){.plan-grid{grid-template-columns:1fr}}@media(max-width:520px){.form-grid{grid-template-columns:1fr}.wide{grid-column:auto}.stats{grid-template-columns:1fr 1fr}.card{padding:17px}.participant-row{grid-template-columns:30px 1fr}.percent-input,.participant-row>b,.participant-account{grid-column:2}}
    </style>
  </head>
  <body><main>
    <nav class="device-tabs" aria-label="Módulos">${deviceTabs}</nav>
    <header class="top">
      <div><div class="brand">EVETEC AUTOMOTIVE</div><h1>${escaparHtml(cfg.nombre || "Equipo QR")}</h1><div class="sub">Panel independiente del módulo <b>${id}</b></div></div>
      <div class="actions"><div class="status"><span class="dot"></span>${d.online ? "Equipo online" : "Equipo offline"}</div><a class="btn secondary" href="/logout">Cerrar sesión</a></div>
    </header>

    <section class="card test-mode">
      <div><h2>${d.registroVentasHabilitado !== false ? "Registro de ventas activo" : "Modo prueba activo"}</h2><div class="${d.registroVentasHabilitado !== false ? "hint" : "backup-alert"}">${d.registroVentasHabilitado !== false ? "Los próximos pagos aprobados sumarán ganancias, usos y respaldo." : "Los próximos cobros accionarán el equipo, pero no se guardarán como ventas ni usos reales."}</div></div>
      <form method="POST" action="/admin/device/${encodeURIComponent(id)}/toggle-sales-log"><button class="btn ${d.registroVentasHabilitado !== false ? "danger" : "primary"}" type="submit">${d.registroVentasHabilitado !== false ? "Activar modo prueba" : "Reactivar ventas reales"}</button></form>
    </section>

    <section class="card backup">
      <div class="backup-head"><div><h2>${backupDue ? "Respaldo externo requerido" : "Respaldo local del equipo"}</h2><div class="${backupDue ? "backup-alert" : "hint"}">${backupDue ? `Ya se acumularon ${paymentsSinceBackup} pagos desde el ultimo respaldo. Descarga el CSV y confirmalo.` : `${paymentsSinceBackup} de 4.000 pagos para el proximo aviso de respaldo.`}</div></div><span class="pill ${backupDue ? "warning" : "success"}">${usageList.length} guardados</span></div>
      <div class="progress"><span></span></div>
      <div class="actions"><a class="btn secondary" href="/admin/device/${encodeURIComponent(id)}/usage-backup.csv">Descargar respaldo CSV</a>${backupDue ? `<form method="POST" action="/admin/device/${encodeURIComponent(id)}/backup-confirm"><button class="btn primary" type="submit">Marcar respaldo realizado</button></form>` : ""}</div>
    </section>

    <section class="stats">
      <div class="card stat"><span class="label">Recaudado</span><b>$${formatoDinero(stats.totalRecaudado)}</b></div>
      <div class="card stat"><span class="label">Pagos aprobados</span><b>${stats.pagosAprobados || 0}</b></div>
      <div class="card stat"><span class="label">Tiempo vendido</span><b>${formatoTiempo(stats.segundosVendidos)}</b></div>
      <div class="card stat"><span class="label">Uso real</span><b>${formatoTiempo(stats.tiempoMotor)}</b></div>
      ${participantStatCards}
      <div class="card stat"><span class="label">Comisión MP real</span><b id="mp-fees">$${formatoDinero(stats.comisionesMp)}</b></div>
      <div class="card stat"><span class="label">Tasa efectiva MP</span><b class="mp-rate" id="mp-rate">${mpEffectiveRate.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%</b></div>
      <div class="card stat"><span class="label">Neto tras MP</span><b id="net-after-mp">$${formatoDinero(stats.netoDespuesMp)}</b></div>
    </section>

    <section class="card distribution">
      <h2>Reparto entre coparticipantes</h2>
      <p class="hint">Los porcentajes se congelan en cada venta. La última columna acumula el neto asignado a cada participante.</p>
      <div class="distribution-note"><b>Las vinculaciones quedan guardadas.</b> Podés cambiar porcentajes, alias y responsable de comisión todas las veces que necesites sin volver a escanear. Una autorización sólo se elimina mediante “Desvincular cuenta”.</div>
      ${distributionError ? `<div class="form-error">${escaparHtml(distributionError)}</div>` : ""}
      <form method="POST" action="/admin/device/${encodeURIComponent(id)}/distribution-update" id="distribution-form">
        <div class="participant-picker"><div><b>Participantes totales, incluyendo EVETEC</b><div class="hint">EVETEC siempre ocupa el primer lugar. Podés configurar hasta ocho participantes por módulo.</div></div><select name="participantCount" id="participant-count">${PARTICIPANT_NUMBERS.map(count => `<option value="${count}" ${count === participantCount ? "selected" : ""}>${count} participante${count > 1 ? "s" : ""}</option>`).join("")}</select></div>
        <label class="check auto-share"><input type="checkbox" id="auto-distribution" checked> Ajustar automáticamente los demás porcentajes para completar 100% <span class="hint">Desmarcá para redondear o editar todo manualmente.</span></label>
        <div class="participant-head"><span>#</span><span>Alias</span><span>Participación</span><span>Neto acumulado</span><span>Cuenta Mercado Pago</span></div>
        ${participantRows}
        <div class="distribution-note"><b>Comisión Mercado Pago: reparto proporcional fijo.</b> Cada participante absorbe la comisión según su porcentaje; esta regla no puede cambiarse individualmente.</div>
        <div class="hint" style="margin-top:12px">La cuenta de cobro y la participación EVETEC se determinan automáticamente con los porcentajes configurados arriba.</div>
        <div class="distribution-note">Este reparto es una liquidación contable. Mercado Pago estándar transfiere automáticamente solo entre vendedor y marketplace; los pagos 1:N requieren habilitación comercial especial.</div>
        <div class="actions"><button class="btn primary" type="submit">Guardar reparto</button></div>
      </form>
    </section>

    <section class="columns">
      <div class="card">
        ${req.query.saved === "1" ? '<p role="status" style="color:var(--green)">Cambios guardados correctamente.</p>' : ""}
        ${serviceConfigHtml}
      </div>

      <aside class="card">
        <h2>Cuenta de cobro Mercado Pago</h2>
        <div class="owner">
          <div class="owner-line"><span>Cuenta EVETEC base</span><span class="pill ${EVETEC_MP_TOKEN ? "success" : "warning"}">${EVETEC_MP_TOKEN ? "Lista para cobrar" : "Falta credencial"}</span></div>
          <div class="owner-line"><span>Cuenta seleccionada</span><b>${escaparHtml(paymentAccountName)}</b></div>
          <div class="owner-line"><span>Estado operativo</span><span class="pill ${paymentAccountReady ? "success" : "warning"}">${paymentAccountReady ? "Lista para cobrar" : "Falta vincular"}</span></div>
          <div class="owner-line"><span>Usuario MP</span><b>${escaparHtml(paymentAccountUserId || "No asignado")}</b></div>
          <div class="owner-line"><span>Correo</span><b>${escaparHtml(paymentAccountEmail || "No informado")}</b></div>
        </div>
        <p class="hint">Las cuentas de los coparticipantes se administran en sus respectivas filas. Cambiar el reparto no modifica ninguna autorización.</p>
        ${!chargingParticipant && d.modoCobro !== "evetec" ? `<div class="actions"><a class="btn primary" href="/oauth/link/${encodeURIComponent(id)}">${d.ownerLinked ? "Cambiar cuenta dueña heredada" : "Vincular cuenta dueña"}</a>${d.ownerLinked ? `<form method="POST" action="/unlink-owner/${encodeURIComponent(id)}" data-owner-unlink><input type="hidden" name="confirmation" value=""><button class="btn danger" type="submit">Desvincular</button></form>` : ""}</div>` : ""}
        <h3>Estado del equipo</h3>
        <div class="owner-line"><span>Última conexión</span><b>${escaparHtml(ultimaConexion)}</b></div>
        <div class="owner-line"><span>Salida</span><b>GPIO 40</b></div>
        <div class="owner-line"><span>Mercado</span><b>${d.paisOperacion === "BR" ? "Brasil" : "Argentina"}</b></div>
        <div class="owner-line"><span>Moneda</span><b>${escaparHtml(monedaDevice(id))}</b></div>
        <div class="owner-line"><span>Firmware</span><b>${escaparHtml(d.telemetria?.firmware || "Sin informar")}</b></div>
        <div class="owner-line"><span>WiFi / señal</span><b>${escaparHtml(d.telemetria?.ssid || "-")} ${Number(d.telemetria?.rssi || 0) ? `(${Number(d.telemetria.rssi)} dBm)` : ""}</b></div>
        <div class="owner-line"><span>Registros locales</span><b>${Number(d.telemetria?.localSales || 0)}</b></div>
        <div class="country-note"><b>PIX / Brasil</b><div class="hint">La plataforma está preparada para separar el mercado por módulo. PIX se habilita al vincular una cuenta Mercado Pago Brasil compatible; una cuenta argentina no puede cobrar PIX directamente.</div></div>
      </aside>
    </section>

    <section class="card" style="margin-top:16px"><h2>Servicios confirmados por el equipo</h2><p class="hint">La tasa mostrada es el porcentaje real descontado en cada transacción, no una estimación.</p><div class="table-wrap"><table><thead><tr><th>Fecha</th><th>Pago</th><th>Monto</th><th>Comisión MP</th><th>% MP real</th><th>Neto MP</th><th>Vendido</th><th>Uso real</th><th>Estado</th></tr></thead><tbody>${pagosHtml}</tbody></table></div></section>
    <section class="card" style="margin-top:16px">
      <h2>Accesos de clientes</h2>
      <p class="hint">Cada cliente ve únicamente sus módulos y sus datos en vivo. Puede cambiar precios y tiempos; reparto, cuentas Mercado Pago, mantenimiento, respaldos y registro de ventas siguen siendo exclusivos de EVETEC.</p>
      <form method="POST" action="/admin/client-account/save" id="client-account-form">
        <input type="hidden" name="originalUsername" id="client-original-username">
        <div class="form-grid">
          <div class="field"><label>Nombre del cliente</label><input name="displayName" id="client-display-name" maxlength="60" required></div>
          <div class="field"><label>Usuario</label><input name="username" id="client-username" pattern="[A-Za-z0-9._-]{3,48}" autocomplete="off" required></div>
          <div class="field wide"><label>Contraseña <span class="hint">(obligatoria al crear; en blanco conserva la actual)</span></label><div style="display:flex;gap:8px"><input name="password" id="client-password" type="password" minlength="10" autocomplete="new-password" style="flex:1"><button class="mini-btn" type="button" id="generate-client-password">Generar</button></div></div>
          <div class="field wide"><label>Equipos asignados <span class="hint">(marcar agrega; desmarcar quita)</span></label><div class="switches">${deviceIds.map(deviceId => `<label class="check"><input type="checkbox" name="deviceIds" value="${escaparHtml(deviceId)}" data-client-device="${escaparHtml(deviceId)}"> ${escaparHtml(nombreVisibleDevice(deviceId) || deviceId)}</label>`).join("")}</div></div>
        </div>
        <div class="actions"><button class="btn primary" type="submit">Guardar acceso</button><a class="btn secondary" href="/login" target="_blank" rel="noopener">Abrir acceso unificado</a></div>
      </form>
      <div class="table-wrap" style="margin-top:16px"><table><thead><tr><th>Cliente</th><th>Equipos</th><th>Estado</th><th>Acciones</th></tr></thead><tbody>${clientAccountRows || `<tr><td colspan="4" class="empty">Todavía no hay accesos de clientes.</td></tr>`}</tbody></table></div>
    </section>
    <details class="card module-add"><summary>+ Incorporar otro módulo</summary><form class="new-device-form" method="POST" action="/admin/device/add"><div class="field"><label>Identificador único</label><input name="deviceId" placeholder="PELUCHE_001" pattern="[A-Za-z0-9_-]{3,40}" required></div><div class="field"><label>Tipo</label><select name="tipo"><option value="basic">Servicio temporizado</option><option value="gachapon">Máquina de peluches / premios</option><option value="arcade">Arcade / créditos</option><option value="vending">Expendedora con productos</option><option value="premium">Planes múltiples</option></select></div><button class="btn primary" type="submit">Crear módulo</button></form></details>
    <div class="footer">Los cambios de precio y tiempos son consultados automáticamente por la pantalla. Base: ${escaparHtml(PUBLIC_BASE_URL)}</div>
      <script>
      const participantCount=document.getElementById('participant-count');
      const autoDistribution=document.getElementById('auto-distribution');
      const clientForm=document.getElementById('client-account-form');
      document.getElementById('generate-client-password').addEventListener('click',()=>{const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';const bytes=crypto.getRandomValues(new Uint8Array(16));const value=[...bytes].map(byte=>chars[byte%chars.length]).join('');const input=document.getElementById('client-password');input.type='text';input.value=value;input.focus();input.select()});
      document.querySelectorAll('[data-client-edit]').forEach(button=>button.addEventListener('click',()=>{document.getElementById('client-original-username').value=button.dataset.clientEdit;document.getElementById('client-username').value=button.dataset.clientEdit;document.getElementById('client-display-name').value=button.dataset.clientName;document.getElementById('client-password').value='';const assigned=new Set(button.dataset.clientDevices.split(',').filter(Boolean));document.querySelectorAll('[data-client-device]').forEach(input=>input.checked=assigned.has(input.value));clientForm.scrollIntoView({behavior:'smooth',block:'center'})}));
      let balancingPercentages=false;
      function syncParticipantRows(){const count=Number(participantCount.value);document.querySelectorAll('[data-participant-row]').forEach(row=>{const number=Number(row.dataset.participantRow);const visible=number<=count;row.hidden=!visible;row.querySelectorAll('input').forEach(input=>input.disabled=!visible)})}
      function activePercentageInputs(){return [...document.querySelectorAll('input[name^="participant_pct_"]')].filter(input=>!input.disabled)}
      function percentageText(value){return (Math.round(value*100)/100).toFixed(2).replace(/\\.00$/,'')}
      function equalizePercentages(){const inputs=activePercentageInputs();if(!inputs.length)return;balancingPercentages=true;const base=Math.floor(10000/inputs.length)/100;let used=0;inputs.forEach((input,index)=>{const value=index===inputs.length-1?100-used:base;input.value=percentageText(value);used=Math.round((used+value)*100)/100});balancingPercentages=false}
      function rebalanceFrom(changed){if(balancingPercentages||!autoDistribution.checked)return;const inputs=activePercentageInputs();if(inputs.length===1){changed.value='100';return}const selected=Math.max(0,Math.min(100,Number(changed.value)||0));const others=inputs.filter(input=>input!==changed);const base=Math.floor(((100-selected)/others.length)*100)/100;balancingPercentages=true;changed.value=percentageText(selected);let used=selected;others.forEach((input,index)=>{const value=index===others.length-1?Math.max(0,100-used):base;input.value=percentageText(value);used=Math.round((used+value)*100)/100});balancingPercentages=false}
      participantCount.addEventListener('change',()=>{syncParticipantRows();if(autoDistribution.checked)equalizePercentages()});document.querySelectorAll('input[name^="participant_name_"]').forEach(input=>input.addEventListener('input',syncParticipantRows));document.querySelectorAll('input[name^="participant_pct_"]').forEach(input=>input.addEventListener('input',()=>rebalanceFrom(input)));autoDistribution.addEventListener('change',()=>{if(autoDistribution.checked)equalizePercentages()});syncParticipantRows();
      document.querySelectorAll('[data-participant-link]').forEach(button=>button.addEventListener('click',async()=>{const row=button.closest('[data-participant-row]');const alias=row.querySelector('input[name^="participant_name_"]').value.trim();if(!alias){alert('Escribí primero el alias del participante.');return}button.disabled=true;button.textContent='Enviando...';try{const response=await fetch('/admin/device/${encodeURIComponent(id)}/participant-link-request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({participantId:button.dataset.participantLink,alias})});const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.error||'No se pudo generar el QR');location.reload()}catch(error){button.disabled=false;button.textContent='Generar QR';alert(error.message)}}));
      document.querySelectorAll('[data-participant-cancel]').forEach(button=>button.addEventListener('click',async()=>{if(!confirm('¿Cancelar este QR? Dejará de mostrarse en el módulo y ya no podrá completar la vinculación.'))return;button.disabled=true;const response=await fetch('/admin/device/${encodeURIComponent(id)}/participant-link-cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({participantId:button.dataset.participantCancel})});const data=await response.json().catch(()=>({}));if(response.ok&&data.ok)location.reload();else{button.disabled=false;alert(data.error||'No se pudo cancelar el QR.')}}));
      document.querySelectorAll('[data-participant-share]').forEach(button=>button.addEventListener('click',async()=>{const url=button.dataset.participantShare;try{if(navigator.share){await navigator.share({title:'Vinculación Mercado Pago',text:'Abrí este enlace para vincular tu cuenta al equipo ${encodeURIComponent(id)}.',url});return}await navigator.clipboard.writeText(url);button.textContent='Enlace copiado';setTimeout(()=>button.textContent='Copiar / enviar enlace',1800)}catch(error){if(error&&error.name==='AbortError')return;prompt('Copiá y enviá este enlace al participante:',url)}}));
      document.querySelectorAll('[data-participant-unlink]').forEach(button=>button.addEventListener('click',async()=>{const confirmation=prompt('Esta acción borra la autorización guardada. Escribí DESVINCULAR para confirmar:');if(String(confirmation||'').trim().toUpperCase()!=='DESVINCULAR')return;button.disabled=true;const response=await fetch('/admin/device/${encodeURIComponent(id)}/participant-unlink',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({participantId:button.dataset.participantUnlink,confirmation:'DESVINCULAR'})});const data=await response.json().catch(()=>({}));if(response.ok&&data.ok)location.reload();else{button.disabled=false;alert(data.error||'No se pudo desvincular la cuenta.')}}));
      document.querySelectorAll('[data-owner-unlink]').forEach(form=>form.addEventListener('submit',event=>{const confirmation=prompt('Esta acción borra la autorización guardada. Escribí DESVINCULAR para confirmar:');if(String(confirmation||'').trim().toUpperCase()!=='DESVINCULAR'){event.preventDefault();return}form.querySelector('input[name="confirmation"]').value='DESVINCULAR'}));
      setInterval(async()=>{try{const r=await fetch('/admin/device/${encodeURIComponent(id)}/live-stats',{cache:'no-store'});if(!r.ok)return;const s=await r.json();const money=n=>'$'+Number(n||0).toLocaleString('es-AR',{minimumFractionDigits:0,maximumFractionDigits:2});document.getElementById('mp-fees').textContent=money(s.comisionesMp);document.getElementById('net-after-mp').textContent=money(s.netoDespuesMp);document.getElementById('mp-rate').textContent=Number(s.tasaMpEfectiva||0).toLocaleString('es-AR',{minimumFractionDigits:2,maximumFractionDigits:2})+'%';document.querySelectorAll('[data-participant-total]').forEach(element=>{element.textContent=money((s.participantTotals||{})[element.dataset.participantTotal]||0)})}catch(_){ }},5000);
    </script>
  </main></body></html>`);
});

app.get("/admin/vending", (req, res) => {
  const id = String(req.query.device || VENDING_DEVICE_ID).trim().toUpperCase();
  const d = asegurarDevice(id);
  if (d.tipo !== "vending") return res.redirect(adminDeviceUrl(id));
  const cfg = d.configuracionVending;
  const ownerParticipant = d.participantes.find(participant => participant.id === "p2") || {};
  const ownerLinked = Boolean(ownerParticipant.linked && ownerParticipant.accessToken);
  const ownerLinkPending = d.participantLinkRequest?.participantId === "p2";
  const ownerInvitationUrl = ownerLinkPending && d.participantLinkRequest?.shareToken
    ? `${PUBLIC_BASE_URL}/vincular/${encodeURIComponent(id)}/p2/${encodeURIComponent(d.participantLinkRequest.shareToken)}`
    : "";
  const storedOwnerPercentage = Math.max(0, Math.min(100, Number(ownerParticipant.porcentaje || 0)));
  const useDirectOwnerDefault = !ownerLinked && !ownerLinkPending && storedOwnerPercentage === 0;
  const ownerPercentage = useDirectOwnerDefault ? 100 : storedOwnerPercentage;
  const evetecPercentage = useDirectOwnerDefault
    ? 0
    : Math.max(0, Math.min(100, Number(d.participantes[0]?.porcentaje ?? (100 - ownerPercentage))));
  const productCards = cfg.productos.map((product, index) => `
    <article class="product">
      <div class="preview" style="--accent:${escaparHtml(product.color)}">${product.imagenUrl ? `<img src="${escaparHtml(product.imagenUrl)}" alt="">` : `<b>${escaparHtml(product.codigo)}</b>`}</div>
      <div class="fields">
        <label>Producto<input name="name_${index}" value="${escaparHtml(product.nombre)}" maxlength="40" required></label>
        <div class="row"><label>Código<input name="code_${index}" value="${escaparHtml(product.codigo)}" pattern="[1-9]{2}" maxlength="2" required></label><label>Precio ARS<input name="price_${index}" type="number" min="1" step="0.01" value="${Number(product.monto)}" required></label></div>
        <div class="row"><label>Stock<input name="stock_${index}" type="number" min="0" step="1" value="${Number(product.stock)}"></label><label>Color<input name="color_${index}" type="color" value="${escaparHtml(product.color)}"></label></div>
        <label>Imagen desde archivo<input type="file" accept="image/png,image/jpeg,image/webp" data-upload-slot="${index + 1}"></label>
        <div class="upload-status" data-upload-status="${index + 1}">Podrás moverla y ajustar el zoom antes de guardarla</div>
        <label>O usar URL externa<input name="image_${index}" value="${escaparHtml(product.imagenUrl)}" maxlength="500" placeholder="https://..."></label>
        <label class="check"><input name="enabled_${index}" type="checkbox" data-admin-availability="${index + 1}" ${product.activo && Number(product.stock) > 0 ? "checked" : ""}> <span>${product.activo && Number(product.stock) > 0 ? "Disponible" : "Fuera de venta"}</span></label>
      </div>
    </article>`).join("");
  res.send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>EVETEC | Expendedora</title><style>
    :root{color-scheme:dark;--bg:#06111f;--panel:#102033;--line:#294158;--text:#f5f8fc;--muted:#91a4b7;--blue:#28c7e2;--green:#43dc90;--danger:#ff6678}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 80% 0,#153854,transparent 35%),var(--bg);color:var(--text);font:15px Segoe UI,Arial,sans-serif}main{width:min(1240px,calc(100% - 28px));margin:auto;padding:28px 0 60px}header{display:flex;justify-content:space-between;gap:20px;align-items:center;margin-bottom:18px}.brand{letter-spacing:.2em;color:var(--blue);font-weight:900}h1{margin:5px 0}h2{margin:0 0 8px}.muted{color:var(--muted)}nav{display:flex;gap:9px;flex-wrap:wrap;margin:18px 0}.tab,.button,.secondary,.danger{display:inline-flex;align-items:center;justify-content:center;padding:11px 15px;border-radius:10px;border:1px solid var(--line);background:#142a40;color:var(--text);text-decoration:none;font-weight:800;cursor:pointer}.active,.button{background:var(--blue);color:#021319;border-color:transparent}.danger{background:#481d29;color:#ffb8c1;border-color:#7c3040}.status,.pill{padding:9px 13px;border-radius:999px;background:${d.online ? "#123d2d" : "#42202a"};color:${d.online ? "#85f2b9" : "#ffb4bd"};font-weight:800}.pill{display:inline-flex;background:#172d42;color:var(--muted)}.pill.ok{background:#123d2d;color:#85f2b9}.pill.wait{background:#493b18;color:#ffe59a}.billing{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(280px,.65fr);gap:16px;background:linear-gradient(135deg,#10263b,#0c1928);border:1px solid #31516c;padding:20px;border-radius:18px;margin-bottom:18px}.billing-fields{display:grid;grid-template-columns:1.2fr .55fr .55fr;gap:10px;margin:16px 0}.billing label{display:grid;gap:5px;color:var(--muted);font-size:12px}.billing-actions{display:flex;gap:9px;flex-wrap:wrap}.account-data{display:grid;grid-template-columns:auto 1fr;gap:8px 14px;margin:14px 0}.account-data span{color:var(--muted)}.qr-panel{display:grid;justify-items:center;align-content:center;gap:10px;min-height:240px;padding:15px;background:#071624;border:1px solid var(--line);border-radius:14px;text-align:center}.qr-panel canvas{width:190px;height:190px;background:white;border:10px solid white;border-radius:8px;image-rendering:pixelated}.qr-link{width:100%;font-size:11px}.toolbar{display:grid;grid-template-columns:1fr auto;gap:12px;background:var(--panel);border:1px solid var(--line);padding:16px;border-radius:16px;margin-bottom:16px}input{width:100%;padding:10px;background:#071624;color:var(--text);border:1px solid var(--line);border-radius:9px;font:inherit}input[type=color],input[type=checkbox]{width:auto}.levels{display:grid;gap:12px}.level{display:grid;grid-template-columns:repeat(8,1fr);gap:10px}.level.featured{grid-template-columns:repeat(4,1fr)}.product{min-width:0;background:var(--panel);border:1px solid var(--line);border-radius:15px;overflow:hidden}.preview{height:105px;display:grid;place-items:center;overflow:hidden;background:linear-gradient(145deg,var(--accent),#071624);font-size:30px}.preview img{width:100%;height:100%;object-fit:cover}.fields{padding:11px;display:grid;gap:8px}.fields label{display:grid;gap:4px;color:var(--muted);font-size:11px}.row{display:grid;grid-template-columns:1fr 1.4fr;gap:7px}.check{display:flex!important;align-items:center;gap:7px}.upload-status{min-height:16px;color:var(--muted);font-size:10px}.upload-status.ok{color:var(--green)}.upload-status.error{color:#ff9da8}.save{position:sticky;bottom:12px;display:flex;justify-content:flex-end;margin-top:18px}.button{border:0;font-size:16px}@media(max-width:1050px){.level,.level.featured{grid-template-columns:repeat(4,1fr)}}@media(max-width:760px){.billing{grid-template-columns:1fr}.billing-fields{grid-template-columns:1fr 1fr}.billing-fields label:first-child{grid-column:1/-1}}@media(max-width:650px){.level,.level.featured{grid-template-columns:repeat(2,1fr)}header{align-items:flex-start;flex-direction:column}}
  </style></head><body>${editorImagenVendingHtml()}<main><header><div><div class="brand">EVETEC</div><h1>${escaparHtml(cfg.nombre)}</h1><div class="muted">${escaparHtml(id)} · catálogo v${Number(cfg.version)}</div></div><span class="status" id="vm-badge" aria-live="polite">${d.online ? "Tableta online" : "Tableta offline"}</span></header>
  ${vendingV2.panel(id)}
  <nav><a class="tab active" href="/admin/vending?device=${encodeURIComponent(id)}">Productos y precios</a><a class="tab" href="#cuenta-cobro">Vincular cobro</a><a class="tab" href="/admin?device=${encodeURIComponent(PROTOTYPE_DEVICE_ID)}">Cobros y módulos</a><a class="tab" href="/admin?device=${encodeURIComponent(PROTOTYPE_DEVICE_ID)}#client-account-form">Accesos de clientes</a><a class="tab" href="/logout">Salir</a></nav>
  <section class="billing" id="cuenta-cobro">
    <div>
      <span class="pill ${ownerLinked ? "ok" : (ownerLinkPending ? "wait" : "")}">${ownerLinked ? "Cuenta vinculada" : (ownerLinkPending ? "Vinculación pendiente" : "Sin cuenta vinculada")}</span>
      <h2 style="margin-top:12px">Cuenta que recibirá los cobros</h2>
      <p class="muted">El dueño autoriza su propia cuenta de Mercado Pago escaneando el QR o abriendo el enlace que le envíes. La credencial no se comparte ni se escribe manualmente.</p>
      <div class="billing-fields">
        <label>Alias del dueño<input id="owner-alias" value="${escaparHtml(ownerParticipant.nombre || d.participantLinkRequest?.alias || "Dueño")}" maxlength="40"></label>
        <label>Dueño<input id="owner-percentage" type="number" min="0" max="100" step="0.01" value="${ownerPercentage}"></label>
        <label>EVETEC<input id="evetec-percentage" type="number" min="0" max="100" step="0.01" value="${evetecPercentage}"></label>
      </div>
      <div class="account-data"><span>Usuario Mercado Pago</span><b>${escaparHtml(ownerParticipant.userId || "No asignado")}</b><span>Correo</span><b>${escaparHtml(ownerParticipant.email || "No informado")}</b></div>
      <div class="billing-actions">
        <button class="button" type="button" id="generate-owner-link">${ownerLinkPending ? "Reemplazar QR" : (ownerLinked ? "Cambiar cuenta" : "Generar QR de vinculación")}</button>
        ${ownerLinkPending ? `<button class="secondary" type="button" id="share-owner-link">Enviar enlace</button><button class="danger" type="button" id="cancel-owner-link">Cancelar QR</button>` : ""}
        ${ownerLinked ? `<button class="danger" type="button" id="unlink-owner">Desvincular cuenta</button>` : ""}
      </div>
      <p class="muted" style="font-size:12px">Los porcentajes deben sumar 100%. Al generar o reemplazar el QR también queda guardado este reparto.</p>
    </div>
    <div class="qr-panel">
      ${ownerLinkPending ? `<canvas id="owner-link-qr" width="190" height="190" aria-label="QR de vinculación"></canvas><b>Escanear con el teléfono del dueño</b><input class="qr-link" id="owner-link-url" readonly value="${escaparHtml(ownerInvitationUrl)}">` : `<div style="font-size:52px">${ownerLinked ? "✓" : "⌁"}</div><b>${ownerLinked ? "Autorización guardada" : "Generá el QR cuando tengas al dueño presente"}</b><span class="muted">También podrás enviarle el enlace por WhatsApp o cualquier mensajería.</span>`}
    </div>
  </section>
  <form method="POST" action="/admin/vending/${encodeURIComponent(id)}/update"><section class="toolbar"><label>Nombre visible<input name="machineName" value="${escaparHtml(cfg.nombre)}" maxlength="60" required></label><div><b>Distribución de pantalla</b><div class="muted">Primera fila: 4 · siguientes: 8 + 8 + 8 + 8</div></div></section>
  <div class="levels"><section class="level featured">${productCards.split('</article>').slice(0,4).map(x=>x+'</article>').join('')}</section>${[4,12,20,28].map(start => `<section class="level">${productCards.split('</article>').slice(start,start+8).map(x=>x+'</article>').join('')}</section>`).join('')}</div>
  <div class="save"><button class="button" type="submit">Guardar y actualizar tableta</button></div></form>
  <script>
    document.querySelectorAll('[data-upload-slot]').forEach(input => input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      const slot = input.dataset.uploadSlot;
      const status = document.querySelector('[data-upload-status="' + slot + '"]');
      input.disabled = true; status.className = 'upload-status'; status.textContent = 'Preparando editor...';
      try {
        const image = await window.editarImagenVending(file);
        if (!image) { status.textContent = 'Cambio de imagen cancelado'; input.disabled = false; input.value = ''; return; }
        status.textContent = 'Subiendo ' + Math.ceil(image.size / 1024) + ' KB...';
        const response = await fetch('/admin/vending/${encodeURIComponent(id)}/image/' + slot, { method:'PUT', headers:{'Content-Type':'image/png'}, body:image });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data.error || 'No se pudo guardar');
        status.className = 'upload-status ok'; status.textContent = 'Imagen guardada; actualizando vista...';
        location.reload();
      } catch (error) {
        input.disabled = false; input.value = ''; status.className = 'upload-status error'; status.textContent = error.message;
      }
    }));
    document.querySelectorAll('[data-admin-availability]').forEach(input => input.addEventListener('change', async () => {
      const stock = Number(input.closest('.product').querySelector('input[name^="stock_"]').value) || 0;
      if (input.checked && stock <= 0) { input.checked = false; alert('Cargá un stock mayor a cero antes de habilitar el producto.'); return; }
      input.disabled = true;
      try {
        const response = await fetch('/admin/vending/${encodeURIComponent(id)}/availability/' + input.dataset.adminAvailability, { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({enabled:input.checked}) });
        const data = await response.json(); if (!response.ok || !data.ok) throw new Error(data.error || 'No se pudo actualizar');
        input.parentElement.querySelector('span').textContent = input.checked ? 'Disponible' : 'Fuera de venta';
      } catch (error) { input.checked = !input.checked; alert(error.message); } finally { input.disabled = false; }
    }));
    const ownerInput = document.getElementById('owner-percentage');
    const evetecInput = document.getElementById('evetec-percentage');
    function clampPercentage(value) { return Math.max(0, Math.min(100, Number(value) || 0)); }
    ownerInput.addEventListener('input', () => { evetecInput.value = (100 - clampPercentage(ownerInput.value)).toFixed(2).replace(/\.00$/, ''); });
    evetecInput.addEventListener('input', () => { ownerInput.value = (100 - clampPercentage(evetecInput.value)).toFixed(2).replace(/\.00$/, ''); });
    document.getElementById('generate-owner-link').addEventListener('click', async event => {
      const button = event.currentTarget, alias = document.getElementById('owner-alias').value.trim();
      if (!alias) return alert('Escribí el nombre o alias del dueño.');
      button.disabled = true; button.textContent = 'Generando...';
      try {
        const response = await fetch('/admin/device/${encodeURIComponent(id)}/participant-link-request', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ participantId:'p2', alias, ownerPercentage:clampPercentage(ownerInput.value) }) });
        const data = await response.json(); if (!response.ok || !data.ok) throw new Error(data.error || 'No se pudo generar el QR'); location.reload();
      } catch (error) { button.disabled = false; button.textContent = 'Generar QR de vinculación'; alert(error.message); }
    });
    function drawQr(matrix, size) {
      const canvas = document.getElementById('owner-link-qr'); if (!canvas) return;
      const ctx = canvas.getContext('2d'), scale = canvas.width / size; ctx.fillStyle = '#fff'; ctx.fillRect(0,0,canvas.width,canvas.height); ctx.fillStyle = '#000';
      for (let y=0;y<size;y++) for (let x=0;x<size;x++) if (matrix[y*size+x] === '1') ctx.fillRect(Math.floor(x*scale),Math.floor(y*scale),Math.ceil(scale),Math.ceil(scale));
    }
    ${ownerLinkPending ? `(async()=>{try{const response=await fetch('/oauth/participant-link/${encodeURIComponent(id)}/p2',{cache:'no-store'});const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.error||'QR no disponible');drawQr(data.qr_matrix,data.qr_size)}catch(error){document.querySelector('.qr-panel').insertAdjacentHTML('beforeend','<span style="color:#ff9da8">'+error.message+'</span>')}})();` : ""}
    document.getElementById('share-owner-link')?.addEventListener('click', async event => { const url = document.getElementById('owner-link-url').value; try { if (navigator.share) return await navigator.share({title:'Vincular cobros EVETEC',text:'Abrí este enlace para vincular tu cuenta de Mercado Pago a la expendedora.',url}); await navigator.clipboard.writeText(url); event.currentTarget.textContent='Enlace copiado'; } catch(error) { if (error?.name !== 'AbortError') prompt('Copiá y enviá este enlace:',url); } });
    document.getElementById('cancel-owner-link')?.addEventListener('click', async event => { if (!confirm('¿Cancelar este QR y su enlace?')) return; event.currentTarget.disabled=true; const response=await fetch('/admin/device/${encodeURIComponent(id)}/participant-link-cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({participantId:'p2'})}); const data=await response.json().catch(()=>({})); if(response.ok&&data.ok)location.reload();else{event.currentTarget.disabled=false;alert(data.error||'No se pudo cancelar');} });
    document.getElementById('unlink-owner')?.addEventListener('click', async event => { const confirmation=prompt('La cuenta dejará de recibir nuevos cobros. Escribí DESVINCULAR para confirmar:'); if(String(confirmation||'').trim().toUpperCase()!=='DESVINCULAR')return; event.currentTarget.disabled=true; const response=await fetch('/admin/device/${encodeURIComponent(id)}/participant-unlink',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({participantId:'p2',confirmation:'DESVINCULAR'})}); const data=await response.json().catch(()=>({})); if(response.ok&&data.ok)location.reload();else{event.currentTarget.disabled=false;alert(data.error||'No se pudo desvincular');} });
  </script></main></body></html>`);
});

app.put("/admin/vending/:deviceId/availability/:slot", (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const slot = Number(req.params.slot);
  const d = asegurarDevice(id);
  const product = d.tipo === "vending" && Number.isInteger(slot) ? d.configuracionVending.productos[slot - 1] : null;
  if (!product) return res.status(404).json({ ok: false, error: "Producto no encontrado" });
  const enabled = req.body.enabled === true;
  if (enabled && Number(product.stock) <= 0) return res.status(409).json({ ok: false, error: "Agregá stock antes de habilitar este producto" });
  product.activo = enabled;
  d.configuracionVending.version = Number(d.configuracionVending.version || 0) + 1;
  guardarDatos();
  res.json({ ok: true, slot, enabled: product.activo, version: d.configuracionVending.version });
});

function mimeImagenVendingValido(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mimeType === "image/png") return buffer.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (mimeType === "image/jpeg") return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mimeType === "image/webp") return buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

app.put("/admin/vending/:deviceId/image/:slot", express.raw({
  type: ["image/png", "image/jpeg", "image/webp"], limit: "700kb"
}), async (req, res) => {
  try {
    const id = String(req.params.deviceId || "").trim().toUpperCase();
    const slot = Number(req.params.slot);
    const d = asegurarDevice(id);
    if (d.tipo !== "vending" || !Number.isInteger(slot) || slot < 1 || slot > 36) {
      return res.status(404).json({ ok: false, error: "Producto no encontrado" });
    }
    if (!databaseReady || !databasePool) return res.status(503).json({ ok: false, error: "La base persistente no está disponible" });
    const mimeType = String(req.headers["content-type"] || "").split(";", 1)[0].toLowerCase();
    if (!mimeImagenVendingValido(req.body, mimeType)) return res.status(415).json({ ok: false, error: "La imagen no coincide con PNG, JPG o WebP" });
    await databasePool.query(
      `INSERT INTO evetec_vending_images (device_id, slot, mime_type, image_data, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (device_id, slot) DO UPDATE SET mime_type = EXCLUDED.mime_type, image_data = EXCLUDED.image_data, updated_at = NOW()`,
      [id, slot, mimeType, req.body]
    );
    d.configuracionVending.version = Number(d.configuracionVending.version || 0) + 1;
    d.configuracionVending.productos[slot - 1].imagenUrl = `${PUBLIC_BASE_URL}/vending/image/${encodeURIComponent(id)}/${slot}?v=${d.configuracionVending.version}`;
    guardarDatos();
    res.json({ ok: true, slot, version: d.configuracionVending.version });
  } catch (err) {
    console.error("Error guardando imagen de expendedora:", err.message);
    res.status(500).json({ ok: false, error: "No se pudo guardar la imagen" });
  }
});

app.get("/vending/image/:deviceId/:slot", async (req, res) => {
  try {
    const id = String(req.params.deviceId || "").trim().toUpperCase();
    const slot = Number(req.params.slot);
    if (!databaseReady || !databasePool || !Number.isInteger(slot) || slot < 1 || slot > 36) return res.status(404).end();
    const result = await databasePool.query(
      "SELECT mime_type, image_data, updated_at FROM evetec_vending_images WHERE device_id = $1 AND slot = $2",
      [id, slot]
    );
    const image = result.rows[0];
    if (!image) return res.status(404).end();
    res.set("Content-Type", image.mime_type);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Last-Modified", new Date(image.updated_at).toUTCString());
    res.send(image.image_data);
  } catch (err) {
    console.error("Error leyendo imagen de expendedora:", err.message);
    res.status(500).end();
  }
});

app.post("/admin/vending/:deviceId/update", (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const d = asegurarDevice(id);
  if (d.tipo !== "vending") return res.status(404).send("Expendedora no encontrada");
  d.configuracionVending.nombre = String(req.body.machineName || "Expendedora EVETEC").slice(0, 60);
  d.configuracionVending.productos.forEach((product, index) => {
    const code = String(req.body[`code_${index}`] || "");
    if (/^[1-9]{2}$/.test(code)) product.codigo = code;
    product.productId = `PRODUCTO_${product.codigo}`;
    product.nombre = String(req.body[`name_${index}`] || product.nombre).slice(0, 40);
    product.monto = Math.max(1, Number(req.body[`price_${index}`] || product.monto));
    product.stock = Math.max(0, Math.floor(Number(req.body[`stock_${index}`] || 0)));
    product.imagenUrl = String(req.body[`image_${index}`] || "").slice(0, 500);
    const color = String(req.body[`color_${index}`] || "").toUpperCase();
    if (/^#[0-9A-F]{6}$/.test(color)) product.color = color;
    product.activo = product.stock > 0 && req.body[`enabled_${index}`] === "on";
  });
  d.configuracionVending.version = Number(d.configuracionVending.version || 0) + 1;
  guardarDatos();
  res.redirect(`/admin/vending?device=${encodeURIComponent(id)}`);
});

function renderLegacyAdminDisabled(req, res) {
  let html = `
  <!doctype html>
  <html>
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Panel Timers Vending</title>
    <style>
      body{font-family:Arial;background:#050816;color:white;padding:20px}
      h1{color:#22d3ee;margin-bottom:4px}
      h2{color:#facc15}
      h3{color:#67e8f9}
      .box{background:#111827;border:1px solid #22d3ee;border-radius:14px;padding:16px;margin-bottom:20px}
      input,select{padding:8px;margin:4px;border-radius:8px;border:0}
      button{padding:10px 14px;border:0;border-radius:10px;font-weight:bold;cursor:pointer;margin:4px}
      .save{background:#22c55e;color:#001b08}
      .danger{background:#ef4444;color:white}
      .promo{background:#facc15;color:#111}
      .online{color:#22c55e;font-weight:bold}
      .offline{color:#ef4444;font-weight:bold}
      .small{color:#94a3b8;font-size:13px}
      .tag{display:inline-block;background:#0f172a;color:#67e8f9;border:1px solid #155e75;border-radius:999px;padding:4px 10px;font-size:12px}
      .basic{color:#60a5fa;font-weight:bold}
      .premium{color:#c084fc;font-weight:bold}
      .gachapon{color:#f97316;font-weight:bold}
      .arcade{color:#facc15;font-weight:bold}
      .ok{color:#22c55e;font-weight:bold}
      .bad{color:#ef4444;font-weight:bold}
      table{width:100%;border-collapse:collapse}
      td,th{border-bottom:1px solid #1f2937;padding:8px;text-align:left;vertical-align:middle}
      .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px}
      .money{font-size:20px;color:#22c55e;font-weight:bold}
    </style>
  </head>
  <body>
    <h1>PANEL SISTEMA VENDING / TIMERS</h1>
    <p class="small">Base pública: ${escaparHtml(PUBLIC_BASE_URL)}</p>
    <p class="small">Redirect OAuth: ${escaparHtml(REDIRECT_URI)}</p>
    <p class="small">
      MP_CLIENT_ID: <b class="${MP_CLIENT_ID ? "ok" : "bad"}">${MP_CLIENT_ID ? "OK" : "FALTA"}</b> |
      MP_CLIENT_SECRET: <b class="${MP_CLIENT_SECRET ? "ok" : "bad"}">${MP_CLIENT_SECRET ? "OK" : "FALTA"}</b> |
      Token fallback: <b class="${EVETEC_MP_TOKEN ? "ok" : "bad"}">${EVETEC_MP_TOKEN ? "OK" : "FALTA"}</b>
    </p>

    <div class="box">
      <h2>Recaudación por equipo</h2>
      <table>
        <tr>
          <th>Equipo</th>
          <th>Tipo</th>
          <th>Online</th>
          <th>Recaudado</th>
          <th>Pagos OK</th>
          <th>Tiempo vendido</th>
          <th>Último pago</th>
        </tr>
  `;

  for (const id of Object.keys(devices).sort()) {
    const d = asegurarDevice(id);
    const stats = d.stats || statsIniciales();
    const ultimo = stats.ultimosPagos && stats.ultimosPagos.length ? stats.ultimosPagos[0] : null;

    html += `
      <tr>
        <td><b>${escaparHtml(id)}</b></td>
        <td class="${claseTipoDevice(d.tipo)}">${etiquetaTipoDevice(d.tipo)}</td>
        <td class="${d.online ? "online" : "offline"}">${d.online ? "ONLINE" : "OFFLINE"}</td>
        <td class="money">$${formatoDinero(stats.totalRecaudado)}</td>
        <td>${stats.pagosAprobados || 0}</td>
        <td>${formatoTiempo(stats.segundosVendidos)}</td>
        <td>${ultimo ? `$${formatoDinero(ultimo.monto)} - ${escaparHtml(new Date(ultimo.fecha).toLocaleString("es-AR"))}` : "Sin pagos"}</td>
      </tr>
    `;
  }

  html += `
      </table>
    </div>

    <div class="grid">
      <div class="box">
        <h2>Estado general</h2>
        <form method="POST" action="/admin/global/update">
          Sistema activo:
          <input type="checkbox" name="activo" ${configGlobal.activo ? "checked" : ""}><br>
          Mensaje activo:
          <input type="checkbox" name="mensajeGlobalActivo" ${configGlobal.mensajeGlobalActivo ? "checked" : ""}><br>
          Mensaje:<br>
          <input name="mensajeGlobal" value="${escaparHtml(configGlobal.mensajeGlobal)}" size="42"><br>
          <button class="save" type="submit">Guardar estado</button>
        </form>
      </div>

      <div class="box">
        <h2>Inflador QR</h2>
        <p class="small">Configuración de INFLADOR_001. El precio y los tiempos se actualizan automáticamente en la pantalla.</p>
        <form method="POST" action="/admin/basic/update">
          Activo:
          <input type="checkbox" name="activo" ${configGlobal.basic.activo ? "checked" : ""}><br>
          Nombre:
          <input name="nombre" value="${escaparHtml(configGlobal.basic.nombre)}" size="18"><br>
          Precio:
          <input name="monto" value="${configGlobal.basic.monto}" size="8">
          Segundos:
          <input name="segundos" value="${configGlobal.basic.segundos}" size="8"><br>
          Espera antes de encender:
          <input name="preinicioSegundos" value="${configGlobal.basic.preinicioSegundos}" size="8"> segundos
          Descripción:
          <input name="descripcion" value="${escaparHtml(configGlobal.basic.descripcion)}" size="42"><br>
          <button class="save" type="submit">Guardar básico</button>
        </form>
      </div>
    </div>

    <div class="box">
      <h2>Gachapon: precios, créditos y tiempos de motor</h2>
      <p class="small">Esto es lo que lee el INO desde /config/GACHAPON_001. El tiempo de giro se expresa en milisegundos: 10000 = 10 segundos.</p>
      <form method="POST" action="/admin/gachapon/update">
        Activo:
        <input type="checkbox" name="activo" ${configGlobal.gachapon.activo ? "checked" : ""}><br>
        Nombre:<input name="nombre" value="${escaparHtml(configGlobal.gachapon.nombre)}" size="16">
        Título:<input name="titulo" value="${escaparHtml(configGlobal.gachapon.titulo)}" size="16"><br>
        Mensaje:<input name="mensaje" value="${escaparHtml(configGlobal.gachapon.mensaje)}" size="32">
        Instrucción:<input name="instruccion" value="${escaparHtml(configGlobal.gachapon.instruccion)}" size="24"><br>
        Pulso motor ms:<input name="pulso_motor_ms" value="${configGlobal.gachapon.pulso_motor_ms}" size="8">
        Pausa premios ms:<input name="pausa_premios_ms" value="${configGlobal.gachapon.pausa_premios_ms}" size="8"><br><br>
  `;

  configGlobal.gachapon.planes.slice(0, 3).forEach((p, i) => {
    html += `
      <div>
        <b>Opción ${i + 1}</b>
        ID:<input name="id${i}" value="${escaparHtml(p.id || "G" + (i + 1))}" size="5">
        Créditos:<input name="creditos${i}" value="${p.creditos || i + 1}" size="4">
        Nombre:<input name="nombre${i}" value="${escaparHtml(p.nombre)}" size="12">
        Etiqueta:<input name="etiqueta${i}" value="${escaparHtml(p.etiqueta || "")}" size="14">
        Precio:<input name="monto${i}" value="${p.monto}" size="7">
        Giro ms:<input name="giro_ms${i}" value="${p.giro_ms}" size="8">
        Desc:<input name="descripcion${i}" value="${escaparHtml(p.descripcion || "")}" size="18">
      </div>
    `;
  });

  html += `
        <button class="save" type="submit">Guardar Gachapon</button>
      </form>
    </div>

    <div class="box">
      <h2>Arcade Galaga: creditos y QR</h2>
      <p class="small">Pantalla jugable: <b>/galaga</b>. Cada partida descuenta los creditos configurados abajo.</p>
      <form method="POST" action="/admin/arcade/update">
        Activo:
        <input type="checkbox" name="activo" ${configGlobal.arcade.activo ? "checked" : ""}><br>
        Nombre:<input name="nombre" value="${escaparHtml(configGlobal.arcade.nombre)}" size="18">
        Titulo:<input name="titulo" value="${escaparHtml(configGlobal.arcade.titulo)}" size="18">
        Creditos por partida:<input name="creditosPorPartida" value="${configGlobal.arcade.creditosPorPartida}" size="4"><br>
        Mensaje:<input name="mensaje" value="${escaparHtml(configGlobal.arcade.mensaje)}" size="48"><br><br>
  `;

  configGlobal.arcade.planes.slice(0, 3).forEach((p, i) => {
    html += `
      <div>
        <b>Pack ${i + 1}</b>
        ID:<input name="id${i}" value="${escaparHtml(p.id || "A" + (i + 1))}" size="5">
        Creditos:<input name="creditos${i}" value="${p.creditos || i + 1}" size="4">
        Nombre:<input name="nombre${i}" value="${escaparHtml(p.nombre)}" size="12">
        Etiqueta:<input name="etiqueta${i}" value="${escaparHtml(p.etiqueta || "")}" size="14">
        Precio:<input name="monto${i}" value="${p.monto}" size="7">
        Desc:<input name="descripcion${i}" value="${escaparHtml(p.descripcion || "")}" size="18">
      </div>
    `;
  });

  html += `
        <button class="save" type="submit">Guardar Arcade</button>
      </form>
    </div>

    <div class="box">
      <h2>Premium: 3 precios principales</h2>
      <form method="POST" action="/admin/premium/prices/update">
  `;

  configGlobal.premium.planes.forEach((p, i) => {
    html += `
      <div>
        <b>Plan ${i + 1}</b>
        ID:<input name="id${i}" value="${escaparHtml(p.id || "P" + (i + 1))}" size="5">
        Nombre:<input name="nombre${i}" value="${escaparHtml(p.nombre)}" size="12">
        Seg:<input name="segundos${i}" value="${p.segundos}" size="6">
        Precio:<input name="monto${i}" value="${p.monto}" size="7">
        Desc:<input name="descripcion${i}" value="${escaparHtml(p.descripcion)}" size="26">
      </div>
    `;
  });

  html += `
        <button class="save" type="submit">Guardar precios premium</button>
      </form>
    </div>

    <div class="box">
      <h2>Premium: 3 precios extra post-tiempo</h2>
      <form method="POST" action="/admin/premium/extra-prices/update">
  `;

  configGlobal.premium.preciosExtra.forEach((p, i) => {
    html += `
      <div>
        <b>Extra ${i + 1}</b>
        ID:<input name="id${i}" value="${escaparHtml(p.id || "E" + (i + 1))}" size="5">
        Nombre:<input name="nombre${i}" value="${escaparHtml(p.nombre)}" size="12">
        Seg:<input name="segundos${i}" value="${p.segundos}" size="6">
        Precio:<input name="monto${i}" value="${p.monto}" size="7">
        Desc:<input name="descripcion${i}" value="${escaparHtml(p.descripcion)}" size="26">
      </div>
    `;
  });

  html += `
        <button class="save" type="submit">Guardar extras premium</button>
      </form>
    </div>

    <div class="box">
      <h2>Premium: 4° precio / promo opcional</h2>
      <form method="POST" action="/admin/premium/promo/update">
        Activa:<input type="checkbox" name="activa" ${configGlobal.premium.promoGlobal.activa ? "checked" : ""}><br>
        ID:<input name="id" value="${escaparHtml(configGlobal.premium.promoGlobal.id || "PROMO")}" size="8">
        Nombre:<input name="nombre" value="${escaparHtml(configGlobal.premium.promoGlobal.nombre)}" size="20"><br>
        Duración:<input name="segundos" value="${configGlobal.premium.promoGlobal.segundos}" size="8"> segundos
        Precio:<input name="monto" value="${configGlobal.premium.promoGlobal.monto}" size="8"><br>
        Descripción:<input name="descripcion" value="${escaparHtml(configGlobal.premium.promoGlobal.descripcion)}" size="42"><br>
        <button class="save" type="submit">Guardar promo premium</button>
      </form>
    </div>

    <div class="box">
      <h2>Descuentos rápidos Premium</h2>
      <form method="POST" action="/admin/premium/discount">
        <button class="promo" name="descuento" value="50">50% OFF</button>
        <button class="promo" name="descuento" value="40">40% OFF</button>
        <button class="promo" name="descuento" value="30">30% OFF</button>
        <button class="promo" name="descuento" value="20">20% OFF</button>
        <button class="promo" name="descuento" value="10">10% OFF</button>
        <button class="promo" name="descuento" value="5">5% OFF</button>
      </form>

      <form method="POST" action="/admin/premium/reset-prices">
        <button class="danger" type="submit">Restaurar precios base premium</button>
      </form>
    </div>

    <div class="box">
      <h2>Máquinas / mantenimiento / cobro</h2>
      <table>
        <tr>
          <th>Equipo</th>
          <th>Tipo</th>
          <th>Online</th>
          <th>Activo</th>
          <th>Mantenimiento</th>
          <th>Cuenta MP</th>
          <th>Modo cobro</th>
          <th>Comisión</th>
          <th>Última conexión</th>
          <th>Acciones</th>
        </tr>
  `;

  for (const id of Object.keys(devices).sort()) {
    const d = asegurarDevice(id);
    const last = d.ultimaConexion ? new Date(d.ultimaConexion).toLocaleString("es-AR") : "Nunca";

    html += `
      <tr>
        <td><b>${escaparHtml(id)}</b></td>
        <td class="${claseTipoDevice(d.tipo)}">${etiquetaTipoDevice(d.tipo)}</td>
        <td class="${d.online ? "online" : "offline"}">${d.online ? "ONLINE" : "OFFLINE"}</td>
        <td>${d.activo ? "SI" : "NO"}</td>
        <td>${d.modoMantenimiento ? "SI" : "NO"}</td>
        <td class="${d.ownerLinked ? "ok" : "bad"}">${d.ownerLinked ? "VINCULADA" : "NO VINCULADA"}</td>

        <td>
          <form method="POST" action="/admin/device/${encodeURIComponent(id)}/billing">
            <select name="modoCobro">
              <option value="owner_commission" ${d.modoCobro === "owner_commission" ? "selected" : ""}>Dueño + comisión</option>
              <option value="owner_direct" ${d.modoCobro === "owner_direct" ? "selected" : ""}>Dueño directo</option>
              <option value="evetec" ${d.modoCobro === "evetec" ? "selected" : ""}>Cuenta fallback</option>
            </select>
            <button class="save" type="submit">OK</button>
          </form>
        </td>

        <td>
          <form method="POST" action="/admin/device/${encodeURIComponent(id)}/commission">
            <input name="comision" value="${d.comisionEvetecPorcentaje}" size="4"> %
            <button class="save" type="submit">OK</button>
          </form>
        </td>

        <td>${escaparHtml(last)}</td>

        <td>
          <form method="POST" action="/admin/device/${encodeURIComponent(id)}/status">
            <input type="hidden" name="activo" value="${d.activo ? "0" : "1"}">
            <button class="${d.activo ? "danger" : "save"}" type="submit">
              ${d.activo ? "Dar baja" : "Activar"}
            </button>
          </form>

          <form method="POST" action="/admin/device/${encodeURIComponent(id)}/maintenance">
            <input type="hidden" name="mantenimiento" value="${d.modoMantenimiento ? "0" : "1"}">
            <button class="${d.modoMantenimiento ? "save" : "danger"}" type="submit">
              ${d.modoMantenimiento ? "Quitar mant." : "Mantenimiento"}
            </button>
          </form>

          <form method="POST" action="/unlink-owner/${encodeURIComponent(id)}">
            <button class="danger" type="submit">Desvincular MP</button>
          </form>
        </td>
      </tr>
    `;
  }

  html += `
      </table>
    </div>

    <div class="box">
      <h2>Agregar equipo</h2>
      <form method="POST" action="/admin/device/add">
        ID equipo:
        <input name="deviceId" value="GALAGA_001" size="24">
        Tipo:
        <select name="tipo">
          <option value="basic">Básico</option>
          <option value="premium">Premium</option>
          <option value="gachapon">Gachapon</option>
          <option value="arcade">Arcade</option>
        </select>
        <button class="save" type="submit">Agregar</button>
      </form>
    </div>

    <div class="box">
      <h2>Últimos pagos globales</h2>
      <table>
        <tr>
          <th>Referencia</th>
          <th>Equipo</th>
          <th>Tipo</th>
          <th>Monto</th>
          <th>Segundos</th>
          <th>Créditos</th>
          <th>Motor</th>
          <th>Estado</th>
        </tr>
  `;

  const pagos = Object.values(pagosCreados)
    .filter((p, index, arr) => arr.findIndex(x => x.external_reference === p.external_reference) === index)
    .slice(-30)
    .reverse();

  for (const p of pagos) {
    html += `
      <tr>
        <td>${escaparHtml(p.external_reference)}</td>
        <td>${escaparHtml(p.device_id)}</td>
        <td>${escaparHtml(p.tipo || "")}</td>
        <td>$${formatoDinero(p.monto)}</td>
        <td>${formatoTiempo(p.segundos)}</td>
        <td>${p.creditos || 0}</td>
        <td>${p.motor_ms ? `${p.motor_ms} ms` : "-"}</td>
        <td>${escaparHtml(p.estado)}</td>
      </tr>
    `;
  }

  html += `
      </table>
    </div>

  </body>
  </html>
  `;

  res.send(html);
}

// =====================================================
// ACCIONES ADMIN
// =====================================================

function celdaCsv(value) {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function adminDeviceUrl(deviceId, params = "") {
  return `/admin?device=${encodeURIComponent(deviceId)}${params}`;
}

function enviarBackupUso(deviceId, res) {
  const id = String(deviceId || "").trim().toUpperCase();
  const events = eventosUsoDevice(id);
  const columns = [
    "event_id", "payment_id", "device_id", "approved_at", "started_at", "finished_at",
    "amount", "mp_fee", "mp_effective_rate_pct", "net_after_mp", "sold_seconds", "actual_seconds",
    "evetec", "owner",
    ...PARTICIPANT_NUMBERS.flatMap(index => [`participant_${index}`, `participant_${index}_net`]),
    "mode", "completed"
  ];
  const rows = events.map(e => {
    const amountCents = Number(e.amount_cents || 0);
    const feeCents = Number(e.mp_fee_cents || 0);
    return [
      e.event_id, e.payment_id, e.device_id,
      e.approved_epoch ? new Date(Number(e.approved_epoch) * 1000).toISOString() : "",
      e.started_epoch ? new Date(Number(e.started_epoch) * 1000).toISOString() : "",
      e.finished_epoch ? new Date(Number(e.finished_epoch) * 1000).toISOString() : "",
      (amountCents / 100).toFixed(2), (feeCents / 100).toFixed(2),
      (amountCents > 0 ? feeCents * 100 / amountCents : 0).toFixed(4),
      ((amountCents - feeCents) / 100).toFixed(2),
      Number(e.sold_seconds || 0), Number(e.actual_seconds || 0),
      (Number(e.evetec_cents || 0) / 100).toFixed(2),
      (Number(e.owner_cents || 0) / 100).toFixed(2),
      ...PARTICIPANT_NUMBERS.map(number => number - 1).flatMap(index => {
        const p = (e.participants || [])[index] || {};
        return [p.nombre || "", (Number(p.neto_cents || 0) / 100).toFixed(2)];
      }),
      e.mode || "", e.completed !== false ? "yes" : "no"
    ];
  });
  const csv = "\uFEFF" + [columns, ...rows].map(row => row.map(celdaCsv).join(",")).join("\r\n");
  const stamp = new Date().toISOString().slice(0, 10);
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="evetec-${id}-${stamp}.csv"`);
  res.send(csv);
}

app.get("/admin/device/:deviceId/usage-backup.csv", (req, res) => {
  enviarBackupUso(req.params.deviceId, res);
});

app.post("/admin/device/:deviceId/backup-confirm", (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const d = asegurarDevice(id);
  d.backupConfirmedCount = eventosUsoDevice(id).length;
  d.backupConfirmedAt = new Date().toISOString();
  guardarDatos();
  res.redirect(adminDeviceUrl(id));
});

app.post("/admin/device/:deviceId/toggle-sales-log", (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const d = asegurarDevice(id);
  d.registroVentasHabilitado = d.registroVentasHabilitado === false;
  guardarDatos();
  res.redirect(adminDeviceUrl(id));
});

app.post("/admin/sales-reset-all", (req, res) => {
  if (String(req.body.confirmation || "").trim().toUpperCase() !== "BORRAR VENTAS") {
    return res.status(400).json({ ok: false, error: "confirmation_required" });
  }
  const resetAt = new Date();
  const resetEpoch = Math.floor(resetAt.getTime() / 1000);
  const resetGeneration = resetEpoch;
  const removedEvents = Object.keys(usageEvents).length;
  const removedPayments = Object.keys(pagosCreados).length;
  usageEvents = {};
  pagosCreados = {};
  for (const id of Object.keys(devices)) {
    const d = asegurarDevice(id);
    d.stats = statsIniciales();
    d.ledgerBaseline = null;
    d.backupConfirmedCount = 0;
    d.backupConfirmedAt = null;
    d.salesResetAtEpoch = resetEpoch;
    d.salesResetGeneration = resetGeneration;
    d.salesResetLocalFloor = Math.max(0, Number(d.telemetria?.localSales || 0));
    if (d.tipo === "arcade") d.arcadeCredits = 0;
  }
  guardarDatos();
  res.json({ ok: true, removed_events: removedEvents, removed_payment_keys: removedPayments, reset_generation: resetGeneration });
});

app.get("/admin/device/:deviceId/live-stats", (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const usageList = eventosUsoDevice(id);
  const d = asegurarDevice(id);
  const stats = usageList.length ? statsDesdeUso(id) : (d.stats || statsIniciales());
  const total = Number(stats.totalRecaudado || 0);
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    comisionesMp: Number(stats.comisionesMp || 0),
    netoDespuesMp: Number(stats.netoDespuesMp || 0),
    tasaMpEfectiva: total > 0 ? Number(stats.comisionesMp || 0) * 100 / total : 0,
    pagosAprobados: Number(stats.pagosAprobados || 0),
    participantTotals: stats.participantTotals || {}
  });
});

app.post("/admin/client-account/save", async (req, res) => {
  const username = normalizarUsuarioCliente(req.body.username);
  const originalUsername = normalizarUsuarioCliente(req.body.originalUsername);
  const displayName = String(req.body.displayName || "").trim().slice(0, 60);
  const password = String(req.body.password || "");
  const requestedDevices = Array.isArray(req.body.deviceIds) ? req.body.deviceIds : (req.body.deviceIds ? [req.body.deviceIds] : []);
  const deviceIds = [...new Set(requestedDevices.map(id => String(id || "").trim().toUpperCase()).filter(id => devices[id]))];
  const existing = clientAccounts[originalUsername || username];
  if (username.length < 3 || !displayName) return res.status(400).send("Completá nombre y un usuario válido.");
  if (!existing && password.length < 10) return res.status(400).send("La contraseña inicial debe tener al menos 10 caracteres.");
  if (username !== originalUsername && clientAccounts[username]) return res.status(409).send("Ese usuario ya existe.");
  const account = {
    ...(existing || {}),
    username,
    displayName,
    deviceIds,
    active: existing?.active !== false,
    sessionVersion: Math.max(1, Number(existing?.sessionVersion || 1)),
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  if (password) {
    if (password.length < 10) return res.status(400).send("La contraseña debe tener al menos 10 caracteres.");
    const credential = hashPasswordCliente(password);
    account.passwordSalt = credential.salt;
    account.passwordHash = credential.hash;
    account.sessionVersion++;
  }
  if (originalUsername && originalUsername !== username) delete clientAccounts[originalUsername];
  clientAccounts[username] = account;
  guardarDatos();
  try { await guardarCuentaClienteDb(account, originalUsername); }
  catch (error) { console.error("No se pudo persistir la cuenta cliente:", error.message); return res.status(503).send("La cuenta no pudo confirmarse en la base de datos. Intentá nuevamente."); }
  res.redirect(deviceIds[0] ? `/admin?device=${encodeURIComponent(deviceIds[0])}` : "/admin");
});

app.post("/admin/client-account/toggle", async (req, res) => {
  const username = normalizarUsuarioCliente(req.body.username);
  const account = clientAccounts[username];
  if (!account) return res.status(404).send("Cliente inexistente.");
  account.active = !account.active;
  account.sessionVersion = Math.max(1, Number(account.sessionVersion || 1)) + 1;
  account.updatedAt = new Date().toISOString();
  guardarDatos();
  try { await guardarCuentaClienteDb(account); }
  catch (error) { console.error("No se pudo persistir el estado del cliente:", error.message); return res.status(503).send("El cambio no pudo confirmarse en la base de datos."); }
  res.redirect("/admin");
});

app.get("/participant-status/:deviceId/:participantId", (req, res) => {
  const d = asegurarDevice(req.params.deviceId);
  const participantId = String(req.params.participantId || "").toLowerCase();
  const participant = d.participantes.find(p => p.id === participantId);
  if (!participant) return res.status(404).json({ ok: false, linked: false });
  res.json({
    ok: true,
    linked: participantId === "p1" ? Boolean(EVETEC_MP_TOKEN) : Boolean(participant.linked && participant.accessToken),
    participant_id: participantId,
    alias: participant.nombre || ""
  });
});

app.post("/admin/device/:deviceId/participant-link-request", async (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const participantId = String(req.body.participantId || "").trim().toLowerCase();
  const participantNumber = Number(participantId.slice(1));
  const d = asegurarDevice(id);
  const participant = d.participantes.find(p => p.id === participantId);
  const alias = String(req.body.alias || participant?.nombre || "").trim().slice(0, 40);
  if (!participant || participantId === "p1" || !alias || participantNumber < 2 || participantNumber > MAX_PARTICIPANTS) {
    return res.status(400).json({ ok: false, error: "Elegí un participante y escribí su alias." });
  }
  try {
    const invitationUrl = await guardarVinculacionEquipo(id, current => {
      const currentParticipant = current.participantes.find(p => p.id === participantId);
      currentParticipant.nombre = alias;
      current.cantidadParticipantes = Math.max(current.cantidadParticipantes, participantNumber);
      const requestedOwnerPercentage = Number(req.body.ownerPercentage);
      if (current.tipo === "vending" && participantId === "p2" && Number.isFinite(requestedOwnerPercentage)) {
        const ownerPercentage = Math.max(0, Math.min(100, Math.round(requestedOwnerPercentage * 100) / 100));
        const evetecPercentage = Math.round((100 - ownerPercentage) * 100) / 100;
        current.participantes[0].nombre = "EVETEC";
        current.participantes[0].porcentaje = evetecPercentage;
        currentParticipant.porcentaje = ownerPercentage;
        current.cantidadParticipantes = Math.max(2, current.cantidadParticipantes);
        current.comisionEvetecPorcentaje = evetecPercentage;
        current.pagadorComisionMp = "proportional";
        current.modoCobro = evetecPercentage >= 99.999
          ? "evetec"
          : (evetecPercentage > 0 ? "owner_commission" : "owner_direct");
      }
      current.participantLinkRequest = {
        participantId, alias, requestedAt: new Date().toISOString(),
        shareToken: crypto.randomBytes(24).toString("hex")
      };
      return `${PUBLIC_BASE_URL}/vincular/${encodeURIComponent(id)}/${encodeURIComponent(participantId)}/${encodeURIComponent(current.participantLinkRequest.shareToken)}`;
    });
    invalidarOauthParticipante(id, d.participantLinkRequest?.participantId || participantId);
    invalidarOauthParticipante(id, participantId);
    res.json({ ok: true, participant_id: participantId, alias, invitation_url: invitationUrl, message: "QR y enlace de vinculación disponibles" });
  } catch (_) {
    res.status(503).json({ ok: false, error: "No se pudo guardar la solicitud de vinculación. Intentá nuevamente." });
  }
});

app.post("/admin/device/:deviceId/participant-link-cancel", async (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const participantId = String(req.body.participantId || "").trim().toLowerCase();
  const d = asegurarDevice(id);
  const pendingParticipantId = String(d.participantLinkRequest?.participantId || "").trim().toLowerCase();
  if (!pendingParticipantId) {
    return res.json({ ok: true, canceled: false, message: "No había un QR pendiente" });
  }
  if (participantId && participantId !== pendingParticipantId) {
    return res.status(409).json({ ok: false, error: "Ese QR ya no es la vinculación pendiente." });
  }
  try {
    await guardarVinculacionEquipo(id, current => {
      if (current.participantLinkRequest?.participantId !== pendingParticipantId) throw configError("La solicitud ya cambió. Volvé a cargar el panel.", 410);
      current.participantLinkRequest = null;
    });
    const invalidatedStates = invalidarOauthParticipante(id, pendingParticipantId);
    res.json({ ok: true, canceled: true, participant_id: pendingParticipantId, invalidated_states: invalidatedStates, message: "QR cancelado" });
  } catch (error) {
    res.status(errorStatusOauth(error)).json({ ok: false, error: "No se pudo confirmar la cancelación. Volvé a cargar el panel e intentá nuevamente." });
  }
});

app.post("/admin/device/:deviceId/participant-unlink", async (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const participantId = String(req.body.participantId || "").trim().toLowerCase();
  if (String(req.body.confirmation || "").trim().toUpperCase() !== "DESVINCULAR") {
    return res.status(400).json({ ok: false, error: "Confirmación requerida. La cuenta permanece vinculada." });
  }
  const d = asegurarDevice(id);
  const participant = d.participantes.find(p => p.id === participantId);
  if (!participant || participantId === "p1") return res.status(400).json({ ok: false, error: "Participante inválido" });
  try {
    await guardarVinculacionEquipo(id, current => {
      const currentParticipant = current.participantes.find(p => p.id === participantId);
      currentParticipant.linked = false;
      currentParticipant.accessToken = null;
      currentParticipant.refreshToken = null;
      currentParticipant.userId = null;
      currentParticipant.email = "";
      if (current.participantLinkRequest?.participantId === participantId) current.participantLinkRequest = null;
    });
    invalidarOauthParticipante(id, participantId);
    res.json({ ok: true, participant_id: participantId, message: "Cuenta desvinculada para nuevos cobros" });
  } catch (_) {
    res.status(503).json({ ok: false, error: "No se pudo confirmar la desvinculación. Intentá nuevamente." });
  }
});

app.post("/admin/device/:deviceId/distribution-update", async (req, res) => {
  const id = String(req.params.deviceId || "").trim().toUpperCase();
  const d = asegurarDevice(id);
  const count = Math.max(1, Math.min(MAX_PARTICIPANTS, Math.round(Number(req.body.participantCount || 1))));
  const participants = PARTICIPANT_NUMBERS.map(index => {
    const participantId = `p${index}`;
    const existing = d.participantes.find(p => p.id === participantId) || {};
    return {
      ...existing,
      id: participantId,
      nombre: index === 1 ? "EVETEC" : (index <= count ? String(req.body[`participant_name_${index}`] || "").trim().slice(0, 40) : String(existing.nombre || "").slice(0, 40)),
      porcentaje: index <= count ? Math.max(0, Math.min(100, Number(req.body[`participant_pct_${index}`] || 0))) : 0
    };
  });
  const selected = participants.slice(0, count);
  const active = selected.filter(p => p.nombre && p.porcentaje > 0);
  const total = selected.reduce((sum, p) => sum + p.porcentaje, 0);
  let error = "";
  if (selected.some(p => !p.nombre)) error = "Completá el nombre de todos los coparticipantes elegidos.";
  else if (!active.length) error = "Al menos un participante debe tener un porcentaje mayor a cero.";
  else if (Math.abs(total - 100) > 0.001) error = "Los participantes activos deben sumar exactamente 100%.";
  if (error) return res.redirect(adminDeviceUrl(id, `&dist_error=${encodeURIComponent(error)}`));
  try {
    await guardarVinculacionEquipo(id, current => {
      current.cantidadParticipantes = count;
      current.participantes = participants.map(participant => ({
        ...current.participantes.find(existing => existing.id === participant.id),
        id: participant.id, nombre: participant.nombre, porcentaje: participant.porcentaje
      }));
      current.pagadorComisionMp = "proportional";
      const evetecPercentage = Math.max(0, Math.min(100, Number(participants[0]?.porcentaje || 0)));
      current.comisionEvetecPorcentaje = evetecPercentage;
      current.modoCobro = evetecPercentage >= 99.999
        ? "evetec"
        : (evetecPercentage > 0 ? "owner_commission" : "owner_direct");
    });
    res.redirect(adminDeviceUrl(id));
  } catch (_) { res.status(503).send("No se pudo confirmar el reparto. Los porcentajes y cuentas anteriores se conservaron."); }
});

async function actualizarConfiguracionAdmin(req, res, deviceId) {
  const id = String(deviceId || "").trim().toUpperCase();
  try {
    if (!devices[id]) return res.status(404).send("Equipo no encontrado.");
    const d = asegurarDevice(id);
    if (!["basic", "gachapon"].includes(d.tipo)) throw configError("Usá el apartado de configuración de este tipo de equipo.", 400);
    const cfg = JSON.parse(JSON.stringify(d[campoConfiguracion(d)]));
    const present = key => Object.prototype.hasOwnProperty.call(req.body, key);
    const number = (key, min, max, integer = true) => {
      if (!present(key)) return undefined;
      const raw = req.body[key], value = Number(raw);
      if (typeof raw !== "string" || !raw.trim() || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) throw configError(`El campo ${key} debe tener un valor entre ${min} y ${max}.`, 400);
      return value;
    };
    for (const [key, limit] of [["nombre",60],["descripcion",120],["mensaje",100],["titulo",40]]) {
      if (!present(key)) continue;
      if (typeof req.body[key] !== "string" || req.body[key].trim().length > limit || (key === "nombre" && !req.body[key].trim())) throw configError(`Revisá el texto de ${key}.`, 400);
      cfg[key] = req.body[key].trim();
    }
    const operational = {};
    for (const [input, key] of [["activo","activo"],["mantenimiento","modoMantenimiento"]]) {
      if (req.body.serviceForm === "1" || present(input)) operational[key] = req.body[input] === "on";
    }
    if (typeof operational.activo === "boolean") cfg.activo = operational.activo;
    if (d.tipo === "gachapon") {
      for (const [input, key, min, max] of [["cantidadOpciones","cantidad_opciones",1,3],["segundosPorJugada","segundos_por_jugada",1,600],["pulsoMotorMs","pulso_motor_ms",100,10000],["pausaPremiosMs","pausa_premios_ms",0,10000]]) {
        const value = number(input,min,max); if (value !== undefined) cfg[key] = value;
      }
      if (present("modoActivacion")) {
        if (!["tiempo","pulsos"].includes(req.body.modoActivacion)) throw configError("Modo de activación inválido.",400);
        cfg.modo_activacion = req.body.modoActivacion;
      }
      cfg.planes.forEach((plan,index) => {
        const amount = number(`monto${index}`,1,100000000,false);
        if (amount !== undefined) plan.monto = Math.round(amount*100)/100;
        if (present(`etiqueta${index}`)) plan.etiqueta = String(req.body[`etiqueta${index}`]).trim().slice(0,28);
        plan.giro_ms = cfg.pulso_motor_ms;
      });
    } else {
      const amount = number("monto",1,100000000,false);
      if (amount !== undefined) cfg.monto = Math.round(amount*100)/100;
      const minutes = number("minutos",0,60), seconds = number("segundosServicio",0,59);
      const legacySeconds = number("segundos",1,3600);
      if (minutes !== undefined || seconds !== undefined) {
        const duration = (minutes ?? Math.floor(cfg.segundos/60))*60 + (seconds ?? cfg.segundos%60);
        if (duration < 1 || duration > 3600) throw configError("La duración debe estar entre 1 segundo y 60 minutos.",400);
        cfg.segundos = duration;
      } else if (legacySeconds !== undefined) cfg.segundos = legacySeconds;
      const wait = number("preinicioSegundos",0,120);
      if (wait !== undefined) cfg.preinicioSegundos = wait;
      if (req.body.serviceForm === "1" || present("preinicioHabilitado") || present("preinicioSegundos")) cfg.preinicioHabilitado = req.body.preinicioHabilitado === "on";
    }
    await guardarConfiguracionEquipo(id, cfg, { expectedRevision: req.body.configRevision, operational });
    res.redirect(adminDeviceUrl(id, "&saved=1"));
  } catch (error) {
    const status = [400,409].includes(error.status) ? error.status : 503;
    res.status(status).send(`<h1>No se guardaron los cambios</h1><p>${escaparHtml(error.message)}</p><a href="${adminDeviceUrl(id)}">Volver a la configuración</a>`);
  }
}

app.post("/admin/device/:deviceId/update", (req, res) => actualizarConfiguracionAdmin(req, res, req.params.deviceId));

app.get("/admin/prototype/usage-backup.csv", (req, res) => {
  const events = eventosUsoDevice(PROTOTYPE_DEVICE_ID);
  const columns = [
    "event_id", "payment_id", "device_id", "approved_at", "started_at", "finished_at",
    "amount_ars", "mp_fee_ars", "net_after_mp_ars", "sold_seconds", "actual_seconds",
    "evetec_ars", "owner_ars",
    ...PARTICIPANT_NUMBERS.flatMap(index => [`participant_${index}`, `participant_${index}_net`]),
    "mode", "completed"
  ];
  const rows = events.map(e => [
    e.event_id, e.payment_id, e.device_id,
    e.approved_epoch ? new Date(Number(e.approved_epoch) * 1000).toISOString() : "",
    e.started_epoch ? new Date(Number(e.started_epoch) * 1000).toISOString() : "",
    e.finished_epoch ? new Date(Number(e.finished_epoch) * 1000).toISOString() : "",
    (Number(e.amount_cents || 0) / 100).toFixed(2),
    (Number(e.mp_fee_cents || 0) / 100).toFixed(2),
    ((Number(e.amount_cents || 0) - Number(e.mp_fee_cents || 0)) / 100).toFixed(2),
    Number(e.sold_seconds || 0), Number(e.actual_seconds || 0),
    (Number(e.evetec_cents || 0) / 100).toFixed(2),
    (Number(e.owner_cents || 0) / 100).toFixed(2),
    ...PARTICIPANT_NUMBERS.map(number => number - 1).flatMap(index => {
      const p = (e.participants || [])[index] || {};
      return [p.nombre || "", (Number(p.neto_cents || 0) / 100).toFixed(2)];
    }),
    e.mode || "", e.completed !== false ? "yes" : "no"
  ]);
  const csv = "\uFEFF" + [columns, ...rows].map(row => row.map(celdaCsv).join(",")).join("\r\n");
  const stamp = new Date().toISOString().slice(0, 10);
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="evetec-${PROTOTYPE_DEVICE_ID}-${stamp}.csv"`);
  res.send(csv);
});

app.post("/admin/prototype/backup-confirm", (req, res) => {
  const d = asegurarDevice(PROTOTYPE_DEVICE_ID);
  d.backupConfirmedCount = eventosUsoDevice(PROTOTYPE_DEVICE_ID).length;
  d.backupConfirmedAt = new Date().toISOString();
  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/prototype/toggle-sales-log", (req, res) => {
  const d = asegurarDevice(PROTOTYPE_DEVICE_ID);
  d.registroVentasHabilitado = d.registroVentasHabilitado === false;
  guardarDatos();
  res.redirect("/admin");
});

app.get("/admin/prototype/live-stats", (req, res) => {
  const usageList = eventosUsoDevice(PROTOTYPE_DEVICE_ID);
  const d = asegurarDevice(PROTOTYPE_DEVICE_ID);
  const stats = usageList.length ? statsDesdeUso(PROTOTYPE_DEVICE_ID) : (d.stats || statsIniciales());
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    comisionesMp: Number(stats.comisionesMp || 0),
    netoDespuesMp: Number(stats.netoDespuesMp || 0),
    pagosAprobados: Number(stats.pagosAprobados || 0),
    participantTotals: stats.participantTotals || {}
  });
});

app.post("/admin/prototype/distribution-update", async (req, res) => {
  const d = asegurarDevice(PROTOTYPE_DEVICE_ID);
  const participants = PARTICIPANT_NUMBERS.map(index => ({
    id: `p${index}`,
    nombre: String(req.body[`participant_name_${index}`] || "").trim().slice(0, 40),
    porcentaje: Math.max(0, Math.min(100, Number(req.body[`participant_pct_${index}`] || 0)))
  }));
  const active = participants.filter(p => p.nombre && p.porcentaje > 0);
  const total = active.reduce((sum, p) => sum + p.porcentaje, 0);
  if (!active.length || Math.abs(total - 100) > 0.001) {
    return res.redirect(`/admin?dist_error=${encodeURIComponent("Los participantes activos deben sumar exactamente 100%.")}`);
  }
  if (participants.some(p => (!p.nombre && p.porcentaje > 0) || (p.nombre && p.porcentaje <= 0))) {
    return res.redirect(`/admin?dist_error=${encodeURIComponent("Cada participante debe tener nombre y un porcentaje mayor a cero.")}`);
  }
  try {
    await guardarVinculacionEquipo(PROTOTYPE_DEVICE_ID, current => {
      current.participantes = participants.map(participant => ({
        ...current.participantes.find(existing => existing.id === participant.id), ...participant
      }));
      current.pagadorComisionMp = "proportional";
    });
    res.redirect("/admin");
  } catch (_) { res.status(503).send("No se pudo confirmar el reparto. Los porcentajes y cuentas anteriores se conservaron."); }
});

app.post("/admin/prototype/update", (req, res) => actualizarConfiguracionAdmin(req, res, PROTOTYPE_DEVICE_ID));

app.post("/admin/global/update", (req, res) => {
  configGlobal.activo = req.body.activo === "on";
  configGlobal.mensajeGlobalActivo = req.body.mensajeGlobalActivo === "on";
  configGlobal.mensajeGlobal = req.body.mensajeGlobal || "";
  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/basic/update", (req, res) => actualizarConfiguracionAdmin(req, res, PROTOTYPE_DEVICE_ID));

function actualizarArrayPlanes(arr, body, prefijo) {
  for (let i = 0; i < 3; i++) {
    if (!arr[i]) {
      arr[i] = {
        id: `${prefijo}${i + 1}`,
        nombre: `Plan ${i + 1}`,
        segundos: 60,
        monto: 100,
        montoBase: 100,
        descripcion: ""
      };
    }

    arr[i].id = String(body[`id${i}`] || arr[i].id || `${prefijo}${i + 1}`).toUpperCase();
    arr[i].nombre = body[`nombre${i}`] || arr[i].nombre;
    arr[i].segundos = Number(body[`segundos${i}`]) || arr[i].segundos;
    arr[i].monto = Number(body[`monto${i}`]) || arr[i].monto;
    arr[i].montoBase = arr[i].montoBase || arr[i].monto;
    arr[i].descripcion = body[`descripcion${i}`] || arr[i].descripcion;
  }
}

app.post("/admin/gachapon/update", (req, res) => {
  configGlobal.gachapon.activo = req.body.activo === "on";
  configGlobal.gachapon.nombre = req.body.nombre || configGlobal.gachapon.nombre;
  configGlobal.gachapon.titulo = req.body.titulo || configGlobal.gachapon.titulo;
  configGlobal.gachapon.mensaje = req.body.mensaje || configGlobal.gachapon.mensaje;
  configGlobal.gachapon.instruccion = req.body.instruccion || configGlobal.gachapon.instruccion;
  configGlobal.gachapon.pulso_motor_ms = Math.max(100, Math.min(120000, Number(req.body.pulso_motor_ms) || configGlobal.gachapon.pulso_motor_ms));
  configGlobal.gachapon.pausa_premios_ms = Math.max(0, Math.min(30000, Number(req.body.pausa_premios_ms) || configGlobal.gachapon.pausa_premios_ms));

  for (let i = 0; i < 3; i++) {
    if (!configGlobal.gachapon.planes[i]) configGlobal.gachapon.planes[i] = {};
    const p = configGlobal.gachapon.planes[i];
    p.id = String(req.body[`id${i}`] || p.id || `G${i + 1}`).toUpperCase();
    p.creditos = Math.max(1, Math.min(99, Number(req.body[`creditos${i}`]) || p.creditos || i + 1));
    p.nombre = req.body[`nombre${i}`] || p.nombre || `${p.creditos} CREDITO`;
    p.etiqueta = req.body[`etiqueta${i}`] || p.etiqueta || "Elegir y pagar";
    p.monto = Math.max(1, Number(req.body[`monto${i}`]) || p.monto || 1000);
    p.montoBase = p.montoBase || p.monto;
    p.giro_ms = Math.max(500, Math.min(120000, Number(req.body[`giro_ms${i}`]) || p.giro_ms || 10000));
    p.descripcion = req.body[`descripcion${i}`] || p.descripcion || "";
  }

  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/arcade/update", (req, res) => {
  configGlobal.arcade.activo = req.body.activo === "on";
  configGlobal.arcade.nombre = req.body.nombre || configGlobal.arcade.nombre;
  configGlobal.arcade.titulo = req.body.titulo || configGlobal.arcade.titulo;
  configGlobal.arcade.mensaje = req.body.mensaje || configGlobal.arcade.mensaje;
  configGlobal.arcade.creditosPorPartida = Math.max(1, Math.min(10, Number(req.body.creditosPorPartida) || configGlobal.arcade.creditosPorPartida || 1));

  for (let i = 0; i < 3; i++) {
    if (!configGlobal.arcade.planes[i]) configGlobal.arcade.planes[i] = {};
    const p = configGlobal.arcade.planes[i];
    p.id = String(req.body[`id${i}`] || p.id || `A${i + 1}`).toUpperCase();
    p.creditos = Math.max(1, Math.min(99, Number(req.body[`creditos${i}`]) || p.creditos || i + 1));
    p.nombre = req.body[`nombre${i}`] || p.nombre || `${p.creditos} CREDITO`;
    p.etiqueta = req.body[`etiqueta${i}`] || p.etiqueta || "Jugar";
    p.monto = Math.max(1, Number(req.body[`monto${i}`]) || p.monto || 500);
    p.montoBase = p.montoBase || p.monto;
    p.descripcion = req.body[`descripcion${i}`] || p.descripcion || "";
  }

  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/premium/prices/update", (req, res) => {
  actualizarArrayPlanes(configGlobal.premium.planes, req.body, "P");
  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/premium/extra-prices/update", (req, res) => {
  actualizarArrayPlanes(configGlobal.premium.preciosExtra, req.body, "E");
  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/premium/promo/update", (req, res) => {
  configGlobal.premium.promoGlobal.activa = req.body.activa === "on";
  configGlobal.premium.promoGlobal.id = String(req.body.id || "PROMO").toUpperCase();
  configGlobal.premium.promoGlobal.nombre = req.body.nombre || configGlobal.premium.promoGlobal.nombre;
  configGlobal.premium.promoGlobal.segundos = Number(req.body.segundos) || configGlobal.premium.promoGlobal.segundos;
  configGlobal.premium.promoGlobal.monto = Number(req.body.monto) || configGlobal.premium.promoGlobal.monto;
  configGlobal.premium.promoGlobal.montoBase = configGlobal.premium.promoGlobal.montoBase || configGlobal.premium.promoGlobal.monto;
  configGlobal.premium.promoGlobal.descripcion = req.body.descripcion || configGlobal.premium.promoGlobal.descripcion;
  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/premium/discount", (req, res) => {
  const descuento = Number(req.body.descuento) || 0;

  configGlobal.premium.planes = configGlobal.premium.planes.map(p => ({
    ...p,
    montoBase: p.montoBase || p.monto,
    monto: aplicarDescuento(p.montoBase || p.monto, descuento)
  }));

  configGlobal.premium.preciosExtra = configGlobal.premium.preciosExtra.map(p => ({
    ...p,
    montoBase: p.montoBase || p.monto,
    monto: aplicarDescuento(p.montoBase || p.monto, descuento)
  }));

  configGlobal.mensajeGlobalActivo = true;
  configGlobal.mensajeGlobal = `Promoción premium aplicada: ${descuento}% OFF`;

  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/premium/reset-prices", (req, res) => {
  configGlobal.premium.planes = configGlobal.premium.planes.map(p => ({
    ...p,
    monto: p.montoBase || p.monto
  }));

  configGlobal.premium.preciosExtra = configGlobal.premium.preciosExtra.map(p => ({
    ...p,
    monto: p.montoBase || p.monto
  }));

  configGlobal.premium.promoGlobal.monto =
    configGlobal.premium.promoGlobal.montoBase || configGlobal.premium.promoGlobal.monto;

  configGlobal.mensajeGlobalActivo = true;
  configGlobal.mensajeGlobal = "Precios premium restaurados";

  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/device/add", (req, res) => {
  const id = String(req.body.deviceId || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 40);
  const tipo = String(req.body.tipo || detectarTipoDevice(id)).toLowerCase();

  if (id && !devices[id]) {
    devices[id] = nuevoDevice(["basic", "premium", "gachapon", "arcade", "vending"].includes(tipo) ? tipo : detectarTipoDevice(id));
    const d = asegurarDevice(id);
    if (d.tipo === "vending") {
      d.configuracionVending.nombre = id.replace(/[_-]+/g, " ");
    } else if (d.tipo === "gachapon") {
      d.configuracionGachapon.nombre = id.includes("PELUCHE") ? "Máquina de Peluches 1" : id.replace(/[_-]+/g, " ");
    } else {
      d.configuracionServicio.nombre = id.replace(/[_-]+/g, " ");
    }
  }

  guardarDatos();
  res.redirect(id ? adminDeviceUrl(id) : "/admin");
});

app.post("/admin/device/:deviceId/status", async (req, res) => {
  const d = asegurarDevice(req.params.deviceId);
  const active = req.body.activo === "1";
  if (!["basic", "gachapon"].includes(d.tipo)) {
    d.activo = active; if (active) d.modoMantenimiento = false;
    guardarDatos(); return res.redirect("/admin");
  }
  try {
    await guardarConfiguracionEquipo(req.params.deviceId, d[campoConfiguracion(d)], { operational: { activo: active, modoMantenimiento: active ? false : d.modoMantenimiento } });
    res.redirect("/admin");
  } catch (error) { res.status(error.status || 503).send(escaparHtml(error.message)); }
});

app.post("/admin/device/:deviceId/maintenance", async (req, res) => {
  const d = asegurarDevice(req.params.deviceId);
  const maintenance = req.body.mantenimiento === "1";
  if (!["basic", "gachapon"].includes(d.tipo)) {
    d.modoMantenimiento = maintenance; if (maintenance) d.activo = false;
    guardarDatos(); return res.redirect("/admin");
  }
  try {
    await guardarConfiguracionEquipo(req.params.deviceId, d[campoConfiguracion(d)], { operational: { modoMantenimiento: maintenance, activo: maintenance ? false : d.activo } });
    res.redirect("/admin");
  } catch (error) { res.status(error.status || 503).send(escaparHtml(error.message)); }
});

app.post("/admin/device/:deviceId/commission", (req, res) => {
  const d = asegurarDevice(req.params.deviceId);
  d.comisionEvetecPorcentaje = Number(req.body.comision);

  if (!Number.isFinite(d.comisionEvetecPorcentaje)) {
    d.comisionEvetecPorcentaje = COMISION_EVETEC_PORCENTAJE;
  }

  guardarDatos();
  res.redirect("/admin");
});

app.post("/admin/device/:deviceId/billing", (req, res) => {
  const d = asegurarDevice(req.params.deviceId);
  const modo = String(req.body.modoCobro || "owner_commission");

  d.modoCobro = ["owner_commission", "owner_direct", "evetec"].includes(modo)
    ? modo
    : "owner_commission";

  guardarDatos();
  res.redirect("/admin");
});

// =====================================================
// HEALTH
// =====================================================

app.get("/health", (req, res) => {
  const deviceSummary = Object.fromEntries(
    Object.entries(devices).map(([id, d]) => [id, {
      tipo: d.tipo,
      activo: Boolean(d.activo),
      online: Boolean(d.online),
      modoMantenimiento: Boolean(d.modoMantenimiento),
      ultimaConexion: d.ultimaConexion || null,
      ownerLinked: cuentaExternaLista(d),
      ownerUserId: participantePrincipalParaCobro(d)?.userId || d.ownerUserId || null,
      modoCobro: d.modoCobro,
      sales_reset_generation: Number(d.salesResetGeneration || 0),
      comisionEvetecPorcentaje: d.comisionEvetecPorcentaje,
      telemetria: d.telemetria || null
    }])
  );

  res.json({
    ok: true,
    server: "DUAL_TIMERS_PREMIUM_BASIC",
    vendingProtocol: 2,
    vendingPanel: "2.1",
    publicBaseUrl: PUBLIC_BASE_URL,
    redirectUri: REDIRECT_URI,
    mpClientId: Boolean(MP_CLIENT_ID),
    mpClientSecret: Boolean(MP_CLIENT_SECRET),
    fallbackToken: Boolean(EVETEC_MP_TOKEN),
    adminProtected: Boolean(ADMIN_PASSWORD),
    deviceApiProtected: Boolean(DEVICE_API_KEY),
    persistence: databaseReady ? "postgresql" : "local-file-ephemeral",
    configurationPersistence: configStore.pool ? "postgresql-confirmed" : (configStore.persistentRequired ? "unavailable" : "local-file"),
    databaseConfigured: Boolean(DATABASE_URL),
    devices: deviceSummary
  });
});

// =====================================================
// ONLINE CHECK
// =====================================================

setInterval(() => {
  const ahora = Date.now();

  for (const id of Object.keys(devices)) {
    const d = devices[id];

    if (!d.ultimaConexion) {
      d.online = false;
      continue;
    }

    d.online = d.tipo === "vending" ? vendingV2.online(d, ahora) : ahora - new Date(d.ultimaConexion).getTime() < 20000;
  }
}, 5000);

// =====================================================
// START
// =====================================================

async function startServer() {
  await iniciarPersistencia();
  if (DATABASE_URL && !databaseReady && !localSnapshotLoaded) {
    throw new Error("No se pudo restaurar la base de datos y no hay configuración local válida. Se reintentará al reiniciar para evitar usar valores por defecto.");
  }
  app.listen(PORT, "0.0.0.0", () => {
  console.log("=======================================");
  console.log(" SERVER DUAL - PREMIUM + BASIC");
  console.log("=======================================");
  console.log(`Servidor local: http://localhost:${PORT}`);
  console.log(`URL pública: ${PUBLIC_BASE_URL}`);
  console.log(`Redirect URI: ${REDIRECT_URI}`);
  console.log(`Admin: ${PUBLIC_BASE_URL}/admin`);
  console.log("=======================================");
  });
}

startServer().catch(err => {
  console.error("No se pudo iniciar el servidor:", err);
  process.exit(1);
});

// =====================================================
// EXPENDEDORA EVETEC - AISLADA DE LOS MODULOS EXISTENTES
// =====================================================

app.get("/admin/vending/:deviceId/status", (req, res) => {
  const d = devices[req.params.deviceId.toUpperCase()];
  if (d?.tipo !== "vending") return res.sendStatus(404);
  res.set("Cache-Control", "no-store").json(vendingV2.status(d));
});

app.get("/vending/presence/:deviceId", requireVendingDevice, (req, res) => {
  const d = devices[req.params.deviceId.toUpperCase()];
  if (d?.tipo !== "vending") return res.sendStatus(404);
  vendingV2.contact(d, req);
  res.set("Cache-Control", "no-store").status(204).end();
});

app.get("/vending/config/:deviceId", requireVendingDevice, (req, res) => {
  const deviceId = String(req.params.deviceId || "").trim().toUpperCase();
  const d = devices[deviceId];
  if (d?.tipo !== "vending") return res.status(404).json({ ok: false, error: "vending_not_found" });
  vendingV2.contact(d, req);
  res.set("Cache-Control", "private, no-store");
  const active = estadoOperativo(deviceId).ok;
  const tag = 'W/"v2-' + deviceId.replace(/[^A-Z0-9_-]/g, "") + "-" +
    Number(d.configuracionVending.version) + "-" + Number(active) + '"';
  res.set("ETag",tag);
  if (req.get("if-none-match") === tag) return res.status(304).end();
  res.json({
    ok: true, deviceId, nombre: d.configuracionVending.nombre,
    version: d.configuracionVending.version, activo: active,
    productos: d.configuracionVending.productos.map(product => ({
      slot: product.slot, productId: product.productId, code: product.codigo,
      name: product.nombre, priceCents: Math.round(Number(product.monto) * 100),
      price: `$${Number(product.monto).toLocaleString("es-AR")}`,
      imageUrl: product.imagenUrl, accent: product.color, stock: product.stock,
      enabled: product.activo && product.stock > 0
    }))
  });
});

app.post("/vending/create-payment", requireVendingDevice, async (req, res) => {
  try {
    const deviceId = String(req.body.device_id || req.body.deviceId || "").trim().toUpperCase();
    const d = asegurarDevice(deviceId);
    if (d.tipo !== "vending") return res.status(404).json({ ok: false, error: "vending_not_found" });
    vendingV2.contact(d, req);
    if (d.vendingReview) return res.status(409).json({ ok:false, error:"delivery_review" });
    if (req.body.catalogVersion != null && Number(req.body.catalogVersion) !== Number(d.configuracionVending.version))
      return res.status(409).json({ok:false,error:"stale_catalog"});
    const pedido = normalizarPedidoPago({ ...req.body, device_id: deviceId });
    const pago = await crearPagoMercadoPago(pedido);
    const local = pagosCreados[pago.id];
    local.product_id = pedido.product_id;
    local.vend_code = pedido.vend_code;
    local.vendDelivered = false;
    guardarDatos();
    res.json({ ok: true, paymentId: pago.id, link: pago.link,
      amountCents: Math.round(Number(pago.monto) * 100), expiresIn: 600, state: "pending" });
  } catch (err) {
    console.error("Error /vending/create-payment:", err.message);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get("/vending/payment/:paymentId", requireVendingDevice, async (req, res) => {
  const paymentId = String(req.params.paymentId || "");
  const deviceId = String(req.query.deviceId || req.query.device_id || "").trim().toUpperCase();
  const local = pagosCreados[paymentId];
  if (!local || local.device_id !== deviceId || local.tipo !== "vending") {
    return res.status(404).json({ ok: false, error: "payment_not_found" });
  }
  if (devices[deviceId]?.tipo !== "vending") return res.sendStatus(404);
  vendingV2.contact(devices[deviceId], req);
  if (local.vendDelivered) return res.json({ ok: true, state: "delivered" });
  if (local.vendReview) return res.json({ ok: true, state: "review" });
  const state = await buscarEstadoMercadoPago(paymentId);
  const approved = state.estado === "approved" && state.verificado === true && local.verificado === true;
  if (!approved) return res.json({ ok: true, state: state.estado || "pending", detail: state.detalle || "" });
  if (local.vendDelivered) return res.json({ ok: true, state: "delivered" });
  if (!local.vendAuthorizationPayload || Number(local.vendAuthorizationPayload.exp) <= Date.now() || !local.vendReceipt) {
    local.vendAuthorizationPayload = { paymentId, deviceId, productId: local.product_id,
      code: local.vend_code, nonce: crypto.randomUUID(), exp: Date.now() + 2 * 60 * 1000 };
    local.vendAuthorization = firmarAutorizacionVending(local.vendAuthorizationPayload);
    // Independent one-sale identifier for recording ACKs after network loss.
    // It never authorizes a pulse and cannot be used to request a new sale.
    local.vendReceipt ||= crypto.randomUUID();
  }
  try { await guardarDatosConfirmado(); }
  catch { return res.status(503).json({ok:false,error:"authorization_store_failed"}); }
  res.json({ ok: true, state: "approved", ...local.vendAuthorizationPayload,
    authorization: local.vendAuthorization, receiptId: local.vendReceipt });
});

async function persistVend(res, body) {
  try { await guardarDatosConfirmado(); return res.json(body); }
  catch { return res.status(503).json({ok:false,error:"pending_storage"}); }
}

app.post("/admin/vending/:deviceId/resolve", (req, res) => {
  const id = req.params.deviceId.toUpperCase();
  const d = devices[id];
  const paymentId = String(req.body.paymentId || "");
  const sale = pagosCreados[paymentId];
  if (!req.is("application/json") || req.get("x-evetec-review") !== "close" ||
      (req.get("sec-fetch-site") && req.get("sec-fetch-site") !== "same-origin")) return res.sendStatus(403);
  if (d?.tipo !== "vending" || d.vendingReview?.id !== paymentId ||
      !sale?.vendReview || sale.device_id !== id) return res.sendStatus(409);
  sale.vendReviewClosed = new Date().toISOString();
  delete d.vendingReview;
  return persistVend(res, {ok:true});
});

app.post(["/vending/delivered", "/vending/review"], requireVendingDevice, (req, res) => {
  const payload = leerAutorizacionVending(req.body.authorization);
  const paymentId = String(req.body.paymentId || "");
  const deviceId = String(req.body.deviceId || "").trim().toUpperCase();
  const local = pagosCreados[paymentId];
  const validAuth = payload && payload.paymentId === paymentId && payload.deviceId === deviceId &&
    local?.vendAuthorization === req.body.authorization;
  const validReceipt = local?.vendReceipt && typeof req.body.receiptId === "string" &&
    comparacionSegura(local.vendReceipt, req.body.receiptId);
  if (!local || local.tipo !== "vending" || local.device_id !== deviceId || local.verificado !== true ||
      local.estado !== "approved" || (!validAuth && !validReceipt)) {
    return res.status(403).json({ok:false,error:"invalid_vend_receipt"});
  }
  const d = devices[deviceId];
  if (d?.tipo !== "vending") return res.sendStatus(404);
  vendingV2.contact(d,req);
  if (local.vendDelivered) return persistVend(res, {ok:true,state:"delivered",alreadyConfirmed:true});
  if (req.path === "/vending/review") {
    if (local.vendReviewClosed) return persistVend(res, {ok:true,state:"review_closed"});
    if (d.vendingReview && d.vendingReview.id !== paymentId) return res.sendStatus(409);
    if (local.vendReview && d.vendingReview?.id === paymentId) return res.json({ok:true,state:"review"});
    local.vendReview ||= new Date().toISOString();
    d.vendingReview = { id:paymentId, code:local.vend_code, date:local.vendReview };
    return persistVend(res, {ok:true,state:"review"});
  }
  if (local.vendReview) return res.sendStatus(409);
  if (req.body.ackFirst !== true || req.body.ackSecond !== true) {
    return res.status(400).json({ ok: false, error: "receiver_ack_required" });
  }
  local.vendDelivered = true;
  local.vendDeliveredAt = new Date().toISOString();
  const product = d.configuracionVending.productos.find(item => item.productId === local.product_id);
  if (product) {
    product.stock = Math.max(0, Number(product.stock || 0) - 1);
    if (product.stock <= 0) product.activo = false;
    d.configuracionVending.version = Number(d.configuracionVending.version || 0) + 1;
  }
  if (d.registroVentasHabilitado !== false) registrarPagoVerificado(local, local.payment_id);
  return persistVend(res, {ok:true,state:"delivered"});
});
