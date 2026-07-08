// ============================================================================
//  app.js — Bootstrap
//  Une los modulos (teleop, session, history) e inicializa el router y la barra
//  global. La logica vive en core.js / teleop.js / session.js / history.js.
// ============================================================================
(function () {
  const $ = App.$;
  App.store.seedIfEmpty();

  // Inicializar cada modulo (construye el DOM de su vista)
  App.teleop.init();
  App.session.init();
  App.history.init();
  App.router.init();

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
