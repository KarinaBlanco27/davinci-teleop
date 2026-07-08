// ============================================================================
//  history.js — Vista "Historial"
//  Dashboard de sesiones pasadas (desde App.store). Tarjetas + panel de detalle
//  con la ficha de resultados (métricas + score). Los datos de métricas pueden
//  venir vacíos (sesiones nuevas) o simulados (seed de ejemplo).
// ============================================================================
(function () {
  const h = App.h, $ = App.$;
  let openId = null;
  let filterTask = "all";      // "all" o id de tarea
  let filterOperator = "all";  // "all" o nombre

  function init() {
    render();
    App.bus.on("view", (v) => { if (v === "history") render(); });
    App.bus.on("sessions", () => { if (App.router.current === "history") render(); });
    App.bus.on("open-session", (id) => { openId = id; render(); });
  }

  function render() {
    const root = $("view-history");
    if (!root) return;
    const all = App.store.all().sort((a, b) => b.createdAt - a.createdAt);
    const sessions = all.filter((s) =>
      (filterTask === "all" || s.task === filterTask) &&
      (filterOperator === "all" || s.operator === filterOperator));

    const operators = [...new Set(all.map((s) => s.operator).filter(Boolean))];
    const hasDemos = all.some((s) => s.id.startsWith("sess_seed_"));

    root.innerHTML = "";
    root.append(
      h("div", { class: "view-inner history-layout" },
        h("section", { class: "history-list" },
          h("header", { class: "view-head" },
            h("h2", {}, "Historial de sesiones"),
            h("p", { class: "sub" }, `${sessions.length} de ${all.length} sesiones`)),
          filterBar(operators, hasDemos),
          progressChart(sessions),
          sessions.length
            ? h("div", { class: "session-cards" }, ...sessions.map(card))
            : h("div", { class: "empty" }, "No hay sesiones con estos filtros.")),
        h("aside", { class: "history-detail" }, detail(openId ? App.store.get(openId) : null))));
  }

  function filterBar(operators, hasDemos) {
    const taskSel = h("select", { class: "field-sm", onChange: (e) => { filterTask = e.target.value; render(); } },
      h("option", { value: "all" }, "Todas las tareas"),
      ...App.TASKS.map((t) => h("option", { value: t.id, selected: filterTask === t.id ? "" : null }, t.label)));
    const opSel = h("select", { class: "field-sm", onChange: (e) => { filterOperator = e.target.value; render(); } },
      h("option", { value: "all" }, "Todos los operadores"),
      ...operators.map((o) => h("option", { value: o, selected: filterOperator === o ? "" : null }, o)));
    const kids = [taskSel, opSel];
    if (hasDemos) {
      kids.push(h("button", { class: "btn btn-ghost btn-sm", onClick: clearDemos }, "Limpiar demos"));
    }
    return h("div", { class: "filter-bar" }, ...kids);
  }

  // Grafica de progreso: score de las sesiones (con score) en orden cronologico.
  function progressChart(sessions) {
    const scored = sessions.filter((s) => s.score && s.score.total != null)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (scored.length < 2) return h("div", {});
    const W = 100, H = 40, pad = 4;
    const xs = (i) => pad + (i * (W - 2 * pad)) / (scored.length - 1);
    const ys = (v) => H - pad - (v / 100) * (H - 2 * pad);
    const pts = scored.map((s, i) => `${xs(i)},${ys(s.score.total)}`).join(" ");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("class", "progress-svg");
    svg.innerHTML =
      `<polyline points="${pts}" fill="none" stroke="#2f81f7" stroke-width="1.5"/>` +
      scored.map((s, i) => `<circle cx="${xs(i)}" cy="${ys(s.score.total)}" r="1.6" fill="#2f81f7"/>`).join("");
    return h("div", { class: "progress-card" },
      h("div", { class: "progress-head" },
        h("span", {}, "Progreso (score)"),
        h("span", { class: "progress-delta" }, deltaText(scored))),
      svg);
  }

  function deltaText(scored) {
    const d = scored[scored.length - 1].score.total - scored[0].score.total;
    return (d >= 0 ? "▲ +" : "▼ ") + d + " pts desde la 1ª";
  }

  function clearDemos() {
    if (!confirm("¿Eliminar las sesiones de ejemplo (demo)?")) return;
    App.store.all().filter((s) => s.id.startsWith("sess_seed_")).forEach((s) => App.store.remove(s.id));
    App.toast("Sesiones de ejemplo eliminadas.");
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
