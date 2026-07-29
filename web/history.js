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

    if (!openId && sessions.length) openId = sessions[0].id;
    root.innerHTML = "";
    root.append(
      h("div", { class: "history-wrap" },
        filterBar(operators, all),
        progressChart(sessions),
        h("div", { class: "history-grid" },
          h("div", { class: "card" },
            h("div", { class: "card-head" },
              h("h3", {}, "Sessions"),
              h("span", { class: "mono" }, `${sessions.length} of ${all.length}`)),
            sessions.length
              ? h("div", { class: "session-list" }, ...sessions.map(card))
              : h("div", { class: "empty" }, all.length
                  ? "No sessions match these filters."
                  : "No sessions yet. Run one from the Evaluation tab.")),
          detail(openId ? App.store.get(openId) : null))));
  }

  function filterBar(operators, all) {
    const chip = (label, active, onClick, count) => h("button", {
      class: "fchip" + (active ? " active" : ""), onClick,
    }, label, count != null ? h("span", { class: "n" }, count) : null);
    const kids = [h("span", { class: "eyebrow" }, "Operator"),
      chip("All", filterOperator === "all", () => { filterOperator = "all"; openId = null; render(); }, all.length)];
    for (const o of operators) {
      const n = all.filter((s) => s.operator === o).length;
      kids.push(chip(o, filterOperator === o, () => { filterOperator = o; openId = null; render(); }, n));
    }
    kids.push(h("span", { class: "sep" }), h("span", { class: "eyebrow" }, "Task"));
    kids.push(chip("All", filterTask === "all", () => { filterTask = "all"; openId = null; render(); }));
    for (const t of App.TASKS.filter((t) => t.available)) {
      kids.push(chip(t.label, filterTask === t.id, () => { filterTask = t.id; openId = null; render(); }));
    }
    return h("div", { class: "filter-bar" }, ...kids);
  }

  // Progress over time: score line + per-session error bars, as in the console design.
  function progressChart(sessions) {
    const scored = sessions.filter((s) => s.score && s.score.total != null)
      .sort((a, b) => a.createdAt - b.createdAt);
    const W = 900, H = 220, BASE = 150, TOP = 20;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "progress-svg");

    let body = "";
    for (const y of [20, 60, 100, 140]) {
      body += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="rgba(255,255,255,.06)"/>`;
    }
    body += `<line x1="0" y1="${BASE}" x2="${W}" y2="${BASE}" stroke="rgba(255,255,255,.1)"/>`;

    if (scored.length) {
      const n = scored.length;
      const xs = (i) => n === 1 ? W / 2 : (i * W) / (n - 1);
      const ys = (v) => BASE - (v / 100) * (BASE - TOP);
      const maxErr = Math.max(1, ...scored.map((s) => (s.metrics && s.metrics.errors) || 0));
      scored.forEach((s, i) => {                      // error bars below the baseline
        const e = (s.metrics && s.metrics.errors) || 0;
        if (!e) return;
        const bh = (e / maxErr) * 52, bw = Math.min(26, W / (n * 1.8));
        body += `<rect x="${xs(i) - bw / 2}" y="${BASE + 2}" width="${bw}" height="${bh}" fill="rgba(217,164,65,.45)"/>`;
      });
      if (n > 1) {
        const pts = scored.map((s, i) => `${xs(i)},${ys(s.score.total)}`).join(" L");
        body += `<path d="M${pts} L${W},${BASE} L0,${BASE} Z" fill="rgba(78,201,192,.1)"/>`;
        body += `<path d="M${pts}" fill="none" stroke="#4ec9c0" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      }
      scored.forEach((s, i) => {
        body += `<circle cx="${xs(i)}" cy="${ys(s.score.total)}" r="4" fill="#4ec9c0" stroke="#121618" stroke-width="2"/>`;
      });
    }
    svg.innerHTML = body;

    const stats = [];
    if (scored.length) {
      const last = scored[scored.length - 1].score.total;
      const best = Math.max(...scored.map((s) => s.score.total));
      const d = last - scored[0].score.total;
      stats.push({ k: "LATEST", v: last }, { k: "BEST", v: best },
        { k: "SINCE 1ST", v: (d >= 0 ? "+" : "") + d, cls: d >= 0 ? "up" : "down" });
    }
    return h("div", { class: "progress-card" },
      h("div", { class: "progress-head" },
        h("h3", {}, "Progress"),
        h("span", { class: "mono" }, `${scored.length} scored session${scored.length === 1 ? "" : "s"}`),
        h("div", { class: "progress-stats" }, ...stats.map((s) =>
          h("div", { class: "pstat " + (s.cls || "") },
            h("span", { class: "k" }, s.k), h("span", { class: "v" }, s.v))))),
      svg,
      h("div", { class: "progress-foot" },
        h("span", {}, "score 0–100 (line) · errors per session (bars)"),
        h("span", {}, scored.length ? App.fmtDate(scored[0].createdAt) : "")));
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
    const lvl = App.scoreLevel(s.score && s.score.total);
    return h("button", {
      class: "session-row" + (s.id === openId ? " active" : ""),
      onClick: () => { openId = s.id; render(); },
    },
      h("div", { class: "col" },
        h("span", { class: "who" }, s.operator || "—"),
        h("span", { class: "meta" }, `${App.fmtDate(s.createdAt)} · ${App.fmtDur(s.durationMs)}`)),
      h("div", { class: "score lv-" + lvl.cls },
        h("b", {}, s.score && s.score.total != null ? s.score.total : "—"),
        h("i", {}, lvl.short)));
  }

  /* ---------------- Results panel ---------------- */
  function detail(s) {
    if (!s) {
      return h("div", { class: "detail-empty" }, "Select a session to view its results.");
    }
    const lvl = App.scoreLevel(s.score && s.score.total);
    const m = s.metrics || {};
    const sc = s.score || {};

    return h("div", { style: "display:flex;flex-direction:column;gap:14px;min-width:0" },
      h("div", { class: "result-card" },
        h("div", { class: "result-head" },
          h("span", { class: "who" }, s.operator || "—"),
          h("span", { class: "mono" }, `${(s.taskLabel || "").toUpperCase()} · ${App.fmtDate(s.createdAt)}`),
          h("span", { class: "code" }, statusText(s.status))),
        h("div", { class: "result-body" },
          scorePanel(s, sc, lvl),
          h("div", { class: "result-right" },
            tips(m),
            h("div", { class: "metric-groups" },
              metricGroup("Outcome", "outcome", m),
              metricGroup("Movement quality", "quality", m),
              metricGroup("Errors", "errors", m))))),
      perTransfer(m.perTransfer),
      eventList(s.events),
      h("div", { class: "detail-actions" },
        h("button", { class: "btn btn-sm", onClick: () => exportSession(s) }, "Export JSON"),
        h("button", { class: "btn btn-sm btn-ghost danger", onClick: () => removeSession(s.id) }, "Delete")));
  }

  function statusText(st) {
    return { completed: "COMPLETED", aborted: "ABORTED", in_progress: "IN PROGRESS" }[st] || String(st || "").toUpperCase();
  }

  /** Left panel: the score, its level, and how it was computed (never a black box). */
  function scorePanel(s, sc, lvl) {
    const parts = [];
    if (sc.quality != null) {
      parts.push({ label: "Movement quality", value: sc.quality, pct: sc.quality, color: "var(--accent)" });
      parts.push({ label: "Task completion", value: sc.completion + "%", pct: sc.completion, color: "var(--accent)" });
      if (sc.penalty) {
        parts.push({ label: "Error penalty", value: "−" + sc.penalty, pct: Math.min(100, sc.penalty * 4), color: "var(--warn)" });
      }
    }
    const prev = previousScore(s);
    const delta = prev != null && sc.total != null ? sc.total - prev : null;

    return h("div", { class: "score-panel" },
      h("div", {},
        h("span", { class: "eyebrow", style: "display:block;margin-bottom:8px" }, "Overall score"),
        h("div", { class: "score-big lv-" + lvl.cls },
          h("b", {}, sc.total != null ? sc.total : "—"), h("span", {}, "/100")),
        h("div", { class: "level-pill lv-" + lvl.cls },
          h("span", { class: "dot" }), lvl.label.toUpperCase()),
        h("div", { class: "score-delta" }, delta == null
          ? "First scored session for this operator"
          : `${delta >= 0 ? "+" : ""}${delta} vs previous session`)),
      parts.length ? h("div", { class: "rule" }) : null,
      parts.length ? h("div", {},
        h("span", { class: "eyebrow", style: "display:block;margin-bottom:11px" }, "How it was computed"),
        h("div", { class: "formula" },
          ...parts.map((p) => h("div", {},
            h("div", { class: "row" },
              h("span", {}, p.label),
              h("b", { style: `color:${p.color}` }, p.value)),
            h("div", { class: "bar" }, h("i", { style: `width:${p.pct}%;background:${p.color}` })))),
          h("div", { class: "total" },
            h("span", {}, "QUALITY × COMPLETION − PENALTY"),
            h("b", { class: "lv-" + lvl.cls }, sc.total)))) : null);
  }

  /** Score of the previous session by the same operator, for the delta line. */
  function previousScore(s) {
    const mine = App.store.all()
      .filter((x) => x.operator === s.operator && x.score && x.score.total != null && x.createdAt < s.createdAt)
      .sort((a, b) => b.createdAt - a.createdAt);
    return mine.length ? mine[0].score.total : null;
  }

  function metricGroup(title, group, m) {
    const rows = App.metricsIn(group).filter((x) => m[x.key] !== undefined);
    if (!rows.length) return null;
    return h("div", { class: "mgroup" },
      h("span", { class: "eyebrow" }, title),
      h("div", { class: "rows" }, ...rows.map((x) => {
        const v = m[x.key];
        return h("div", { class: "mrow" },
          h("span", { class: "k" }, x.label),
          h("span", { class: "v" + (v == null ? " muted" : "") },
            v == null ? "—" : v + (x.unit ? x.unit : "")));
      })));
  }

  // Per-transfer table: a session average hides WHICH ring went wrong.
  function perTransfer(rows) {
    if (!rows || !rows.length) return null;
    const avg = (k) => {
      const v = rows.map((r) => r[k]).filter((x) => x != null);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const avgEc = avg("economyOfMotion"), avgSm = avg("smoothness"), avgT = avg("durationSec");
    const bar = (v, ref) => {
      if (v == null) return h("span", { class: "pt-none" }, "—");
      const poor = ref != null && v < ref;
      return h("div", { class: "pt-bar" },
        h("div", { class: "track" }, h("i", { class: poor ? "warn" : "", style: `width:${Math.max(2, Math.min(100, v))}%` })),
        h("span", {}, Math.round(v)));
    };
    return h("div", { class: "card" },
      h("div", { class: "card-head" },
        h("h3", {}, "Per-transfer breakdown"),
        h("span", { class: "mono" }, "one row per ring · flagged rows fell below the session average")),
      h("table", { class: "pt-table" },
        h("thead", {}, h("tr", {},
          h("th", {}, "RING"), h("th", { class: "num" }, "TIME"),
          h("th", {}, "ECONOMY"), h("th", {}, "SMOOTHNESS"),
          h("th", { class: "num" }, "GRASPS"), h("th", {}, "ISSUES"))),
        h("tbody", {}, ...rows.map((r) => {
          const slow = avgT != null && r.durationSec > avgT;
          const flagged = slow || r.drops || r.regrasps || !r.bimanual;
          const issues = [
            r.bimanual ? null : "no handoff",
            r.drops ? r.drops + "× drop" : null,
            r.regrasps ? r.regrasps + "× re-grasp" : null,
          ].filter(Boolean).join(" · ");
          return h("tr", { class: flagged ? "flagged" : "" },
            h("td", {}, h("div", { class: "pt-n" + (flagged ? " flagged" : "") },
              h("i", {}), h("b", {}, r.n))),
            h("td", { class: "num", style: slow ? "color:var(--warn)" : "" },
              r.durationSec != null ? r.durationSec + "s" : "—"),
            h("td", {}, bar(r.economyOfMotion, avgEc)),
            h("td", {}, bar(r.smoothness, avgSm)),
            h("td", { class: "num" }, r.grasps),
            h("td", {}, issues
              ? h("span", { class: "pt-issue" }, issues)
              : h("span", { class: "pt-none" }, "clean")));
        }))));
  }

  /* ---- Coaching tips: turn the numbers into something to actually work on ---- */
  function tips(m) {
    const out = [];
    const add = (tag, cls, text) => out.push({ tag, cls, text });
    if (m.bimanualSync != null && m.bimanualSync < 65) {
      add("COORD", "warn", "Overlap your arms more: start reaching for the next ring while you place the current one.");
    }
    if (m.economyOfMotion != null && m.economyOfMotion < 65) {
      add("PATH", "warn", "Movements are taking detours: aim straight from the grasp to the target peg.");
    }
    if (m.smoothness != null && m.smoothness < 65) {
      add("FLOW", "warn", "Several hesitations detected: prefer one continuous motion over stop-and-correct.");
    }
    if (m.drops) add("DROP", "danger", "Rings were dropped: confirm the grip before lifting.");
    if (m.regrasps) add("GRIP", "warn", "Extra re-grasps: line the gripper up with the ring before closing it.");
    if (m.noHandoff) add("TECH", "danger", "Some rings never changed hands — the task requires handing over mid-way.");
    if (!out.length) add("OK", "ok", "Clean run — no issues detected.");
    return h("div", {},
      h("span", { class: "eyebrow", style: "display:block;margin-bottom:11px" }, "What to work on"),
      h("div", { class: "tips" }, ...out.slice(0, 3).map((t) =>
        h("div", { class: "tip " + t.cls },
          h("span", { class: "tag" }, t.tag),
          h("span", { class: "text" }, t.text)))));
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
    return h("div", { class: "card" },
      h("div", { class: "card-head" },
        h("h3", {}, "Event timeline"),
        h("span", { class: "mono" }, `${shown.length} events`),
        h("button", {
          class: "btn btn-sm", style: "margin-left:auto",
          onClick: () => { showRawEvents = !showRawEvents; render(); },
        }, showRawEvents ? "Key events only" : "Show all")),
      h("div", { class: "card-body" },
        h("ul", { class: "events" }, ...shown.map((e) =>
          h("li", {},
            h("span", { class: "t" }, App.fmtDur(e.t * 1000)),
            h("span", { class: "m" }, humanEvent(e.label)))))));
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
