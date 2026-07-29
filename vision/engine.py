"""MetricsEngine: orquesta la evaluacion de una sesion de Peg Transfer.

Integracion con follower_webrtc.py (no bloquea la teleoperacion):
  - offer_frame(canal, frame_bgr): llamado desde CameraTrack.recv (solo guarda la
    referencia al ultimo frame; el procesamiento ocurre en un hilo worker aparte).
  - ingest_telemetry(brazo, posiciones): llamado desde el bucle de telemetria.
  - handle_session(msg): mensajes {"type":"session","action":"start"|"stop",...}
    que llegan por el DataChannel. En "stop" calcula y devuelve las metricas
    finales listas para enviarse al navegador.
  - live_snapshot(): metricas parciales para emitir ~1 Hz durante la sesion.
"""

import logging
import threading
import time
from pathlib import Path

import numpy as np

import cv2

from . import config as cfgmod
from .detector import ArucoBoard, ColorRingDetector, RingTracker, SideView, TopView, WristGraspDetector
from .events import PegTransferKinematic
from .kinematics import (
    TrajectoryRecorder,
    bimanual_parts,
    bimanual_score,
    economy_of_motion,
    ldlj,
    path_length,
    smoothness_score,
    submovement_density,
)
from .metrics import compute_score
from .recorder import SessionRecorder

logger = logging.getLogger("vision.engine")

WORKER_HZ = 12  # frecuencia de procesamiento de frames (independiente del stream)


