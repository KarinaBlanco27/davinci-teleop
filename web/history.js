// ============================================================================
//  history.js — Vista "Historial"
//  Dashboard de sesiones pasadas (desde App.store). Tarjetas + panel de detalle
//  con la ficha de resultados (métricas + score). Los datos de métricas pueden
//  venir vacíos (sesiones nuevas) o simulados (seed de ejemplo).
// ============================================================================
(function () {
  const h = App.h, $ = App.$;
  let openId = null;

  function init() {
    render();
    App.bus.on("view", (v) => { if (v === "history") render(); });
    App.bus.on("sessions", () => { if (App.router.current === "history") render(); });
    App.bus.on("open-session", (id) => { openId = id; render(); });
  }

  function render() {
    const root = $("view-history");
    if (!root) return;
    const sessions = App.store.all().sort((a, b) => b.createdAt - a.createdAt);
    root.innerHTML = "";
    root.append(
      h("div", { class: "view-inner history-layout" },
        h("section", { class: "history-list" },
          h("header", { class: "view-head" },
            h("h2", {}, "Historial de sesiones"),
            h("p", { class: "sub" }, `${sessions.length} sesiones registradas`)),
          sessions.length
            ? h("div", { class: "session-cards" }, ...sessions.map(card))
            : h("div", { class: "empty" }, "Aún no hay sesiones. Inicia una desde «Evaluación».")),
        h("aside", { class: "history-detail" }, detail(openId ? App.store.get(openId) : null))));
  }

  function statusBadge(status) {
    const map = {
      completed: ["Completada", "ok"],
      aborted: ["Abortada", "danger"],
      in_progress: ["En curso", "warn"],
      draft: ["Borrador", "muted"],
    };
    const [label, cls] = map[status] || [status, "muted"];
    return h("span", { class: "badge " + cls }, label);
  }

  function card(s) {
    const task = App.taskById(s.task);
    const lvl = App.scoreLevel(s.score && s.score.total);
    return h("button", {
      class: "session-card" + (s.id === openId ? " active" : ""),
      onClick: () => { openId = s.id; render(); },
    },
      h("div", { class: "sc-icon" }, task ? task.icon : "🧪"),
      h("div", { class: "sc-body" },
        h("div", { class: "sc-top" },
          h("strong", {}, s.taskLabel),
          statusBadge(s.status)),
        h("div", { class: "sc-meta" },
          h("span", {}, s.operator || "—"),
          h("span", {}, App.fmtDate(s.createdAt))),
        h("div", { class: "sc-foot" },
          h("span", {}, "⏱ " + App.fmtDur(s.durationMs)),
          h("span", { class: "score-pill " + lvl.cls },
            s.score && s.score.total != null ? s.score.total + " · " + lvl.label : "sin score"))));
  }

  // ---------- Panel de detalle / ficha de resultados ----------
  function detail(s) {
    if (!s) {
      return h("div", { class: "detail-empty" },
        h("span", { class: "detail-empty-icon" }, "📋"),
        h("p", {}, "Selecciona una sesión para ver su ficha de resultados."));
    }
    const task = App.taskById(s.task);
    const lvl = App.scoreLevel(s.score && s.score.total);

    return h("div", { class: "detail-card" },
      h("header", { class: "detail-head" },
        h("div", {},
          h("h3", {}, (task ? task.icon + " " : "") + s.taskLabel),
          h("p", { class: "sub" }, `${s.operator || "—"} · ${App.fmtDate(s.createdAt)}`)),
        statusBadge(s.status)),

      h("div", { class: "score-hero " + lvl.cls },
        h("div", { class: "score-num" }, s.score && s.score.total != null ? s.score.total : "—"),
        h("div", { class: "score-cap" },
          h("span", {}, "Puntaje global"),
          h("strong", {}, lvl.label))),

      h("h4", { class: "detail-sec" }, "Métricas"),
      h("div", { class: "metrics-grid" },
        ...App.METRICS.map((m) => {
          const v = s.metrics ? s.metrics[m.key] : null;
          return h("div", { class: "metric" },
            h("span", { class: "metric-label" }, m.label),
            h("span", { class: "metric-val" + (v == null ? " muted" : "") },
              v == null ? "—" : v, m.unit ? h("small", {}, " " + m.unit) : null));
        })),

      s.events && s.events.length
        ? h("div", {}, h("h4", { class: "detail-sec" }, "Eventos marcados"),
            h("ul", { class: "events" }, ...s.events.map((e) =>
              h("li", {}, App.fmtDur(e.t) + " — " + e.label))))
        : null,

      s.notes ? h("div", {}, h("h4", { class: "detail-sec" }, "Notas"),
        h("p", { class: "notes-text" }, s.notes)) : null,

      h("div", { class: "detail-actions" },
        h("button", { class: "btn btn-ghost", onClick: () => exportSession(s) }, "⬇ Exportar JSON"),
        h("button", { class: "btn btn-ghost danger", onClick: () => removeSession(s.id) }, "Eliminar")));
  }

  function exportSession(s) {
    const blob = new Blob([JSON.stringify(s, null, 2)], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: s.id + ".json" });
    document.body.append(a); a.click(); a.remove();
  }

  function removeSession(id) {
    if (!confirm("¿Eliminar esta sesión del historial?")) return;
    if (openId === id) openId = null;
    App.store.remove(id);
    App.toast("Sesión eliminada.");
  }

  App.history = { init };
})();
