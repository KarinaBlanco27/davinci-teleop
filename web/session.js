// ============================================================================
//  session.js — Session lifecycle + "Evaluation" view (2D)
//  The lifecycle lives in App.sessionApi (shared with Oculus Mode).
//  This 2D view is one front-end; the VR menu in oculus.js is the other.
// ============================================================================
(function () {
  const h = App.h, $ = App.$;

  /* ------------------------------------------------------------------
   * Session API — single source of truth, used by both the 2D view and VR
   * ------------------------------------------------------------------ */
  const api = {
    active: null,
    ticker: null,
    isActive() { return !!this.active; },
    get() { return this.active; },

    start(operator, taskId) {
      const task = App.taskById(taskId);
      this.active = App.store.newSession({
        operator, task: taskId, taskLabel: task.label,
        status: "in_progress", startedAt: Date.now(),
      });
      App.status.setSession("active");
      this.ticker = setInterval(
        () => App.bus.emit("session-tick", Date.now() - this.active.startedAt), 500);
      App.bus.emit("session-state", "active");
      // Tell the slave (vision engine) to start evaluating
      // No targetSec here: the time thresholds live in vision_config.json on the slave
      // (time_fast_s / time_slow_s), calibrated against real runs.
      const sent = App.teleop.broadcast({
        type: "session", action: "start", id: this.active.id, task: taskId,
      });
      if (!sent) App.toast("No link to the slave: automatic metrics won't be recorded.", "warn");
      App.toast(`Session started: ${task.label}`, "ok");
      return this.active;
    },

    finish(status) {
      if (!this.active) return null;
      // Ask the slave for the final metrics (it replies with "metrics_final")
      App.teleop.broadcast({ type: "session", action: "stop", id: this.active.id });
      this.active.status = status;
      this.active.endedAt = Date.now();
      this.active.durationMs = this.active.endedAt - this.active.startedAt;
      // Metrics/score are filled in by the vision module; only the time is set here.
      if (status === "completed") {
        this.active.metrics.completionTimeSec = Math.round(this.active.durationMs / 1000);
      }
      App.store.save(this.active);
      const id = this.active.id;
      this.active = null;
      if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
      App.status.setSession("inactive");
      App.bus.emit("session-state", "inactive");
      App.bus.emit("open-session", id);
      App.toast(status === "completed" ? "Session saved." : "Session aborted and saved.",
        status === "completed" ? "ok" : "warn");
      return id;
    },
  };
  App.sessionApi = api;

  /* ------------------------------------------------------------------
   * Evaluation view (2D)
   * ------------------------------------------------------------------ */
  function init() {
    render();
    App.bus.on("view", (v) => { if (v === "evaluate") render(); });
    // Board readiness (arrives ~1 Hz from the slave while the detector is running)
    App.bus.on("vision-status", (d) => {
      lastStatus = d;
      if (App.router.current === "evaluate" && !api.isActive()) {
        paintReadiness(App.$("readinessBody"));
      }
    });
    App.bus.on("session-state", () => { if (App.router.current === "evaluate") render(); });
    App.bus.on("session-tick", (ms) => { const el = $("sessTimer"); if (el) el.textContent = App.fmtDur(ms); });

    // Live counters, streamed by the slave at ~1 Hz while a session runs
    App.bus.on("metrics-live", (d) => {
      if (!api.isActive() || !d || d.id !== api.get().id) return;
      for (const k of ["transfers", "validTransfers", "handoffs", "drops", "errors"]) {
        const el = $(`live-${k}`);
        if (el && d[k] !== undefined && d[k] !== null) el.textContent = d[k];
      }
      // Auto-finish: the slave reports every ring has been placed. Runs the same flow as the
      // Finish button (broadcast stop -> final metrics).
      if (d.done) {
        const v = d.validTransfers, n = d.transfers;
        App.toast(`All ${n} rings placed (${v} with handoff) — closing session.`, "ok");
        api.finish("completed");
      }
    });

    // Final metrics: merged into the stored session (they arrive after finish)
    App.bus.on("metrics-final", (d) => {
      if (!d || !d.id) return;
      const s = App.store.get(d.id);
      if (!s) return;
      // Merge everything the slave computed (including transfers and the per-transfer
      // breakdown), not just the keys listed in App.METRICS.
      if (d.metrics) {
        for (const [k, v] of Object.entries(d.metrics)) {
          if (v !== undefined && v !== null) s.metrics[k] = v;
        }
      }
      if (d.score && d.score.total != null) s.score = d.score;
      if (Array.isArray(d.events) && d.events.length) s.events = d.events;
      App.store.save(s);
      App.toast("Evaluation metrics received.", "ok");
    });
  }

  function render() {
    const root = $("view-evaluate");
    if (!root) return;
    root.innerHTML = "";
    root.append(api.isActive() ? renderActive() : renderConfig());
  }

  /* Board check: shows what the vision module currently sees, so a run is not started with a
     mis-detected board (a wrong starting baseline silently corrupts the whole session).
     The detector only runs while the overlay is on, hence the toggle lives here. */
  let lastStatus = null;

  function readinessPanel() {
    const box = h("div", { class: "readiness", id: "readinessBox" });
    const toggle = h("label", { class: "switch" },
      h("input", {
        type: "checkbox", id: "chkVisionCheck",
        checked: App.visionDebug ? "" : null,
        onChange: (e) => App.setVisionDebug(e.target.checked),
      }),
      h("span", {}, "Show detection overlay on the top camera"));
    box.append(toggle, h("div", { class: "readiness-body", id: "readinessBody" }));
    paintReadiness(box.querySelector("#readinessBody"));
    return box;
  }

  function paintReadiness(el) {
    if (!el) return;
    el.innerHTML = "";
    const s = lastStatus;
    if (!s) {
      el.append(h("p", { class: "sub" },
        "Turn on the overlay to check that the board and all rings are detected before starting."));
      return;
    }
    const item = (ok, text) => h("li", { class: ok ? "rd-ok" : "rd-bad" }, (ok ? "✓ " : "✗ ") + text);
    const side = s.ringsRight >= s.ringsLeft ? "right" : "left";
    const seen = Math.max(s.ringsLeft, s.ringsRight);
    el.append(h("ul", { class: "readiness-list" },
      item(s.calibrated, s.aruco ? "Board located (ArUco markers)" : "Board not located — check the markers"),
      item(seen >= s.nRings, `${seen} of ${s.nRings} rings detected on the ${side} side`),
      item(!!s.ready, s.ready ? "Ready to start" : "Fix the items above before starting")));
  }

  // ---------- Setup (no active session) ----------
  function renderConfig() {
    const lastOperator = localStorage.getItem("davinci_last_operator") || "";
    let selectedTask = null;

    const operatorInput = h("input", {
      class: "field", id: "operatorName", type: "text",
      placeholder: "Operator name", value: lastOperator,
    });

    // Tasks the vision module cannot score yet are shown disabled: starting one would run
    // the Peg Transfer scoring on it and hand back a meaningless result.
    const taskCards = h("div", { class: "task-grid" });
    App.TASKS.forEach((t) => {
      taskCards.append(h("button", {
        class: "task-card" + (t.available ? "" : " disabled"),
        dataset: { task: t.id },
        disabled: t.available ? null : "",
        title: t.available ? null : "Automatic scoring for this task is not available yet",
        onClick: () => {
          if (!t.available) return;
          selectedTask = t.id;
          taskCards.querySelectorAll(".task-card").forEach((c) =>
            c.classList.toggle("selected", c.dataset.task === t.id));
          startBtn.disabled = false;
        },
      },
        h("div", { class: "task-icon" }, t.icon),
        h("div", { class: "task-body" },
          h("h4", {}, t.label, t.available ? null : h("span", { class: "badge muted" }, "Coming soon")),
          h("p", {}, t.desc),
          t.available
            ? h("div", { class: "task-meta" }, h("span", {}, `${t.rings} rings`),
                h("span", {}, "Top camera + arm current"))
            : null)));
    });

    const startBtn = h("button", {
      class: "btn btn-primary btn-lg", disabled: true,
      onClick: () => {
        const operator = operatorInput.value.trim() || "Guest";
        localStorage.setItem("davinci_last_operator", operator);
        api.start(operator, selectedTask);
        render();
      },
    }, "▶  Start evaluation session");

    const connOk = App.status.connection === "connected";
    const connWarn = connOk
      ? h("div", { class: "notice ok" }, "✓ Arms connected and ready.")
      : h("div", { class: "notice warn" },
          "⚠ The arms are not connected. You can set up the session, but connect them before starting to record the run.");

    return h("div", { class: "view-inner" },
      h("header", { class: "view-head" },
        h("h2", {}, "Skills assessment"),
        h("p", { class: "sub" }, "Pick a task, identify the operator and start. Metrics are computed automatically on the slave PC from the top camera and the arm telemetry.")),
      connWarn,
      h("div", { class: "form-row" },
        h("label", { class: "form-label" }, "Operator"),
        operatorInput),
      h("div", { class: "form-row" },
        h("label", { class: "form-label" }, "Task"),
        taskCards),
      h("div", { class: "form-row" },
        h("label", { class: "form-label" }, "Board check"),
        readinessPanel()),
      h("div", { class: "form-actions" }, startBtn));
  }

  // ---------- Active session ----------
  function renderActive() {
    const s = api.get();
    const task = App.taskById(s.task);

    // Top view: this is the camera the scoring runs on (rings and pegs), so it is the
    // useful one during a run — and with the overlay on you see what the system detects.
    const cams = h("div", { class: "cam-slots single" },
      camSlot("general1", "Top view · evaluation camera"));

    // Only what the slave actually streams live (~1 Hz). The movement-quality metrics need
    // the whole trajectory, so they are computed at the end and shown in the results card.
    const LIVE = [
      { key: "transfers", label: "Rings placed", unit: "" },
      { key: "validTransfers", label: "Valid transfers", unit: "" },
      { key: "handoffs", label: "Handoffs", unit: "" },
      { key: "drops", label: "Drops", unit: "" },
      { key: "errors", label: "Errors", unit: "" },
    ];
    const metrics = h("div", { class: "metrics-live" },
      ...LIVE.map((m) =>
        h("div", { class: "metric" },
          h("span", { class: "metric-label" }, m.label),
          h("span", { class: "metric-val", id: `live-${m.key}` }, "0"))));

    const notes = h("textarea", {
      class: "field", id: "sessNotes", rows: "2",
      placeholder: "Evaluator notes (optional)…",
    });

    return h("div", { class: "view-inner" },
      h("header", { class: "view-head session-head" },
        h("div", {},
          h("span", { class: "badge live" }, "● RECORDING"),
          h("h2", {}, task.icon + "  " + task.label),
          h("p", { class: "sub" }, "Operator: " + s.operator)),
        h("div", { class: "session-timer" },
          h("span", { class: "timer-label" }, "Time"),
          h("span", { class: "timer", id: "sessTimer" }, App.fmtDur(Date.now() - s.startedAt)))),
      h("div", { class: "session-grid" },
        h("div", { class: "session-main" }, cams),
        h("aside", { class: "session-side" },
          h("h3", {}, "Live metrics"),
          h("div", { class: "notice muted small" }, "Computed by the vision module on the slave PC (~1 Hz)."),
          metrics,
          h("h3", {}, "Notes"),
          notes)),
      h("div", { class: "form-actions between" },
        h("div", { class: "row-gap" }),
        h("div", { class: "row-gap" },
          h("button", { class: "btn btn-ghost danger", onClick: () => finish2D("aborted") }, "Abort"),
          h("button", { class: "btn btn-primary", onClick: () => finish2D("completed") }, "■  Finish"))));
  }

  function camSlot(channel, label) {
    // Reuses the MediaStream already received by teleop (same stream, several <video>)
    const src = App.$(`video-${channel}`);
    const stream = src && src.srcObject;
    let inner;
    if (stream) {
      const v = h("video", { class: "cam-live", autoplay: "", playsinline: "", muted: "" });
      v.srcObject = stream;
      inner = v;
    } else {
      inner = h("div", { class: "cam-ph" },
        h("span", { class: "cam-ph-icon" }, "🎥"),
        h("span", {}, "No video"),
        h("small", {}, "connect the arms to see the feed"));
    }
    return h("div", { class: "cam-slot" }, inner, h("div", { class: "cam-caption" }, label));
  }

  function finish2D(status) {
    const s = api.get();
    if (!s) return;
    if (status === "aborted" && !confirm("Abort the session? It will be saved as incomplete.")) return;
    const notesEl = $("sessNotes");
    if (notesEl) s.notes = notesEl.value.trim();
    api.finish(status);
    render();
    App.router.show("history");
  }

  App.session = { init };
})();
