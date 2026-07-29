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
// Camaras generales (solo video, sin brazo). 'general1' es la CENITAL, con la que se evalua.
// La lateral 'general2' se retiro: no estaba calibrada, la evaluacion no la usaba (la altura
// la aproxima la cinematica) y solo ocupaba un hueco vacio en el panel. Para recuperarla:
// añadirla aqui, poner cameras.side en vision_config.json y lanzarla con --camera general2:N.
const VIEWS = ["general1"];
const ALL = [...ARMS, ...VIEWS];
const hasRobot = (name) => ARMS.includes(name);

// Human-readable labels per channel (internal names = signalling rooms)
App.LABELS = { left: "Left Arm", right: "Right Arm", general1: "Top view" };
App.SHORT = { left: "L", right: "R", general1: "Top" };
App.label = (name) => App.LABELS[name] || (name.charAt(0).toUpperCase() + name.slice(1));
App.shortLabel = (name) => App.SHORT[name] || App.label(name);
const MOTORS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"];

// Apunta a un leader_bridge remoto via ?server=wss://host  y clave via ?token=CLAVE.
// (Con el frontend en Vercel/HTTPS el servidor debe ser wss:// por mixed-content.)
// ?lan=1 omite STUN (usar en LAN pura junto con --lan del lado del follower: ambos
// extremos deben coincidir, si no uno sigue anunciando el candidato de IP publica).
const _params = new URLSearchParams(location.search);
const SERVER_PARAM = _params.get("server");
const TOKEN = _params.get("token") || "";
const ICE_SERVERS = _params.get("lan") ? [] : [{ urls: "stun:stun.l.google.com:19302" }];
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
  new Date(ts).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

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
    App.toast(on ? "⛔ EMERGENCY STOP — command output halted" : "Commands resumed",
      on ? "danger" : "ok");
  },
  toggleEstop() { this.setEstop(!this.estop); },
};

/** One row per link in the safety rail: state dot, name, state text and its latency. */
function renderChips() {
  const host = $("connChips");
  if (!host) return;
  host.innerHTML = "";
  for (const name of ALL) {
    const st = App.status.arms[name] || "idle";
    const cls = st === "connected" ? "ok" : st === "failed" ? "danger" : st === "idle" ? "" : "warn";
    const rtt = App.safety.rtt[name];
    host.append(
      h("div", { class: "arm-row " + cls, title: `${App.label(name)}: ${st}` },
        h("i", { class: "dot" }),
        h("div", { class: "col" },
          h("span", { class: "name" }, App.label(name)),
          h("span", { class: "state" }, st.toUpperCase())),
        h("span", { class: "rtt" }, hasRobot(name) && rtt != null ? rtt + " ms" : "—")));
  }
}

/** Worst-arm latency: big number + a rolling sparkline of the last samples. */
const RTT_HISTORY = [];
function renderRtt() {
  const host = $("rttValue"), bars = $("rttBars");
  if (!host || !bars) return;
  const vals = ARMS.map((a) => App.safety.rtt[a]).filter((v) => v != null);
  const worst = vals.length ? Math.max(...vals) : null;
  const lvl = worst == null ? "" : worst >= App.SAFETY.rttDangerMs ? "danger"
    : worst >= App.SAFETY.rttWarnMs ? "warn" : "";
  host.className = "rtt-value " + lvl;
  host.firstChild.textContent = worst == null ? "—" : worst;

  if (worst != null) {
    RTT_HISTORY.push(worst);
    if (RTT_HISTORY.length > 30) RTT_HISTORY.shift();
  }
  const top = Math.max(App.SAFETY.rttDangerMs, ...RTT_HISTORY, 1);
  bars.innerHTML = "";
  for (const v of RTT_HISTORY) {
    const c = v >= App.SAFETY.rttDangerMs ? "danger" : v >= App.SAFETY.rttWarnMs ? "warn" : "";
    bars.append(h("i", { class: c, style: `height:${Math.max(4, (v / top) * 100)}%` }));
  }
}

