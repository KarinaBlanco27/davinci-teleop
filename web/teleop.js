// ============================================================================
//  teleop.js — Modulo de teleoperacion (vista "Operar")
//  Cada canal en ALL abre su propia conexion WebRTC (en su sala). Añade:
//   - token en los WebSockets (?token=)
//   - reconexion automatica con backoff (señalizacion + posiciones + ICE)
//   - metronomo por Web Worker para el envio de comandos (inmune al throttling)
//   - alimentacion del modelo de seguridad (RTT/frescura) y E-STOP
//   - manejo del rechazo "consola ocupada"
// ============================================================================
(function () {
  const { ARMS, ALL, MOTORS, ICE_SERVERS, hasRobot } = App.config;
  const $ = App.$;

  const conns = {}; // nombre -> estado por canal
  let posWs = null;
  let metronome = null;
  let manualDisconnect = false;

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
        <div class="video-overlay" id="overlay-${name}">Waiting for video…</div>
        <div class="hud">
          <div class="hud-item"><span>RTT</span><b id="rtt-${name}">— ms</b></div>
          <div class="hud-item"><span>Video</span><b id="fps-${name}">— fps</b></div>
          <div class="hud-item"><span>State</span><b id="state-${name}">—</b></div>
        </div>
        <button class="btn-fullscreen" data-arm="${name}" title="Fullscreen">⛶</button>`;
      grid.appendChild(wrap);

      // Al conocer el tamaño real del video, avisar (para el aspecto del panel VR)
      const vid = wrap.querySelector(`#video-${name}`);
      vid.addEventListener("loadedmetadata", () => {
        if (vid.videoWidth && vid.videoHeight) {
          App.bus.emit("video-ready", { name, w: vid.videoWidth, h: vid.videoHeight });
        }
      });

      if (robot) {
        const block = App.h("div", { class: "tel-arm" });
        block.innerHTML = `
          <h3>${App.label(name)}</h3>
          <table>
            <thead><tr><th>Motor</th><th>Master</th><th>Slave</th><th>Δ</th></tr></thead>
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

      conns[name] = { pc: null, signalWs: null, controlDc: null, leaderPos: {}, followerPos: {},
                      statsTimer: null };
    }

    document.querySelectorAll(".btn-fullscreen").forEach((btn) => {
      btn.addEventListener("click", () => {
        const wrap = $(`wrap-${btn.dataset.arm}`);
        if (!document.fullscreenElement) wrap.requestFullscreen().catch(() => {});
        else document.exitFullscreen();
      });
    });
  }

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

  // ---------------------------------------------------------------- posiciones
  function connectPositions() {
    posWs = new WebSocket(App.wsUrl("/positions"));
    const setPos = (txt, st) => { const e = $("posState"); if (e) e.textContent = txt; App.status.setPositions(st); };
    posWs.onopen = () => setPos("reading", "reading");
    posWs.onerror = () => setPos("error", "error");
    posWs.onclose = () => setPos("closed", "idle");
    posWs.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "positions" && conns[msg.arm]) {
        conns[msg.arm].leaderPos = msg.data;
        updateTable(msg.arm);
      }
    };
  }

  // ---------------------------------------------------------------- por brazo
  function connectArm(name) {
    const c = conns[name];
    c.signalWs = new WebSocket(App.wsUrl("/signal", { room: name, peer: "browser" }));
    c.signalWs.onopen = async () => {
      setState(name, "signaling", "warn");
      log(`[${name}] signaling connected. Creating offer…`, "ok");
      await startWebRTC(name);
    };
    c.signalWs.onerror = () => { setState(name, "signal error", "danger"); };
    // Sin reconexion automatica: si la conexion se cae, recarga la pagina (F5).
    // La reconexion agresiva causaba renegociaciones en cascada; el modelo simple
    // (conectar una vez) es el que funcionaba de forma estable.
    c.signalWs.onmessage = async (ev) => {
      const data = JSON.parse(ev.data);
      if (data.type === "error" && data.error === "busy") {
        App.toast("Another console is already operating this system.", "danger");
        manualDisconnect = true;
        disconnectAll();
      } else if (data.type === "answer") {
        await c.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
        log(`[${name}] answer received from slave.`, "ok");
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
      // Sin reaccion automatica: solo reportamos el estado. Si se pierde la
      // conexion, el operador recarga la pagina (modelo simple y estable).
    };

    c.pc.ontrack = (ev) => {
      const vid = $(`video-${name}`);
      vid.srcObject = ev.streams[0];
      $(`overlay-${name}`).classList.add("hidden");
      log(`[${name}] video received from slave.`, "ok");
      monitorStats(name);
    };

    c.controlDc = c.pc.createDataChannel("control");
    c.controlDc.onopen = () => {
      log(`[${name}] DataChannel open.`, "ok");
      // Push the current overlay state to a slave that has just connected
      if (App.visionDebug) c.controlDc.send(JSON.stringify({ type: "vision_debug", on: true }));
    };
    c.controlDc.onclose = () => log(`[${name}] DataChannel closed.`);
    c.controlDc.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "pong") {
        const rtt = Math.round(performance.now() - msg.t);
        $(`rtt-${name}`).textContent = rtt + " ms";
        if (hasRobot(name)) App.safety.setRtt(name, rtt);
      } else if (msg.type === "telemetry") {
        c.followerPos = msg.data;
        if (hasRobot(name)) App.safety.seen(name);
        updateTable(name);
      } else if (msg.type === "metrics_live") {
        App.bus.emit("metrics-live", msg.data);
      } else if (msg.type === "vision_status") {
        App.bus.emit("vision-status", msg.data);   // board readiness (no session yet)
      } else if (msg.type === "metrics_final") {
        App.bus.emit("metrics-final", msg.data);
      }
    };

    c.pc.addTransceiver("video", { direction: "recvonly" });
    const offer = await c.pc.createOffer();
    await c.pc.setLocalDescription(offer);
    sendSignal(name, { type: "offer", sdp: c.pc.localDescription.sdp });
  }

  function monitorStats(name) {
    const c = conns[name];
    if (c.statsTimer) clearInterval(c.statsTimer);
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

  // -------------------------------------------------- metronomo (Web Worker)
  // Un worker envia "ticks" que no se estrangulan cuando la pestaña pasa a fondo
  // (clave con el visor puesto). El envio real ocurre aqui, en el hilo principal.
  const WORKER_SRC = `
    let cmd, ping;
    onmessage = (e) => {
      if (e.data === 'start') {
        cmd = setInterval(() => postMessage('cmd'), 20);   // 50 Hz
        ping = setInterval(() => postMessage('ping'), 500); // 2 Hz
      } else if (e.data === 'stop') { clearInterval(cmd); clearInterval(ping); }
    };`;

  function tickCommands() {
    const chk = $("chkSendCmds");
    const enabled = (!chk || chk.checked) && !App.safety.estop;
    if (!enabled) return;
    for (const arm of ARMS) {
      const c = conns[arm];
      if (c.controlDc && c.controlDc.readyState === "open" && Object.keys(c.leaderPos).length) {
        c.controlDc.send(JSON.stringify({ type: "command", data: c.leaderPos }));
      }
    }
  }

  function tickPing() {
    for (const name of ALL) {
      const c = conns[name];
      if (c.controlDc && c.controlDc.readyState === "open") {
        c.controlDc.send(JSON.stringify({ type: "ping", t: performance.now() }));
      }
    }
  }

  function startLoops() {
    stopLoops();
    const blob = new Blob([WORKER_SRC], { type: "application/javascript" });
    metronome = new Worker(URL.createObjectURL(blob));
    metronome.onmessage = (e) => { if (e.data === "cmd") tickCommands(); else if (e.data === "ping") tickPing(); };
    metronome.postMessage("start");
  }

  function stopLoops() {
    if (metronome) { metronome.postMessage("stop"); metronome.terminate(); metronome = null; }
  }

  // --------------------------------------------------------------- teardown
  function teardownArm(name, keepOverlay) {
    const c = conns[name];
    if (c.statsTimer) { clearInterval(c.statsTimer); c.statsTimer = null; }
    if (c.controlDc) { try { c.controlDc.close(); } catch {} c.controlDc = null; }
    if (c.pc) { try { c.pc.close(); } catch {} c.pc = null; }
    if (c.signalWs) {
      c.signalWs.onclose = c.signalWs.onerror = c.signalWs.onopen = c.signalWs.onmessage = null;
      try { c.signalWs.close(); } catch {}
      c.signalWs = null;
    }
    if (!keepOverlay) setOverlay(name, manualDisconnect ? "waiting" : "connecting");
  }

  function setOverlay(name, mode) {
    const ov = $(`overlay-${name}`);
    if (!ov) return;
    if (mode === "connecting") {
      ov.classList.remove("hidden");
      ov.innerHTML = `<div class="spinner"></div><span>Connecting…</span>`;
    } else if (mode === "waiting") {
      ov.classList.remove("hidden");
      ov.innerHTML = "Waiting for video…";
    }
  }

  function connectAll() {
    manualDisconnect = false;
    App.safety.setEstop(false);
    App.status.setConnection("connecting");
    connectPositions();
    for (const name of ALL) { setOverlay(name, "connecting"); connectArm(name); }
    startLoops();
    App.toast("Connecting to arms…");
  }

  function disconnectAll() {
    manualDisconnect = true;
    stopLoops();
    for (const name of ALL) {
      teardownArm(name, false);
      setState(name, "—", "");
    }
    if (posWs) { posWs.onclose = posWs.onerror = posWs.onopen = posWs.onmessage = null; try { posWs.close(); } catch {} posWs = null; }
    App.status.setConnection("disconnected");
    log("Disconnected.");
    App.toast("Disconnected from arms.");
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.fullscreenElement) document.exitFullscreen();
    // Barra espaciadora = paro de emergencia (rapido con teclado)
    if (e.code === "Space" && App.status.connection !== "disconnected" && e.target.tagName !== "INPUT" && e.target.tagName !== "TEXTAREA") {
      e.preventDefault();
      App.safety.toggleEstop();
    }
  });

  function broadcast(obj) {
    const s = JSON.stringify(obj);
    let sent = 0;
    for (const name of ALL) {
      const c = conns[name];
      if (c.controlDc && c.controlDc.readyState === "open") { c.controlDc.send(s); sent++; }
    }
    return sent;
  }

  // Detection overlay. Kept as app state (not tied to one checkbox) because it is toggled
  // from the Evaluation view, where it is used to check the board before a run.
  App.visionDebug = false;
  App.setVisionDebug = (on) => {
    App.visionDebug = !!on;
    const sent = broadcast({ type: "vision_debug", on: App.visionDebug });
    if (!sent) App.toast("Not connected yet: the overlay will sync once the arms connect.", "warn");
    else log(`Detection overlay ${App.visionDebug ? "ON" : "OFF"} (sent to ${sent} channels).`, "ok");
    return sent;
  };

  App.teleop = {
    init() {
      buildUI();
      log(`Console ready (${ARMS.length} arms: ${ARMS.join(", ")}).`);
    },
    connectAll,
    disconnectAll,
    broadcast,
  };
})();
