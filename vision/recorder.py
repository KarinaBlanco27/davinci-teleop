"""Grabacion de sesiones: guarda los frames que PROCESA el motor de vision junto con
la telemetria, con timestamps, para poder REPRODUCIR la sesion offline.

Por que existe: depurar el modulo de vision exigia repetir la tarea fisicamente en cada
iteracion, sin poder comparar dos versiones sobre los mismos datos. Con una grabacion se
reprocesa la misma sesion tras cambiar umbrales o logica y se comparan resultados en
segundos (ver vision/replay.py). Ademas, las grabaciones son el dataset base para entrenar
un detector aprendido mas adelante.

Formato (una carpeta por sesion):
    manifest.json    metadatos, copia del config usado y resultado final
    frames.jsonl     {"t":..., "channel":..., "file":...}   (un renglon por frame)
    telemetry.jsonl  {"t":..., "arm":..., "pos":{...}}
    <canal>/000000.jpg ...

La escritura corre en un HILO aparte con cola acotada: si el disco no da abasto se
descartan frames (y se cuentan) en vez de frenar el motor de vision o la teleoperacion.
"""

import json
import logging
import queue
import re
import threading
import time
from datetime import datetime
from pathlib import Path

import cv2

logger = logging.getLogger("vision.recorder")

_STOP = object()


def _safe(name: str) -> str:
    """Nombre de canal utilizable como carpeta."""
    return re.sub(r"[^A-Za-z0-9_.-]", "_", str(name))


class SessionRecorder:
    def __init__(self, root, quality: int = 80, queue_max: int = 120):
        self.root = Path(root)
        self.quality = int(quality)
        self.queue_max = int(queue_max)
        self.dir = None
        self._q = None
        self._thread = None
        self._manifest = {}
        self._counts = {}
        self._dropped = 0
        self._n_tel = 0
        self._t_first = None
        self._t_last = None

    @property
    def active(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    # ------------------------------------------------------------------ ciclo
    def start(self, session_id, cfg: dict | None = None, roles: dict | None = None):
        if self.active:
            return self.dir
        self.dir = self.root / _safe(session_id)
        self.dir.mkdir(parents=True, exist_ok=True)
        self._counts, self._dropped, self._n_tel = {}, 0, 0
        self._t_first = self._t_last = None
        self._manifest = {
            "session_id": str(session_id),
            "started_at": time.time(),
            "started_at_iso": datetime.now().isoformat(timespec="seconds"),
            "cameras": dict(roles or {}),
            "jpeg_quality": self.quality,
            "config": cfg,
        }
        self._write_manifest()
        self._q = queue.Queue(maxsize=self.queue_max)
        self._thread = threading.Thread(target=self._writer, daemon=True)
        self._thread.start()
        logger.info(f"Grabando sesion en {self.dir}")
        return self.dir

    def set_result(self, result: dict):
        """Guarda el resultado final (metricas/score) para poder comparar el replay
        contra lo que el sistema calculo en vivo."""
        self._manifest["result"] = result

    def stop(self):
        if not self.active:
            return None
        self._q.put(_STOP)
        self._thread.join(timeout=15.0)
        self._thread = None
        d = self.dir
        dur = (self._t_last - self._t_first) if (self._t_first and self._t_last) else 0.0
        mb = sum(f.stat().st_size for f in d.rglob("*.jpg")) / 1e6 if d else 0.0
        self._manifest.update({
            "duration_s": round(dur, 2),
            "frames": dict(self._counts),
            "telemetry_samples": self._n_tel,
            "dropped": self._dropped,
            "size_mb": round(mb, 1),
        })
        self._write_manifest()
        logger.info(
            f"Grabacion terminada: {d}  ({dur:.0f}s, "
            f"{sum(self._counts.values())} frames, {mb:.0f} MB"
            + (f", {self._dropped} descartados por disco lento)" if self._dropped else ")")
        )
        return d

    # ----------------------------------------------------------------- ingesta
    def add_frame(self, channel, frame, t):
        """No bloquea: si la cola esta llena descarta el frame (y lo cuenta)."""
        if not self.active or frame is None or channel is None:
            return
        try:
            self._q.put_nowait(("f", _safe(channel), frame, float(t)))
        except queue.Full:
            self._dropped += 1

    def add_telemetry(self, arm, pos: dict, t):
        if not self.active:
            return
        try:
            self._q.put_nowait(("t", str(arm), dict(pos), float(t)))
        except queue.Full:
            self._dropped += 1

    # ------------------------------------------------------------------ interno
    def _track_time(self, t):
        if self._t_first is None:
            self._t_first = t
        self._t_last = t

    def _write_manifest(self):
        try:
            with open(self.dir / "manifest.json", "w", encoding="utf-8") as f:
                json.dump(self._manifest, f, indent=2, ensure_ascii=False)
        except Exception as e:
            logger.error(f"No se pudo escribir el manifest: {e}")

    def _writer(self):
        enc = [int(cv2.IMWRITE_JPEG_QUALITY), self.quality]
        try:
            with open(self.dir / "frames.jsonl", "w", encoding="utf-8") as ff, \
                 open(self.dir / "telemetry.jsonl", "w", encoding="utf-8") as tf:
                while True:
                    item = self._q.get()
                    if item is _STOP:
                        break
                    try:
                        if item[0] == "f":
                            _, channel, frame, t = item
                            n = self._counts.get(channel, 0)
                            if n == 0:
                                (self.dir / channel).mkdir(parents=True, exist_ok=True)
                            self._counts[channel] = n + 1
                            rel = f"{channel}/{n:06d}.jpg"
                            cv2.imwrite(str(self.dir / rel), frame, enc)
                            ff.write(json.dumps({"t": t, "channel": channel, "file": rel}) + "\n")
                        else:
                            _, arm, pos, t = item
                            tf.write(json.dumps({"t": t, "arm": arm, "pos": pos}) + "\n")
                            self._n_tel += 1
                        self._track_time(t)
                    except Exception as e:
                        logger.error(f"Error grabando un dato: {e}")
        except Exception as e:
            logger.error(f"Error abriendo los archivos de grabacion: {e}")
