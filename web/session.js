// ============================================================================
//  session.js — Ciclo de vida de sesion + Vista "Evaluacion" (2D)
//  El ciclo de vida vive en App.sessionApi (compartido con el Modo Oculus).
//  La vista 2D es una de las interfaces; el menu VR de oculus.js es la otra.
// ============================================================================
(function () {
  const h = App.h, $ = App.$;

  /* ------------------------------------------------------------------
   * API de sesion (fuente unica de verdad; la usan la vista 2D y VR)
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
      // Avisar al esclavo (motor de vision) que empiece a evaluar
      const sent = App.teleop.broadcast({
        type: "session", action: "start",
        id: this.active.id, task: taskId, targetSec: task.targetSec,
      });
      if (!sent) App.toast("No link to the slave: automatic metrics won't be recorded.", "warn");
      App.toast(`Session started: ${task.label}`, "ok");
      return this.active;
    },

    finish(status) {
      if (!this.active) return null;
      // Pedir al esclavo las metricas finales (responde con "metrics_final")
      App.teleop.broadcast({ type: "session", action: "stop", id: this.active.id });
      this.active.status = status;
      this.active.endedAt = Date.now();
      this.active.durationMs = this.active.endedAt - this.active.startedAt;
      // Las metricas/score las llenara el modulo de CV; aqui solo el tiempo.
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
   * Vista 2D de evaluacion
   * ------------------------------------------------------------------ */
  function init() {
    render();
    App.bus.on("view", (v) => { if (v === "evaluate") render(); });
    App.bus.on("session-state", () => { if (App.router.current === "evaluate") render(); });
    App.bus.on("session-tick", (ms) => { const el = $("sessTimer"); if (el) el.textContent = App.fmtDur(ms); });

    // Metricas parciales en vivo (llegan del esclavo ~1 Hz durante la sesion)
    App.bus.on("metrics-live", (d) => {
      if (!api.isActive() || !d || d.id !== api.get().id) return;
      for (const m of App.METRICS) {
        const el = $(`live-${m.key}`);
        if (el && d[m.key] !== undefined && d[m.key] !== null) {
          el.classList.remove("muted");
          el.innerHTML = `${d[m.key]} <small>${m.unit}</small>`;
        }
      }
      const tr = $("live-transfers");
      if (tr && d.transfers !== undefined) tr.textContent = d.transfers;
      // Auto-fin: el esclavo avisa que se completaron las 6 transferencias validas.
      // Dispara el mismo flujo que el boton Finish (broadcast stop -> metricas finales).
      if (d.done) {
        const v = d.validTransfers, n = d.transfers;
        App.toast(`All ${n} rings placed (${v} with handoff) — closing session.`, "ok");
        api.finish("completed");
      }
    });

    // Metricas finales: fusionarlas en la sesion ya guardada (llegan tras finish)
    App.bus.on("metrics-final", (d) => {
      if (!d || !d.id) return;
      const s = App.store.get(d.id);
      if (!s) return;
      for (const m of App.METRICS) {
        if (d.metrics && d.metrics[m.key] !== undefined && d.metrics[m.key] !== null) {
          s.metrics[m.key] = d.metrics[m.key];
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

  // ---------- Configuracion (sin sesion activa) ----------
  function renderConfig() {
    const lastOperator = localStorage.getItem("davinci_last_operator") || "";
    let selectedTask = null;

    const operatorInput = h("input", {
      class: "field", id: "operatorName", type: "text",
      placeholder: "Operator name", value: lastOperator,
    });

    const taskCards = h("div", { class: "task-grid" });
    App.TASKS.forEach((t) => {
      taskCards.append(h("button", {
        class: "task-card", dataset: { task: t.id },
        onClick: () => {
          selectedTask = t.id;
          taskCards.querySelectorAll(".task-card").forEach((c) =>
            c.classList.toggle("selected", c.dataset.task === t.id));
          startBtn.disabled = false;
        },
      },
        h("div", { class: "task-icon" }, t.icon),
        h("div", { class: "task-body" },
          h("h4", {}, t.label),
          h("p", {}, t.desc),
          h("div", { class: "task-meta" },
            h("span", {}, `🎥 ${t.cameras} cameras`),
            h("span", {}, `⏱ target ${Math.round(t.targetSec / 60)} min`)))));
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
        h("p", { class: "sub" }, "Pick a circuit, identify the operator and start the session. Metrics are computed automatically on the slave PC (vision + telemetry). You can also start the session from Oculus Mode.")),
      connWarn,
      h("div", { class: "form-row" },
        h("label", { class: "form-label" }, "Operator"),
        operatorInput),
      h("div", { class: "form-row" },
        h("label", { class: "form-label" }, "Task circuit"),
        taskCards),
      h("div", { class: "form-actions" }, startBtn));
  }

  // ---------- Sesion activa ----------
  function renderActive() {
    const s = api.get();
    const task = App.taskById(s.task);

    // Vista cenital: es la camara con la que se evalua (cuenta aros y postes), asi que es
    // la util durante la sesion — y con el overlay de debug se ve lo que detecta el sistema.
    const cams = h("div", { class: "cam-slots single" },
      camSlot("general1", "Top view · evaluation camera"));

    const metrics = h("div", { class: "metrics-live" },
      h("div", { class: "metric" },
        h("span", { class: "metric-label" }, "Completed transfers"),
        h("span", { class: "metric-val", id: "live-transfers" }, "0")),
      ...App.METRICS.map((m) =>
        h("div", { class: "metric" },
          h("span", { class: "metric-label" }, m.label),
          h("span", { class: "metric-val muted", id: `live-${m.key}` }, "—", h("small", {}, " " + m.unit)))));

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
    // Reutiliza el MediaStream ya recibido por teleop (mismo stream, varios <video>)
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
