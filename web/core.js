// ============================================================================
//  core.js — Nucleo compartido de la consola da Vinci Sim
//  Config de hardware, helpers, bus de eventos, estado global del sistema,
//  router de vistas, catalogo de tareas/metricas y almacenamiento de sesiones.
//  Todos los modulos (teleop, session, history, oculus) se apoyan en esto.
// ============================================================================
window.App = window.App || {};

/* ---------------------------------------------------------------------------
 * Config de hardware / canales
 * (globales para compatibilidad con oculus.js; tambien expuestas en App.config)
 * ------------------------------------------------------------------------- */
const ARMS = ["left", "right"];              // pares maestro/esclavo (cada uno con SU camara de brazo)
const VIEWS = ["general1", "general2"];       // camaras generales (solo video, sin brazo)
const ALL = [...ARMS, ...VIEWS];
const hasRobot = (name) => ARMS.includes(name);

// Etiquetas legibles por canal (los nombres internos = salas de señalizacion)
App.LABELS = { left: "Brazo Izq.", right: "Brazo Der.", general1: "General 1", general2: "General 2" };
App.SHORT = { left: "Izq", right: "Der", general1: "Gen 1", general2: "Gen 2" };
App.label = (name) => App.LABELS[name] || (name.charAt(0).toUpperCase() + name.slice(1));
App.shortLabel = (name) => App.SHORT[name] || App.label(name);
const MOTORS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"];
const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

// Apunta a un leader_bridge remoto via ?server=wss://host  y clave via ?token=CLAVE.
// (Con el frontend en Vercel/HTTPS el servidor debe ser wss:// por mixed-content.)
const _params = new URLSearchParams(location.search);
const SERVER_PARAM = _params.get("server");
const TOKEN = _params.get("token") || "";
const WS_BASE = SERVER_PARAM
  ? SERVER_PARAM.replace(/\/$/, "")
  : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;

/** Construye una URL de WebSocket agregando token y parametros extra. */
App.wsUrl = (path, extra) => {
  const qs = new URLSearchParams(extra || {});
  if (TOKEN) qs.set("token", TOKEN);
  const q = qs.toString();
  return `${WS_BASE}${path}${q ? "?" + q : ""}`;
};

App.config = { ARMS, VIEWS, ALL, MOTORS, ICE_SERVERS, WS_BASE, TOKEN, hasRobot };
App.channels = () => ALL;

// Umbrales de seguridad (ms). Sobre estos, la consola alerta al operador.
App.SAFETY = { rttWarnMs: 180, rttDangerMs: 350, staleMs: 1500 };

/* ---------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);
App.$ = $;

/** Mini creador de elementos: h("div", {class:"x", onClick:fn}, hijo1, hijo2) */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(kid));
  }
  return el;
}
App.h = h;

const title = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
App.title = title;

