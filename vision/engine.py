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

from . import config as cfgmod
from .detector import ColorRingDetector, RingTracker, SideView, TopView
from .events import PegTransferFSM
from .kinematics import (
    TrajectoryRecorder,
    bimanual_score,
    economy_of_motion,
    path_length,
    smoothness_score,
)
from .metrics import compute_score

logger = logging.getLogger("vision.engine")

WORKER_HZ = 12  # frecuencia de procesamiento de frames (independiente del stream)


class MetricsEngine:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.roles = cfg.get("cameras", {})          # {"top": "general1", "side": "general2"}
        self.detector = ColorRingDetector(cfg)
        self.top = TopView(cfg)
        self.side = SideView(cfg)

        self.active = False
        self.session_id = None
        self.target_sec = 300.0
        self._t0 = None

        self._frames = {}                            # canal -> (frame, t) mas reciente
        self._frames_lock = threading.Lock()
        self.recorders = {}                          # brazo -> TrajectoryRecorder
        self.tracker = None
        self.fsm = PegTransferFSM(cfg)
        self._last_z = None
        self._worker = None

        if not self.top.calibrated:
            logger.warning("Vision SIN calibrar (falta homografia): corre calibrate.py. "
                           "Las metricas de telemetria funcionan igual.")

    # ------------------------------------------------------------------ carga
    @classmethod
    def load(cls, config_path) -> "MetricsEngine":
        return cls(cfgmod.load(Path(config_path)))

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
        self.tracker = RingTracker(self.cfg.get("n_rings", 6))
        self.fsm.start(self._t0)
        self._last_z = None
        self.active = True
        if self._worker is None or not self._worker.is_alive():
            self._worker = threading.Thread(target=self._worker_loop, daemon=True)
            self._worker.start()
        logger.info(f"Sesion de evaluacion iniciada: {self.session_id} "
                    f"(objetivo {self.target_sec:.0f}s)")

    def _stop(self) -> dict:
        self.active = False
        metrics = self._compute_final()
        score = compute_score(metrics, self.target_sec, self.cfg.get("weights", {}))
        logger.info(f"Sesion {self.session_id} finalizada: score={score['total']} {metrics}")
        return {
            "type": "metrics_final",
            "data": {
                "id": self.session_id,
                "metrics": metrics,
                "score": score,
                "events": list(self.fsm.events),
                "transfers": self.fsm.transfers,
            },
        }

    # --------------------------------------------------------- ingesta de datos
    def offer_frame(self, channel: str, frame, t: float | None = None):
        """Barato y sin bloqueo: solo guarda el frame mas reciente por canal."""
        if not self.active or channel not in (self.roles.get("top"), self.roles.get("side")):
            return
        with self._frames_lock:
            self._frames[channel] = (frame, t or time.time())

    def ingest_telemetry(self, arm: str, pos: dict, t: float | None = None):
        if not self.active:
            return
        rec = self.recorders.get(arm)
        if rec is None:
            rec = self.recorders[arm] = TrajectoryRecorder()
        rec.add(t or time.time(), pos)

    # -------------------------------------------------------------- worker CV
    def _grip_closed(self) -> dict:
        thr = self.cfg.get("gripper_closed_below", 35.0)
        out = {}
        for arm, rec in self.recorders.items():
            g = rec.last_gripper()
            out[arm] = g is not None and g < thr
        return out

    def _worker_loop(self):
        period = 1.0 / WORKER_HZ
        while True:
            if not self.active:
                time.sleep(0.2)
                continue
            t = time.time()
            with self._frames_lock:
                top = self._frames.pop(self.roles.get("top"), None)
                side = self._frames.pop(self.roles.get("side"), None)
            try:
                if top is not None:
                    pts = self.detector.detect(top[0])
                    self.tracker.update(self.top.to_cm(pts), top[1])
                if side is not None:
                    self._last_z = self.side.height_cm(self.detector.detect(side[0]))
                self.fsm.tick(t, self.tracker, self._last_z, self._grip_closed())
            except Exception as e:
                logger.error(f"Error en worker de vision: {e}")
            time.sleep(max(0.0, period - (time.time() - t)))

    # ------------------------------------------------------------- metricas
    def _compute_final(self) -> dict:
        elapsed = time.time() - self._t0 if self._t0 else 0.0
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

        return {
            "completionTimeSec": round(elapsed),
            "economyOfMotion": round(sum(economies) / len(economies), 1) if economies else None,
            "pathLengthTotal": round(total_path, 2) if total_path is not None else None,
            "smoothness": round(sum(smooths) / len(smooths), 1) if smooths else None,
            "bimanualSync": round(bim, 1) if bim is not None else None,
            "errors": self.fsm.errors,
        }

    def live_snapshot(self) -> dict | None:
        """Metricas parciales (~1 Hz) para el panel en vivo del navegador."""
        if not self.active:
            return None
        elapsed = time.time() - self._t0 if self._t0 else 0.0
        total_path = sum(r.path_length_so_far() for r in self.recorders.values())
        return {
            "id": self.session_id,
            "completionTimeSec": round(elapsed),
            "pathLengthTotal": round(total_path, 2),
            "errors": self.fsm.errors,
            "transfers": self.fsm.transfers,
        }
