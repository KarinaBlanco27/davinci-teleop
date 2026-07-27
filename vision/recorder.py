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


def _safe(name: str) -> str:
    """Nombre de canal utilizable como carpeta."""
    return re.sub(r"[^A-Za-z0-9_.-]", "_", str(name))


def _write_json(path: Path, data: dict):
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
    except Exception as e:
        logger.error(f"No se pudo escribir {path.name}: {e}")


class SessionRecorder:
    def __init__(self, root, quality: int = 80, queue_max: int = 120):
        self.root = Path(root)
        self.quality = int(quality)
        self.queue_max = int(queue_max)
        self.dir = None
        self._q = None
        self._thread = None
        self._last_thread = None
        self._done = None
        self._state = None       # estado propio de la grabacion en curso

    @property
    def active(self) -> bool:
        return self._thread is not None

    # ------------------------------------------------------------------ ciclo
    def start(self, session_id, cfg: dict | None = None, roles: dict | None = None):
        if self.active:
            return self.dir
        self.dir = self.root / _safe(session_id)
        self.dir.mkdir(parents=True, exist_ok=True)
        base = {
            "session_id": str(session_id),
            "started_at": time.time(),
            "started_at_iso": datetime.now().isoformat(timespec="seconds"),
            "cameras": dict(roles or {}),
            "jpeg_quality": self.quality,
            "config": cfg,
        }
        _write_json(self.dir / "manifest.json", base)
        # El estado vive en un dict POR GRABACION (no en self): si se cierra una y se abre
        # otra enseguida, el hilo que aun vacia la anterior sigue escribiendo en SU carpeta.
        self._state = {"dir": self.dir, "base": base, "dropped": 0, "result": None}
        self._q = queue.Queue(maxsize=self.queue_max)
        self._done = threading.Event()
        self._thread = threading.Thread(
            target=_writer_loop, args=(self._q, self._done, self._state, self.quality), daemon=True)
        self._thread.start()
        logger.info(f"Grabando sesion en {self.dir}")
        return self.dir

    def set_result(self, result: dict):
        """Guarda el resultado final (metricas/score) para poder comparar el replay
        contra lo que el sistema calculo en vivo."""
        if self._state is not None:
            self._state["result"] = result

    def stop(self):
        """NO bloquea: solo avisa al hilo escritor, que termina de vaciar la cola y escribe
        el manifest final por su cuenta. Es importante porque stop() se invoca desde el event
        loop de asyncio (mensaje de fin de sesion) y bloquearlo ahi tumba WebRTC."""
        if not self.active:
            return None
        d = self.dir
        self._done.set()
        self._last_thread = self._thread
        self._thread = None      # active=False de inmediato: deja de aceptar datos nuevos
        self._q = None
        self._state = None
        return d

    def join(self, timeout: float = 20.0) -> bool:
        """Espera a que el hilo escritor termine de volcar todo a disco. Para tests o un
        cierre ordenado. NO llamar desde el event loop de asyncio (ver stop())."""
        th = getattr(self, "_last_thread", None)
        if th is None:
            return True
        th.join(timeout=timeout)
        return not th.is_alive()

    # ----------------------------------------------------------------- ingesta
    def add_frame(self, channel, frame, t):
        """No bloquea: si la cola esta llena descarta el frame (y lo cuenta)."""
        if not self.active or frame is None or channel is None:
            return
        try:
            self._q.put_nowait(("f", _safe(channel), frame, float(t)))
        except queue.Full:
            self._state["dropped"] += 1

    def add_telemetry(self, arm, pos: dict, t):
        if not self.active:
            return
        try:
            self._q.put_nowait(("t", str(arm), dict(pos), float(t)))
        except queue.Full:
            self._state["dropped"] += 1


def _writer_loop(q: queue.Queue, done: threading.Event, state: dict, quality: int):
    """Hilo escritor: consume la cola hasta que le pidan terminar Y la cola quede vacia,
    y entonces escribe el manifest final con las estadisticas."""
    d = state["dir"]
    enc = [int(cv2.IMWRITE_JPEG_QUALITY), quality]
    counts, n_tel, t_first, t_last = {}, 0, None, None
    try:
        with open(d / "frames.jsonl", "w", encoding="utf-8") as ff, \
             open(d / "telemetry.jsonl", "w", encoding="utf-8") as tf:
            while True:
                try:
                    item = q.get(timeout=0.2)
                except queue.Empty:
                    if done.is_set():
                        break
                    continue
                try:
                    if item[0] == "f":
                        _, channel, frame, t = item
                        n = counts.get(channel, 0)
                        if n == 0:
                            (d / channel).mkdir(parents=True, exist_ok=True)
                        counts[channel] = n + 1
                        rel = f"{channel}/{n:06d}.jpg"
                        cv2.imwrite(str(d / rel), frame, enc)
                        ff.write(json.dumps({"t": t, "channel": channel, "file": rel}) + "\n")
                    else:
                        _, arm, pos, t = item
                        tf.write(json.dumps({"t": t, "arm": arm, "pos": pos}) + "\n")
                        n_tel += 1
                    if t_first is None:
                        t_first = t
                    t_last = t
                except Exception as e:
                    logger.error(f"Error grabando un dato: {e}")
    except Exception as e:
        logger.error(f"Error abriendo los archivos de grabacion: {e}")

    dur = (t_last - t_first) if (t_first and t_last) else 0.0
    mb = sum(f.stat().st_size for f in d.rglob("*.jpg")) / 1e6
    manifest = dict(state["base"])
    manifest.update({
        "duration_s": round(dur, 2),
        "frames": counts,
        "telemetry_samples": n_tel,
        "dropped": state["dropped"],
        "size_mb": round(mb, 1),
    })
    if state.get("result"):
        manifest["result"] = state["result"]
    _write_json(d / "manifest.json", manifest)
    logger.info(
        f"Grabacion terminada: {d}  ({dur:.0f}s, {sum(counts.values())} frames, {mb:.0f} MB"
        + (f", {state['dropped']} descartados por disco lento)" if state["dropped"] else ")")
    )
