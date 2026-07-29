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

  // Titulo del navegador reactivo a la sesion (● Grabando)
  App.setTitle(false);
  App.bus.on("session-state", (st) => App.setTitle(st === "active"));

  // Barra global: conexion
  $("btnConnect").addEventListener("click", App.teleop.connectAll);
  $("btnDisconnect").addEventListener("click", App.teleop.disconnectAll);
  $("btnEstop").addEventListener("click", () => App.safety.toggleEstop());

  // Indicador de RTT (peor brazo) y estado del boton de paro
  App.bus.on("safety", (s) => {
    const badge = $("rttBadge");
    if (badge) {
      const rtts = Object.values(s.rtt);
      const worstMs = rtts.length ? Math.max(...rtts) : null;
      badge.textContent = "RTT " + (worstMs != null ? worstMs + " ms" : "—");
      // Neutro mientras no haya conexion; solo alerta con enlace activo
      const cls = App.status.connection !== "connected" ? "muted"
        : s.worst === "danger" ? "danger" : s.worst === "warn" ? "warn" : "ok";
      badge.className = "badge " + cls;
    }
  });
  App.bus.on("estop", (on) => {
    const b = $("btnEstop");
    if (b) { b.classList.toggle("active", on); b.textContent = on ? "▶ REANUDAR" : "⛔ PARO"; }
  });

  // Estado inicial de indicadores
  App.status.render();
})();
