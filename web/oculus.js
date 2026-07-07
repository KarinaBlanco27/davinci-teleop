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

  // Layout por defecto de los paneles de cámara (arco frente al usuario).
  const DEFAULT_LAYOUT = {
    left:     { pos: "-1.75 1.5 -2.8", rot: "0 22 0" },
    right:    { pos: "1.75 1.5 -2.8",  rot: "0 -22 0" },
    general1: { pos: "-1.95 2.55 -3.2", rot: "0 20 0" },
    general2: { pos: "1.95 2.55 -3.2",  rot: "0 -20 0" },
  };
  function layoutFor(name, i, n) {
    if (DEFAULT_LAYOUT[name]) return DEFAULT_LAYOUT[name];
    const x = (i - (n - 1) / 2) * 2.0;
    return { pos: `${x.toFixed(2)} 1.6 -3`, rot: `0 ${(-(i - (n - 1) / 2) * 24).toFixed(0)} 0` };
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
      if (el.classList.contains("grabbable")) { this.el.object3D.attach(el.object3D); this.grabbed = el; }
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
    if (opts.onClick) btn.addEventListener("click", opts.onClick);
    return btn;
  }

  function buildMenu() {
    const menu = document.createElement("a-entity");
    menu.setAttribute("id", "vrMenu");
    menu.setAttribute("position", "0 1.4 -1.7");
    menu.setAttribute("visible", String(!App.sessionApi.isActive()));

    const bg = document.createElement("a-plane");
    bg.setAttribute("width", 1.7);
    bg.setAttribute("height", 2.0);
    bg.setAttribute("material", "shader: flat; color: #0f131b; opacity: 0.94; side: double");
    menu.appendChild(bg);

    const titleT = document.createElement("a-entity");
    titleT.setAttribute("text", "value: Selecciona la actividad; align: center; width: 2.6; color: #e6edf3");
    titleT.setAttribute("position", "0 0.82 0.02");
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
    menu.appendChild(vrButton("Iniciar sesion", {
      pos: `0 ${yStart - 0.05} 0.02`, w: 1.4, h: 0.32, color: "#2f81f7", onClick: startFromVR,
    }));
    menu.appendChild(vrButton("Reordenar camaras", {
      pos: `0 ${yStart - 0.44} 0.02`, w: 1.4, h: 0.24, color: "#171c27", onClick: resetPanels,
    }));

    return menu;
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
    timerT.setAttribute("position", "-0.28 -0.06 0.02");
    hud.appendChild(timerT);

    hud.appendChild(vrButton("Finalizar", {
      pos: "0.42 -0.06 0.02", w: 0.55, h: 0.2, color: "#f85149", wrap: 14, onClick: finishFromVR,
    }));
    return hud;
  }

  /* ---------------- Escena ---------------- */

  function buildScene() {
    const names = channels();
    const scene = document.createElement("a-scene");
    scene.setAttribute("embedded", "");
    scene.setAttribute("vr-mode-ui", "enabled: true");
    scene.setAttribute("background", "color: #0b0e14");
    scene.setAttribute("renderer", "antialias: true; colorManagement: true");
    scene.setAttribute("desktop-arrange", "");

    const floor = document.createElement("a-entity");
    floor.setAttribute("geometry", "primitive: plane; width: 40; height: 40");
    floor.setAttribute("rotation", "-90 0 0");
    floor.setAttribute("material", "color: #11161f; shader: flat");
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

    // Menú + HUD de sesión
    scene.appendChild(buildMenu());
    scene.appendChild(buildHud());

    // Rig: cámara + manos + cursor de mouse (para clics en escritorio)
    const rig = document.createElement("a-entity");
    rig.setAttribute("id", "vr-rig");
    const cam = document.createElement("a-camera");
    cam.setAttribute("position", "0 1.6 0");
    cam.setAttribute("wasd-controls", "acceleration: 25");
    const mouseCursor = document.createElement("a-entity");
    mouseCursor.setAttribute("cursor", "rayOrigin: mouse");
    mouseCursor.setAttribute("raycaster", "objects: .clickable");
    cam.appendChild(mouseCursor);
    rig.appendChild(cam);

    ["left", "right"].forEach((hand) => {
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

  /* ---------------- Sesión desde VR ---------------- */
  function startFromVR() {
    const operator = localStorage.getItem("davinci_last_operator") || "Invitado";
    App.sessionApi.start(operator, selectedTask);
  }
  function finishFromVR() {
    App.sessionApi.finish("completed");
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

  // Sincronizar menú/HUD con el estado de la sesión y el cronómetro
  App.bus.on("session-state", (st) => {
    if (!document.querySelector("#oculusScene a-scene")) return;
    if (st === "active") { showMenu(false); showHud(true); }
    else { showHud(false); showMenu(true); }
  });
  App.bus.on("session-tick", (ms) => {
    const el = document.getElementById("vrHudTimer");
    if (el) el.setAttribute("text", "value", App.fmtDur(ms));
  });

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
