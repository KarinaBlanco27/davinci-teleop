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
    // The overlay can also be toggled from Oculus Mode, so this button follows the
    // shared state instead of only the click that happened here.
    App.bus.on("vision-debug", (on) => {
      const b = $("btnScanBoard");
      if (b) b.textContent = on ? "Stop board scan" : "Scan board";
    });
    App.bus.on("session-tick", (ms) => { const el = $("sessTimer"); if (el) el.textContent = App.fmtDur(ms); });

    // Live counters, streamed by the slave at ~1 Hz while a session runs
    App.bus.on("metrics-live", (d) => {
      if (!api.isActive() || !d || d.id !== api.get().id) return;
      for (const k of ["transfers", "validTransfers", "handoffs", "drops", "errors"]) {
        const el = $(`live-${k}`);
        if (el && d[k] !== undefined && d[k] !== null) el.textContent = d[k];
      }
      paintPips(d);
      pushLiveEvents(d);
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

  /** Ring progress strip: one pip per ring, filled as they are placed. */
  function paintPips(d) {
    const host = $("ringPips");
    if (!host) return;
    const done = d.transfers || 0, valid = d.validTransfers || 0;
    [...host.children].forEach((pip, i) => {
      pip.className = i < valid ? "done" : i < done ? "flagged" : "";
    });
  }

  /** Derives a readable feed from the counters (the raw event log only arrives at the end). */
  let prevLive = null;
  function pushLiveEvents(d) {
    const host = $("liveEvents");
    if (!host) return;
    const add = (msg, color) => {
      if (host.firstChild && host.children.length === 1 && !host.firstChild.dataset.real) host.innerHTML = "";
      const li = h("li", { dataset: { real: "1" } },
        h("span", { class: "t" }, App.fmtDur((d.completionTimeSec || 0) * 1000)),
        h("span", { class: "m", style: color ? `color:${color}` : "" }, msg));
      host.prepend(li);
      while (host.children.length > 12) host.lastChild.remove();
    };
    if (prevLive) {
      if ((d.transfers || 0) > (prevLive.transfers || 0)) add(`Ring ${d.transfers} placed`, "#4ec9c0");
      if ((d.handoffs || 0) > (prevLive.handoffs || 0)) add("Handed over between arms");
      if ((d.drops || 0) > (prevLive.drops || 0)) add("Ring dropped", "#d9a441");
    }
    prevLive = { transfers: d.transfers, handoffs: d.handoffs, drops: d.drops };
  }

  function render() {
    const root = $("view-evaluate");
    if (!root) return;
    root.innerHTML = "";
    if (!api.isActive()) prevLive = null;
    root.append(api.isActive() ? renderActive() : renderConfig());
  }

  /* Board check: shows what the vision module currently sees, so a run is not started with a
     mis-detected board (a wrong starting baseline silently corrupts the whole session).
     The detector only runs while the overlay is on, hence the toggle lives here. */
  let lastStatus = null;

  function readinessPanel() {
    const box = h("div", { id: "readinessBox" },
      h("div", { class: "check-rows", id: "readinessBody" }));
    box.append(h("button", {
      class: "btn btn-sm", style: "margin-top:10px", id: "btnScanBoard",
      onClick: () => App.setVisionDebug(!App.visionDebug),
    }, App.visionDebug ? "Stop board scan" : "Scan board"));
    paintReadiness(box.querySelector("#readinessBody"));
    return box;
  }

  function paintReadiness(el) {
    if (!el) return;
    el.innerHTML = "";
    const s = lastStatus;
    const row = (state, label, value) => h("div", { class: "check-row " + state },
      h("span", { class: "mark" }, state === "ok" ? "✓" : state === "bad" ? "✗" : "·"),
      h("span", { class: "label" }, label),
      h("span", { class: "val" }, value));
    if (!s) {
      el.append(row("", "Board scan", "idle"),
        h("p", { class: "sub" },
          "Start the scan to confirm the board and every ring are detected before the run."));
      return;
    }
    const side = s.ringsRight >= s.ringsLeft ? "right" : "left";
    const seen = Math.max(s.ringsLeft, s.ringsRight);
    el.append(
      row(s.calibrated ? "ok" : "bad", "Board located (ArUco)", s.calibrated ? "OK" : "NOT FOUND"),
      row(seen >= s.nRings ? "ok" : "bad", `Rings on the ${side} side`, `${seen}/${s.nRings}`),
      row(s.ready ? "ok" : "bad", "Ready to start", s.ready ? "YES" : "NO"));
  }

  // ---------- Setup (no active session) ----------
  function renderConfig() {
    const lastOperator = localStorage.getItem("davinci_last_operator") || "";
    let selectedTask = null;

    const operatorInput = h("input", {
      class: "field", id: "operatorName", type: "text",
      placeholder: "Full name", value: lastOperator,
    });
    const known = [...new Set(App.store.all().map((s) => s.operator).filter(Boolean))].slice(0, 5);
    const opChips = h("div", { class: "op-chips" }, ...known.map((n) =>
      h("button", { class: "op-chip", onClick: () => { operatorInput.value = n; } }, n)));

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
          startHint.textContent = "Ready — " + t.label;
        },
      },
        h("div", { class: "row" },
          h("h4", {}, t.label),
          h("span", { class: "badge " + (t.available ? "ok" : "muted") },
            t.available ? "Scored" : "Coming soon")),
        h("p", {}, t.desc)));
    });

    const startBtn = h("button", {
      class: "btn btn-primary btn-lg", disabled: true,
      onClick: () => {
        const operator = operatorInput.value.trim() || "Guest";
        localStorage.setItem("davinci_last_operator", operator);
        api.start(operator, selectedTask);
        render();
      },
    }, "Start session");
    const startHint = h("span", { class: "hint" }, "Pick a task to begin");

    return h("div", { class: "eval-wrap" },
      h("div", { class: "eval-setup" },
        h("div", {},
          h("h1", {}, "New assessment session"),
          h("p", { class: "sub" },
            "Scored automatically from the top camera and arm telemetry. No evaluator input required.")),

        h("div", { class: "setup-2col" },
          h("div", { class: "card card-body" },
            h("span", { class: "eyebrow", style: "display:block;margin-bottom:12px" }, "01 · Operator"),
            operatorInput, known.length ? opChips : null),
          h("div", { class: "card card-body" },
            h("span", { class: "eyebrow", style: "display:block;margin-bottom:12px" }, "03 · Board readiness"),
            readinessPanel())),

        h("div", { class: "card card-body" },
          h("span", { class: "eyebrow", style: "display:block;margin-bottom:12px" }, "02 · Task"),
          taskCards),

        h("div", { class: "start-bar", id: "startBar" },
          startBtn,
          h("div", { class: "col" },
            startHint,
            h("span", { class: "mono" },
              "Peg Transfer · 6 rings · ends automatically on the 6th placement")))));
  }

  // ---------- Active session ----------
  function renderActive() {
    const s = api.get();
    const task = App.taskById(s.task);
    const rings = (task && task.rings) || 6;

    const pips = h("div", { class: "ring-pips", id: "ringPips" },
      ...Array.from({ length: rings }, () => h("i", {})));

    const LIVE = [
      { key: "transfers", label: "RINGS PLACED", cls: "" },
      { key: "validTransfers", label: "VALID", cls: "ok" },
      { key: "handoffs", label: "HANDOFFS", cls: "" },
      { key: "drops", label: "DROPS", cls: "warn" },
      { key: "errors", label: "ERRORS", cls: "danger" },
    ];
    const counters = h("div", { class: "counter-grid" },
      ...LIVE.map((m) => h("div", { class: "counter " + m.cls },
        h("div", { class: "k" }, m.label),
        h("div", { class: "v", id: `live-${m.key}` }, "0"))));

    const notes = h("textarea", {
      class: "field", id: "sessNotes", rows: "2", placeholder: "Evaluator notes (optional)…",
    });

    return h("div", { class: "eval-wrap" },
      h("div", { class: "run-grid" },
        h("div", { class: "run-main" },
          h("div", { class: "run-head" },
            h("span", { class: "badge live" }, h("i", { class: "dot" }), "Recording"),
            h("span", { class: "who" }, s.operator),
            h("span", { class: "mono" }, "PEG TRANSFER"),
            h("span", { class: "run-clock", id: "sessTimer" }, App.fmtDur(Date.now() - s.startedAt))),
          pips,
          mirrorTopCamera()),

        h("aside", { class: "run-side" },
          h("div", { class: "card" },
            h("div", { class: "card-head" },
              h("h3", {}, "Live"), h("span", { class: "mono" }, "~1 Hz from the slave")),
            h("div", { class: "card-body" }, counters)),
          h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h3", {}, "Live events")),
            h("div", { class: "card-body" },
              h("ul", { class: "live-events", id: "liveEvents" },
                h("li", {}, h("span", { class: "m", style: "color:#5b666b" }, "waiting for the first ring…"))))),
          h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h3", {}, "Evaluator notes")),
            h("div", { class: "card-body" }, notes)),
          h("div", { class: "run-actions" },
            h("button", { class: "btn btn-ghost danger", onClick: () => finish2D("aborted") }, "Abort"),
            h("button", { class: "btn btn-primary", onClick: () => finish2D("completed") }, "Finish")))));
  }

  /** Mirrors the top camera stream already received by teleop (same stream, second <video>). */
  function mirrorTopCamera() {
    const src = App.$("video-general1");
    const stream = src && src.srcObject;
    const wrap = h("div", { class: "video-wrap primary" },
      h("div", { class: "cam-tag ok" }, h("span", { class: "dot" }), "TOP · EVALUATION"));
    if (stream) {
      const v = h("video", { autoplay: "", playsinline: "", muted: "" });
      v.srcObject = stream;
      wrap.prepend(v);
    } else {
      wrap.prepend(h("div", { class: "video-ph" }, "TOP CAMERA · NO SIGNAL"));
    }
    return wrap;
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
