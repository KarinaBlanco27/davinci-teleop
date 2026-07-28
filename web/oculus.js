// ============================================================================
//  oculus.js — Modo Oculus (WebXR / A-Frame) como ENTORNO DE OPERACIÓN
//  Al entrar, el operador puede:
//    1. Seleccionar la actividad (peg transfer, etc.) desde un menú flotante.
//    2. Acomodar las cámaras (agarrar paneles con el gatillo; stick acerca/aleja).
//    3. Pulsar «Iniciar» para arrancar la sesión (usa App.sessionApi).
//  Durante la sesión se muestra un HUD con la tarea, el cronómetro y «Finalizar».
//  Reutiliza los <video> que alimenta teleop.js (mismas transmisiones WebRTC).
// ============================================================================
(function () {
  if (!window.AFRAME) {
    console.warn("A-Frame no se cargo; el modo Oculus no estara disponible.");
    return;
  }

  const channels = () => (typeof ALL !== "undefined" ? ALL : ["left", "right", "general1", "general2"]);
  const taskButtons = [];
  let selectedTask = App.TASKS[0].id;
  let lastCounts = { transfers: 0, errors: 0 };
  let finishArmed = false, finishTimer = null;
  let passthrough = false;

  // --- Sonido de confirmacion (funcional, no decorativo): en VR el audio es el
  //     canal mas fiable para confirmar acciones que no se sienten fisicamente. ---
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
    error: () => beep(180, 0.18, "sawtooth", 0.18),
    estop: () => { beep(220, 0.2, "square", 0.2); setTimeout(() => beep(160, 0.25, "square", 0.2), 150); },
  };

  // --- Persistencia del layout de paneles (por operador) ---
  const layoutKey = () => "davinci_vr_layout_" + (localStorage.getItem("davinci_last_operator") || "default");
  function saveLayout() {
    const data = {};
    channels().forEach((name) => {
      const p = document.getElementById(`vr-${name}`);
      if (!p) return;
      const o = p.object3D;
      data[name] = { p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.x };
    });
    localStorage.setItem(layoutKey(), JSON.stringify(data));
    App.toast("Camera layout saved.", "ok");
    SFX.click();
  }
  function loadLayout() {
    let data;
    try { data = JSON.parse(localStorage.getItem(layoutKey())); } catch { return false; }
    if (!data) return false;
    const sceneEl = document.querySelector("#oculusScene a-scene");
    channels().forEach((name) => {
      const p = document.getElementById(`vr-${name}`);
      const d = data[name];
      if (!p || !d) return;
      if (sceneEl) sceneEl.object3D.attach(p.object3D);
      p.object3D.position.fromArray(d.p);
      p.object3D.quaternion.fromArray(d.q);
      p.object3D.scale.set(d.s, d.s, d.s);
    });
    return true;
  }

  // Layout por defecto de los paneles de cámara (arco frente al usuario).
  const DEFAULT_LAYOUT = {
    left:     { pos: "-1.75 1.5 -2.8", rot: "0 22 0" },
    right:    { pos: "1.75 1.5 -2.8",  rot: "0 -22 0" },
    // Cenital centrada sobre los dos paneles de brazo (antes iba desplazada a la izquierda
    // para dejar sitio a la lateral, que ya no existe).
    general1: { pos: "0 2.6 -3.2", rot: "0 0 0" },
  };
  function layoutFor(name, i, n) {
    if (DEFAULT_LAYOUT[name]) return DEFAULT_LAYOUT[name];
    const x = (i - (n - 1) / 2) * 2.0;
    return { pos: `${x.toFixed(2)} 1.6 -3`, rot: `0 ${(-(i - (n - 1) / 2) * 24).toFixed(0)} 0` };
  }

  // Texturas del entorno (canvas -> dataURL; se referencian por id en a-assets).
  function gridTexture() {
    const c = document.createElement("canvas"); c.width = c.height = 256;
    const g = c.getContext("2d");
    g.fillStyle = "#0c1017"; g.fillRect(0, 0, 256, 256);
    g.strokeStyle = "rgba(80,120,180,0.22)"; g.lineWidth = 2;
    g.strokeRect(1, 1, 254, 254);
    g.strokeStyle = "rgba(80,120,180,0.10)"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(128, 0); g.lineTo(128, 256); g.moveTo(0, 128); g.lineTo(256, 128); g.stroke();
    return c.toDataURL();
  }
  function skyTexture() {
    const c = document.createElement("canvas"); c.width = 16; c.height = 256;
    const g = c.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, "#070a10"); grad.addColorStop(0.55, "#0d1522"); grad.addColorStop(1, "#132238");
    g.fillStyle = grad; g.fillRect(0, 0, 16, 256);
    return c.toDataURL();
  }

  /* ---------------- Componentes A-Frame ---------------- */

  // Textura de video EN VIVO sobre el panel.
  AFRAME.registerComponent("stream-screen", {
    schema: { src: { type: "string" } },
    init: function () {
      const videoEl = document.querySelector(this.data.src);
      const apply = () => {
        const mesh = this.el.getObject3D("mesh");
        if (!mesh || !videoEl) return;
        const tex = new THREE.VideoTexture(videoEl);
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        mesh.material = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false });
      };
      if (this.el.getObject3D("mesh")) apply();
      else this.el.addEventListener("object3dset", apply);
    },
  });

  // Interactor del control: gatillo = clic (.clickable) o agarre (.grabbable);
  // stick mueve/escala lo agarrado; X/A reordena.
  AFRAME.registerComponent("interactor", {
    init: function () {
      this.grabbed = null;
      this.el.addEventListener("triggerdown", () => this.onDown());
      this.el.addEventListener("triggerup", () => this.onUp());
      this.el.addEventListener("thumbstickmoved", (e) => this.onStick(e));
      this.el.addEventListener("xbuttondown", resetPanels);
      this.el.addEventListener("abuttondown", resetPanels);
    },
    closest: function () {
      const ray = this.el.components.raycaster;
      return ray && ray.intersectedEls.length ? ray.intersectedEls[0] : null;
    },
    onDown: function () {
      const el = this.closest();
      if (!el) return;
      if (el.classList.contains("clickable")) { el.emit("click"); return; }
      if (el.classList.contains("grabbable")) { this.el.object3D.attach(el.object3D); this.grabbed = el; SFX.grab(); }
    },
    onUp: function () {
      if (!this.grabbed) return;
      this.el.sceneEl.object3D.attach(this.grabbed.object3D);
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

  // ------------------------------------------------------------------------
  // MANOS (hand tracking del Quest, sin controles):
  //  - Apunta con el dedo indice: un rayo sale de la mano hacia donde miras/apuntas.
  //  - PINZA (indice+pulgar) sobre un boton  -> clic.
  //  - PINZA sobre un panel -> lo agarras; mueve la mano para reubicarlo;
  //    extiende/encoge el brazo para alejarlo/acercarlo.
  //  - PINZA con AMBAS manos sobre el mismo panel -> separa/junta las manos para escalar.
  // El rayo se traza desde la cabeza a traves de la punta del indice (tecnica
  // "gaze-assisted pinch"), robusta ante la orientacion cambiante de la mano.
  // ------------------------------------------------------------------------
  const grabState = { left: null, right: null }; // mano -> {el, dist0, arm0, scale0}

  AFRAME.registerComponent("hand-ray", {
    schema: { hand: { default: "right" } },
    init: function () {
      this.tip = new THREE.Vector3();
      this.head = new THREE.Vector3();
      this.dir = new THREE.Vector3();
      this.ray = new THREE.Raycaster();
      this.ray.far = 12;
      this.hovered = null;
      this.pinching = false;

      // Linea visible del rayo + cursor en el punto de impacto
      const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      this.line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0x2f81f7, transparent: true, opacity: 0.75 }));
      this.line.visible = false;
      this.cursor = new THREE.Mesh(
        new THREE.SphereGeometry(0.012, 12, 12),
        new THREE.MeshBasicMaterial({ color: 0x9ecbff })
      );
      this.cursor.visible = false;
      this.el.sceneEl.object3D.add(this.line, this.cursor);

      this.el.addEventListener("pinchstarted", (e) => this.onPinchStart(e));
      this.el.addEventListener("pinchmoved", (e) => this.onPinchMove(e));
      this.el.addEventListener("pinchended", () => this.onPinchEnd());
    },

    _updateTip: function (evPos) {
      // Punta del indice: del evento de pinza o del tracking continuo
      if (evPos) { this.tip.copy(evPos); return true; }
      const htc = this.el.components["hand-tracking-controls"];
      const t = htc && htc.indexTipPosition;
      if (!t || (t.x === 0 && t.y === 0 && t.z === 0)) return false;
      this.tip.copy(t);
      return true;
    },

    _castFromHead: function (classes) {
      const cam = this.el.sceneEl.camera;
      if (!cam) return null;
      cam.getWorldPosition(this.head);
      this.dir.copy(this.tip).sub(this.head).normalize();
      this.ray.set(this.head, this.dir);
      const roots = Array.from(document.querySelectorAll(classes));
      const hits = this.ray.intersectObjects(roots.map((el) => el.object3D), true);
      if (!hits.length) return null;
      let obj = hits[0].object;
      while (obj) {
        if (obj.el && obj.el.classList &&
            (obj.el.classList.contains("clickable") || obj.el.classList.contains("grabbable"))) {
          return { el: obj.el, point: hits[0].point, distance: hits[0].distance };
        }
        obj = obj.parent;
      }
      return null;
    },

    tick: function () {
      if (this.pinching) return; // durante el agarre, la linea se apaga
      if (!this._updateTip(null)) { this.line.visible = this.cursor.visible = false; return; }
      const hit = this._castFromHead(".clickable, .grabbable");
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
      const hit = this._castFromHead(".clickable, .grabbable") ||
        (this.hovered ? { el: this.hovered } : null);
      if (!hit) return;
      if (hit.el.classList.contains("clickable")) { hit.el.emit("click"); return; }
      // Agarrar panel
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
      // Si la OTRA mano ya sostiene el mismo panel: entrar en modo escala
      const other = grabState[this.data.hand === "left" ? "right" : "left"];
      if (other && other.el === hit.el) {
        const mine = grabState[this.data.hand];
        other.handsDist0 = mine.handsDist0 = null; // se fija en el primer pinchmoved
        other.scale0 = mine.scale0 = hit.el.object3D.scale.x;
      }
    },

    onPinchMove: function (e) {
      const g = grabState[this.data.hand];
      if (!g || !this._updateTip(e.detail && e.detail.position)) return;
      const otherHand = this.data.hand === "left" ? "right" : "left";
      const other = grabState[otherHand];

      // Modo ESCALA: ambas manos sobre el mismo panel
      if (other && other.el === g.el) {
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

      // Modo MOVER: el panel sigue el rayo cabeza->mano; extension del brazo = distancia
      const cam = this.el.sceneEl.camera;
      cam.getWorldPosition(this.head);
      this.dir.copy(this.tip).sub(this.head).normalize();
      const arm = Math.max(this.head.distanceTo(this.tip), 0.05);
      const dist = Math.min(8, Math.max(0.6, g.dist0 * (arm / g.arm0)));
      g.el.object3D.position.copy(this.head).addScaledVector(this.dir, dist);
      g.el.object3D.lookAt(this.head); // el panel queda de frente al operador
    },

    onPinchEnd: function () {
      this.pinching = false;
      const g = grabState[this.data.hand];
      grabState[this.data.hand] = null;
      // Si la otra mano sigue sosteniendo, resetea su referencia de escala
      const other = grabState[this.data.hand === "left" ? "right" : "left"];
      if (other && g && other.el === g.el) other.handsDist0 = null;
    },

    remove: function () {
      this.el.sceneEl.object3D.remove(this.line, this.cursor);
    },
  });

  // Arrastre con mouse en escritorio (mover paneles) — clic de menú lo maneja el cursor.
  AFRAME.registerComponent("desktop-arrange", {
    init: function () {
      const sceneEl = this.el;
      this.dragging = null;
      this.ray = new THREE.Raycaster();
      this.ndc = new THREE.Vector2();
      this.plane = new THREE.Plane();
      this.hit = new THREE.Vector3();
      this.tmp = new THREE.Vector3();
      this.camDir = new THREE.Vector3();

      const toNdc = (e) => {
        const r = sceneEl.canvas.getBoundingClientRect();
        this.ndc.x = ((e.clientX - r.left) / r.width) * 2 - 1;
        this.ndc.y = -((e.clientY - r.top) / r.height) * 2 + 1;
      };
      const onDown = (e) => {
        if (e.button !== 0) return;
        const cam = sceneEl.camera; if (!cam) return;
        toNdc(e);
        this.ray.setFromCamera(this.ndc, cam);
        const targets = Array.from(document.querySelectorAll(".grabbable")).map((el) => el.object3D);
        const hits = this.ray.intersectObjects(targets, true);
        if (!hits.length) return;
        let obj = hits[0].object, elp = null;
        while (obj) { if (obj.el && obj.el.classList && obj.el.classList.contains("grabbable")) { elp = obj.el; break; } obj = obj.parent; }
        if (!elp) return;
        this.dragging = elp.object3D;
        cam.getWorldDirection(this.camDir);
        this.plane.setFromNormalAndCoplanarPoint(this.camDir, this.dragging.getWorldPosition(this.tmp));
        if (cam.el) cam.el.setAttribute("look-controls", "enabled", false);
        e.preventDefault();
      };
      const onMove = (e) => {
        if (!this.dragging) return;
        toNdc(e);
        this.ray.setFromCamera(this.ndc, sceneEl.camera);
        if (this.ray.ray.intersectPlane(this.plane, this.hit)) {
          this.dragging.parent.worldToLocal(this.hit);
          this.dragging.position.copy(this.hit);
        }
      };
      const onUp = () => {
        if (!this.dragging) return;
        this.dragging = null;
        const cam = sceneEl.camera;
        if (cam && cam.el) cam.el.setAttribute("look-controls", "enabled", true);
      };
      sceneEl.addEventListener("loaded", () => {
        sceneEl.canvas.addEventListener("mousedown", onDown);
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    },
  });

  /* ---------------- Helpers de construccion ---------------- */

  function vrButton(label, opts) {
    opts = opts || {};
    const w = opts.w || 1.2, hh = opts.h || 0.22;
    const btn = document.createElement("a-plane");
    btn.classList.add("clickable");
    btn.setAttribute("width", w);
    btn.setAttribute("height", hh);
    btn.setAttribute("material", `shader: flat; color: ${opts.color || "#1e2531"}; side: double`);
    if (opts.pos) btn.setAttribute("position", opts.pos);
    const t = document.createElement("a-entity");
    // La fuente por defecto de A-Frame no incluye acentos/n~: se limpian.
    const clean = label.normalize("NFD").replace(/[̀-ͯ]/g, "");
    t.setAttribute("text", `value: ${clean}; align: center; width: ${w * 2.1}; color: #e6edf3; wrapCount: ${opts.wrap || 22}`);
    t.setAttribute("position", "0 0 0.01");
    btn.appendChild(t);
    btn._text = t;
    btn._baseColor = opts.color || "#1e2531";
    // Resaltado al apuntar (hover) para dar feedback antes de la pinza
    btn.addEventListener("mouseenter", () => btn.setAttribute("material", "color", "#3b82f6"));
    btn.addEventListener("mouseleave", () => btn.setAttribute("material", "color", btn._baseColor));
    if (opts.onClick) btn.addEventListener("click", () => { SFX.click(); opts.onClick(); });
    return btn;
  }

  function setButtonLabel(btn, label) {
    const clean = label.normalize("NFD").replace(/[̀-ͯ]/g, "");
    btn._text.setAttribute("text", "value", clean);
  }

  function buildMenu() {
    const menu = document.createElement("a-entity");
    menu.setAttribute("id", "vrMenu");
    menu.setAttribute("position", "0 1.4 -1.7");
    menu.setAttribute("visible", String(!App.sessionApi.isActive()));

    const bg = document.createElement("a-plane");
    bg.setAttribute("width", 1.7);
    bg.setAttribute("height", 2.7);
    bg.setAttribute("material", "shader: flat; color: #0f131b; opacity: 0.94; side: double");
    menu.appendChild(bg);

    const titleT = document.createElement("a-entity");
    titleT.setAttribute("text", "value: Select the activity; align: center; width: 2.6; color: #e6edf3");
    titleT.setAttribute("position", "0 1.0 0.02");
    menu.appendChild(titleT);

    taskButtons.length = 0;
    App.TASKS.forEach((t, i) => {
      const b = vrButton(t.label, {
        pos: `0 ${0.45 - i * 0.34} 0.02`, w: 1.4, h: 0.28, wrap: 20,
        onClick: () => selectTask(t.id),
      });
      b.dataset.task = t.id;
      taskButtons.push(b);
      menu.appendChild(b);
    });

    const yStart = 0.45 - App.TASKS.length * 0.34;
    menu.appendChild(vrButton("Start session", {
      pos: `0 ${yStart - 0.05} 0.02`, w: 1.4, h: 0.32, color: "#2f81f7", onClick: startFromVR,
    }));
    menu.appendChild(vrButton("Rearrange cameras", {
      pos: `0 ${yStart - 0.44} 0.02`, w: 1.4, h: 0.22, color: "#171c27", onClick: resetPanels,
    }));
    menu.appendChild(vrButton("Hide environment", {
      pos: `0 ${yStart - 0.72} 0.02`, w: 1.4, h: 0.2, color: "#171c27", onClick: togglePassthrough,
    }));

    return menu;
  }

  // Oculta el piso/fondo (menos distraccion; base para modo passthrough del visor).
  function togglePassthrough() {
    passthrough = !passthrough;
    const scene = document.querySelector("#oculusScene a-scene");
    if (!scene) return;
    const floor = document.getElementById("vrEnvFloor");
    const sky = document.getElementById("vrEnvSky");
    if (floor) floor.setAttribute("visible", !passthrough);
    if (sky) sky.setAttribute("visible", !passthrough);
    App.toast(passthrough ? "Environment hidden." : "Environment visible.");
  }

  function buildHud() {
    const hud = document.createElement("a-entity");
    hud.setAttribute("id", "vrHud");
    hud.setAttribute("position", "0 1.0 -1.6");
    hud.setAttribute("visible", String(App.sessionApi.isActive()));

    const bg = document.createElement("a-plane");
    bg.setAttribute("width", 1.5);
    bg.setAttribute("height", 0.5);
    bg.setAttribute("material", "shader: flat; color: #0f131b; opacity: 0.9; side: double");
    hud.appendChild(bg);

    const taskT = document.createElement("a-entity");
    taskT.setAttribute("id", "vrHudTask");
    taskT.setAttribute("text", "value: —; align: center; width: 3; color: #9ecbff");
    taskT.setAttribute("position", "0 0.14 0.02");
    hud.appendChild(taskT);

    const timerT = document.createElement("a-entity");
    timerT.setAttribute("id", "vrHudTimer");
    timerT.setAttribute("text", "value: 0:00; align: center; width: 5; color: #e6edf3");
    timerT.setAttribute("position", "-0.5 0.14 0.02");
    hud.appendChild(timerT);

    // Contadores en vivo (transferencias / errores) — feedback de entrenamiento
    const countT = document.createElement("a-entity");
    countT.setAttribute("id", "vrHudCounts");
    countT.setAttribute("text", "value: Transf. 0   Errors 0; align: center; width: 3.4; color: #9aa5b4");
    countT.setAttribute("position", "-0.35 -0.13 0.02");
    hud.appendChild(countT);

    const finishBtn = vrButton("Finish", {
      pos: "0.45 0.05 0.02", w: 0.5, h: 0.2, color: "#f85149", wrap: 14, onClick: finishFromVR,
    });
    finishBtn.id = "vrFinishBtn";
    hud.appendChild(finishBtn);
    hud.appendChild(vrButton("Abort", {
      pos: "0.45 -0.17 0.02", w: 0.5, h: 0.16, color: "#171c27", wrap: 14, onClick: abortFromVR,
    }));
    return hud;
  }

  // E-STOP + herramientas, ancladas a la CAMARA (siempre a la vista y alcanzables).
  function buildCamToolbar() {
    const bar = document.createElement("a-entity");
    bar.setAttribute("id", "vrToolbar");
    bar.setAttribute("position", "0 -0.42 -0.9"); // abajo en el campo visual

    const estop = vrButton("STOP", {
      pos: "0 0 0", w: 0.34, h: 0.16, color: "#f85149", wrap: 10, onClick: () => App.safety.toggleEstop(),
    });
    estop.id = "vrEstop";
    bar.appendChild(estop);

    bar.appendChild(vrButton("Recenter", {
      pos: "0.42 0 0", w: 0.42, h: 0.14, color: "#171c27", wrap: 14, onClick: recenter,
    }));
    bar.appendChild(vrButton("Save layout", {
      pos: "-0.44 0 0", w: 0.46, h: 0.14, color: "#171c27", wrap: 16, onClick: saveLayout,
    }));

    const rtt = document.createElement("a-entity");
    rtt.setAttribute("id", "vrRtt");
    rtt.setAttribute("text", "value: RTT --; align: center; width: 2; color: #2ea043");
    rtt.setAttribute("position", "0 0.16 0");
    bar.appendChild(rtt);
    return bar;
  }

  // Panel de resultados al finalizar (score + metricas), sin quitarse el visor.
  function buildResults() {
    const r = document.createElement("a-entity");
    r.setAttribute("id", "vrResults");
    r.setAttribute("position", "0 1.4 -1.6");
    r.setAttribute("visible", "false");
    const bg = document.createElement("a-plane");
    bg.setAttribute("width", 1.7); bg.setAttribute("height", 1.5);
    bg.setAttribute("material", "shader: flat; color: #0f131b; opacity: 0.96; side: double");
    r.appendChild(bg);
    const title = document.createElement("a-entity");
    title.setAttribute("id", "vrResTitle");
    title.setAttribute("text", "value: Result; align: center; width: 2.6; color: #e6edf3");
    title.setAttribute("position", "0 0.6 0.02");
    r.appendChild(title);
    const body = document.createElement("a-entity");
    body.setAttribute("id", "vrResBody");
    body.setAttribute("text", "value: —; align: center; width: 2.2; color: #9ecbff; wrapCount: 34; baseline: top");
    body.setAttribute("position", "0 0.35 0.02");
    r.appendChild(body);
    r.appendChild(vrButton("Close", {
      pos: "0 -0.6 0.02", w: 1.0, h: 0.24, color: "#2f81f7",
      onClick: () => { document.getElementById("vrResults").setAttribute("visible", false); showMenu(true); },
    }));
    return r;
  }

  /* ---------------- Escena ---------------- */

  function buildScene() {
    const names = channels();
    const scene = document.createElement("a-scene");
    scene.setAttribute("embedded", "");
    scene.setAttribute("vr-mode-ui", "enabled: true");
    scene.setAttribute("background", "color: #0b0e14");
    scene.setAttribute("renderer", "antialias: true; colorManagement: true");
    // Pedir hand-tracking al iniciar la sesion WebXR (Quest lo activa al soltar los controles)
    scene.setAttribute("webxr", "optionalFeatures: local-floor, hand-tracking");
    scene.setAttribute("desktop-arrange", "");

    // Entorno: cielo con degradado + piso con rejilla (menos "vacio negro")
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
    floor.setAttribute("geometry", "primitive: plane; width: 40; height: 40");
    floor.setAttribute("rotation", "-90 0 0");
    floor.setAttribute("material", "shader: flat; src: #vrGrid; repeat: 20 20");
    scene.appendChild(floor);

    // Paneles de cámara
    names.forEach((name, i) => {
      const lay = layoutFor(name, i, names.length);
      const panel = document.createElement("a-plane");
      panel.classList.add("grabbable");
      panel.setAttribute("id", `vr-${name}`);
      panel.setAttribute("width", "1.6");
      panel.setAttribute("height", "0.9");
      panel.setAttribute("position", lay.pos);
      panel.setAttribute("rotation", lay.rot);
      panel.setAttribute("material", "shader: flat; color: #000; side: double");
      panel.setAttribute("stream-screen", `src: #video-${name}`);

      const frame = document.createElement("a-plane");
      frame.setAttribute("width", "1.66");
      frame.setAttribute("height", "0.96");
      frame.setAttribute("position", "0 0 -0.01");
      frame.setAttribute("material", `shader: flat; color: ${hasRobot(name) ? "#2f81f7" : "#d29922"}; side: double`);
      panel.appendChild(frame);

      const label = document.createElement("a-entity");
      label.setAttribute("text", `value: ${App.label(name)}; align: center; width: 4; color: #9ecbff`);
      label.setAttribute("position", "0 -0.58 0.02");
      panel.appendChild(label);

      scene.appendChild(panel);
    });

    // Restaurar la disposición guardada del operador (si existe) cuando cargue la escena
    scene.addEventListener("loaded", () => { loadLayout(); applyAllAspects(); }, { once: true });

    // Menú + HUD de sesión + panel de resultados
    scene.appendChild(buildMenu());
    scene.appendChild(buildHud());
    scene.appendChild(buildResults());

    // Rig: cámara + barra E-STOP + manos + cursor de mouse (clics en escritorio)
    const rig = document.createElement("a-entity");
    rig.setAttribute("id", "vr-rig");
    const cam = document.createElement("a-camera");
    cam.setAttribute("position", "0 1.6 0");
    cam.setAttribute("wasd-controls", "acceleration: 25");
    cam.appendChild(buildCamToolbar()); // E-STOP siempre a la vista
    const mouseCursor = document.createElement("a-entity");
    mouseCursor.setAttribute("cursor", "rayOrigin: mouse");
    mouseCursor.setAttribute("raycaster", "objects: .clickable");
    cam.appendChild(mouseCursor);
    rig.appendChild(cam);

    ["left", "right"].forEach((hand) => {
      // MANOS (hand tracking) — modo POR DEFECTO: el Quest las activa en cuanto
      // los controles estan apagados o en reposo. Apuntar + pinza para todo.
      const bare = document.createElement("a-entity");
      bare.setAttribute("hand-tracking-controls", `hand: ${hand}; modelStyle: mesh; modelColor: #7c8aa0`);
      bare.setAttribute("hand-ray", `hand: ${hand}`);
      rig.appendChild(bare);

      // Controles fisicos — fallback opcional: solo aparecen si tomas un control
      const hnd = document.createElement("a-entity");
      hnd.setAttribute("laser-controls", `hand: ${hand}`);
      hnd.setAttribute("raycaster", "objects: .grabbable, .clickable; far: 12");
      hnd.setAttribute("line", "color: #2f81f7; opacity: 0.8");
      hnd.setAttribute("interactor", "");
      rig.appendChild(hnd);
    });
    scene.appendChild(rig);

    return scene;
  }

  function selectTask(id) {
    selectedTask = id;
    taskButtons.forEach((b) =>
      b.setAttribute("material", "color", b.dataset.task === id ? "#2f81f7" : "#1e2531"));
  }

  function resetPanels() {
    const sceneEl = document.querySelector("#oculusScene a-scene");
    if (!sceneEl) return;
    channels().forEach((name, i) => {
      const p = document.getElementById(`vr-${name}`);
      if (!p) return;
      sceneEl.object3D.attach(p.object3D);
      const lay = layoutFor(name, i, channels().length);
      p.setAttribute("position", lay.pos);
      p.setAttribute("rotation", lay.rot);
      p.object3D.scale.set(1, 1, 1);
    });
  }

  // Ajustar el panel al aspecto REAL del video (evita imagen estirada).
  function applyAspect(name, w, h) {
    const p = document.getElementById(`vr-${name}`);
    if (!p || !w || !h) return;
    const heightM = 0.9, widthM = heightM * (w / h);
    p.setAttribute("width", widthM.toFixed(3));
    const frame = p.querySelector("a-plane");
    if (frame) { frame.setAttribute("width", (widthM + 0.06).toFixed(3)); }
  }
  function applyAllAspects() {
    channels().forEach((name) => {
      const v = document.getElementById(`video-${name}`);
      if (v && v.videoWidth) applyAspect(name, v.videoWidth, v.videoHeight);
    });
  }
  App.bus.on("video-ready", ({ name, w, h }) => applyAspect(name, w, h));

  // Traer menú/HUD/resultados/toolbar frente a la vista actual del operador.
  function recenter() {
    const cam = document.querySelector("#oculusScene a-scene") &&
      document.querySelector("#oculusScene a-scene").camera;
    if (!cam) return;
    const pos = new THREE.Vector3(), dir = new THREE.Vector3();
    cam.getWorldPosition(pos);
    cam.getWorldDirection(dir); // apunta hacia -Z de la vista
    const place = (id, dist, dy) => {
      const el = document.getElementById(id);
      if (!el) return;
      const target = pos.clone().add(dir.clone().multiplyScalar(-dist));
      target.y = pos.y + dy;
      el.object3D.position.copy(target);
      el.object3D.lookAt(pos);
    };
    place("vrMenu", 1.7, -0.1);
    place("vrHud", 1.6, -0.5);
    place("vrResults", 1.7, -0.1);
    SFX.click();
  }

  /* ---------------- Sesión desde VR ---------------- */
  function startFromVR() {
    const operator = localStorage.getItem("davinci_last_operator") || "Invitado";
    App.sessionApi.start(operator, selectedTask);
    SFX.start();
  }

  // Finalizar requiere DOBLE confirmacion (evita fin accidental por roce de pinza).
  function finishFromVR() {
    const btn = document.getElementById("vrFinishBtn");
    if (!finishArmed) {
      finishArmed = true;
      if (btn) { setButtonLabel(btn, "Confirm?"); btn.setAttribute("material", "color", "#d29922"); }
      clearTimeout(finishTimer);
      finishTimer = setTimeout(() => {
        finishArmed = false;
        if (btn) { setButtonLabel(btn, "Finish"); btn.setAttribute("material", "color", "#f85149"); }
      }, 3000);
      return;
    }
    finishArmed = false;
    clearTimeout(finishTimer);
    if (btn) { setButtonLabel(btn, "Finish"); btn.setAttribute("material", "color", "#f85149"); }
    App.sessionApi.finish("completed");
    SFX.end();
  }
  function abortFromVR() {
    App.sessionApi.finish("aborted");
    SFX.end();
  }

  function showMenu(v) { const m = document.getElementById("vrMenu"); if (m) m.setAttribute("visible", v); }
  function showHud(v) {
    const hud = document.getElementById("vrHud"); if (hud) hud.setAttribute("visible", v);
    if (v) {
      const s = App.sessionApi.get();
      const tt = document.getElementById("vrHudTask");
      if (tt && s) tt.setAttribute("text", "value", s.taskLabel);
    }
  }

  const sceneActive = () => !!document.querySelector("#oculusScene a-scene");

  // Sincronizar menú/HUD con el estado de la sesión y el cronómetro
  App.bus.on("session-state", (st) => {
    if (!sceneActive()) return;
    if (st === "active") { lastCounts = { transfers: 0, errors: 0 }; showMenu(false); showHud(true); }
    else { showHud(false); showMenu(true); }
  });
  App.bus.on("session-tick", (ms) => {
    const el = document.getElementById("vrHudTimer");
    if (el) el.setAttribute("text", "value", App.fmtDur(ms));
  });

  // Contadores en vivo + sonidos de evento (transferencia / error)
  App.bus.on("metrics-live", (d) => {
    if (!sceneActive() || !d) return;
    const el = document.getElementById("vrHudCounts");
    if (el) el.setAttribute("text", "value", `Transf. ${d.transfers ?? 0}   Errors ${d.errors ?? 0}`);
    if ((d.transfers ?? 0) > lastCounts.transfers) { beep(880, 0.1); vrToast("✓ Transfer " + d.transfers, "#2ea043"); }
    if ((d.errors ?? 0) > lastCounts.errors) { SFX.error(); vrToast("✗ Error", "#f85149"); }
    lastCounts = { transfers: d.transfers ?? 0, errors: d.errors ?? 0 };
  });

  // Resultado final: mostrar ficha en VR (sin quitarse el visor)
  App.bus.on("metrics-final", (d) => {
    if (!sceneActive() || !d) return;
    const m = d.metrics || {}, sc = d.score || {};
    const line = (k, v, u) => `${k}: ${v == null ? "--" : v}${u || ""}`;
    const body = [
      line("Time", m.completionTimeSec, " s"),
      line("Economy", m.economyOfMotion, " %"),
      line("Smoothness", m.smoothness, " /100"),
      line("Bimanual", m.bimanualSync, " %"),
      line("Errors", m.errors, ""),
      line("Transfers", d.transfers, ""),
    ].join("\n");
    const title = document.getElementById("vrResTitle");
    const bodyEl = document.getElementById("vrResBody");
    if (title) setTextValue(title, `Score ${sc.total ?? "--"}  (${sc.level || "-"})`);
    if (bodyEl) setTextValue(bodyEl, body);
    const res = document.getElementById("vrResults");
    if (res) { res.setAttribute("visible", true); showMenu(false); showHud(false); }
  });

  // Seguridad: RTT en la barra + boton E-STOP + borde rojo en los paneles
  App.bus.on("safety", (s) => {
    if (!sceneActive()) return;
    const connected = App.status.connection === "connected";
    const worst = connected ? s.worst : "ok"; // sin enlace no alarmamos en VR
    const rtt = document.getElementById("vrRtt");
    if (rtt) {
      const rtts = Object.values(s.rtt);
      const worstMs = rtts.length ? Math.max(...rtts) : null;
      const color = worst === "danger" ? "#f85149" : worst === "warn" ? "#d29922" : "#2ea043";
      setTextValue(rtt, "RTT " + (connected && worstMs != null ? worstMs + " ms" : "--"));
      rtt.setAttribute("text", "color", color);
    }
    ARMS.forEach((name) => {
      const p = document.getElementById(`vr-${name}`);
      const frame = p && p.querySelector("a-plane");
      if (frame) frame.setAttribute("material", "color", worst === "danger" ? "#f85149" : "#2f81f7");
    });
  });
  App.bus.on("estop", (on) => {
    if (!sceneActive()) return;
    const b = document.getElementById("vrEstop");
    if (b) { setButtonLabel(b, on ? "RESUME" : "STOP"); b.setAttribute("material", "color", on ? "#2ea043" : "#f85149"); b._baseColor = on ? "#2ea043" : "#f85149"; }
    SFX.estop();
  });

  function setTextValue(el, value) {
    const clean = value.normalize("NFD").replace(/[̀-ͯ]/g, "");
    el.setAttribute("text", "value", clean);
  }

  // Toast flotante en VR (breve, frente al operador)
  let vrToastEl = null, vrToastTimer = null;
  function vrToast(text, color) {
    if (!sceneActive()) return;
    const cam = document.querySelector("#oculusScene a-scene").camera;
    if (!cam) return;
    if (!vrToastEl) {
      vrToastEl = document.createElement("a-entity");
      document.querySelector("#oculusScene a-scene").appendChild(vrToastEl);
    }
    const pos = new THREE.Vector3(), dir = new THREE.Vector3();
    cam.getWorldPosition(pos); cam.getWorldDirection(dir);
    const target = pos.clone().add(dir.multiplyScalar(-1.3)); target.y += 0.35;
    vrToastEl.object3D.position.copy(target);
    vrToastEl.object3D.lookAt(pos);
    setTextValue(vrToastEl, text);
    vrToastEl.setAttribute("text", `align: center; width: 2.2; color: ${color || "#e6edf3"}`);
    vrToastEl.setAttribute("visible", true);
    clearTimeout(vrToastTimer);
    vrToastTimer = setTimeout(() => vrToastEl && vrToastEl.setAttribute("visible", false), 1600);
  }

  /* ---------------- Entrar / salir ---------------- */
  function enterOculus() {
    const host = document.getElementById("oculusScene");
    if (!host.querySelector("a-scene")) host.appendChild(buildScene());
    document.getElementById("oculusOverlay").classList.remove("hidden");
    selectTask(selectedTask); // resaltar la tarea por defecto
  }
  function exitOculus() {
    document.getElementById("oculusOverlay").classList.add("hidden");
    const sceneEl = document.querySelector("#oculusScene a-scene");
    if (sceneEl) {
      if (sceneEl.is && sceneEl.is("vr-mode")) sceneEl.exitVR();
      sceneEl.parentNode.removeChild(sceneEl);
    }
  }

  window.resetPanels = resetPanels;

  document.getElementById("btnOculus").addEventListener("click", enterOculus);
  document.getElementById("btnExitOculus").addEventListener("click", exitOculus);
  document.getElementById("btnResetPanels").addEventListener("click", resetPanels);
})();
