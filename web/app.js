// ============================================================================
//  app.js — Bootstrap
//  Une los modulos (teleop, session, history) e inicializa el router y la barra
//  global. La logica vive en core.js / teleop.js / session.js / history.js.
// ============================================================================
(function () {
  App.store.seedIfEmpty();

  // Inicializar cada modulo (construye el DOM de su vista)
  App.teleop.init();
  App.session.init();
  App.history.init();
  App.router.init();

  // Barra global: conexion
  App.$("btnConnect").addEventListener("click", App.teleop.connectAll);
  App.$("btnDisconnect").addEventListener("click", App.teleop.disconnectAll);

  // Estado inicial de indicadores
  App.status.render();
})();