App.fmtDur = (ms) => {
  if (!ms || ms < 0) return "0:00";
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
App.fmtDate = (ts) =>
  new Date(ts).toLocaleString("es-MX", { dateStyle: "medium", timeStyle: "short" });

/* ---------------------------------------------------------------------------
 * Bus de eventos simple (pub/sub)
 * ------------------------------------------------------------------------- */
App.bus = (() => {
  const map = {};
  return {
    on(ev, fn) { (map[ev] = map[ev] || []).push(fn); },
    emit(ev, data) { (map[ev] || []).forEach((fn) => fn(data)); },
  };
})();

/* ---------------------------------------------------------------------------
 * Estado global del sistema (conexion, sesion) + render de indicadores
 * ------------------------------------------------------------------------- */
App.status = {
  arms: {},                 // nombre -> idle|signaling|connecting|connected|failed
  positions: "idle",        // idle|reading|error
  connection: "disconnected", // disconnected|connecting|connected
  session: "inactive",      // inactive|active

  setArm(name, state) { this.arms[name] = state; this.render(); },
  setPositions(s) { this.positions = s; this.render(); },
  setConnection(s) { this.connection = s; this.render(); App.bus.emit("connection", s); },
  setSession(s) { this.session = s; this.render(); App.bus.emit("session-state", s); },

  render() {
    renderChips();
    renderBadges();
    App.bus.emit("status", this);
  },
};

/* ---------------------------------------------------------------------------
 * Modelo de SEGURIDAD: RTT por brazo, freshness y paro de emergencia (E-STOP).
 * teleop.js lo alimenta; el HUD 2D y el de VR se suscriben a "safety".
 * ------------------------------------------------------------------------- */
App.safety = {
  rtt: {},              // nombre -> ms
  lastSeen: {},         // nombre -> timestamp (Date.now) del ultimo dato del brazo
  estop: false,         // true = envio de comandos bloqueado

  setRtt(name, ms) { this.rtt[name] = ms; this.lastSeen[name] = Date.now(); App.bus.emit("safety", this.snapshot()); },
  seen(name) { this.lastSeen[name] = Date.now(); },

  /** Peor nivel entre todos los brazos: "ok" | "warn" | "danger". */
  worst() {
    let level = "ok";
    const now = Date.now();
    for (const name of ARMS) {
      const rtt = this.rtt[name];
      const stale = !this.lastSeen[name] || now - this.lastSeen[name] > App.SAFETY.staleMs;
      const conn = App.status.arms[name];
      if (conn === "failed" || conn === "idle" || stale) return "danger";
      if (rtt != null && rtt >= App.SAFETY.rttDangerMs) return "danger";
      if (rtt != null && rtt >= App.SAFETY.rttWarnMs) level = "warn";
    }
    return level;
  },

  snapshot() {
    return { rtt: { ...this.rtt }, worst: this.worst(), estop: this.estop };
  },

  setEstop(on) {
    this.estop = on;
    App.bus.emit("estop", on);
    App.bus.emit("safety", this.snapshot());
    App.toast(on ? "⛔ PARO DE EMERGENCIA — envío de comandos detenido" : "Comandos reanudados",
      on ? "danger" : "ok");
  },
  toggleEstop() { this.setEstop(!this.estop); },
};

function renderChips() {
  const host = $("connChips");
  if (!host) return;
  host.innerHTML = "";
  for (const name of ALL) {
    const st = App.status.arms[name] || "idle";
    const cls =
      st === "connected" ? "ok" : st === "failed" ? "danger" : st === "idle" ? "" : "warn";
    host.append(
      h("span", { class: "chip " + cls, title: `${App.label(name)}: ${st}` },
        h("i", { class: "dot" }),
        App.shortLabel(name))
    );
  }
}

function renderBadges() {
  const sb = $("sessionBadge");
  if (sb) {
    const active = App.status.session === "active";
    sb.textContent = active ? "● En sesión" : "○ Inactivo";
    sb.className = "badge " + (active ? "ok" : "muted");
  }
  const c = App.status.connection;
  const bc = $("btnConnect"), bd = $("btnDisconnect");
  if (bc && bd) {
    const busy = c === "connected" || c === "connecting";
    bc.disabled = busy;
    bd.disabled = !busy;
    bc.textContent = c === "connecting" ? "Conectando…" : "Conectar";
  }
}

/* ---------------------------------------------------------------------------
 * Toast (notificaciones ligeras)
 * ------------------------------------------------------------------------- */
App.toast = (msg, type = "") => {
  const host = $("toast");
  if (!host) return;
  const t = h("div", { class: "toast-item " + type }, msg);
  host.append(t);
  setTimeout(() => t.classList.add("show"), 10);
  setTimeout(() => { t.classList.remove("show"); setTimeout(() => t.remove(), 300); }, 3200);
};

/* ---------------------------------------------------------------------------
 * Router de vistas (SPA por pestañas)
 * ------------------------------------------------------------------------- */
App.router = {
  current: null,
  init() {
    document.querySelectorAll("#mainTabs .tab").forEach((t) =>
      t.addEventListener("click", () => this.show(t.dataset.view))
    );
    this.show("operate");
  },
  show(view) {
    this.current = view;
    document.querySelectorAll("#mainTabs .tab").forEach((t) =>
      t.classList.toggle("active", t.dataset.view === view)
    );
    document.querySelectorAll(".view").forEach((v) =>
      v.classList.toggle("active", v.id === "view-" + view)
    );
    App.bus.emit("view", view);
  },
};

/* ---------------------------------------------------------------------------
 * Catalogo de TAREAS de evaluacion (circuitos quirurgicos)
 * ------------------------------------------------------------------------- */
App.TASKS = [
  {
    id: "peg_transfer", label: "Peg Transfer", icon: "🔺", cameras: 2, targetSec: 300,
    desc: "Transferir aros entre postes alternando ambos brazos. Evalua coordinacion bimanual, precision y economia de movimiento.",
  },
  {
    id: "precision_cut", label: "Corte de precision", icon: "✂️", cameras: 2, targetSec: 240,
    desc: "Seguir y cortar una trayectoria marcada sin salirse del margen. Evalua control fino y estabilidad.",
  },
  {
    id: "suture", label: "Sutura simple", icon: "🧵", cameras: 2, targetSec: 420,
    desc: "Pasar el hilo por los puntos objetivo en orden. Evalua destreza, planeacion y manejo de profundidad.",
  },
];
App.taskById = (id) => App.TASKS.find((t) => t.id === id);

/* ---------------------------------------------------------------------------
 * Esquema de METRICAS (lo llenara el modulo de CV en la fase siguiente)
 * good: "high" = mas es mejor ; "low" = menos es mejor
 * ------------------------------------------------------------------------- */
App.METRICS = [
  { key: "completionTimeSec", label: "Tiempo de finalizacion", unit: "s", good: "low" },
  { key: "economyOfMotion", label: "Economia de movimiento", unit: "%", good: "high" },
  { key: "pathLengthTotal", label: "Longitud de trayectoria", unit: "m", good: "low" },
  { key: "smoothness", label: "Suavidad (anti-temblor)", unit: "/100", good: "high" },
  { key: "bimanualSync", label: "Coordinacion bimanual", unit: "%", good: "high" },
  { key: "errors", label: "Errores / colisiones", unit: "", good: "low" },
];

App.scoreLevel = (total) => {
  if (total == null) return { label: "—", cls: "muted" };
  if (total >= 80) return { label: "Avanzado", cls: "ok" };
  if (total >= 60) return { label: "Intermedio", cls: "warn" };
  return { label: "Principiante", cls: "danger" };
};

/* ---------------------------------------------------------------------------
 * Modelo + almacenamiento de SESIONES (localStorage)
 * Abstraido para que luego pueda apuntar a un backend sin cambiar los modulos.
 * ------------------------------------------------------------------------- */
App.store = {
  KEY: "davinci_sessions_v1",

  all() {
    try { return JSON.parse(localStorage.getItem(this.KEY)) || []; }
    catch { return []; }
  },
  _write(list) {
    localStorage.setItem(this.KEY, JSON.stringify(list));
    App.bus.emit("sessions", list);
  },
  get(id) { return this.all().find((s) => s.id === id); },
  save(session) {
    const list = this.all();
    const i = list.findIndex((s) => s.id === session.id);
    if (i >= 0) list[i] = session; else list.unshift(session);
    this._write(list);
    return session;
  },
  remove(id) { this._write(this.all().filter((s) => s.id !== id)); },

  /** Crea una sesion nueva con el esquema completo (campos de CV en null). */
  newSession(fields) {
    const now = Date.now();
    return Object.assign(
      {
        id: "sess_" + now,
        createdAt: now,
        operator: "",
        task: null,
        taskLabel: "",
        status: "draft",          // draft | in_progress | completed | aborted
        startedAt: null,
        endedAt: null,
        durationMs: 0,
        arms: [...ARMS],
        metrics: Object.fromEntries(App.METRICS.map((m) => [m.key, null])),
        score: { total: null, level: null },
        events: [],               // marcadores/anotaciones {t, label}
        notes: "",
      },
      fields || {}
    );
  },

  /** Siembra datos de ejemplo la primera vez (para que el historial no este vacio). */
  seedIfEmpty() {
    if (this.all().length) return;
    const mk = (daysAgo, task, status, dur, metrics, total, operator, notes) => {
      const created = Date.now() - daysAgo * 86400000;
      return {
        id: "sess_seed_" + created,
        createdAt: created,
        operator,
        task,
        taskLabel: App.taskById(task).label,
        status,
        startedAt: created,
        endedAt: created + dur,
        durationMs: dur,
        arms: [...ARMS],
        metrics,
        score: { total, level: App.scoreLevel(total).label },
        events: [],
        notes: notes || "",
      };
    };
    this._write([
      mk(1, "peg_transfer", "completed", 214000,
        { completionTimeSec: 214, economyOfMotion: 82, pathLengthTotal: 6.4, smoothness: 74, bimanualSync: 68, errors: 2 },
        76, "Yael Morales", "Buen ritmo; leve temblor al final."),
      mk(3, "suture", "completed", 388000,
        { completionTimeSec: 388, economyOfMotion: 71, pathLengthTotal: 9.1, smoothness: 63, bimanualSync: 59, errors: 4 },
        64, "Yael Morales", ""),
      mk(5, "precision_cut", "aborted", 96000,
        { completionTimeSec: null, economyOfMotion: null, pathLengthTotal: 3.1, smoothness: null, bimanualSync: null, errors: 1 },
        null, "Invitado", "Interrumpida por el operador."),
    ]);
  },
};