function renderBadges() {
  const sb = $("sessionBadge");
  if (sb) {
    const active = App.status.session === "active";
    sb.textContent = active ? "● In session" : "○ Idle";
    sb.className = "badge " + (active ? "ok" : "muted");
  }
  const c = App.status.connection;
  const bc = $("btnConnect"), bd = $("btnDisconnect");
  if (bc && bd) {
    const busy = c === "connected" || c === "connecting";
    bc.disabled = busy;
    bd.disabled = !busy;
    bc.textContent = c === "connecting" ? "Connecting…" : "Connect";
  }
  const th = $("rttThreshold");
  if (th) th.textContent = `warn ${App.SAFETY.rttWarnMs} ms`;
  renderRtt();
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
 * Iconos SVG (stroke, currentColor) — set consistente para toda la UI
 * ------------------------------------------------------------------------- */
const ICONS = {
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  link: '<path d="M9 12h6"/><path d="M10 8H7a4 4 0 0 0 0 8h3"/><path d="M14 8h3a4 4 0 0 1 0 8h-3"/>',
  power: '<path d="M12 3v9"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>',
  stop: '<path d="M8.6 2h6.8L22 8.6v6.8L15.4 22H8.6L2 15.4V8.6z"/><path d="M12 8v4"/><circle cx="12" cy="16" r=".6" fill="currentColor" stroke="none"/>',
  vr: '<rect x="2" y="7" width="20" height="10" rx="3"/><path d="M8.5 17c1-2 2-2.4 3.5-2.4s2.5.4 3.5 2.4"/>',
  expand: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3"/>',
  play: '<path d="M7 4v16l13-8z" fill="currentColor" stroke="none"/>',
  square: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>',
  flag: '<path d="M5 22V4M5 4h13l-2.5 4L18 12H5"/>',
  rotate: '<path d="M4 12a8 8 0 1 0 2.5-5.8L3 9"/><path d="M3 4v5h5"/>',
  save: '<path d="M5 3h11l3 3v15H5z"/><path d="M8 3v5h7"/><rect x="8" y="13" width="8" height="6"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  activity: '<path d="M3 12h4l3 8 4-16 3 8h4"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4-2v-4z"/>',
  check: '<path d="M4 12l5 5L20 6"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
};
App.iconSvg = (name) =>
  `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ` +
  `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

/** Reemplaza <span data-icon="x"> por su SVG en un contenedor (o en todo el doc). */
App.mountIcons = (root) => {
  (root || document).querySelectorAll("[data-icon]").forEach((el) => {
    if (!el.dataset.mounted) { el.innerHTML = App.iconSvg(el.dataset.icon); el.dataset.mounted = "1"; }
  });
};

/** Titulo de la pestaña del navegador, reactivo al estado de sesion. */
App.setTitle = (recording) => {
  document.title = (recording ? "● Recording — " : "") + "da Vinci Sim";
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
 * Catalogue of assessment TASKS
 * ------------------------------------------------------------------------- */
// `available: false` = the vision module cannot score this task yet. Such tasks are shown
// disabled instead of being startable: picking one would run the Peg Transfer scoring on it
// and produce a meaningless result.
App.TASKS = [
  {
    id: "peg_transfer", label: "Peg Transfer", icon: "🔺", available: true, rings: 6,
    desc: "Move each ring to the opposite side, handing it over between arms mid-way. Assesses bimanual coordination, precision and economy of motion.",
  },
  {
    id: "precision_cut", label: "Precision Cutting", icon: "✂️", available: false,
    desc: "Follow and cut a marked path without straying off the margin. Assesses fine control and stability.",
  },
  {
    id: "suture", label: "Simple Suture", icon: "🧵", available: false,
    desc: "Pass the thread through the target points in order. Assesses dexterity, planning and depth handling.",
  },
];
App.taskById = (id) => App.TASKS.find((t) => t.id === id);

/* ---------------------------------------------------------------------------
 * METRICS schema. Filled in by the vision module on the slave PC.
 * good: "high" = higher is better ; "low" = lower is better
 * group: "outcome" (what was achieved) · "quality" (how it was moved) · "errors"
 * ------------------------------------------------------------------------- */
App.METRICS = [
  { key: "validTransfers", label: "Valid transfers (with handoff)", unit: "", good: "high", group: "outcome" },
  { key: "completionTimeSec", label: "Completion time", unit: "s", good: "low", group: "outcome" },
  { key: "handoffs", label: "Bimanual handoffs", unit: "", good: "high", group: "outcome" },

  { key: "economyOfMotion", label: "Economy of motion", unit: "%", good: "high", group: "quality" },
  { key: "smoothness", label: "Smoothness", unit: "/100", good: "high", group: "quality" },
  { key: "bimanualSync", label: "Bimanual coordination", unit: "%", good: "high", group: "quality" },
  { key: "pathLengthTotal", label: "Path length", unit: "m", good: "low", group: "quality" },

  { key: "drops", label: "Ring drops", unit: "", good: "low", group: "errors" },
  { key: "regrasps", label: "Extra re-grasps", unit: "", good: "low", group: "errors" },
  { key: "noHandoff", label: "Placements without handoff", unit: "", good: "low", group: "errors" },
];
App.metricsIn = (group) => App.METRICS.filter((m) => m.group === group);

App.scoreLevel = (total) => {
  if (total == null) return { label: "—", short: "—", cls: "muted" };
  if (total >= 80) return { label: "Advanced", short: "ADV", cls: "ok" };
  if (total >= 60) return { label: "Intermediate", short: "INT", cls: "warn" };
  return { label: "Beginner", short: "BEG", cls: "danger" };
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

  /** Creates a new session with the full schema (vision fields start as null). */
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
        events: [],               // markers/annotations {t, label}
        notes: "",
      },
      fields || {}
    );
  },

  /** Removes the fake example sessions seeded by earlier versions. This is an ASSESSMENT
   *  tool: made-up metrics sitting next to real results in the same history can be mistaken
   *  for actual performance, so no demo data is created any more. */
  dropSeeded() {
    const real = this.all().filter((s) => !String(s.id).startsWith("sess_seed_"));
    if (real.length !== this.all().length) this._write(real);
  },
};