class MetricsEngine:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.roles = cfg.get("cameras", {})          # {"top": ..., "side": ..., "wrist_left/right": ...}
        self.detector = ColorRingDetector(cfg)
        self.top = TopView(cfg)
        self.side = SideView(cfg)
        self.aruco = ArucoBoard(cfg)                 # homografia automatica (si hay marcadores)
        # Agarre por camara de muñeca (robusto al bus serial). Mapea el CANAL de cada
        # muñeca -> nombre de brazo, para saber que 'holding' pertenece a que brazo.
        self.wrist = WristGraspDetector(cfg)
        self.grasp_source = cfg.get("grasp_source", "wrist")
        self._wrist_arm = {}                         # canal -> "left"/"right"
        if self.roles.get("wrist_left"):
            self._wrist_arm[self.roles["wrist_left"]] = "left"
        if self.roles.get("wrist_right"):
            self._wrist_arm[self.roles["wrist_right"]] = "right"
        self._holding = {}                           # brazo -> bool (aro sujeto, por muñeca)
        self._wrist_annot = {}                       # canal -> (holding, frac, blob)

        self.active = False
        self.session_id = None
        self.target_sec = 300.0
        self._t0 = None

        self._frames = {}                            # canal -> (frame, t) mas reciente
        self._frames_lock = threading.Lock()
        self.recorders = {}                          # brazo -> TrajectoryRecorder
        self.tracker = RingTracker(cfg.get("n_rings", 6))
        self.fsm = PegTransferKinematic(cfg)
        self._last_z = None
        self._worker = None

        # Overlay de depuracion: cuando esta activo, el worker corre aunque no haya
        # sesion y annotate() dibuja lo detectado sobre el video saliente.
        self.debug = False
        self._annot = {"top": None, "side": None}    # ultimo resultado por rol

        # Grabacion de sesiones (opcional; se activa con enable_recording()).
        self.recorder = None

        if not self.top.calibrated:
            logger.warning("Vision SIN calibrar (falta homografia): corre calibrate.py. "
                           "Las metricas de telemetria funcionan igual.")

    # ------------------------------------------------------------------ carga
    @classmethod
    def load(cls, config_path) -> "MetricsEngine":
        return cls(cfgmod.load(Path(config_path)))

    def enable_recording(self, root, quality: int = 80):
        """Graba cada sesion (frames procesados + telemetria) en `root` para poder
        reproducirla offline con vision/replay.py."""
        self.recorder = SessionRecorder(root, quality=quality)
        logger.info(f"Grabacion de sesiones ACTIVADA en {root}")

    # ------------------------------------------------------- ciclo de sesion
    def handle_session(self, msg: dict) -> dict | None:
        action = msg.get("action")
        if action == "start":
            if self.active and msg.get("id") == self.session_id:
                return None  # broadcast duplicado (llega por varios canales)
            self._start(msg)
            return None
        if action == "stop":
            if not self.active or msg.get("id") != self.session_id:
                return None
            return self._stop()
        return None

    def _start(self, msg: dict):
        self.session_id = msg.get("id")
        self.target_sec = float(msg.get("targetSec") or 300.0)
        self._t0 = time.time()
        self.recorders = {}
        # Descarta los frames que quedaron sin procesar de una sesion anterior: el worker los
        # consumiria con su timestamp VIEJO, inflando la duracion medida (se vio un replay de
        # 227 s para una sesion de 80) y fijando el baseline con una imagen antigua del tablero.
        with self._frames_lock:
            self._frames.clear()
        self.tracker = RingTracker(self.cfg.get("n_rings", 6))
        self.fsm.start(self._t0)
        self._last_z = None
        self.active = True
        if self.recorder is not None:
            if self.recorder.active:          # sesion anterior sin cerrar: no encadenar datos
                self.recorder.stop()
            self.recorder.start(self.session_id, self.cfg, self.roles)
        if self._worker is None or not self._worker.is_alive():
            self._worker = threading.Thread(target=self._worker_loop, daemon=True)
            self._worker.start()
        logger.info(f"Sesion de evaluacion iniciada: {self.session_id} "
                    f"(objetivo {self.target_sec:.0f}s)")

    def _stop(self, now: float | None = None) -> dict:
        self.active = False
        metrics = self._compute_final(now)
        score = compute_score(metrics, self.target_sec, self.cfg)
        result = {
            "id": self.session_id,
            "metrics": metrics,
            "score": score,
            "events": list(self.fsm.events),
            "transfers": self.fsm.transfers,
        }
        if self.recorder is not None and self.recorder.active:
            self.recorder.set_result({"metrics": metrics, "score": score})
            self.recorder.stop()
        logger.info(f"Sesion {self.session_id} finalizada: score={score['total']} {metrics}")
        return {"type": "metrics_final", "data": result}

    # --------------------------------------------------------- ingesta de datos
    def offer_frame(self, channel: str, frame, t: float | None = None):
        """Barato y sin bloqueo: solo guarda el frame mas reciente por canal.
        Se copia el frame porque annotate() dibuja sobre el original despues."""
        if not (self.active or self.debug):
            return
        wanted = (self.roles.get("top"), self.roles.get("side"),
                  self.roles.get("wrist_left"), self.roles.get("wrist_right"))
        if channel not in wanted:
            return
        with self._frames_lock:
            self._frames[channel] = (frame.copy(), t or time.time())

    def ingest_telemetry(self, arm: str, pos: dict, t: float | None = None):
        # En modo debug tambien se ingiere (para ver grips/estado en el overlay),
        # pero solo durante una sesion cuentan las metricas finales.
        if not (self.active or self.debug):
            return
        t = t or time.time()
        rec = self.recorders.get(arm)
        if rec is None:
            rec = self.recorders[arm] = TrajectoryRecorder()
        rec.add(t, pos)
        if self.recorder is not None:
            self.recorder.add_telemetry(arm, pos, t)

    # -------------------------------------------------------------- worker CV
    def _is_closed(self, v) -> bool:
        """True si el gripper esta cerrado. Soporta ambas direcciones:
        - gripper_closed_above: cerrado cuando v > umbral (gripper que sube al cerrar)
        - gripper_closed_below (default): cerrado cuando v < umbral"""
        if v is None:
            return False
        above = self.cfg.get("gripper_closed_above")
        if above is not None:
            return v > above
        return v < self.cfg.get("gripper_closed_below", 35.0)

    def _grip_values(self) -> dict:
        """Valor crudo del gripper por brazo (para calibrar el umbral desde el overlay)."""
        return {arm: rec.last_gripper() for arm, rec in self.recorders.items()}

    def _motor_effort(self, rec) -> bool | None:
        """True/False si el motor del gripper esta FORZADO (sujetando algo), o None si no
        hay umbrales configurados / no llegan los sensores. Al cerrar sobre un aro el motor
        no alcanza su posicion objetivo: sube la corriente y salta la alarma (LED rojo)."""
        if rec is None:
            return None
        thr = self.cfg.get("grasp_min_current")
        mask = self.cfg.get("grasp_status_mask")
        hits = []
        if thr is not None:
            cur = rec.last_sensor("current")
            if cur is not None:
                hits.append(cur >= thr)
        if mask is not None:
            stat = rec.last_sensor("status")
            if stat is not None:
                hits.append(bool(int(stat) & int(mask)))
        return any(hits) if hits else None

    def _arms_state(self) -> dict:
        """Estado que consume la FSM: {brazo: {"closed": bool, "load": float|None}}.
        'closed' es la señal de AGARRE, segun cfg.grasp_source:
          - "wrist"  : la camara de muñeca ve un aro sujeto (no depende del bus serial).
          - "motor"  : pinza cerrada Y motor forzado (corriente/alarma). Si no hay umbrales
                       configurados o no llegan los sensores, cae a solo-posicion.
          - "gripper": solo la posicion del gripper (por defecto)."""
        arms = set(self.recorders) | set(self._wrist_arm.values())
        out = {}
        for arm in arms:
            rec = self.recorders.get(arm)
            if self.grasp_source == "wrist":
                closed = self._holding.get(arm, False)
            else:
                closed = self._is_closed(rec.last_gripper()) if rec else False
                if self.grasp_source == "motor" and closed:
                    effort = self._motor_effort(rec)
                    if effort is not None:
                        closed = effort
            out[arm] = {"closed": closed}
        return out

    def _worker_loop(self):
        period = 1.0 / WORKER_HZ
        while True:
            if not (self.active or self.debug):
                time.sleep(0.2)
                continue
            t = time.time()
            with self._frames_lock:
                top = self._frames.pop(self.roles.get("top"), None)
                side = self._frames.pop(self.roles.get("side"), None)
                wrists = {ch: self._frames.pop(ch, None) for ch in self._wrist_arm}
            try:
                self._process_cycle(t, top, side, wrists, record=True)
            except Exception as e:
                logger.error(f"Error en worker de vision: {e}")
            time.sleep(max(0.0, period - (time.time() - t)))

    def _process_cycle(self, t, top, side, wrists, record: bool = False):
        """UN ciclo de procesamiento de vision. Lo usan tanto el worker en vivo como el
        replay offline (vision/replay.py), para que reproducir una grabacion de exactamente
        el mismo resultado que la sesion original. Cada argumento de frame es (frame, t) o None.
        """
        wrists = wrists or {}
        rec = self.recorder if (record and self.recorder is not None and self.recorder.active) else None
        if rec is not None:   # graba lo que se va a procesar (frames limpios, sin overlay)
            # Solo los canales que la evaluacion USA. Con grasp_source="motor" el agarre sale
            # de la corriente del gripper, asi que las camaras de muñeca no influyen en nada:
            # grabarlas triplicaba la escritura a disco y provocaba descartes de frames (la
            # cola tiene tope), y un frame descartado hace que el replay procese menos ciclos
            # que la sesion en vivo y no la reproduzca fielmente.
            if self.grasp_source == "wrist":
                for ch, pkt in wrists.items():
                    if pkt is not None:
                        rec.add_frame(ch, pkt[0], pkt[1])
            if side is not None and self.side.calibrated:
                rec.add_frame(self.roles.get("side"), side[0], side[1])
            if top is not None:
                rec.add_frame(self.roles.get("top"), top[0], top[1])

        # Muñecas: aro sujeto por cada pinza (señal de agarre robusta al serial).
        # 'holding' es sticky: si no llega frame nuevo, se conserva el ultimo estado.
        for ch, pkt in wrists.items():
            if pkt is not None:
                arm = self._wrist_arm[ch]
                holding, frac, blob = self.wrist.detect(pkt[0])
                self._holding[arm] = holding
                self._wrist_annot[ch] = (holding, frac, blob)
        if side is not None:
            spts = self.detector.detect(side[0])
            self._last_z = self.side.height_cm(spts)
            self._annot["side"] = {
                "points": spts,
                "top_pt": min(spts, key=lambda p: p[1]) if spts else None,
                "z": self._last_z,
            }
        if top is not None:
            # Homografia automatica por ArUco (si detecta los 4 marcadores)
            aruco_res = self.aruco.update(top[0])
            if self.aruco.H is not None:
                self.top.set_homography(self.aruco.H)
            pts = self.detector.detect(top[0])
            self.tracker.update(self.top.to_cm(pts), top[1])
            self._annot["top"] = {
                "rings_px": pts,
                "tracks": {tid: tr["xy"] for tid, tr in self.tracker.tracks.items()},
                "aruco": aruco_res,
            }
            # El contador SOLO avanza con un frame cenital fresco y homografia lista
            # (evita fijar un estado inicial 'todo vacio' antes de ver los aros).
            if (self.active or self.debug) and self.top.calibrated:
                self.fsm.tick(t, self.tracker, self._arms_state(), self._last_z)

    # ------------------------------------------------------------- metricas
    def _per_transfer(self, arms: dict) -> list:
        """Metricas de CADA transferencia por separado, cortando las trayectorias por los
        instantes de colocacion. Un promedio de sesion esconde donde estuvo el problema:
        esto responde 'la transferencia 4 fue la floja', que es lo util para enseñar.

        Cada tramo va desde la colocacion anterior (o el inicio) hasta la colocacion: incluye
        alcanzar el aro, agarrarlo, llevarlo, el handoff y colocarlo."""
        out = []
        t_prev = self._t0
        for n, pl in enumerate(getattr(self.fsm, "placements", []), 1):
            t_end = pl["t"]
            econ, smooth, path = [], [], 0.0
            for T, P in arms.values():
                m = (T >= t_prev) & (T <= t_end)
                if int(np.count_nonzero(m)) < 10:
                    continue
                Ts, Ps = T[m], P[m]
                path += path_length(Ps)
                e, s = economy_of_motion(Ts, Ps), smoothness_score(Ts, Ps)
                if e is not None:
                    econ.append(e)
                if s is not None:
                    smooth.append(s)
            out.append({
                "n": n,
                "peg": pl["peg"],
                "durationSec": round(t_end - t_prev, 1),
                "pathLength": round(path, 2),
                "economyOfMotion": round(sum(econ) / len(econ), 1) if econ else None,
                "smoothness": round(sum(smooth) / len(smooth), 1) if smooth else None,
                "bimanual": pl["bimanual"],
                "grasps": pl["grasps"],
                "drops": pl["drops"],
                "regrasps": pl["regrasps"],
            })
            t_prev = t_end
        return out

    def _compute_final(self, now: float | None = None) -> dict:
        elapsed = (now or time.time()) - self._t0 if self._t0 else 0.0
        arms = {}
        for arm, rec in self.recorders.items():
            T, P, _ = rec.arrays()
            if T is not None:
                arms[arm] = (T, P)

        total_path = sum(path_length(P) for _, P in arms.values()) if arms else None
        economies = [economy_of_motion(T, P) for T, P in arms.values()]
        economies = [e for e in economies if e is not None]
        smooths = [smoothness_score(T, P) for T, P in arms.values()]
        smooths = [s for s in smooths if s is not None]

        bim = None
        if "left" in arms and "right" in arms:
            bim = bimanual_score(*arms["left"], *arms["right"])
            parts = bimanual_parts(*arms["left"], *arms["right"])
            if parts:
                logger.info(f"[CALIB bimanual] balance={parts[0]:.2f} "
                            f"solapamiento={parts[1]:.2f} -> {bim:.0f}/100")

        # Diagnostico de CALIBRACION (Paso 3): valores CRUDOS por brazo. Copia estas
        # lineas de la consola del follower al terminar cada sesion de prueba.
        for arm, (T, P) in arms.items():
            dens = submovement_density(T, P)
            hz = (len(T) - 1) / (T[-1] - T[0]) if len(T) > 1 and T[-1] > T[0] else 0.0
            if dens is not None:
                logger.info(
                    f"[CALIB {arm}] submov/s={dens:.2f} suavidad={smoothness_score(T, P):.0f} "
                    f"economia={economy_of_motion(T, P):.0f} muestras={len(T)} hz={hz:.1f} "
                    f"LDLJ={ldlj(T, P):.1f}(informativo)"
                )
            else:
                logger.info(f"[CALIB {arm}] datos insuficientes ({len(T)} muestras)")

        return {
            "completionTimeSec": round(elapsed),
            "economyOfMotion": round(sum(economies) / len(economies), 1) if economies else None,
            "pathLengthTotal": round(total_path, 2) if total_path is not None else None,
            "smoothness": round(sum(smooths) / len(smooths), 1) if smooths else None,
            "bimanualSync": round(bim, 1) if bim is not None else None,
            "transfers": self.fsm.transfers,
            "validTransfers": self.fsm.valid_transfers,
            "noHandoff": self.fsm.no_handoff,
            "handoffs": self.fsm.handoffs,
            "grasps": self.fsm.grasps,
            "drops": self.fsm.drops,
            "regrasps": self.fsm.regrasps,
            "errors": self.fsm.errors,
            "perTransfer": self._per_transfer(arms),
        }

    def live_snapshot(self) -> dict | None:
        """Metricas parciales (~1 Hz) para el panel en vivo del navegador."""
        if not self.active:
            return None
        elapsed = time.time() - self._t0 if self._t0 else 0.0
        total_path = sum(r.path_length_so_far() for r in self.recorders.values())
        n_rings = self.cfg.get("n_rings", 6)
        return {
            "id": self.session_id,
            "completionTimeSec": round(elapsed),
            "pathLengthTotal": round(total_path, 2),
            "errors": self.fsm.errors,
            "transfers": self.fsm.transfers,
            "validTransfers": self.fsm.valid_transfers,
            "handoffs": self.fsm.handoffs,
            # Auto-fin: cuando los n_rings aros ya estan colocados. Cuenta las COLOCACIONES,
            # no solo las validas: la tarea fisica termina igual aunque alguna se haya hecho
            # sin handoff — esos fallos de tecnica bajan el score, no dejan la sesion colgada
            # esperando una transferencia que ya no va a ocurrir.
            "done": self.fsm.transfers >= n_rings,
        }

    def status_snapshot(self) -> dict | None:
        """Estado del tablero para el panel de preparacion del navegador (antes de iniciar).
        Solo hay datos si el worker esta corriendo, es decir con el overlay de debug activo o
        con una sesion en curso; si no, devuelve None y la consola lo indica."""
        if not (self.active or self.debug):
            return None
        left, right = self.fsm.side_counts()
        n = self.cfg.get("n_rings", 6)
        return {
            "calibrated": bool(self.top.calibrated),
            "aruco": bool(self.aruco.enabled and self.aruco.H is not None),
            "ringsLeft": left,
            "ringsRight": right,
            "nRings": n,
            "origin": getattr(self.fsm, "origin_label", ""),
            # Listo = tablero localizado y todos los aros vistos en un mismo lado.
            "ready": bool(self.top.calibrated and max(left, right) >= n),
        }

    # ------------------------------------------------- overlay de depuracion
    def set_debug(self, on: bool):
        """Activa/desactiva el overlay. Arranca el worker si hace falta (permite
        depurar la deteccion sin tener una sesion de evaluacion activa)."""
        self.debug = bool(on)
        if self.debug:
            # Baseline limpio: al activar debug (sin sesion) resetea el contador para
            # que el estado inicial de los postes se fije de nuevo.
            if not self.active:
                self.fsm.start(time.time())
                with self._frames_lock:      # descarta frames viejos (ver _start)
                    self._frames.clear()
            # Nota: el modo debug NO graba. Solo se graban las SESIONES: el overlay suele
            # dejarse encendido un rato largo (ajustar el tablero, comprobar la deteccion) y
            # eso llenaba el disco con grabaciones que nunca se reproducen (~1.5 MB/s).
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._worker_loop, daemon=True)
                self._worker.start()
        logger.info(f"Overlay de depuracion: {'ON' if self.debug else 'OFF'}")

    def annotate(self, channel: str, frame):
        """Dibuja sobre el frame SALIENTE lo que el detector esta viendo.
        Se llama desde CameraTrack.recv; barato (usa resultados cacheados del worker)."""
        if not self.debug:
            return
        try:
            if channel == self.roles.get("top"):
                self._draw_top(frame)
            elif channel == self.roles.get("side"):
                self._draw_side(frame)
            elif channel in self._wrist_arm:
                self._draw_wrist(frame, channel)
        except Exception as e:
            logger.debug(f"annotate: {e}")

    def _draw_wrist(self, frame, channel):
        """Overlay de la camara de muñeca: marca el aro sujeto y el % de area (para calibrar
        wrist_grasp_area_frac) y si esta SUJETO."""
        arm = self._wrist_arm.get(channel, "?")
        holding, frac, blob = self._wrist_annot.get(channel, (False, 0.0, None))
        h = frame.shape[0]
        # linea del umbral de altura (el aro sujeto debe estar por debajo)
        y_line = int(self.wrist.min_y_frac * h)
        cv2.line(frame, (0, y_line), (frame.shape[1], y_line), (255, 200, 0), 1)
        if blob is not None:
            cx, cy, a = blob
            col = (0, 220, 0) if holding else (255, 0, 255)
            cv2.circle(frame, (int(cx), int(cy)), 16, col, 3)
        state = "SUJETO" if holding else "vacio"
        self._draw_status_panel(frame, [
            # Sin acentos ni 'ñ': la fuente de OpenCV es ASCII y los dibuja como '??'.
            f"muneca {arm.upper()}: {state}   area={frac * 100:.1f}%  (umbral {self.wrist.area_frac * 100:.0f}%)",
        ], color=(0, 220, 0) if holding else (0, 255, 255))

    @staticmethod
    def _ip(p):
        return (int(round(p[0])), int(round(p[1])))

    @staticmethod
    def _draw_status_panel(frame, lines, color=(0, 255, 255)):
        """Franja oscura semitransparente arriba + texto de una sola pasada (antialias).
        Legible sobre cualquier fondo y sin el 'doble' que produce el contorno negro."""
        if not lines:
            return
        panel_h = min(12 + len(lines) * 22, frame.shape[0])
        strip = frame[0:panel_h]
        strip[:] = (strip * 0.35).astype(np.uint8)   # oscurece la franja (vista in-place)
        for i, txt in enumerate(lines):
            cv2.putText(frame, txt, (8, 24 + i * 22), cv2.FONT_HERSHEY_SIMPLEX,
                        0.55, color, 1, cv2.LINE_AA)

    def _draw_top(self, frame):
        board = self.cfg.get("board", {})
        w_cm, h_cm = board.get("width_cm", 30.0), board.get("height_cm", 20.0)
        mid_x = board.get("midline_x_cm", w_cm / 2)
        place_r = self.cfg.get("place_radius_cm", 2.5)

        # Contorno del tablero (ambar) y linea media (cian)
        corners = self.top.to_px([(0, 0), (w_cm, 0), (w_cm, h_cm), (0, h_cm)])
        cv2.polylines(frame, [np.array(corners, np.int32)], True, (0, 180, 255), 2)
        mid = self.top.to_px([(mid_x, 0), (mid_x, h_cm)])
        cv2.line(frame, self._ip(mid[0]), self._ip(mid[1]), (255, 200, 0), 2)

        # Postes con su radio de colocacion. OCUPADO = relleno verde ; vacio = solo contorno.
        occupied = getattr(self.fsm, "occupied", [])
        for i, peg in enumerate(board.get("pegs", [])):
            c = self.top.to_px([tuple(peg)])[0]
            edge = self.top.to_px([(peg[0] + place_r, peg[1])])[0]
            r_px = max(3, int(round(abs(edge[0] - c[0]))))
            occ = i < len(occupied) and occupied[i]
            cv2.circle(frame, self._ip(c), r_px, (0, 220, 0), -1 if occ else 1)
            cv2.circle(frame, self._ip(c), 3, (0, 120, 0), -1)

        # Marcadores ArUco detectados (los dibuja OpenCV con su id)
        annot = self._annot.get("top") or {}
        aruco_res = annot.get("aruco")
        if aruco_res is not None:
            corners, ids = aruco_res
            if ids is not None and len(corners):
                try:
                    cv2.aruco.drawDetectedMarkers(frame, corners, ids)
                except Exception:
                    pass

        # Detecciones (magenta, visible sobre aros rojos) y tracks con id (blanco)
        for (x, y, _a) in annot.get("rings_px", []):
            cv2.circle(frame, (int(x), int(y)), 14, (255, 0, 255), 2)
        for tid, xy in annot.get("tracks", {}).items():
            p = self._ip(self.top.to_px([xy])[0])
            cv2.putText(frame, f"#{tid}", (p[0] + 12, p[1] - 12),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2)

        # Barra de estado
        above = self.cfg.get("gripper_closed_above")
        rule = f">{above:.0f}=cerrado" if above is not None else f"<{self.cfg.get('gripper_closed_below', 35.0):.0f}=cerrado"
        gv = self._grip_values()
        grasp = getattr(self.fsm, "_grasp", {})  # agarre confirmado por brazo

        def gtxt(arm):
            v = gv.get(arm)
            if v is None:
                return f"{arm[0].upper()}=--"
            mark = "*" if grasp.get(arm) else " "  # * = agarre confirmado
            return f"{arm[0].upper()}={v:.0f}({'C' if self._is_closed(v) else 'O'}){mark}"

        if self.aruco.enabled and self.aruco.H is not None:
            calib = "ArUco OK"
        elif self.top.calibrated:
            calib = "CAL manual"
        else:
            calib = "SIN CALIBRAR (busca ArUco)" if self.aruco.enabled else "SIN CALIBRAR (escala aprox)"
        lc, rc = self.fsm.side_counts() if hasattr(self.fsm, "side_counts") else (0, 0)
        if self.grasp_source == "wrist":
            def htxt(arm):
                return f"{arm[0].upper()}={'SUJETO' if self._holding.get(arm) else 'vacio'}"
            grasp_line = f"agarre por MUNECA:  {htxt('left')}  {htxt('right')}"
        elif self.grasp_source == "motor":
            # Valores CRUDOS de los sensores para calibrar grasp_min_current/status_mask
            def mtxt(arm):
                rec = self.recorders.get(arm)
                if rec is None:
                    return f"{arm[0].upper()}=--"
                v, cur, st = rec.last_gripper(), rec.last_sensor("current"), rec.last_sensor("status")
                grasped = self._arms_state().get(arm, {}).get("closed")
                return (f"{arm[0].upper()}={'--' if v is None else f'{v:.0f}'}"
                        f"({'C' if self._is_closed(v) else 'O'}) "
                        f"cur={'--' if cur is None else f'{cur:.0f}'} "
                        f"st={'--' if st is None else f'{int(st)}'}{'*' if grasped else ''}")
            thr, mask = self.cfg.get("grasp_min_current"), self.cfg.get("grasp_status_mask")
            sin_cal = " SIN CALIBRAR(solo pos)" if thr is None and mask is None else ""
            grasp_line = f"agarre por MOTOR: {mtxt('left')} {mtxt('right')}{sin_cal}"
        else:
            grasp_line = f"grip {gtxt('left')} {gtxt('right')}  (cerrado {rule})"
        # Marca el lado de ORIGEN (donde arrancaron los aros): colocar ahi no cuenta.
        org = getattr(self.fsm, "origin_label", "")
        li = f"{lc}{'(orig)' if org == 'IZQ' else ''}"
        ri = f"{rc}{'(orig)' if org == 'DER' else ''}"
        lines = [
            f"[{calib}]  aros IZQ={li} DER={ri}   COLOC={self.fsm.transfers} "
            f"(validas={self.fsm.valid_transfers} sin_handoff={self.fsm.no_handoff})",
            f"handoffs={self.fsm.handoffs}  agarres={self.fsm.grasps}  caidas={self.fsm.drops} "
            f"reagarres={self.fsm.regrasps}   sesion={'SI' if self.active else 'no(debug)'}",
            grasp_line,
        ]
        # Franja oscura de fondo + texto de UNA sola pasada (antialias). Antes se
        # dibujaba dos veces (contorno negro + relleno amarillo); la compresion de
        # video lo mostraba "doble" (fantasma azul). Ahora se ve limpio y legible.
        self._draw_status_panel(frame, lines)

    def _draw_side(self, frame):
        annot = self._annot.get("side") or {}
        w = frame.shape[1]

        if self.side.calibrated:
            ty = int(round(self.side.table_y))
            lift_y = int(round(self.side.table_y - self.cfg.get("lift_z_cm", 2.0) * self.side.px_per_cm))
            cv2.line(frame, (0, ty), (w, ty), (0, 180, 255), 2)           # mesa (ambar)
            cv2.line(frame, (0, lift_y), (w, lift_y), (255, 200, 0), 1)   # umbral lift (cian)
            cv2.putText(frame, "mesa", (8, ty - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 180, 255), 1)
            cv2.putText(frame, "lift", (8, lift_y - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255, 200, 0), 1)
        else:
            cv2.putText(frame, "LATERAL SIN CALIBRAR (sin altura Z)", (8, 22),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 0, 255), 2)

        for (x, y, _a) in annot.get("points", []):
            cv2.circle(frame, (int(x), int(y)), 12, (255, 0, 255), 2)
        tp = annot.get("top_pt")
        if tp is not None:
            cv2.drawMarker(frame, (int(tp[0]), int(tp[1])), (255, 255, 255),
                           cv2.MARKER_CROSS, 16, 2)
        z = annot.get("z")
        cv2.putText(frame, f"z = {'-' if z is None else f'{z:.1f} cm'}",
                    (8, frame.shape[0] - 12), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 0), 3)
        cv2.putText(frame, f"z = {'-' if z is None else f'{z:.1f} cm'}",
                    (8, frame.shape[0] - 12), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 1)
