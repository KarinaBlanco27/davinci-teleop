// ============================================================================
//  app.js — Bootstrap
//  Wires the modules (teleop, session, history) together and starts the router and the
//  global app bar. The logic lives in core.js / teleop.js / session.js / history.js.
// ============================================================================
(function () {
  const $ = App.$;
  App.store.dropSeeded();   // clears fake example sessions left by earlier versions

  // Initialise each module (each one builds the DOM of its view)
  App.teleop.init();
  App.session.init();
  App.history.init();
  App.router.init();

  // SVG icons in the app bar + icons produced by modules when they re-render
  App.mountIcons();
  App.bus.on("view", () => App.mountIcons());
  App.bus.on("sessions", () => App.mountIcons());

  // Browser title reflects the session state (● Recording)
  App.setTitle(false);
  App.bus.on("session-state", (st) => App.setTitle(st === "active"));

  // Connection controls
  $("btnConnect").addEventListener("click", App.teleop.connectAll);
  $("btnDisconnect").addEventListener("click", App.teleop.disconnectAll);
  $("btnEstop").addEventListener("click", () => App.safety.toggleEstop());

  // Command output toggle (was a checkbox; now a stateful button in the operate bar)
  const sendBtn = $("btnSendCmds");
  sendBtn.addEventListener("click", () => App.teleop.setSending(!App.teleop.sending));
  App.bus.on("sending", (on) => {
    sendBtn.setAttribute("aria-pressed", String(on));
    sendBtn.querySelector(".dot").style.background = on ? "#4ec9c0" : "#66737a";
    $("sendCmdsLabel").textContent = on ? "Sending commands" : "Commands paused";
  });

  // Latency rail redraws on every new sample
  App.bus.on("safety", () => App.status.render());

  App.bus.on("estop", (on) => {
    const b = $("btnEstop");
    if (!b) return;
    b.classList.toggle("engaged", on);
    b.querySelector("strong").textContent = on ? "RESUME" : "E-STOP";
    b.querySelector("span").textContent = on ? "COMMAND OUTPUT HALTED" : "HALT COMMAND OUTPUT";
  });

  App.status.render();
})();
