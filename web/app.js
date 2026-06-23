// Consola del operador (PC maestra). Maneja VARIOS pares maestro/esclavo.
// Para cada brazo en ARMS el navegador:
//  - abre una conexion WebRTC propia (en su "sala") y recibe el video del esclavo
//  - abre un DataChannel "control" para enviar comandos y medir RTT
//  - recibe la posicion del maestro desde leader_bridge (ws /positions, etiquetada)
//  - reenvia esas posiciones al esclavo correspondiente

// IMPORTANTE: estos nombres deben coincidir con los --arm de leader_bridge.py
// y follower_webrtc.py (mismo nombre = mismo par maestro/esclavo).
const ARMS = ["left", "right"];

// Camaras de vista (solo video, sin brazo). Deben coincidir con los --camera
// de follower_webrtc.py. Ej: --camera general:2
const VIEWS = ["general"];

// Todos los canales de video (brazos + vistas)
const ALL = [...ARMS, ...VIEWS];
const hasRobot = (name) => ARMS.includes(name);

const MOTORS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"];
const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

// Permite apuntar a un leader_bridge remoto via ?server=wss://xxxx.ngrok-free.app
// Sin parametro usa el mismo host (modo local)
const SERVER_PARAM = new URLSearchParams(location.search).get("server");
const WS_BASE = SERVER_PARAM
  ? SERVER_PARAM.replace(/\/$/, "")
  : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;

// Estado por brazo
const conns = {}; // nombre -> { pc, signalWs, controlDc, leaderPos, followerPos, statsTimer }
let posWs = null;
let cmdTimer = null;
let pingTimer = null;

