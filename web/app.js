const MOTORS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"];
const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

// Permite apuntar a un leader_bridge remoto via ?server=wss://xxxx.ngrok-free.app
// Sin parametro usa el mismo host (modo local)
const SERVER_PARAM = new URLSearchParams(location.search).get("server");
const WS_BASE = SERVER_PARAM
  ? SERVER_PARAM.replace(/\/$/, "")           // ej. wss://xxxx.ngrok-free.app
  : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;

let pc = null;
let signalWs = null;
let posWs = null;
let controlDc = null;

let latestLeaderPos = {};
let latestFollowerPos = {};
let sendCmdTimer = null;
let cmdCount = 0;

const $ = (id) => document.getElementById(id);

function log(msg, cls = "") {
  const el = $("log");
  const t = new Date().toLocaleTimeString();
  const line = document.createElement("div");
  line.innerHTML = `<span class="t">${t}</span> <span class="${cls}">${msg}</span>`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

function setPill(id, text, cls) {
  const el = $(id);
  el.querySelector("b").textContent = text;
  el.className = "pill " + (cls || "");
}

function buildJointTable() {
  const tb = $("jointTbody");
  tb.innerHTML = "";
  for (const m of MOTORS) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${m}</td><td id="m-${m}">—</td><td id="f-${m}">—</td><td id="d-${m}">—</td>`;
    tb.appendChild(tr);
  }
}

function updateJointTable() {
  for (const m of MOTORS) {
    const lp = latestLeaderPos[`${m}.pos`];
    const fp = latestFollowerPos[`${m}.pos`];
    if (lp !== undefined) $(`m-${m}`).textContent = lp.toFixed(1);
    if (fp !== undefined) $(`f-${m}`).textContent = fp.toFixed(1);
    if (lp !== undefined && fp !== undefined) {
      const d = lp - fp;
      const cell = $(`d-${m}`);
      cell.textContent = d.toFixed(1);
      cell.className = Math.abs(d) > 8 ? "delta-hi" : "";
    }
  }
}

// --- WebSocket local: posiciones del brazo maestro ---
function connectPositions() {
  posWs = new WebSocket(`${WS_BASE}/positions`);
  posWs.onopen = () => setPill("pill-arm", "leyendo", "ok");
  posWs.onclose = () => setPill("pill-arm", "desconectado", "danger");
  posWs.onerror = () => setPill("pill-arm", "error", "danger");
  posWs.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "positions") {
      latestLeaderPos = msg.data;
      updateJointTable();
    }
  };
}

// --- Señalizacion WebRTC ---
function connectSignaling() {
  signalWs = new WebSocket(`${WS_BASE}/signal?peer=browser`);
  signalWs.onopen = async () => {
    setPill("pill-signal", "conectada", "ok");
    log("Señalizacion conectada. Creando oferta…", "ok");
    await startWebRTC();
  };
  signalWs.onclose = () => setPill("pill-signal", "cerrada", "warn");
  signalWs.onerror = () => { setPill("pill-signal", "error", "danger"); log("Error de señalizacion", "err"); };
  signalWs.onmessage = async (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === "answer") {
      await pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
      log("Answer del esclavo recibido.", "ok");
    } else if (data.type === "ice" && data.candidate) {
      try { await pc.addIceCandidate(data.candidate); } catch (e) { log("ICE err: " + e, "err"); }
    }
  };
}

function sendSignal(obj) {
  if (signalWs && signalWs.readyState === WebSocket.OPEN) signalWs.send(JSON.stringify(obj));
}

async function startWebRTC() {
  pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  pc.onicecandidate = (ev) => {
    if (ev.candidate) sendSignal({ type: "ice", candidate: ev.candidate });
  };

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    const cls = s === "connected" ? "ok" : (s === "failed" || s === "disconnected") ? "danger" : "warn";
    setPill("pill-webrtc", s, cls);
    log("WebRTC: " + s, cls === "ok" ? "ok" : "");
  };

  pc.ontrack = (ev) => {
    $("remoteVideo").srcObject = ev.streams[0];
    $("videoOverlay").classList.add("hidden");
    log("Video del esclavo recibido.", "ok");
    monitorVideoStats();
  };

  controlDc = pc.createDataChannel("control");
  controlDc.onopen = () => { log("DataChannel abierto.", "ok"); startSending(); startPing(); };
  controlDc.onclose = () => log("DataChannel cerrado.");
  controlDc.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "pong") {
      const rtt = Math.round(performance.now() - msg.t);
      $("hud-rtt").textContent = rtt + " ms";
    } else if (msg.type === "telemetry") {
      latestFollowerPos = msg.data;
      updateJointTable();
    }
  };

  pc.addTransceiver("video", { direction: "recvonly" });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendSignal({ type: "offer", sdp: pc.localDescription.sdp });
}

// --- Envio de comandos al esclavo ---
function startSending() {
  cmdCount = 0;
  let lastRate = performance.now();
  sendCmdTimer = setInterval(() => {
    if (controlDc && controlDc.readyState === "open" && $("chkSendCmds").checked) {
      if (Object.keys(latestLeaderPos).length) {
        controlDc.send(JSON.stringify({ type: "command", data: latestLeaderPos }));
        cmdCount++;
      }
    }
    const now = performance.now();
    if (now - lastRate >= 1000) {
      $("hud-cmdrate").textContent = cmdCount + " Hz";
      cmdCount = 0;
      lastRate = now;
    }
  }, 1000 / 50);
}

function startPing() {
  setInterval(() => {
    if (controlDc && controlDc.readyState === "open") {
      controlDc.send(JSON.stringify({ type: "ping", t: performance.now() }));
    }
  }, 500);
}

// --- Estadisticas de video (fps) ---
async function monitorVideoStats() {
  let lastFrames = 0, lastTs = 0;
  setInterval(async () => {
    if (!pc) return;
    const stats = await pc.getStats();
    stats.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "video") {
        if (lastTs) {
          const fps = ((r.framesDecoded - lastFrames) / ((r.timestamp - lastTs) / 1000)).toFixed(0);
          $("hud-fps").textContent = fps + " fps";
        }
        lastFrames = r.framesDecoded;
        lastTs = r.timestamp;
      }
    });
  }, 1000);
}

// --- Pantalla completa ---
function toggleFullscreen() {
  const wrap = $("videoWrap");
  if (!document.fullscreenElement) {
    wrap.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen();
  }
}

document.addEventListener("fullscreenchange", () => {
  const btn = $("btnFullscreen");
  btn.textContent = document.fullscreenElement ? "✕" : "⛶";
  btn.title = document.fullscreenElement ? "Salir de pantalla completa" : "Pantalla completa";
});

// Salir con Escape ya lo hace el navegador, pero por si acaso
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.fullscreenElement) document.exitFullscreen();
});

// --- Conectar / Desconectar ---
function connectAll() {
  $("btnConnect").disabled = true;
  $("btnDisconnect").disabled = false;
  connectPositions();
  connectSignaling();
}

function disconnectAll() {
  $("btnConnect").disabled = false;
  $("btnDisconnect").disabled = true;
  if (sendCmdTimer) clearInterval(sendCmdTimer);
  if (controlDc) controlDc.close();
  if (pc) pc.close();
  if (signalWs) signalWs.close();
  if (posWs) posWs.close();
  pc = null;
  setPill("pill-webrtc", "—", "");
  $("videoOverlay").classList.remove("hidden");
  log("Desconectado.");
}

// --- Init ---
buildJointTable();
$("btnConnect").addEventListener("click", connectAll);
$("btnDisconnect").addEventListener("click", disconnectAll);
$("btnFullscreen").addEventListener("click", toggleFullscreen);
log("Consola lista. Pulsa «Conectar».");
