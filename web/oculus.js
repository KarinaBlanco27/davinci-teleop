// ============================================================================
//  oculus.js — Oculus Mode (WebXR / A-Frame) as an OPERATING ENVIRONMENT
//
//  Everything the operator needs lives inside the headset: pick the task, start
//  the run, watch the cameras, follow the live counters and read the final score
//  without taking the headset off.
//
//  ANCHORING — the reason this file is built around #vrConsole:
//  panels used to sit at fixed WORLD coordinates (y≈1.5). In immersive mode the
//  headset reports floor-relative tracking, so the operator's eyes end up around
//  their real height ON TOP of the camera offset, roughly a metre above where the
//  layout assumed. Everything except the highest panel fell below the field of
//  view — the arm cameras looked "missing" and the menu could not be aimed at.
//  Now every element is a CHILD of #vrConsole, whose transform is snapped to the
//  head pose on entering VR (and on Recenter). Local coordinates are relative to
//  eye level, so the layout is correct at any height and facing any direction.
// ============================================================================
(function () {
  if (!window.AFRAME) {
    console.warn("A-Frame did not load; Oculus Mode is unavailable.");
    return;
  }

  const channels = () => (typeof ALL !== "undefined" ? ALL : ["left", "right", "general1"]);

  /* Palette mirrored from the 2D console (style.css) so both look like one product. */
  const C = {
    bg: "#0c0f11", surface: "#121618", surfaceHi: "#1a2023", line: "#263034",
    accent: "#4ec9c0", accentDim: "#2b6b66",
    danger: "#e5484d", warn: "#d9a441", ok: "#4ec9c0",
    text: "#e6edf3", muted: "#8b9599",
  };

  const state = {
    selectedTask: App.TASKS[0].id,
    operator: localStorage.getItem("davinci_last_operator") || "Guest",
    roll: {},                    // channel -> 0 | 90 | 180 | 270 (image roll, degrees)
    lastCounts: { transfers: 0, errors: 0 },
    finishArmed: false,
    finishTimer: null,
    envVisible: true,
    pendingSessionId: null,
  };

  const sceneEl = () => document.querySelector("#oculusScene a-scene");
  const sceneActive = () => !!sceneEl();
  const root = () => document.getElementById("vrConsole");

  /* --- Confirmation sounds: in VR audio is the most reliable feedback channel
         for actions the operator cannot feel physically. --- */
  let audioCtx = null;
  function beep(freq = 660, dur = 0.08, type = "sine", gain = 0.15) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = type; o.frequency.value = freq; g.gain.value = gain;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch {}
  }
  const SFX = {
    click: () => beep(700, 0.05, "square", 0.1),
    grab: () => beep(440, 0.06),
    start: () => { beep(523, 0.09); setTimeout(() => beep(784, 0.12), 90); },
    end: () => { beep(659, 0.09); setTimeout(() => beep(392, 0.14), 90); },
    done: () => { beep(659, 0.1); setTimeout(() => beep(880, 0.1), 110); setTimeout(() => beep(1175, 0.18), 220); },
    estop: () => { beep(220, 0.2, "square", 0.2); setTimeout(() => beep(160, 0.25, "square", 0.2), 150); },
    nope: () => beep(140, 0.12, "square", 0.12),
  };

  /* ------------------------------------------------------------------ *
   * Small builders
   * ------------------------------------------------------------------ */
  const clean = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "");

  function plane(w, h, color, opts) {
    opts = opts || {};
    const p = document.createElement("a-plane");
    p.setAttribute("width", w);
    p.setAttribute("height", h);
    p.setAttribute("material",
      `shader: flat; color: ${color}; side: double; transparent: true; opacity: ${opts.opacity ?? 1}`);
    if (opts.pos) p.setAttribute("position", opts.pos);
    if (opts.id) p.setAttribute("id", opts.id);
    if (opts.cls) p.classList.add(opts.cls);
    return p;
  }

  /* A-Frame's text has no font size: the glyphs are scaled so that `wrapCount`
     characters span `width`. Measured on the default font, the resulting line
     height is 1.84 x (width / wrapCount) — so passing a generous width with a
     small wrapCount silently produces enormous text. That is what made the
     panels overlap. Labels now take an explicit line height in metres and the
     width is derived, which keeps type and spacing in the same units. */
  const LINE_K = 1.84;
  const T = {
    hero: 0.120,   // the score number
    big: 0.072,    // live counter values
    title: 0.050,  // panel titles
    lead: 0.040,   // buttons, emphasised rows
    body: 0.034,   // rows, values
    small: 0.029,  // secondary lines, event feed
    micro: 0.024,  // eyebrows, camera captions, counter labels
  };

  function label(value, opts) {
    opts = opts || {};
    const size = opts.size || T.body;
    const wrap = opts.wrap || 40;                 // chars before wrapping
    const width = (size / LINE_K) * wrap;
    const e = document.createElement("a-entity");
    /* anchor: align is essential. `align` only positions glyphs INSIDE the text
       box, and that box stays centred on the entity — so a left-aligned label
       actually began half a box-width to the left of where it was placed, and
       spilled off the edge of its card. Tying the anchor to the alignment makes
       the entity position mean the text's left/right/centre, as laid out here. */
    e.setAttribute("text",
      `value: ${clean(value)}; align: ${opts.align || "center"}; anchor: align; ` +
      `width: ${width.toFixed(4)}; color: ${opts.color || C.text}; wrapCount: ${wrap}` +
      (opts.baseline ? `; baseline: ${opts.baseline}` : ""));
    if (opts.pos) e.setAttribute("position", opts.pos);
    if (opts.id) e.setAttribute("id", opts.id);
    if (opts.visible === false) e.setAttribute("visible", false);
    return e;
  }

  function setText(el, value) {
    if (el) el.setAttribute("text", "value", clean(value));
  }

  /** Button with a framed edge, hover highlight, press feedback and a disabled state. */
  function vrButton(text, opts) {
    opts = opts || {};
    const w = opts.w || 1.2, hh = opts.h || 0.22;
    const btn = document.createElement("a-entity");
    btn.classList.add("clickable");
    if (opts.pos) btn.setAttribute("position", opts.pos);
    if (opts.id) btn.setAttribute("id", opts.id);

    const face = plane(w, hh, opts.color || C.surfaceHi);
    const edge = plane(w + 0.014, hh + 0.014, opts.edge || C.line, { pos: "0 0 -0.004" });
    // Text sized off the button height so the label always sits inside its face.
    const txt = label(text, {
      size: opts.size || Math.min(hh * 0.42, T.lead),
      color: opts.textColor || C.text, wrap: opts.wrap || 26, pos: "0 0 0.012",
    });

    btn.appendChild(edge); btn.appendChild(face); btn.appendChild(txt);
    btn._face = face; btn._edge = edge; btn._text = txt;
    btn._base = opts.color || C.surfaceHi;
    btn._edgeBase = opts.edge || C.line;
    btn._enabled = opts.enabled !== false;

    const paint = (c, e) => {
      face.setAttribute("material", "color", c);
      edge.setAttribute("material", "color", e);
    };
    if (!btn._enabled) {
      paint(C.surface, C.line);
      txt.setAttribute("text", "color", C.muted);
    }

    btn.addEventListener("mouseenter", () => {
      if (btn._enabled) paint(opts.hover || C.accentDim, C.accent);
    });
    btn.addEventListener("mouseleave", () => {
      if (btn._enabled) paint(btn._base, btn._edgeBase);
    });
    btn.addEventListener("click", () => {
      if (!btn._enabled) { SFX.nope(); App.toast && App.toast("Not available yet.", "warn"); return; }
      SFX.click();
      // Press feedback: a short inward nudge, so a pinch feels acknowledged.
      btn.object3D.scale.set(0.94, 0.94, 1);
      setTimeout(() => btn.object3D && btn.object3D.scale.set(1, 1, 1), 110);
      if (opts.onClick) opts.onClick();
    });

    btn._setLabel = (s) => setText(txt, s);
    btn._setColor = (c, e) => { btn._base = c; btn._edgeBase = e || btn._edgeBase; paint(btn._base, btn._edgeBase); };
    btn._setEnabled = (on) => {
      btn._enabled = on;
      paint(on ? btn._base : C.surface, on ? btn._edgeBase : C.line);
      txt.setAttribute("text", "color", on ? (opts.textColor || C.text) : C.muted);
    };
    return btn;
  }

  /** Horizontal bar (0..1) used for the metric read-out in the results card. */
  function meter(value, opts) {
    opts = opts || {};
    const w = opts.w || 0.62, hh = 0.045;
    const g = document.createElement("a-entity");
    if (opts.pos) g.setAttribute("position", opts.pos);
    const track = plane(w, hh, C.line, { opacity: 0.5 });
    const v = Math.max(0, Math.min(1, value || 0));
    const fill = plane(Math.max(w * v, 0.002), hh, opts.color || C.accent, { pos: "0 0 0.004" });
    // Fill grows from the left edge instead of from the centre.
    fill.setAttribute("position", `${-w / 2 + (w * v) / 2} 0 0.004`);
    g.appendChild(track); g.appendChild(fill);
    return g;
  }

  /* ------------------------------------------------------------------ *
   * Camera panels
   * ------------------------------------------------------------------ */
  // Local layout, RELATIVE TO EYE LEVEL (the console root sits at the operator's
  // head). Wrist views flank the centre at eye height; the top view — the camera
  // the scoring runs on — sits above them, like the console's 2D layout.
  // Kept clear of the menu/HUD/results planes, which sit nearer the operator: an
  // overlay that covers the top camera is exactly the one you need to watch while
  // scanning the board.
  const LAYOUT = {
    left:     { pos: "-1.45 0.20 -2.0", rot: "0 22 0",  h: 0.72 },
    right:    { pos: "1.45 0.20 -2.0",  rot: "0 -22 0", h: 0.72 },
    general1: { pos: "0 0.88 -2.25",    rot: "0 0 0",   h: 0.92 },
  };
  function layoutFor(name, i, n) {
    if (LAYOUT[name]) return LAYOUT[name];
    const x = (i - (n - 1) / 2) * 2.1;
    return { pos: `${x.toFixed(2)} 0.20 -2.0`, rot: `0 ${(-(i - (n - 1) / 2) * 22).toFixed(0)} 0`, h: 0.72 };
  }

  /* Live video texture. Rebinds whenever the stream (re)starts, so a camera that
     connects after the scene was built still shows up — and a panel is never left
     silently black: the NO SIGNAL placeholder stays until real frames arrive. */
  AFRAME.registerComponent("stream-screen", {
    schema: { src: { type: "string" }, channel: { type: "string" } },
    init: function () {
      this.video = document.querySelector(this.data.src);
      this.bound = false;
      this.apply = this.apply.bind(this);
      if (this.el.getObject3D("mesh")) this.apply();
      else this.el.addEventListener("object3dset", this.apply);
      if (this.video) {
        ["loadedmetadata", "playing", "canplay", "resize"].forEach((ev) =>
          this.video.addEventListener(ev, this.apply));
      }
    },
    apply: function () {
      const mesh = this.el.getObject3D("mesh");
      if (!mesh || !this.video) return;
      const tex = new THREE.VideoTexture(this.video);
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      if ("colorSpace" in tex) tex.colorSpace = THREE.SRGBColorSpace;
      // DoubleSide on purpose: panels can be dragged and rotated freely, and a
      // single-sided plane turned past 90 degrees culls its face — the operator
      // sees a black rectangle with no hint that they are looking at its back.
      mesh.material = new THREE.MeshBasicMaterial({
        map: tex, toneMapped: false, side: THREE.DoubleSide,
      });
      this.bound = true;
    },
    tick: function (t) {
      const ch = this.data.channel;
      const v = this.video;
      const live = !!(v && v.readyState >= 2 && v.videoWidth > 0);
      if (live !== this._live) {
        this._live = live;
        const ph = document.getElementById(`vrnosig-${ch}`);
        if (ph) ph.setAttribute("visible", !live);
        if (live && !this.bound) this.apply();
        const dot = document.getElementById(`vrdot-${ch}`);
        if (dot) dot.setAttribute("material", "color", live ? C.ok : C.warn);
      }
      /* Per-panel diagnostic, refreshed twice a second. A black panel is
         ambiguous — no stream, stream without frames and a panel facing away all
         look identical. This line says which one it is, inside the headset. */
      if (t - (this._lastDiag || 0) < 500) return;
      this._lastDiag = t;
      const diag = document.getElementById(`vrdiag-${ch}`);
      if (!diag) return;
      diag.setAttribute("visible", !live);
      if (live) return;
      const link = App.status.arms[ch] || "idle";
      setText(diag, !v ? "no video element"
        : v.srcObject ? `stream open · no frames (readyState ${v.readyState})`
        : `no stream · link ${link}`);
    },
    remove: function () {
      if (this.video) ["loadedmetadata", "playing", "canplay", "resize"].forEach((ev) =>
        this.video.removeEventListener(ev, this.apply));
    },
  });

  function buildPanel(name, i, n) {
    const lay = layoutFor(name, i, n);
    const hgt = lay.h, wid = hgt * (16 / 9);

    const g = document.createElement("a-entity");
    g.setAttribute("id", `vr-${name}`);
    g.classList.add("grabbable");
    g.setAttribute("position", lay.pos);
    g.setAttribute("rotation", lay.rot);
    g._panelH = hgt;

    // Bezel + inner frame: gives the panel an edge so it reads as a screen
    // instead of a floating rectangle of video.
    const bezel = plane(wid + 0.05, hgt + 0.13, C.surface, { pos: "0 -0.03 -0.012", id: `vrbezel-${name}` });
    const edge = plane(wid + 0.062, hgt + 0.142, C.line, { pos: "0 -0.03 -0.016", id: `vredge-${name}` });
    const screen = plane(wid, hgt, "#000", { id: `vrscreen-${name}` });
    screen.setAttribute("stream-screen", `src: #video-${name}; channel: ${name}`);

    /* Caption under the image, not over it: small, dim and out of the way — the
       operator needs the video, not a permanent title card. */
    const tag = label(App.label(name).toUpperCase(), {
      size: T.micro, color: C.muted, id: `vrtag-${name}`, align: "left",
      pos: `${-wid / 2 + 0.035} ${-hgt / 2 - 0.042} 0.01`,
    });
    const dot = plane(0.016, 0.016, C.warn, {
      pos: `${-wid / 2 + 0.012} ${-hgt / 2 - 0.042} 0.01`, id: `vrdot-${name}`,
    });
    const nosig = label("NO SIGNAL", {
      size: 0.05, color: C.muted, pos: "0 0 0.01", id: `vrnosig-${name}`,
    });
    // Only shown while a panel has no picture — otherwise it is just clutter.
    const diag = label("", {
      size: T.micro, color: C.warn, align: "center", id: `vrdiag-${name}`,
      pos: "0 -0.06 0.01", wrap: 46, visible: false,
    });

    g.appendChild(edge); g.appendChild(bezel); g.appendChild(screen);
    g.appendChild(dot); g.appendChild(tag); g.appendChild(nosig); g.appendChild(diag);
    return g;
  }

  /* Sizes one panel from the video's real aspect and its roll, so the image is
     never stretched and the rolled view still fills the same slot height. Only
     the video plane turns: bezel, caption and warnings stay upright. */
  function layoutPanel(name) {
    const g = document.getElementById(`vr-${name}`);
    if (!g) return;
    const v = document.getElementById(`video-${name}`);
    const aspect = (v && v.videoWidth && v.videoHeight) ? v.videoWidth / v.videoHeight : 16 / 9;
    const H = g._panelH || 0.72;
    const roll = state.roll[name] || 0;
    const upright = roll % 180 === 0;
    // Plane keeps the video aspect; the ROLLED footprint is what has to fit the slot.
    const ph = upright ? H : H / aspect;
    const pw = ph * aspect;
    const fw = upright ? pw : ph;          // footprint width  (after the roll)
    const fh = upright ? ph : pw;          // footprint height (after the roll)

    const set = (id, ww, hhh) => {
      const el = document.getElementById(id);
      if (el) { el.setAttribute("width", ww.toFixed(4)); el.setAttribute("height", hhh.toFixed(4)); }
    };
    const move = (id, x, y) => {
      const el = document.getElementById(id);
      if (el) el.setAttribute("position", `${x.toFixed(4)} ${y.toFixed(4)} 0.01`);
    };
    set(`vrscreen-${name}`, pw, ph);
    const scr = document.getElementById(`vrscreen-${name}`);
    if (scr) scr.setAttribute("rotation", `0 0 ${roll}`);
    set(`vrbezel-${name}`, fw + 0.05, fh + 0.13);
    set(`vredge-${name}`, fw + 0.062, fh + 0.142);
    move(`vrdot-${name}`, -fw / 2 + 0.012, -fh / 2 - 0.042);
    move(`vrtag-${name}`, -fw / 2 + 0.035, -fh / 2 - 0.042);
  }
  function applyAllAspects() { channels().forEach(layoutPanel); }
  App.bus.on("video-ready", ({ name }) => layoutPanel(name));

  /* Image roll, in 90-degree steps.
   *
   * This is a CALIBRATION control, not an in-flight one, and it is deliberately
   * unavailable while a run is going. Rolling the view breaks the visual-motor
   * mapping: "right" on the leader stops looking like "right" on screen. That is
   *   - a physical hazard, because the operator commands a direction they did not
   *     intend and nothing here detects collisions; and
   *   - a measurement hazard, because economy of motion, smoothness and bimanual
   *     coordination all degrade from the misalignment rather than from skill, so
   *     runs recorded at different orientations are not comparable.
   * Fixing a camera that is physically mounted sideways is the legitimate use, and
   * that belongs before the run — not with hands on the arms.
   */
  function rotateView(name) {
    if (App.sessionApi.isActive()) {
      SFX.nope();
      vrToast("Not while a run is active — finish first", C.warn, 2400);
      return;
    }
    state.roll[name] = ((state.roll[name] || 0) + 90) % 360;
    layoutPanel(name);
    paintRotateButtons();
  }

  function paintRotateButtons() {
    const anyRolled = channels().some((n) => (state.roll[n] || 0) !== 0);
    channels().forEach((n) => {
      const b = document.getElementById(`vrRot-${n}`);
      if (!b) return;
      const deg = state.roll[n] || 0;
      b._setLabel(`${App.shortLabel(n)} ${deg}`);
      b._setColor(deg ? "#5a4410" : C.surfaceHi, deg ? C.warn : C.line);
    });
    const head = document.getElementById("vrRotHead");
    if (head) {
      setText(head, anyRolled ? "ROTATE VIEW · MAPPING CHANGED" : "ROTATE VIEW (DEG)");
      head.setAttribute("text", "color", anyRolled ? C.warn : C.accent);
    }
  }

  /* ------------------------------------------------------------------ *
   * Layout persistence (per operator, relative to the console root)
   * ------------------------------------------------------------------ */
  // v2: the previous format stored WORLD transforms, which broke as soon as the
  // operator's height or facing changed. Local-to-root transforms travel fine.
  const layoutKey = () => "davinci_vr_layout_v2_" + (localStorage.getItem("davinci_last_operator") || "default");
  function saveLayout() {
    const data = {};
    channels().forEach((name) => {
      const p = document.getElementById(`vr-${name}`);
      if (!p) return;
      const o = p.object3D;
      // The roll belongs here too: it describes how the camera is mounted, so it
      // has to survive a restart just like the panel placement does.
      data[name] = { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.x,
                     r: state.roll[name] || 0 };
    });
    localStorage.setItem(layoutKey(), JSON.stringify(data));
    App.toast("Camera layout saved.", "ok");
  }
  function loadLayout() {
    let data;
    try { data = JSON.parse(localStorage.getItem(layoutKey())); } catch { return false; }
    if (!data) return false;
    const r = root();
    channels().forEach((name) => {
      const p = document.getElementById(`vr-${name}`);
      const d = data[name];
      if (!p || !d) return;
      if (r) r.object3D.attach(p.object3D);
      p.object3D.position.fromArray(d.p);
      p.object3D.quaternion.fromArray(d.q);
      p.object3D.scale.set(d.s, d.s, d.s);
      state.roll[name] = [0, 90, 180, 270].includes(d.r) ? d.r : 0;
    });
    return true;
  }
  function resetPanels() {
    const r = root();
    const names = channels();
    names.forEach((name, i) => {
      const p = document.getElementById(`vr-${name}`);
      if (!p) return;
      if (r) r.object3D.attach(p.object3D);
      const lay = layoutFor(name, i, names.length);
      p.setAttribute("position", lay.pos);
      p.setAttribute("rotation", lay.rot);
      p.object3D.scale.set(1, 1, 1);
    });
    App.toast("Panels rearranged.");
  }

  /* ------------------------------------------------------------------ *
   * Anchoring — the fix for "nothing is where I am looking"
   * ------------------------------------------------------------------ */
  function anchorConsole() {
    const scene = sceneEl(), r = root();
    if (!scene || !r || !scene.camera) return;
    const pos = new THREE.Vector3(), dir = new THREE.Vector3();
    scene.camera.getWorldPosition(pos);
    scene.camera.getWorldDirection(dir);         // camera looks down its -Z
    const yaw = Math.atan2(-dir.x, -dir.z);      // heading, ignoring pitch/roll
    r.object3D.position.copy(pos);
    r.object3D.rotation.set(0, yaw, 0);
  }
  function recenter() {
    anchorConsole();
    SFX.click();
    App.toast("View recentred.");
  }

  /* ------------------------------------------------------------------ *
   * Menu (idle)
   * ------------------------------------------------------------------ */
  const taskButtons = [], operatorButtons = [];

  // Mirrors the 2D "New assessment session" card step for step: operator, task,
  // board readiness. Starting a run from VR must be exactly as informed a decision
  // as starting it from the desktop console.
  function buildMenu() {
    const menu = document.createElement("a-entity");
    menu.setAttribute("id", "vrMenu");
    // y chosen so the card's TOP EDGE stays below the wrist panels: it grew to fit
    // the operator and rotation rows, and growing upward would cover them.
    menu.setAttribute("position", "0 -0.90 -1.5");
    menu.setAttribute("visible", String(!App.sessionApi.isActive()));

    /* Wide and low — the same "console surface" the HUD occupies. An overlay sits
       nearer the eye than the camera panels, so it covers far more of the view
       than its size suggests; this one is kept below them on purpose. */
    // Growing sideways is free: the menu sits BELOW the camera panels, so extra
    // width costs no view of them, while extra height would eat into them.
    menu.appendChild(plane(2.42, 1.62, C.line, { pos: "0 0 -0.012", opacity: 0.9 }));
    menu.appendChild(plane(2.40, 1.60, C.surface, { pos: "0 0 -0.008", opacity: 0.97 }));
    menu.appendChild(plane(2.40, 0.055, C.accent, { pos: "0 0.7725 -0.006" }));

    menu.appendChild(label("NEW ASSESSMENT SESSION", {
      size: T.title, color: C.text, align: "left", pos: "-1.15 0.675 0.01",
    }));
    menu.appendChild(plane(2.28, 0.004, C.line, { pos: "0 0.615 0.005", opacity: 0.7 }));

    // ── 01 · Operator. No keyboard in VR, so it is a pick list: whoever has run
    //    before, plus Guest. The desktop console remains the place to type a new name.
    menu.appendChild(label("OPERATOR", {
      size: T.micro, color: C.accent, align: "left", pos: "-1.15 0.545 0.01",
    }));
    operatorButtons.length = 0;
    knownOperators().forEach((name, i) => {
      const b = vrButton(name.length > 16 ? name.slice(0, 15) + "…" : name, {
        pos: `${-0.87 + i * 0.58} 0.445 0.01`, w: 0.52, h: 0.13, wrap: 20, size: T.body,
        onClick: () => selectOperator(name),
      });
      b.dataset.operator = name;
      operatorButtons.push(b);
      menu.appendChild(b);
    });
    menu.appendChild(plane(2.28, 0.004, C.line, { pos: "0 0.36 0.005", opacity: 0.7 }));

    // ── 02 · Task
    menu.appendChild(label("TASK", {
      size: T.micro, color: C.accent, align: "left", pos: "-1.15 0.295 0.01",
    }));
    taskButtons.length = 0;
    App.TASKS.forEach((t, i) => {
      const b = vrButton(t.available ? t.label : `${t.label} · soon`, {
        pos: `-0.62 ${0.18 - i * 0.17} 0.01`, w: 1.02, h: 0.15, wrap: 26,
        size: T.body, enabled: !!t.available,
        onClick: () => selectTask(t.id),
      });
      b.dataset.task = t.id;
      b._available = !!t.available;
      taskButtons.push(b);
      menu.appendChild(b);
    });

    // ── 03 · Board readiness (the desktop panel's three checks)
    menu.appendChild(label("BOARD READINESS", {
      size: T.micro, color: C.accent, align: "left", pos: "0.08 0.295 0.01",
    }));
    const checks = [
      ["vrChkBoard", "Board located (ArUco)"],
      ["vrChkRings", "Rings on start side"],
      ["vrChkReady", "Ready to start"],
    ];
    checks.forEach(([id, text], i) => {
      const ry = 0.18 - i * 0.075;               // 0.075 > line height 0.024 x 1.35
      menu.appendChild(label(text, { size: T.micro, color: C.muted, align: "left", pos: `0.10 ${ry} 0.01` }));
      menu.appendChild(label("—", { id, size: T.micro, color: C.muted, align: "right", pos: `1.15 ${ry} 0.01` }));
    });
    menu.appendChild(vrButton("Scan board", {
      id: "vrScanBtn", pos: "0.62 -0.06 0.01", w: 0.52, h: 0.13, wrap: 18, size: T.small,
      onClick: () => App.setVisionDebug(!App.visionDebug),
    }));

    // ── 04 · Image roll. Setup-only on purpose (see rotateView).
    menu.appendChild(label("ROTATE VIEW (DEG)", {
      id: "vrRotHead", size: T.micro, color: C.accent, align: "left", pos: "0.08 -0.06 0.01",
    }));
    channels().forEach((name, i) => {
      menu.appendChild(vrButton(`${App.shortLabel(name)} 0`, {
        id: `vrRot-${name}`, pos: `${0.26 + i * 0.36} -0.185 0.01`, w: 0.33, h: 0.12,
        wrap: 12, size: T.micro, onClick: () => rotateView(name),
      }));
    });

    // ── Full width · link state, then start
    menu.appendChild(label("—", {
      size: T.micro, color: C.muted, pos: "0 -0.32 0.01", id: "vrMenuLink", wrap: 78,
    }));
    menu.appendChild(vrButton("START SESSION", {
      id: "vrStartBtn", pos: "0 -0.46 0.01", w: 1.4, h: 0.18, size: T.lead,
      color: C.accentDim, edge: C.accent, onClick: startFromVR,
    }));

    const tools = [
      ["Recenter", recenter], ["Rearrange", resetPanels],
      ["Save layout", saveLayout], ["Environment", toggleEnvironment],
    ];
    tools.forEach(([text, fn], i) => {
      menu.appendChild(vrButton(text, {
        pos: `${-0.87 + i * 0.58} -0.66 0.01`, w: 0.52, h: 0.12, wrap: 16,
        size: T.micro, onClick: fn,
      }));
    });
    return menu;
  }

  /* Operators offered in VR: everyone who has run before (most recent first),
     the last one used, and Guest as a fallback. Capped at four so the row fits. */
  function knownOperators() {
    const seen = [];
    const add = (n) => { if (n && !seen.includes(n)) seen.push(n); };
    add(localStorage.getItem("davinci_last_operator"));
    App.store.all().forEach((s) => add(s.operator));
    add("Guest");
    return seen.slice(0, 4);
  }

  function selectOperator(name) {
    state.operator = name;
    operatorButtons.forEach((b) => {
      const on = b.dataset.operator === name;
      b._setColor(on ? C.accentDim : C.surfaceHi, on ? C.accent : C.line);
    });
  }

  /** One state, two buttons: the menu's before a run and the HUD's during it.
      Either one — or the desktop console — flips the same flag. */
  function paintDebugButtons() {
    const on = !!App.visionDebug;
    const scan = document.getElementById("vrScanBtn");
    if (scan) {
      scan._setLabel(on ? "Stop scan" : "Scan board");
      scan._setColor(on ? C.accentDim : C.surfaceHi, on ? C.accent : C.line);
    }
    const dbg = document.getElementById("vrDebugBtn");
    if (dbg) {
      dbg._setLabel(on ? "Debug view · ON" : "Debug view · OFF");
      dbg._setColor(on ? C.accentDim : C.surfaceHi, on ? C.accent : C.line);
    }
  }

  /** Board readiness, painted from the slave's ~1 Hz vision_status. */
  let lastVisionStatus = null;
  function paintReadiness() {
    if (!sceneActive()) return;
    const s = lastVisionStatus;
    const put = (id, value, state) => {
      const el = document.getElementById(id);
      if (!el) return;
      setText(el, value);
      el.setAttribute("text", "color", state === "ok" ? C.ok : state === "bad" ? C.danger : C.muted);
    };
    if (!s) {
      put("vrChkBoard", "idle", "");
      put("vrChkRings", "idle", "");
      put("vrChkReady", "press Scan board", "");
      return;
    }
    const side = s.ringsRight >= s.ringsLeft ? "right" : "left";
    const seen = Math.max(s.ringsLeft, s.ringsRight);
    put("vrChkBoard", s.calibrated ? "OK" : "NOT FOUND", s.calibrated ? "ok" : "bad");
    put("vrChkRings", `${seen}/${s.nRings} ${side}`, seen >= s.nRings ? "ok" : "bad");
    put("vrChkReady", s.ready ? "YES" : "NO", s.ready ? "ok" : "bad");
  }

  function selectTask(id) {
    const t = App.taskById(id);
    if (!t || !t.available) return;
    state.selectedTask = id;
    taskButtons.forEach((b) => {
      if (!b._available) return;
      const on = b.dataset.task === id;
      b._setColor(on ? C.accentDim : C.surfaceHi, on ? C.accent : C.line);
    });
  }

  function toggleEnvironment() {
    state.envVisible = !state.envVisible;
    ["vrEnvFloor", "vrEnvSky", "vrEnvHorizon"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.setAttribute("visible", state.envVisible);
    });
    App.toast(state.envVisible ? "Environment visible." : "Environment hidden.");
  }

  /** Reflects link + camera readiness in the menu, so START is an informed decision. */
  function refreshMenuStatus() {
    const el = document.getElementById("vrMenuLink");
    if (!el) return;
    const live = channels().filter((n) => {
      const v = document.getElementById(`video-${n}`);
      return v && v.readyState >= 2 && v.videoWidth > 0;
    });
    const linked = App.status.connection === "connected";
    const txt = linked
      ? `Link OK · ${live.length}/${channels().length} cameras live`
      : "NOT CONNECTED — press Connect on the desktop console first";
    setText(el, txt);
    el.setAttribute("text", "color", linked && live.length === channels().length ? C.ok
      : linked ? C.warn : C.danger);
  }

  /* ------------------------------------------------------------------ *
   * HUD (session running)
   * ------------------------------------------------------------------ */
  // The 2D run view, one for one: clock, ring pips, the five live counters and the
  // event feed. The operator in the headset sees exactly what the evaluator sees.
  const LIVE_COUNTERS = [
    { key: "transfers", label: "RINGS", color: C.text },
    { key: "validTransfers", label: "VALID", color: C.ok },
    { key: "handoffs", label: "HANDOFFS", color: C.text },
    { key: "drops", label: "DROPS", color: C.warn },
    { key: "errors", label: "ERRORS", color: C.danger },
  ];

  function buildHud() {
    const hud = document.createElement("a-entity");
    hud.setAttribute("id", "vrHud");
    hud.setAttribute("position", "0 -0.82 -1.5");
    hud.setAttribute("visible", String(App.sessionApi.isActive()));

    hud.appendChild(plane(2.12, 1.18, C.line, { pos: "0 0 -0.012", opacity: 0.85 }));
    hud.appendChild(plane(2.10, 1.16, C.surface, { pos: "0 0 -0.008", opacity: 0.95 }));
    hud.appendChild(plane(0.05, 1.16, C.accent, { pos: "-1.025 0 -0.006" }));

    hud.appendChild(plane(0.05, 0.05, C.danger, { pos: "-0.985 0.47 0.01" }));
    hud.appendChild(label("—", {
      id: "vrHudTask", size: T.lead, color: C.accent, align: "left", pos: "-0.93 0.47 0.01",
    }));
    hud.appendChild(label("—", {
      id: "vrHudOperator", size: T.small, color: C.muted, align: "right", pos: "0.70 0.47 0.01",
    }));
    hud.appendChild(label("0:00", {
      id: "vrHudTimer", size: T.title, color: C.text, align: "right", pos: "1.00 0.47 0.01",
    }));
    hud.appendChild(plane(1.98, 0.004, C.line, { pos: "0 0.40 0.005", opacity: 0.7 }));

    const pips = document.createElement("a-entity");
    pips.setAttribute("id", "vrPips");
    pips.setAttribute("position", "-0.96 0.325 0.01");
    const rings = (App.taskById(state.selectedTask) || {}).rings || 6;
    for (let i = 0; i < rings; i++) {
      pips.appendChild(plane(0.05, 0.05, C.line, { pos: `${i * 0.07} 0 0`, id: `vrPip-${i}` }));
    }
    hud.appendChild(pips);

    LIVE_COUNTERS.forEach((c, i) => {
      const x = -0.80 + i * 0.40;
      hud.appendChild(label("0", {
        id: `vrLive-${c.key}`, size: T.big, color: c.color, pos: `${x} 0.16 0.01`,
      }));
      hud.appendChild(label(c.label, { size: T.micro, color: C.muted, pos: `${x} 0.065 0.01` }));
    });

    hud.appendChild(label("LIVE EVENTS", {
      size: T.micro, color: C.accent, align: "left", pos: "-1.00 -0.045 0.01",
    }));
    for (let i = 0; i < 3; i++) {
      hud.appendChild(label("", {
        id: `vrEvent-${i}`, size: T.small, color: C.muted, align: "left", wrap: 46,
        pos: `-1.00 ${-0.145 - i * 0.075} 0.01`,   // 0.075 > line height 0.029 x 1.35
      }));
    }

    /* Detection overlay, reachable mid-run. Toggling it during a session only
       flips the overlay on the slave — the baseline is left alone (it is only
       reset when there is no session) and recordings keep the clean frames — so
       it is safe to check what the detector sees without ruining the run. */
    hud.appendChild(vrButton("Debug view · OFF", {
      id: "vrDebugBtn", pos: "0.16 -0.36 0.01", w: 0.60, h: 0.125, wrap: 22, size: T.micro,
      onClick: () => App.setVisionDebug(!App.visionDebug),
    }));

    hud.appendChild(vrButton("FINISH", {
      id: "vrFinishBtn", pos: "0.76 -0.17 0.01", w: 0.50, h: 0.16, wrap: 12, size: T.lead,
      color: "#5c1f22", edge: C.danger, onClick: finishFromVR,
    }));
    hud.appendChild(vrButton("Abort", {
      pos: "0.76 -0.37 0.01", w: 0.50, h: 0.125, wrap: 14, size: T.small, onClick: abortFromVR,
    }));
    return hud;
  }

  function paintPips(d) {
    const done = d.transfers || 0, valid = d.validTransfers || 0;
    const host = document.getElementById("vrPips");
    if (!host) return;
    [...host.children].forEach((pip, i) => {
      const col = i < valid ? C.ok : i < done ? C.warn : C.line;
      pip.setAttribute("material", "color", col);
    });
  }

  function paintCounters(d) {
    LIVE_COUNTERS.forEach((c) => {
      const el = document.getElementById(`vrLive-${c.key}`);
      if (el && d[c.key] !== undefined && d[c.key] !== null) setText(el, String(d[c.key]));
    });
  }

  /* Event feed derived from the counters, matching the 2D list line for line
     (the raw event log only arrives with the final metrics). */
  const events = [];
  function pushEvent(msg, color) {
    events.unshift({ msg, color, t: Date.now() });
    while (events.length > 3) events.pop();
    events.forEach((e, i) => {
      const el = document.getElementById(`vrEvent-${i}`);
      if (!el) return;
      setText(el, e.msg);
      el.setAttribute("text", "color", e.color || C.muted);
    });
  }
  function clearEvents() {
    events.length = 0;
    for (let i = 0; i < 3; i++) setText(document.getElementById(`vrEvent-${i}`), i === 0 ? "waiting for the first ring…" : "");
  }

  /* ------------------------------------------------------------------ *
   * Completion card + results
   * ------------------------------------------------------------------ */
  function buildResults() {
    const r = document.createElement("a-entity");
    r.setAttribute("id", "vrResults");
    r.setAttribute("position", "0 -0.80 -1.55");
    r.setAttribute("visible", "false");

    r.appendChild(plane(1.82, 1.62, C.line, { pos: "0 0 -0.012", opacity: 0.92 }));
    r.appendChild(plane(1.80, 1.60, C.surface, { pos: "0 0 -0.008", opacity: 0.98 }));
    r.appendChild(plane(1.80, 0.06, C.ok, { pos: "0 0.77 -0.006", id: "vrResAccent" }));

    r.appendChild(label("TASK COMPLETE", { id: "vrResTitle", size: T.title, color: C.text, pos: "0 0.67 0.01" }));
    r.appendChild(label("—", { id: "vrResSub", size: T.small, color: C.muted, pos: "0 0.575 0.01", wrap: 60 }));
    r.appendChild(plane(1.68, 0.004, C.line, { pos: "0 0.51 0.005", opacity: 0.7 }));

    // Score block
    r.appendChild(label("—", { id: "vrResScore", size: T.hero, color: C.accent, pos: "-0.45 0.365 0.01" }));
    r.appendChild(label("SCORE / 100", { size: T.micro, color: C.muted, pos: "-0.45 0.245 0.01" }));
    r.appendChild(label("—", { id: "vrResLevel", size: T.lead, color: C.text, pos: "0.42 0.365 0.01" }));
    r.appendChild(label("LEVEL", { size: T.micro, color: C.muted, pos: "0.42 0.245 0.01" }));
    r.appendChild(plane(0.004, 0.20, C.line, { pos: "0 0.325 0.005", opacity: 0.7 }));

    // Metric meters
    const rows = [
      { key: "economyOfMotion", label: "Economy of motion" },
      { key: "smoothness", label: "Smoothness" },
      { key: "bimanualSync", label: "Bimanual coordination" },
    ];
    rows.forEach((row, i) => {
      const y = 0.11 - i * 0.165;
      r.appendChild(label(row.label, { size: T.small, color: C.muted, pos: `-0.80 ${y} 0.01`, align: "left" }));
      r.appendChild(label("—", {
        id: `vrRes-${row.key}`, size: T.small, color: C.text, pos: `0.80 ${y} 0.01`, align: "right",
      }));
      const m = document.createElement("a-entity");
      m.setAttribute("id", `vrMeter-${row.key}`);
      m.setAttribute("position", `0 ${y - 0.058} 0.01`);
      r.appendChild(m);
    });

    r.appendChild(label("—", { id: "vrResErrors", size: T.micro, color: C.muted, pos: "0 -0.395 0.01", wrap: 62 }));

    r.appendChild(vrButton("New session", {
      pos: "-0.42 -0.58 0.01", w: 0.68, h: 0.17, size: T.body,
      color: C.accentDim, edge: C.accent,
      onClick: () => { hideResults(); showMenu(true); },
    }));
    r.appendChild(vrButton("Close", {
      pos: "0.42 -0.58 0.01", w: 0.68, h: 0.17, size: T.body,
      onClick: () => { hideResults(); showMenu(true); },
    }));
    return r;
  }

  function hideResults() {
    const r = document.getElementById("vrResults");
    if (r) r.setAttribute("visible", false);
  }

  /** Immediate confirmation the run ended — the metrics arrive a moment later. */
  function showCompletion(sess) {
    if (!sceneActive() || !sess) return;
    const done = sess.status === "completed";
    setText(document.getElementById("vrResTitle"), done ? "TASK COMPLETE" : "SESSION ABORTED");
    const accent = document.getElementById("vrResAccent");
    if (accent) accent.setAttribute("material", "color", done ? C.ok : C.warn);
    setText(document.getElementById("vrResSub"),
      `${sess.taskLabel} · ${App.fmtDur(sess.durationMs)} · scoring…`);
    ["vrResScore", "vrResLevel", "vrResErrors"].forEach((id) => setText(document.getElementById(id), "—"));
    ["economyOfMotion", "smoothness", "bimanualSync"].forEach((k) => {
      setText(document.getElementById(`vrRes-${k}`), "—");
      const host = document.getElementById(`vrMeter-${k}`);
      if (host) host.innerHTML = "";
    });
    const r = document.getElementById("vrResults");
    if (r) r.setAttribute("visible", true);
    showMenu(false); showHud(false);
    if (done) SFX.done(); else SFX.end();
    vrToast(done ? "Task complete" : "Session aborted", done ? C.ok : C.warn, 2600);
  }

  function fillResults(d) {
    if (!sceneActive() || !d) return;
    const m = d.metrics || {}, sc = d.score || {};
    const lvl = App.scoreLevel(sc.total);
    setText(document.getElementById("vrResScore"), sc.total == null ? "—" : String(sc.total));
    setText(document.getElementById("vrResLevel"), lvl.label);
    const handoffs = m.handoffs;
    const sub = [
      `${m.validTransfers ?? d.validTransfers ?? 0}/${d.transfers ?? m.transfers ?? 0} valid transfers`,
      m.completionTimeSec != null ? `${m.completionTimeSec}s` : null,
      handoffs != null ? `${handoffs} handoff${handoffs === 1 ? "" : "s"}` : null,
    ].filter(Boolean).join("  ·  ");
    setText(document.getElementById("vrResSub"), sub);

    [
      { key: "economyOfMotion", max: 100 },
      { key: "smoothness", max: 100 },
      { key: "bimanualSync", max: 100 },
    ].forEach(({ key, max }) => {
      const v = m[key];
      setText(document.getElementById(`vrRes-${key}`), v == null ? "—" : `${v}`);
      const host = document.getElementById(`vrMeter-${key}`);
      if (!host) return;
      host.innerHTML = "";
      const frac = v == null ? 0 : v / max;
      const col = frac >= 0.8 ? C.ok : frac >= 0.6 ? C.warn : C.danger;
      host.appendChild(meter(frac, { w: 1.6, color: col }));
    });

    const n = (v, one, many) => `${v} ${v === 1 ? one : many}`;
    const errs = [
      m.drops != null ? n(m.drops, "drop", "drops") : null,
      m.regrasps != null ? n(m.regrasps, "re-grasp", "re-grasps") : null,
      m.noHandoff != null ? `${m.noHandoff} without handoff` : null,
    ].filter(Boolean).join("  ·  ");
    setText(document.getElementById("vrResErrors"), errs || "No errors recorded");
  }

  /* ------------------------------------------------------------------ *
   * Camera-anchored toolbar (E-STOP always within reach)
   * ------------------------------------------------------------------ */
  function buildCamToolbar() {
    const bar = document.createElement("a-entity");
    bar.setAttribute("id", "vrToolbar");
    bar.setAttribute("position", "0 -0.34 -0.78");

    const estop = vrButton("STOP", {
      id: "vrEstop", pos: "0 0 0", w: 0.30, h: 0.125, wrap: 10, size: T.body,
      color: "#5c1f22", edge: C.danger, onClick: () => App.safety.toggleEstop(),
    });
    bar.appendChild(estop);
    bar.appendChild(vrButton("Recenter", {
      pos: "0.40 0 0", w: 0.38, h: 0.11, wrap: 14, size: T.micro, onClick: recenter,
    }));
    bar.appendChild(vrButton("Menu", {
      pos: "-0.40 0 0", w: 0.38, h: 0.11, wrap: 12, size: T.micro, onClick: () => {
        hideResults();
        if (!App.sessionApi.isActive()) { showMenu(true); anchorConsole(); }
      },
    }));

    bar.appendChild(label("RTT --", { id: "vrRtt", size: T.micro, color: C.ok, pos: "0 0.115 0" }));
    return bar;
  }

  /* ------------------------------------------------------------------ *
   * Interaction — controllers, hands, desktop mouse
   * ------------------------------------------------------------------ */
  /** Resolve the interactive ancestor of whatever the ray actually hit. */
  function pick(el) {
    while (el) {
      if (el.classList && (el.classList.contains("clickable") || el.classList.contains("grabbable"))) return el;
      el = el.parentElement;
    }
    return null;
  }

  AFRAME.registerComponent("interactor", {
    init: function () {
      this.grabbed = null;
      this.el.addEventListener("triggerdown", () => this.onDown());
      this.el.addEventListener("triggerup", () => this.onUp());
      this.el.addEventListener("thumbstickmoved", (e) => this.onStick(e));
      this.el.addEventListener("xbuttondown", resetPanels);
      this.el.addEventListener("abuttondown", resetPanels);
      this.el.addEventListener("ybuttondown", recenter);
      this.el.addEventListener("bbuttondown", recenter);
    },
    onDown: function () {
      const ray = this.el.components.raycaster;
      const hit = ray && ray.intersectedEls.length ? pick(ray.intersectedEls[0]) : null;
      if (!hit) return;
      if (hit.classList.contains("clickable")) { hit.emit("click"); return; }
      this.el.object3D.attach(hit.object3D);
      this.grabbed = hit;
      SFX.grab();
    },
    onUp: function () {
      if (!this.grabbed) return;
      const r = root() || this.el.sceneEl;
      r.object3D.attach(this.grabbed.object3D);
      this.grabbed = null;
    },
    onStick: function (e) {
      if (!this.grabbed) return;
      const o = this.grabbed.object3D;
      o.position.z += e.detail.y * 0.04;
      const s = Math.min(3, Math.max(0.4, o.scale.x + e.detail.x * 0.02));
      o.scale.set(s, s, s);
    },
  });

  // HANDS (Quest hand tracking, no controllers):
  //  - point with the index finger: a ray leaves the hand along your gaze
  //  - PINCH on a button -> click ; PINCH on a panel -> grab and move it
  //  - PINCH with BOTH hands on the same panel -> spread/close to scale
  const grabState = { left: null, right: null };

  AFRAME.registerComponent("hand-ray", {
    schema: { hand: { default: "right" } },
    init: function () {
      this.tip = new THREE.Vector3();
      this.head = new THREE.Vector3();
      this.dir = new THREE.Vector3();
      this.ray = new THREE.Raycaster();
      this.ray.far = 14;
      this.hovered = null;
      this.pinching = false;

      const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      this.line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0x4ec9c0, transparent: true, opacity: 0.7 }));
      this.line.visible = false;
      this.cursor = new THREE.Mesh(
        new THREE.SphereGeometry(0.012, 12, 12),
        new THREE.MeshBasicMaterial({ color: 0x9ff0e8 })
      );
      this.cursor.visible = false;
      this.el.sceneEl.object3D.add(this.line, this.cursor);

      this.el.addEventListener("pinchstarted", (e) => this.onPinchStart(e));
      this.el.addEventListener("pinchmoved", (e) => this.onPinchMove(e));
      this.el.addEventListener("pinchended", () => this.onPinchEnd());
    },

    _updateTip: function (evPos) {
      if (evPos) { this.tip.copy(evPos); return true; }
      const htc = this.el.components["hand-tracking-controls"];
      const t = htc && htc.indexTipPosition;
      if (!t || (t.x === 0 && t.y === 0 && t.z === 0)) return false;
      this.tip.copy(t);
      return true;
    },

    _castFromHead: function () {
      const cam = this.el.sceneEl.camera;
      if (!cam) return null;
      cam.getWorldPosition(this.head);
      this.dir.copy(this.tip).sub(this.head).normalize();
      this.ray.set(this.head, this.dir);
      const roots = Array.from(document.querySelectorAll(".clickable, .grabbable"));
      const hits = this.ray.intersectObjects(roots.map((el) => el.object3D), true);
      for (const hit of hits) {
        let obj = hit.object, el = null;
        while (obj && !el) { if (obj.el) el = pick(obj.el); obj = obj.parent; }
        if (el) return { el, point: hit.point, distance: hit.distance };
      }
      return null;
    },

    tick: function () {
      if (this.pinching) return;
      if (!this._updateTip(null)) { this.line.visible = this.cursor.visible = false; return; }
      const hit = this._castFromHead();
      const end = hit ? hit.point : this.dir.clone().multiplyScalar(5).add(this.head);
      const pos = this.line.geometry.attributes.position;
      pos.setXYZ(0, this.tip.x, this.tip.y, this.tip.z);
      pos.setXYZ(1, end.x, end.y, end.z);
      pos.needsUpdate = true;
      this.line.visible = true;
      this.cursor.visible = !!hit;
      if (hit) this.cursor.position.copy(hit.point);
      const newHover = hit ? hit.el : null;
      if (newHover !== this.hovered) {
        if (this.hovered) this.hovered.emit("mouseleave");
        if (newHover) newHover.emit("mouseenter");
        this.hovered = newHover;
      }
    },

    onPinchStart: function (e) {
      this.pinching = true;
      this.line.visible = this.cursor.visible = false;
      if (!this._updateTip(e.detail && e.detail.position)) return;
      const hit = this._castFromHead() || (this.hovered ? { el: this.hovered } : null);
      if (!hit) return;
      if (hit.el.classList.contains("clickable")) { hit.el.emit("click"); return; }
      SFX.grab();
      const cam = this.el.sceneEl.camera;
      cam.getWorldPosition(this.head);
      const panelPos = hit.el.object3D.getWorldPosition(new THREE.Vector3());
      grabState[this.data.hand] = {
        el: hit.el,
        dist0: this.head.distanceTo(panelPos),
        arm0: Math.max(this.head.distanceTo(this.tip), 0.05),
        scale0: hit.el.object3D.scale.x,
        handsDist0: null,
      };
      const other = grabState[this.data.hand === "left" ? "right" : "left"];
      if (other && other.el === hit.el) {
        const mine = grabState[this.data.hand];
        other.handsDist0 = mine.handsDist0 = null;
        other.scale0 = mine.scale0 = hit.el.object3D.scale.x;
      }
    },

    onPinchMove: function (e) {
      const g = grabState[this.data.hand];
      if (!g || !this._updateTip(e.detail && e.detail.position)) return;
      const other = grabState[this.data.hand === "left" ? "right" : "left"];

      if (other && other.el === g.el) {           // both hands: scale
        const otherTip = other.lastTip;
        if (otherTip) {
          const d = this.tip.distanceTo(otherTip);
          if (g.handsDist0 == null) { g.handsDist0 = other.handsDist0 = d; }
          const s = Math.min(3, Math.max(0.4, g.scale0 * (d / g.handsDist0)));
          g.el.object3D.scale.set(s, s, s);
        }
        g.lastTip = (g.lastTip || new THREE.Vector3()).copy(this.tip);
        return;
      }
      g.lastTip = (g.lastTip || new THREE.Vector3()).copy(this.tip);

      const cam = this.el.sceneEl.camera;                 // one hand: move
      cam.getWorldPosition(this.head);
      this.dir.copy(this.tip).sub(this.head).normalize();
      const arm = Math.max(this.head.distanceTo(this.tip), 0.05);
      const dist = Math.min(8, Math.max(0.6, g.dist0 * (arm / g.arm0)));
      g.el.object3D.position.copy(this.head).addScaledVector(this.dir, dist);
      g.el.object3D.lookAt(this.head);
    },

    onPinchEnd: function () {
      this.pinching = false;
      const g = grabState[this.data.hand];
      grabState[this.data.hand] = null;
      const other = grabState[this.data.hand === "left" ? "right" : "left"];
      if (other && g && other.el === g.el) other.handsDist0 = null;
    },

    remove: function () {
      this.el.sceneEl.object3D.remove(this.line, this.cursor);
    },
  });

  // Desktop: drag panels with the mouse (menu clicks go through the cursor).
  AFRAME.registerComponent("desktop-arrange", {
    init: function () {
      const scene = this.el;
      this.dragging = null;
      this.ray = new THREE.Raycaster();
      this.ndc = new THREE.Vector2();
      this.plane = new THREE.Plane();
      this.hit = new THREE.Vector3();
      this.tmp = new THREE.Vector3();
      this.camDir = new THREE.Vector3();

      const toNdc = (e) => {
        const r = scene.canvas.getBoundingClientRect();
        this.ndc.x = ((e.clientX - r.left) / r.width) * 2 - 1;
        this.ndc.y = -((e.clientY - r.top) / r.height) * 2 + 1;
      };
      const onDown = (e) => {
        if (e.button !== 0) return;
        const cam = scene.camera; if (!cam) return;
        toNdc(e);
        this.ray.setFromCamera(this.ndc, cam);
        const targets = Array.from(document.querySelectorAll(".grabbable")).map((el) => el.object3D);
        const hits = this.ray.intersectObjects(targets, true);
        if (!hits.length) return;
        let obj = hits[0].object, el = null;
        while (obj && !el) { if (obj.el) el = pick(obj.el); obj = obj.parent; }
        if (!el || !el.classList.contains("grabbable")) return;
        this.dragging = el.object3D;
        cam.getWorldDirection(this.camDir);
        this.plane.setFromNormalAndCoplanarPoint(this.camDir, this.dragging.getWorldPosition(this.tmp));
        if (cam.el) cam.el.setAttribute("look-controls", "enabled", false);
        e.preventDefault();
      };
      const onMove = (e) => {
        if (!this.dragging) return;
        toNdc(e);
        this.ray.setFromCamera(this.ndc, scene.camera);
        if (this.ray.ray.intersectPlane(this.plane, this.hit)) {
          this.dragging.parent.worldToLocal(this.hit);
          this.dragging.position.copy(this.hit);
        }
      };
      const onUp = () => {
        if (!this.dragging) return;
        this.dragging = null;
        const cam = scene.camera;
        if (cam && cam.el) cam.el.setAttribute("look-controls", "enabled", true);
      };
      scene.addEventListener("loaded", () => {
        scene.canvas.addEventListener("mousedown", onDown);
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    },
  });

  /* ------------------------------------------------------------------ *
   * Environment textures
   * ------------------------------------------------------------------ */
  function gridTexture() {
    const c = document.createElement("canvas"); c.width = c.height = 256;
    const g = c.getContext("2d");
    g.fillStyle = "#0a0d0f"; g.fillRect(0, 0, 256, 256);
    g.strokeStyle = "rgba(78,201,192,0.16)"; g.lineWidth = 2;
    g.strokeRect(1, 1, 254, 254);
    g.strokeStyle = "rgba(78,201,192,0.07)"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(128, 0); g.lineTo(128, 256); g.moveTo(0, 128); g.lineTo(256, 128); g.stroke();
    return c.toDataURL();
  }
  function skyTexture() {
    const c = document.createElement("canvas"); c.width = 16; c.height = 256;
    const g = c.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, "#070a0b");
    grad.addColorStop(0.55, "#0c1113");
    grad.addColorStop(1, "#121a1c");
    g.fillStyle = grad; g.fillRect(0, 0, 16, 256);
    return c.toDataURL();
  }

  /* ------------------------------------------------------------------ *
   * Scene
   * ------------------------------------------------------------------ */
  function buildScene() {
    const names = channels();
    const scene = document.createElement("a-scene");
    scene.setAttribute("embedded", "");
    scene.setAttribute("vr-mode-ui", "enabled: true");
    scene.setAttribute("background", `color: ${C.bg}`);
    scene.setAttribute("renderer", "antialias: true; colorManagement: true");
    scene.setAttribute("webxr", "optionalFeatures: local-floor, hand-tracking");
    scene.setAttribute("desktop-arrange", "");

    const assets = document.createElement("a-assets");
    const gridImg = document.createElement("img");
    gridImg.id = "vrGrid"; gridImg.src = gridTexture();
    const skyImg = document.createElement("img");
    skyImg.id = "vrSky"; skyImg.src = skyTexture();
    assets.appendChild(gridImg); assets.appendChild(skyImg);
    scene.appendChild(assets);

    const sky = document.createElement("a-sky");
    sky.id = "vrEnvSky";
    sky.setAttribute("src", "#vrSky");
    scene.appendChild(sky);

    const floor = document.createElement("a-entity");
    floor.id = "vrEnvFloor";
    floor.setAttribute("geometry", "primitive: plane; width: 60; height: 60");
    floor.setAttribute("rotation", "-90 0 0");
    floor.setAttribute("material", "shader: flat; src: #vrGrid; repeat: 30 30");
    scene.appendChild(floor);

    // A soft ring on the horizon: gives depth cues without adding clutter.
    const horizon = document.createElement("a-entity");
    horizon.id = "vrEnvHorizon";
    horizon.setAttribute("geometry", "primitive: torus; radius: 14; radiusTubular: 0.02; segmentsTubular: 64");
    horizon.setAttribute("rotation", "-90 0 0");
    horizon.setAttribute("position", "0 0.02 0");
    horizon.setAttribute("material", `shader: flat; color: ${C.accentDim}; opacity: 0.5; transparent: true`);
    scene.appendChild(horizon);

    // ── Console root: everything the operator interacts with hangs off this,
    //    so a single transform puts the whole workspace in front of them.
    const consoleRoot = document.createElement("a-entity");
    consoleRoot.setAttribute("id", "vrConsole");
    consoleRoot.setAttribute("position", "0 1.6 0");   // desktop default; VR re-anchors
    names.forEach((name, i) => consoleRoot.appendChild(buildPanel(name, i, names.length)));
    consoleRoot.appendChild(buildMenu());
    consoleRoot.appendChild(buildHud());
    consoleRoot.appendChild(buildResults());
    scene.appendChild(consoleRoot);

    scene.addEventListener("loaded", () => {
      loadLayout();
      applyAllAspects();
      refreshMenuStatus();
      paintReadiness();
      paintDebugButtons();
      paintRotateButtons();
      resumeVideos();
      selectTask(state.selectedTask);
      selectOperator(state.operator);
    }, { once: true });

    // THE anchoring fix: on entering immersive mode the head pose is finally
    // known, so snap the console to it. Without this everything sits at the
    // height the desktop preview assumed and falls out of view in the headset.
    scene.addEventListener("enter-vr", () => {
      resumeVideos();
      setTimeout(anchorConsole, 120);
    });
    scene.addEventListener("exit-vr", () => {
      const r = root();
      if (r) { r.object3D.position.set(0, 1.6, 0); r.object3D.rotation.set(0, 0, 0); }
    });

    // Rig: camera + toolbar + hands + mouse cursor
    const rig = document.createElement("a-entity");
    rig.setAttribute("id", "vr-rig");
    const cam = document.createElement("a-camera");
    cam.setAttribute("position", "0 1.6 0");
    cam.setAttribute("wasd-controls", "acceleration: 25");
    cam.appendChild(buildCamToolbar());
    const mouseCursor = document.createElement("a-entity");
    mouseCursor.setAttribute("cursor", "rayOrigin: mouse");
    mouseCursor.setAttribute("raycaster", "objects: .clickable");
    cam.appendChild(mouseCursor);
    rig.appendChild(cam);

    ["left", "right"].forEach((hand) => {
      const bare = document.createElement("a-entity");
      bare.setAttribute("hand-tracking-controls", `hand: ${hand}; modelStyle: mesh; modelColor: #7c8aa0`);
      bare.setAttribute("hand-ray", `hand: ${hand}`);
      rig.appendChild(bare);

      const hnd = document.createElement("a-entity");
      hnd.setAttribute("laser-controls", `hand: ${hand}`);
      hnd.setAttribute("raycaster", "objects: .grabbable, .clickable; far: 14");
      hnd.setAttribute("line", `color: ${C.accent}; opacity: 0.8`);
      hnd.setAttribute("interactor", "");
      rig.appendChild(hnd);
    });
    scene.appendChild(rig);
    return scene;
  }

  /* ------------------------------------------------------------------ *
   * Session control from VR
   * ------------------------------------------------------------------ */
  function startFromVR() {
    const task = App.taskById(state.selectedTask);
    if (!task || !task.available) { SFX.nope(); vrToast("That task cannot be scored yet", C.warn); return; }
    if (App.sessionApi.isActive()) { SFX.nope(); return; }
    const operator = state.operator || "Guest";
    // Same key the desktop console uses, so whoever was picked here is the name
    // it offers next time — on either front-end.
    localStorage.setItem("davinci_last_operator", operator);
    App.sessionApi.start(operator, state.selectedTask);
    SFX.start();
    vrToast(`${operator} · ${task.label}`, C.ok);
  }

  // Finishing takes TWO confirmations: a stray pinch must not end a run.
  function finishFromVR() {
    const btn = document.getElementById("vrFinishBtn");
    if (!state.finishArmed) {
      state.finishArmed = true;
      if (btn) { btn._setLabel("CONFIRM?"); btn._setColor("#5a4410", C.warn); }
      clearTimeout(state.finishTimer);
      state.finishTimer = setTimeout(() => {
        state.finishArmed = false;
        if (btn) { btn._setLabel("FINISH"); btn._setColor("#5c1f22", C.danger); }
      }, 3000);
      return;
    }
    state.finishArmed = false;
    clearTimeout(state.finishTimer);
    if (btn) { btn._setLabel("FINISH"); btn._setColor("#5c1f22", C.danger); }
    App.sessionApi.finish("completed");
  }
  function abortFromVR() { App.sessionApi.finish("aborted"); }

  function showMenu(v) {
    const m = document.getElementById("vrMenu");
    if (m) m.setAttribute("visible", v);
    if (v) refreshMenuStatus();
  }
  function showHud(v) {
    const hud = document.getElementById("vrHud");
    if (hud) hud.setAttribute("visible", v);
    if (v) {
      const s = App.sessionApi.get();
      if (s) {
        setText(document.getElementById("vrHudTask"), s.taskLabel.toUpperCase());
        setText(document.getElementById("vrHudOperator"), s.operator);
      }
    }
  }

  /* Some browsers suspend a <video> that is not being composited, and entering
     immersive mode takes the 2D page off screen. Nudging each element back into
     play costs nothing and rules out a whole class of "black panel". */
  function resumeVideos() {
    channels().forEach((n) => {
      const v = document.getElementById(`video-${n}`);
      if (v && v.paused) v.play().catch(() => {});
    });
  }

  /* ------------------------------------------------------------------ *
   * Live wiring
   * ------------------------------------------------------------------ */
  App.bus.on("session-state", (st) => {
    if (!sceneActive()) return;
    if (st === "active") {
      state.lastCounts = { transfers: 0, errors: 0, handoffs: 0, drops: 0 };
      hideResults(); showMenu(false); showHud(true);
      paintPips({});
      paintCounters({ transfers: 0, validTransfers: 0, handoffs: 0, drops: 0, errors: 0 });
      clearEvents();
    } else {
      showHud(false);
    }
  });

  App.bus.on("session-tick", (ms) => {
    if (!sceneActive()) return;
    setText(document.getElementById("vrHudTimer"), App.fmtDur(ms));
  });

  App.bus.on("metrics-live", (d) => {
    if (!sceneActive() || !d) return;
    paintCounters(d);
    paintPips(d);
    const prev = state.lastCounts;
    /* The only floating alert during a run is the ring transfer. Errors stay in
       the event feed and the counters: a red pop-up mid-manoeuvre startles the
       operator into another error, and it is not actionable while their hands
       are busy — they will see it in the results. */
    if ((d.transfers ?? 0) > prev.transfers) {
      beep(880, 0.1);
      pushEvent(`Ring ${d.transfers} placed`, C.ok);
      vrToast(`Ring ${d.transfers} transferred`, C.ok);
    }
    if ((d.handoffs ?? 0) > (prev.handoffs ?? 0)) pushEvent("Handed over between arms", C.muted);
    if ((d.drops ?? 0) > (prev.drops ?? 0)) pushEvent("Ring dropped", C.warn);
    state.lastCounts = {
      transfers: d.transfers ?? 0, errors: d.errors ?? 0,
      handoffs: d.handoffs ?? 0, drops: d.drops ?? 0,
    };
  });

  App.bus.on("vision-status", (d) => { lastVisionStatus = d; paintReadiness(); });
  App.bus.on("vision-debug", () => { if (sceneActive()) paintDebugButtons(); });

  // The run ended (Finish, Abort, or every ring placed): confirm it immediately.
  App.bus.on("open-session", (id) => {
    if (!sceneActive()) return;
    state.pendingSessionId = id;
    showCompletion(App.store.get(id));
  });

  // The slave's evaluation arrives a moment later and fills the same card.
  App.bus.on("metrics-final", (d) => {
    if (!sceneActive() || !d) return;
    fillResults(d);
  });

  App.bus.on("connection", () => refreshMenuStatus());
  App.bus.on("video-ready", () => refreshMenuStatus());

  App.bus.on("safety", (s) => {
    if (!sceneActive()) return;
    const connected = App.status.connection === "connected";
    const worst = connected ? s.worst : "ok";
    const rtt = document.getElementById("vrRtt");
    if (rtt) {
      const rtts = Object.values(s.rtt);
      const worstMs = rtts.length ? Math.max(...rtts) : null;
      const color = worst === "danger" ? C.danger : worst === "warn" ? C.warn : C.ok;
      setText(rtt, "RTT " + (connected && worstMs != null ? worstMs + " ms" : "--"));
      rtt.setAttribute("text", "color", color);
    }
    ARMS.forEach((name) => {
      const edge = document.getElementById(`vredge-${name}`);
      if (edge) edge.setAttribute("material", "color", worst === "danger" ? C.danger : C.line);
    });
  });

  App.bus.on("estop", (on) => {
    if (!sceneActive()) return;
    const b = document.getElementById("vrEstop");
    if (b) { b._setLabel(on ? "RESUME" : "STOP"); b._setColor(on ? "#14432f" : "#5c1f22", on ? C.ok : C.danger); }
    SFX.estop();
    vrToast(on ? "E-STOP engaged · output halted" : "Output resumed", on ? C.danger : C.ok, 2200);
  });

  /* Floating toast in front of the operator. */
  let toastEl = null, toastTimer = null;
  function vrToast(text, color, ms) {
    if (!sceneActive()) return;
    const scene = sceneEl(), cam = scene.camera;
    if (!cam) return;
    if (!toastEl) {
      toastEl = document.createElement("a-entity");
      toastEl.appendChild(plane(0.82, 0.125, C.line, { pos: "0 0 -0.012", opacity: 0.9 }));
      toastEl.appendChild(plane(0.80, 0.11, C.surface, { pos: "0 0 -0.01", opacity: 0.96 }));
      const t = label("", { size: T.lead, color: C.text, pos: "0 0 0.01", wrap: 30 });
      t.setAttribute("id", "vrToastText");
      toastEl.appendChild(t);
      scene.appendChild(toastEl);
    }
    const pos = new THREE.Vector3(), dir = new THREE.Vector3();
    cam.getWorldPosition(pos); cam.getWorldDirection(dir);
    const target = pos.clone().addScaledVector(dir, 1.3);
    target.y += 0.28;
    toastEl.object3D.position.copy(target);
    toastEl.object3D.lookAt(pos);
    const txt = document.getElementById("vrToastText");
    setText(txt, text);
    if (txt) txt.setAttribute("text", "color", color || C.text);
    toastEl.setAttribute("visible", true);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.setAttribute("visible", false), ms || 1600);
  }

  /* ------------------------------------------------------------------ *
   * Enter / exit
   * ------------------------------------------------------------------ */
  function enterOculus() {
    const host = document.getElementById("oculusScene");
    if (!host) return;
    if (!host.querySelector("a-scene")) host.appendChild(buildScene());
    const ov = document.getElementById("oculusOverlay");
    if (ov) ov.classList.remove("hidden");
    selectTask(state.selectedTask);
    refreshMenuStatus();
    paintReadiness();
    paintDebugButtons();
    paintRotateButtons();
    resumeVideos();
    // If a run is already going (started from the desktop console), drop straight
    // into the HUD instead of showing the setup menu.
    if (App.sessionApi.isActive()) { showMenu(false); showHud(true); }
  }
  function exitOculus() {
    const ov = document.getElementById("oculusOverlay");
    if (ov) ov.classList.add("hidden");
    const scene = sceneEl();
    if (scene) {
      if (scene.is && scene.is("vr-mode")) scene.exitVR();
      scene.parentNode.removeChild(scene);
      toastEl = null;
    }
  }

  // Exposed for the overlay toolbar and for debugging from the console.
  window.vrRecenter = recenter;
  window.resetPanels = resetPanels;

  const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener("click", fn); };
  bind("btnOculus", enterOculus);
  bind("btnExitOculus", exitOculus);
  bind("btnResetPanels", resetPanels);
  bind("btnRecenterVr", recenter);
})();
