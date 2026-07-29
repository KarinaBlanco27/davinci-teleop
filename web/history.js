// ============================================================================
//  history.js — "History" view
//  Past sessions (from App.store): cards + a results panel with the score, its
//  breakdown, the metrics grouped by meaning, the per-transfer table and coaching tips.
// ============================================================================
(function () {
  const h = App.h, $ = App.$;
  let openId = null;
  let filterTask = "all";      // "all" or a task id
  let filterOperator = "all";  // "all" or an operator name
  let showRawEvents = false;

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

    root.innerHTML = "";
    root.append(
      h("div", { class: "view-inner history-layout" },
        h("section", { class: "history-list" },
          h("header", { class: "view-head" },
            h("h2", {}, "Session history"),
            h("p", { class: "sub" }, `${sessions.length} of ${all.length} sessions`)),
          filterBar(operators),
          progressChart(sessions),
          sessions.length
            ? h("div", { class: "session-cards" }, ...sessions.map(card))
            : h("div", { class: "empty" }, all.length
                ? "No sessions match these filters."
                : "No sessions yet. Run one from the Evaluation tab.")),
        h("aside", { class: "history-detail" }, detail(openId ? App.store.get(openId) : null))));
  }

  function filterBar(operators) {
    const taskSel = h("select", { class: "field-sm", onChange: (e) => { filterTask = e.target.value; render(); } },
      h("option", { value: "all" }, "All tasks"),
      ...App.TASKS.map((t) => h("option", { value: t.id, selected: filterTask === t.id ? "" : null }, t.label)));
    const opSel = h("select", { class: "field-sm", onChange: (e) => { filterOperator = e.target.value; render(); } },
      h("option", { value: "all" }, "All operators"),
      ...operators.map((o) => h("option", { value: o, selected: filterOperator === o ? "" : null }, o)));
    return h("div", { class: "filter-bar" }, taskSel, opSel);
  }

  // Progress over time: score of every scored session, oldest first.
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
    const d = scored[scored.length - 1].score.total - scored[0].score.total;
    return h("div", { class: "progress-card" },
      h("div", { class: "progress-head" },
        h("span", {}, "Progress (score)"),
        h("span", { class: "progress-delta" }, (d >= 0 ? "▲ +" : "▼ ") + d + " pts since 1st")),
      svg);
  }

  function statusBadge(status) {
    const map = {
      completed: ["Completed", "ok"], aborted: ["Aborted", "danger"],
      in_progress: ["In progress", "warn"], draft: ["Draft", "muted"],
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
        h("div", { class: "sc-top" }, h("strong", {}, s.taskLabel), statusBadge(s.status)),
        h("div", { class: "sc-meta" },
          h("span", {}, s.operator || "—"), h("span", {}, App.fmtDate(s.createdAt))),
        h("div", { class: "sc-foot" },
          h("span", {}, "⏱ " + App.fmtDur(s.durationMs)),
          h("span", { class: "score-pill " + lvl.cls },
            s.score && s.score.total != null ? s.score.total + " · " + lvl.label : "no score"))));
  }

  /* ---------------- Results panel ---------------- */
  function detail(s) {
    if (!s) {
      return h("div", { class: "detail-empty" },
        h("span", { class: "detail-empty-icon" }, "📋"),
        h("p", {}, "Select a session to view its results."));
    }
    const task = App.taskById(s.task);
    const lvl = App.scoreLevel(s.score && s.score.total);
    const m = s.metrics || {};

    return h("div", { class: "detail-card" },
      h("header", { class: "detail-head" },
        h("div", {},
          h("h3", {}, (task ? task.icon + " " : "") + s.taskLabel),
          h("p", { class: "sub" }, `${s.operator || "—"} · ${App.fmtDate(s.createdAt)}`)),
        statusBadge(s.status)),

      h("div", { class: "score-hero " + lvl.cls },
        h("div", { class: "score-num" }, s.score && s.score.total != null ? s.score.total : "—"),
        h("div", { class: "score-cap" }, h("span", {}, "Overall score"), h("strong", {}, lvl.label))),

      scoreBreakdown(s.score),
      tips(m),
      metricGroup("Outcome", "outcome", m),
      metricGroup("Movement quality", "quality", m),
      metricGroup("Errors", "errors", m),
      perTransfer(m.perTransfer),
      eventList(s.events),

      s.notes ? h("div", {}, h("h4", { class: "detail-sec" }, "Notes"),
        h("p", { class: "notes-text" }, s.notes)) : null,

      h("div", { class: "detail-actions" },
        h("button", { class: "btn btn-ghost", onClick: () => exportSession(s) }, "⬇ Export JSON"),
        h("button", { class: "btn btn-ghost danger", onClick: () => removeSession(s.id) }, "Delete")));
  }

  // How the final score was built, so the number is not a black box.
  function scoreBreakdown(score) {
    if (!score || score.quality == null) return null;
    return h("div", { class: "score-formula" },
      h("span", {}, h("strong", {}, score.quality), " quality"),
      h("small", {}, "×"),
      h("span", {}, h("strong", {}, score.completion + "%"), " completed"),
      h("small", {}, "−"),
      h("span", {}, h("strong", {}, score.penalty || 0), " error penalty"),
      h("small", {}, "="),
      h("span", { class: "sf-total" }, h("strong", {}, score.total)));
  }

  function metricGroup(title, group, m) {
    const rows = App.metricsIn(group).filter((x) => m[x.key] !== undefined);
    if (!rows.length) return null;
    return h("div", {},
      h("h4", { class: "detail-sec" }, title),
      h("div", { class: "metrics-grid" }, ...rows.map((x) => {
        const v = m[x.key];
        return h("div", { class: "metric" },
          h("span", { class: "metric-label" }, x.label),
          h("span", { class: "metric-val" + (v == null ? " muted" : "") },
            v == null ? "—" : v, x.unit ? h("small", {}, " " + x.unit) : null));
      })));
  }

  // Per-transfer table: a session average hides WHICH ring went wrong.
  function perTransfer(rows) {
    if (!rows || !rows.length) return null;
    const cell = (v, suffix) => v == null ? "—" : v + (suffix || "");
    const worst = rows.reduce((a, b) => (b.durationSec > a.durationSec ? b : a), rows[0]);
    return h("div", {},
      h("h4", { class: "detail-sec" }, "Per transfer"),
      h("table", { class: "pt-table" },
        h("thead", {}, h("tr", {},
          ...["#", "Time", "Economy", "Smooth.", "Grasps", "Issues"].map((t) => h("th", {}, t)))),
        h("tbody", {}, ...rows.map((r) => {
          const issues = [
            r.bimanual ? null : "no handoff",
            r.drops ? r.drops + "× drop" : null,
            r.regrasps ? r.regrasps + "× re-grasp" : null,
          ].filter(Boolean).join(", ");
          return h("tr", { class: r === worst && rows.length > 1 ? "pt-worst" : "" },
            h("td", {}, r.n),
            h("td", {}, cell(r.durationSec, " s")),
            h("td", {}, cell(r.economyOfMotion, "%")),
            h("td", {}, cell(r.smoothness)),
            h("td", {}, r.grasps),
            h("td", { class: issues ? "pt-issue" : "" }, issues || "—"));
        }))));
  }

  /* ---- Coaching tips: turn the numbers into something to actually work on ---- */
  function tips(m) {
    const out = [];
    if (m.bimanualSync != null && m.bimanualSync < 65) {
      out.push("Overlap your arms more: start reaching for the next ring while you place the current one.");
    }
    if (m.economyOfMotion != null && m.economyOfMotion < 65) {
      out.push("Movements are taking detours: aim straight from the grasp to the target peg.");
    }
    if (m.smoothness != null && m.smoothness < 65) {
      out.push("Several hesitations detected: prefer one continuous motion over stop-and-correct.");
    }
    if (m.drops) out.push("Rings were dropped: confirm the grip before lifting.");
    if (m.regrasps) out.push("Extra re-grasps: line the gripper up with the ring before closing it.");
    if (m.noHandoff) out.push("Some rings never changed hands — the task requires handing over mid-way.");
    if (!out.length) {
      const done = m.validTransfers != null && m.transfers != null && m.validTransfers >= m.transfers;
      out.push(done ? "Clean run — no issues detected." : "No specific issues detected.");
    }
    return h("div", { class: "tips" },
      h("h4", { class: "detail-sec" }, "What to work on"),
      h("ul", { class: "tips-list" }, ...out.slice(0, 3).map((t) => h("li", {}, t))));
  }

  /* ---- Events: internal labels are not user language; translate and hide by default ---- */
  const ARM = { left: "Left arm", right: "Right arm" };
  function humanEvent(label) {
    let mt;
    if ((mt = label.match(/^placed_peg(\d+)_bimanual$/)))
      return `Ring placed on peg ${+mt[1] + 1} (with handoff)`;
    if ((mt = label.match(/^placed_peg(\d+)_sin_handoff$/)))
      return `Ring placed on peg ${+mt[1] + 1} — no handoff`;
    if ((mt = label.match(/^returned_peg(\d+)$/)))
      return `Ring put back on the starting side (peg ${+mt[1] + 1})`;
    if ((mt = label.match(/^grasp_(left|right)$/))) return `${ARM[mt[1]]} grasped`;
    if ((mt = label.match(/^release_(left|right)$/))) return `${ARM[mt[1]]} released`;
    if ((mt = label.match(/^reagarres_(\d+)$/))) return `${mt[1]} extra re-grasp(s)`;
    if ((mt = label.match(/^origen_(derecha|izquierda|indeterminado)_\((\d+)izq\/(\d+)der\)$/))) {
      const side = { derecha: "right", izquierda: "left", indeterminado: "undetermined" }[mt[1]];
      return `Starting side: ${side} (${mt[2]} left / ${mt[3]} right)`;
    }
    if (label === "handoff") return "Handed over between arms";
    if (label === "drop") return "Ring dropped";
    return label;
  }

  function eventList(events) {
    if (!events || !events.length) return null;
    const shown = showRawEvents ? events : events.filter((e) =>
      /^(placed_|returned_|drop$|handoff$|reagarres_|origen_)/.test(e.label));
    return h("div", {},
      h("h4", { class: "detail-sec" }, "Timeline",
        h("button", {
          class: "btn btn-ghost btn-sm",
          onClick: () => { showRawEvents = !showRawEvents; render(); },
        }, showRawEvents ? "Key events only" : "Show every event")),
      h("ul", { class: "events" }, ...shown.map((e) =>
        h("li", {}, App.fmtDur(e.t * 1000) + " — " + humanEvent(e.label)))));
  }

  function exportSession(s) {
    const blob = new Blob([JSON.stringify(s, null, 2)], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: s.id + ".json" });
    document.body.append(a); a.click(); a.remove();
  }

  function removeSession(id) {
    if (!confirm("Delete this session from the history?")) return;
    if (openId === id) openId = null;
    App.store.remove(id);
    App.toast("Session deleted.");
  }

  App.history = { init };
})();
