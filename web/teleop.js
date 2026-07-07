// ============================================================================
//  teleop.js — Modulo de teleoperacion (vista "Operar")
//  Portado desde la version previa. Cada canal en ALL abre su propia conexion
//  WebRTC (en su sala), recibe video y (para brazos) intercambia comandos.
//  Ahora reporta su estado al App.status global en lugar de tocar pills sueltos.
// ============================================================================
(function () {
  const { ARMS, ALL, MOTORS, ICE_SERVERS, WS_BASE, hasRobot } = App.config;
  const $ = App.$;

  const conns = {}; // nombre -> { pc, signalWs, controlDc, leaderPos, followerPos, statsTimer }
  let posWs = null;
  let cmdTimer = null;
  let pingTimer = null;

  function log(msg, cls = "") {
    const el = $("log");
    if (!el) return;
    const t = new Date().toLocaleTimeString();
    const line = App.h("div", {}, App.h("span", { class: "t" }, t), " ", App.h("span", { class: cls }, msg));
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }

  // --- Construir paneles de video + telemetria dentro de la vista Operar ---
  function buildUI() {
    const grid = $("videoGrid");
    const tel = $("telemetryArms");

    for (const name of ALL) {
      const robot = hasRobot(name);

      const wrap = App.h("div", { class: robot ? "video-wrap" : "video-wrap view-only", id: `wrap-${name}` });
      wrap.innerHTML = `
        <div class="arm-label">${App.label(name)}</div>
        <video id="video-${name}" autoplay playsinline muted></video>
        <div class="video-overlay" id="overlay-${name}">Esperando video…</div>
        <div class="hud">
          <div class="hud-item"><span>RTT</span><b id="rtt-${name}">— ms</b></div>
          <div class="hud-item"><span>Video</span><b id="fps-${name}">— fps</b></div>
          <div class="hud-item"><span>Estado</span><b id="state-${name}">—</b></div>
        </div>
        <button class="btn-fullscreen" data-arm="${name}" title="Pantalla completa">⛶</button>`;
      grid.appendChild(wrap);

      if (robot) {
        const block = App.h("div", { class: "tel-arm" });
        block.innerHTML = `
          <h3>${App.label(name)}</h3>
          <table>
            <thead><tr><th>Motor</th><th>Maestro</th><th>Esclavo</th><th>Δ</th></tr></thead>
            <tbody id="tbody-${name}"></tbody>
          </table>`;
        tel.appendChild(block);
        const tb = block.querySelector(`#tbody-${name}`);
        for (const m of MOTORS) {
          const tr = App.h("tr", {});
          tr.innerHTML = `<td>${m}</td><td id="m-${name}-${m}">—</td><td id="f-${name}-${m}">—</td><td id="d-${name}-${m}">—</td>`;
          tb.appendChild(tr);
        }
      }

      conns[name] = { pc: null, signalWs: null, controlDc: null, leaderPos: {}, followerPos: {}, statsTimer: null };
    }

    document.querySelectorAll(".btn-fullscreen").forEach((btn) => {
      btn.addEventListener("click", () => {
        const wrap = $(`wrap-${btn.dataset.arm}`);
        if (!document.fullscreenElement) wrap.requestFullscreen().catch(() => {});
        else document.exitFullscreen();
      });
    });
  }

  // Actualiza el HUD del panel y reporta el estado semantico al estado global.
  function setState(name, text, cls) {
    const el = $(`state-${name}`);
    if (el) { el.textContent = text; el.className = cls || ""; }
    let sem = "connecting";
    if (cls === "ok") sem = "connected";
    else if (cls === "danger") sem = "failed";
    else if (text === "—") sem = "idle";
    App.status.setArm(name, sem);
    if (sem === "connected" && ARMS.every((a) => App.status.arms[a] === "connected")) {
      App.status.setConnection("connected");
    }
  }

  function updateTable(name) {
    if (!hasRobot(name)) return;
    const c = conns[name];
    for (const m of MOTORS) {
      const lp = c.leaderPos[`${m}.pos`];
      const fp = c.followerPos[`${m}.pos`];
      if (lp !== undefined) $(`m-${name}-${m}`).textContent = lp.toFixed(1);
      if (fp !== undefined) $(`f-${name}-${m}`).textContent = fp.toFixed(1);
      if (lp !== undefined && fp !== undefined) {
        const d = lp - fp;
        const cell = $(`d-${name}-${m}`);
        cell.textContent = d.toFixed(1);
        cell.className = Math.abs(d) > 8 ? "delta-hi" : "";
      }
    }
  }

  function connectPositions() {
    posWs = new WebSocket(`${WS_BASE}/positions`);
    const setPos = (txt, st) => { const e = $("posState"); if (e) e.textContent = txt; App.status.setPositions(st); };
    posWs.onopen = () => setPos("leyendo", "reading");
    posWs.onclose = () => setPos("cerrado", "idle");
    posWs.onerror = () => setPos("error", "error");
    posWs.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "positions" && conns[msg.arm]) {
        conns[msg.arm].leaderPos = msg.data;
        updateTable(msg.arm);
      }
    };
  }

  function connectArm(name) {
    const c = conns[name];
    c.signalWs = new WebSocket(`${WS_BASE}/signal?room=${name}&peer=browser`);
    c.signalWs.onopen = async () => {
      setState(name, "señalizando", "warn");
      log(`[${name}] señalizacion conectada. Creando oferta…`, "ok");
      await startWebRTC(name);
    };
    c.signalWs.onerror = () => { setState(name, "error señal", "danger"); log(`[${name}] error de señalizacion`, "err"); };
    c.signalWs.onmessage = async (ev) => {
      const data = JSON.parse(ev.data);
      if (data.type === "answer") {
        await c.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
        log(`[${name}] answer del esclavo recibido.`, "ok");
      } else if (data.type === "ice" && data.candidate) {
        try { await c.pc.addIceCandidate(data.candidate); } catch (e) { log(`[${name}] ICE err: ${e}`, "err"); }
      }
    };
  }

  function sendSignal(name, obj) {
    const ws = conns[name].signalWs;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  async function startWebRTC(name) {
    const c = conns[name];
    c.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    c.pc.onicecandidate = (ev) => { if (ev.candidate) sendSignal(name, { type: "ice", candidate: ev.candidate }); };

    c.pc.onconnectionstatechange = () => {
      const s = c.pc.connectionState;
      const cls = s === "connected" ? "ok" : (s === "failed" || s === "disconnected") ? "danger" : "warn";
      setState(name, s, cls);
      log(`[${name}] WebRTC: ${s}`, cls === "ok" ? "ok" : "");
    };

    c.pc.ontrack = (ev) => {
      $(`video-${name}`).srcObject = ev.streams[0];
      $(`overlay-${name}`).classList.add("hidden");
      log(`[${name}] video del esclavo recibido.`, "ok");
      monitorStats(name);
    };

    c.controlDc = c.pc.createDataChannel("control");
    c.controlDc.onopen = () => log(`[${name}] DataChannel abierto.`, "ok");
    c.controlDc.onclose = () => log(`[${name}] DataChannel cerrado.`);
    c.controlDc.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "pong") {
        $(`rtt-${name}`).textContent = Math.round(performance.now() - msg.t) + " ms";
      } else if (msg.type === "telemetry") {
        c.followerPos = msg.data;
        updateTable(name);
      } else if (msg.type === "metrics_live") {
        App.bus.emit("metrics-live", msg.data);
      } else if (msg.type === "metrics_final") {
        App.bus.emit("metrics-final", msg.data);
      }
    };

    c.pc.addTransceiver("video", { direction: "recvonly" });
    const offer = await c.pc.createOffer();
    await c.pc.setLocalDescription(offer);
    sendSignal(name, { type: "offer", sdp: c.pc.localDescription.sdp });
  }

  function startLoops() {
    cmdTimer = setInterval(() => {
      const chk = $("chkSendCmds");
      if (chk && !chk.checked) return;
      for (const arm of ARMS) {
        const c = conns[arm];
        if (c.controlDc && c.controlDc.readyState === "open" && Object.keys(c.leaderPos).length) {
          c.controlDc.send(JSON.stringify({ type: "command", data: c.leaderPos }));
        }
      }
    }, 1000 / 50);

    pingTimer = setInterval(() => {
      for (const name of ALL) {
        const c = conns[name];
        if (c.controlDc && c.controlDc.readyState === "open") {
          c.controlDc.send(JSON.stringify({ type: "ping", t: performance.now() }));
        }
      }
    }, 500);
  }

  function monitorStats(name) {
    const c = conns[name];
    let lastFrames = 0, lastTs = 0;
    c.statsTimer = setInterval(async () => {
      if (!c.pc) return;
      const stats = await c.pc.getStats();
      stats.forEach((r) => {
        if (r.type === "inbound-rtp" && r.kind === "video") {
          if (lastTs) {
            const fps = ((r.framesDecoded - lastFrames) / ((r.timestamp - lastTs) / 1000)).toFixed(0);
            $(`fps-${name}`).textContent = fps + " fps";
          }
          lastFrames = r.framesDecoded; lastTs = r.timestamp;
        }
      });
    }, 1000);
  }

  function connectAll() {
    App.status.setConnection("connecting");
    connectPositions();
    for (const name of ALL) connectArm(name);
    startLoops();
    App.toast("Conectando a los brazos…");
  }

  function disconnectAll() {
    if (cmdTimer) clearInterval(cmdTimer);
    if (pingTimer) clearInterval(pingTimer);
    for (const name of ALL) {
      const c = conns[name];
      if (c.statsTimer) clearInterval(c.statsTimer);
      if (c.controlDc) c.controlDc.close();
      if (c.pc) c.pc.close();
      if (c.signalWs) c.signalWs.close();
      c.pc = null; c.controlDc = null; c.signalWs = null; c.statsTimer = null;
      const ov = $(`overlay-${name}`); if (ov) ov.classList.remove("hidden");
      setState(name, "—", "");
    }
    if (posWs) posWs.close();
    App.status.setConnection("disconnected");
    log("Desconectado.");
    App.toast("Desconectado de los brazos.");
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.fullscreenElement) document.exitFullscreen();
  });

  // Envia un objeto JSON a TODOS los DataChannels abiertos (brazos y camaras).
  // Lo usa sessionApi para avisar al esclavo del inicio/fin de una evaluacion.
  function broadcast(obj) {
    const s = JSON.stringify(obj);
    let sent = 0;
    for (const name of ALL) {
      const c = conns[name];
      if (c.controlDc && c.controlDc.readyState === "open") { c.controlDc.send(s); sent++; }
    }
    return sent;
  }

  App.teleop = {
    init() { buildUI(); log(`Consola lista (${ARMS.length} brazos: ${ARMS.join(", ")}).`); },
    connectAll,
    disconnectAll,
    broadcast,
  };
})();
