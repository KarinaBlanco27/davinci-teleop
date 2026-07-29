// ============================================================================
//  app.js — Bootstrap
//  Wires the modules (teleop, session, history) together and starts the router and the
//  global app bar. The logic lives in core.js / teleop.js / session.js / history.js.
// ============================================================================
(function () {
  const $ = App.$;

  /* A failure inside one module used to abort the whole bootstrap: the listeners wired
     further down were never attached and the console looked alive but did nothing —
     no buttons, no tab switching. Each step is isolated and, if something breaks, it is
     reported on screen instead of only in the devtools console. */
  const failures = [];
  function step(what, fn) {
    try { fn(); } catch (e) {
      failures.push(`${what}: ${e.message}`);
      console.error(`[bootstrap] ${what} failed`, e);
    }
  }
  const on = (id, ev, fn) => {
    const el = $(id);
    if (el) el.addEventListener(ev, fn);
    else failures.push(`missing element #${id}`);
  };

  step("store", () => App.store.dropSeeded());   // drops fake sessions from earlier versions

  // Initialise each module (each one builds the DOM of its view)
  step("teleop.init", () => App.teleop.init());
  step("session.init", () => App.session.init());
  step("history.init", () => App.history.init());
  step("router.init", () => App.router.init());

  step("icons", () => {
    App.mountIcons();
    App.bus.on("view", () => App.mountIcons());
    App.bus.on("sessions", () => App.mountIcons());
  });

  // Browser title reflects the session state (● Recording)
  step("title", () => {
    App.setTitle(false);
    App.bus.on("session-state", (st) => App.setTitle(st === "active"));
  });

  // Connection controls
  on("btnConnect", "click", () => App.teleop.connectAll());
  on("btnDisconnect", "click", () => App.teleop.disconnectAll());
  on("btnEstop", "click", () => App.safety.toggleEstop());

  // Command output toggle (a stateful button in the operate bar)
  on("btnSendCmds", "click", () => App.teleop.setSending(!App.teleop.sending));
  App.bus.on("sending", (isOn) => {
    const b = $("btnSendCmds"), lbl = $("sendCmdsLabel"), dot = b && b.querySelector(".dot");
    if (b) b.setAttribute("aria-pressed", String(isOn));
    if (dot) dot.style.background = isOn ? "#4ec9c0" : "#66737a";
    if (lbl) lbl.textContent = isOn ? "Sending commands" : "Commands paused";
  });
  App.bus.emit("sending", App.teleop.sending);   // paint the initial state

  // The latency rail redraws on every new sample
  App.bus.on("safety", () => App.status.render());

  App.bus.on("estop", (isOn) => {
    const b = $("btnEstop");
    if (!b) return;
    b.classList.toggle("engaged", isOn);
    const t = b.querySelector("strong"), s = b.querySelector("span");
    if (t) t.textContent = isOn ? "RESUME" : "E-STOP";
    if (s) s.textContent = isOn ? "COMMAND OUTPUT HALTED" : "HALT COMMAND OUTPUT";
  });

  step("status", () => App.status.render());

  if (failures.length) {
    console.error("[bootstrap] problems:", failures);
    const bar = App.h("div", {
      style: "position:fixed;left:0;right:0;bottom:0;z-index:500;padding:10px 16px;" +
             "background:#3a1113;border-top:1px solid #e5484d;color:#ff9498;" +
             "font-family:var(--mono);font-size:11.5px",
    }, `Console failed to start cleanly (${failures[0]}). Reload with Ctrl+Shift+R; ` +
       "if it persists, check the browser console.");
    document.body.appendChild(bar);
  }
})();