// --- Helpers de UI ---
const $ = (id) => document.getElementById(id);
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function log(msg, cls = "") {
  const el = $("log");
  const t = new Date().toLocaleTimeString();
  const line = document.createElement("div");
  line.innerHTML = `<span class="t">${t}</span> <span class="${cls}">${msg}</span>`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

// --- Construir la UI dinamicamente segun ARMS ---
function buildUI() {
  const grid = $("videoGrid");
  const tel = $("telemetryArms");

  for (const name of ALL) {
    const robot = hasRobot(name);

    // Panel de video (para brazos y vistas)
    const wrap = document.createElement("div");
    wrap.className = robot ? "video-wrap" : "video-wrap view-only";
    wrap.id = `wrap-${name}`;
    wrap.innerHTML = `
      <div class="arm-label">${title(name)}</div>
      <video id="video-${name}" autoplay playsinline muted></video>
      <div class="video-overlay" id="overlay-${name}">Esperando video…</div>
      <div class="hud">
        <div class="hud-item"><span>RTT</span><b id="rtt-${name}">— ms</b></div>
        <div class="hud-item"><span>Video</span><b id="fps-${name}">— fps</b></div>
        <div class="hud-item"><span>Estado</span><b id="state-${name}">—</b></div>
      </div>
      <button class="btn-fullscreen" data-arm="${name}" title="Pantalla completa">⛶</button>`;
    grid.appendChild(wrap);

    // Bloque de telemetria SOLO para brazos (las vistas no tienen motores)
    if (robot) {
      const block = document.createElement("div");
      block.className = "tel-arm";
      block.innerHTML = `
        <h2>${title(name)}</h2>
        <table>
          <thead><tr><th>Motor</th><th>Maestro</th><th>Esclavo</th><th>Δ</th></tr></thead>
          <tbody id="tbody-${name}"></tbody>
        </table>`;
      tel.appendChild(block);

      const tb = block.querySelector(`#tbody-${name}`);
      for (const m of MOTORS) {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${m}</td><td id="m-${name}-${m}">—</td><td id="f-${name}-${m}">—</td><td id="d-${name}-${m}">—</td>`;
        tb.appendChild(tr);
      }
    }

    conns[name] = { pc: null, signalWs: null, controlDc: null, leaderPos: {}, followerPos: {}, statsTimer: null };
  }

  // Botones de pantalla completa
  document.querySelectorAll(".btn-fullscreen").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wrap = $(`wrap-${btn.dataset.arm}`);
      if (!document.fullscreenElement) wrap.requestFullscreen().catch(() => {});
      else document.exitFullscreen();
    });
  });
}

function setState(arm, text, cls) {
  const el = $(`state-${arm}`);
  el.textContent = text;
  el.className = cls || "";
}

function updateTable(arm) {
  if (!hasRobot(arm)) return; // las vistas no tienen tabla de motores
  const c = conns[arm];
  for (const m of MOTORS) {
    const lp = c.leaderPos[`${m}.pos`];
    const fp = c.followerPos[`${m}.pos`];
    if (lp !== undefined) $(`m-${arm}-${m}`).textContent = lp.toFixed(1);
    if (fp !== undefined) $(`f-${arm}-${m}`).textContent = fp.toFixed(1);
    if (lp !== undefined && fp !== undefined) {
      const d = lp - fp;
      const cell = $(`d-${arm}-${m}`);
      cell.textContent = d.toFixed(1);
      cell.className = Math.abs(d) > 8 ? "delta-hi" : "";
    }
  }
}

// --- WebSocket local: posiciones de todos los maestros (etiquetadas por brazo) ---
function connectPositions() {
  posWs = new WebSocket(`${WS_BASE}/positions`);
  posWs.onopen = () => { $("pill-pos").querySelector("b").textContent = "leyendo"; $("pill-pos").className = "pill ok"; };
  posWs.onclose = () => { $("pill-pos").querySelector("b").textContent = "cerrado"; $("pill-pos").className = "pill danger"; };
  posWs.onerror = () => { $("pill-pos").querySelector("b").textContent = "error"; $("pill-pos").className = "pill danger"; };
  posWs.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "positions" && conns[msg.arm]) {
      conns[msg.arm].leaderPos = msg.data;
      updateTable(msg.arm);
    }
  };
}

// --- Señalizacion + WebRTC por brazo ---
function connectArm(arm) {
  const c = conns[arm];
  c.signalWs = new WebSocket(`${WS_BASE}/signal?room=${arm}&peer=browser`);
  c.signalWs.onopen = async () => {
    setState(arm, "señalizando", "warn");
    log(`[${arm}] señalizacion conectada. Creando oferta…`, "ok");
    await startWebRTC(arm);
  };
  c.signalWs.onerror = () => { setState(arm, "error señal", "danger"); log(`[${arm}] error de señalizacion`, "err"); };
  c.signalWs.onmessage = async (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === "answer") {
      await c.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
      log(`[${arm}] answer del esclavo recibido.`, "ok");
    } else if (data.type === "ice" && data.candidate) {
      try { await c.pc.addIceCandidate(data.candidate); } catch (e) { log(`[${arm}] ICE err: ${e}`, "err"); }
    }
  };
}

function sendSignal(arm, obj) {
  const ws = conns[arm].signalWs;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

async function startWebRTC(arm) {
  const c = conns[arm];
  c.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  c.pc.onicecandidate = (ev) => {
    if (ev.candidate) sendSignal(arm, { type: "ice", candidate: ev.candidate });
  };

  c.pc.onconnectionstatechange = () => {
    const s = c.pc.connectionState;
    const cls = s === "connected" ? "ok" : (s === "failed" || s === "disconnected") ? "danger" : "warn";
    setState(arm, s, cls);
    log(`[${arm}] WebRTC: ${s}`, cls === "ok" ? "ok" : "");
  };

  c.pc.ontrack = (ev) => {
    $(`video-${arm}`).srcObject = ev.streams[0];
    $(`overlay-${arm}`).classList.add("hidden");
    log(`[${arm}] video del esclavo recibido.`, "ok");
    monitorStats(arm);
  };

  // DataChannel de control (lo crea el offerer)
  c.controlDc = c.pc.createDataChannel("control");
  c.controlDc.onopen = () => log(`[${arm}] DataChannel abierto.`, "ok");
  c.controlDc.onclose = () => log(`[${arm}] DataChannel cerrado.`);
  c.controlDc.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "pong") {
      $(`rtt-${arm}`).textContent = Math.round(performance.now() - msg.t) + " ms";
    } else if (msg.type === "telemetry") {
      c.followerPos = msg.data;
      updateTable(arm);
    }
  };

  c.pc.addTransceiver("video", { direction: "recvonly" });

  const offer = await c.pc.createOffer();
  await c.pc.setLocalDescription(offer);
  sendSignal(arm, { type: "offer", sdp: c.pc.localDescription.sdp });
}

// --- Bucles globales: comandos (50 Hz) y ping (2 Hz) para todos los brazos ---
function startLoops() {
  cmdTimer = setInterval(() => {
    if (!$("chkSendCmds").checked) return;
    for (const arm of ARMS) {
      const c = conns[arm];
      if (c.controlDc && c.controlDc.readyState === "open" && Object.keys(c.leaderPos).length) {
        c.controlDc.send(JSON.stringify({ type: "command", data: c.leaderPos }));
      }
    }
  }, 1000 / 50);

  // Ping a TODOS los canales (brazos y vistas) para medir RTT
  pingTimer = setInterval(() => {
    for (const name of ALL) {
      const c = conns[name];
      if (c.controlDc && c.controlDc.readyState === "open") {
        c.controlDc.send(JSON.stringify({ type: "ping", t: performance.now() }));
      }
    }
  }, 500);
}

// --- Estadisticas de video (fps) por brazo ---
function monitorStats(arm) {
  const c = conns[arm];
  let lastFrames = 0, lastTs = 0;
  c.statsTimer = setInterval(async () => {
    if (!c.pc) return;
    const stats = await c.pc.getStats();
    stats.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "video") {
        if (lastTs) {
          const fps = ((r.framesDecoded - lastFrames) / ((r.timestamp - lastTs) / 1000)).toFixed(0);
          $(`fps-${arm}`).textContent = fps + " fps";
        }
        lastFrames = r.framesDecoded;
        lastTs = r.timestamp;
      }
    });
  }, 1000);
}

// --- Salir de pantalla completa con Escape (el navegador ya lo hace, por si acaso) ---
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.fullscreenElement) document.exitFullscreen();
});

// --- Conectar / Desconectar ---
function connectAll() {
  $("btnConnect").disabled = true;
  $("btnDisconnect").disabled = false;
  connectPositions();
  for (const name of ALL) connectArm(name);
  startLoops();
}

function disconnectAll() {
  $("btnConnect").disabled = false;
  $("btnDisconnect").disabled = true;
  if (cmdTimer) clearInterval(cmdTimer);
  if (pingTimer) clearInterval(pingTimer);
  for (const name of ALL) {
    const c = conns[name];
    if (c.statsTimer) clearInterval(c.statsTimer);
    if (c.controlDc) c.controlDc.close();
    if (c.pc) c.pc.close();
    if (c.signalWs) c.signalWs.close();
    c.pc = null; c.controlDc = null; c.signalWs = null; c.statsTimer = null;
    $(`overlay-${name}`).classList.remove("hidden");
    setState(name, "—", "");
  }
  if (posWs) posWs.close();
  log("Desconectado.");
}

// --- Init ---
buildUI();
$("btnConnect").addEventListener("click", connectAll);
$("btnDisconnect").addEventListener("click", disconnectAll);
log(`Consola lista (${ARMS.length} brazos: ${ARMS.join(", ")}). Pulsa «Conectar».`);
