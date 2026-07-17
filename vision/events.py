"""Maquina de estados de Peg Transfer: pickup -> (cruce de linea media) -> place.

Entradas por tick (desde el worker de vision + telemetria):
  - rings: tracks del RingTracker (XY en cm, vista cenital)
  - z_cm:  altura del aro en el aire (camara lateral; None si no hay o sin calibrar)
  - grip_closed: {"left": bool, "right": bool} desde la telemetria del gripper

Simplificacion documentada: se asume UN aro manipulado a la vez (protocolo
estandar de peg transfer). El "aro activo" es el track con mayor velocidad.
"""

import numpy as np


class PegTransferFSM:
    def __init__(self, cfg: dict):
        board = cfg.get("board", {})
        self.mid_x = board.get("midline_x_cm", 15.0)
        self.pegs = [tuple(p) for p in board.get("pegs", [])]
        self.lift_z = cfg.get("lift_z_cm", 2.0)
        self.place_r = cfg.get("place_radius_cm", 2.5)

        self.state = "idle"            # idle | carrying
        self.start_side = None         # -1 izquierda, +1 derecha (de la linea media)
        self.low_since = None          # para detectar arrastre por la mesa
        self.carried_id = None         # id del track del aro que se esta cargando
        self.carried_xy = None         # ultima posicion conocida de ese aro
        self.transfers = 0
        self.errors = 0
        self.events = []               # [{"t": seg_desde_inicio, "label": str}]
        self._t0 = None

    def start(self, t0: float):
        self.state = "idle"
        self.start_side = None
        self.low_since = None
        self.carried_id = None
        self.carried_xy = None
        self.transfers = 0
        self.errors = 0
        self.events = []
        self._t0 = t0

    def _log(self, t, label):
        self.events.append({"t": round(t - (self._t0 or t), 2), "label": label})

    def _side(self, x):
        return -1 if x < self.mid_x else 1

    def _near_peg(self, xy):
        return any(np.hypot(xy[0] - p[0], xy[1] - p[1]) <= self.place_r for p in self.pegs)

    def tick(self, t: float, tracker, z_cm, grip_closed: dict):
        if self._t0 is None:
            self._t0 = t
        any_grip = bool(grip_closed.get("left") or grip_closed.get("right"))
        lifted = z_cm is not None and z_cm >= self.lift_z
        active = tracker.most_active(t)

        if self.state == "idle":
            # pickup: alguna pinza cerrada y el aro despega de la mesa
            if any_grip and (lifted or active):
                if active:
                    self.carried_id = active[0]
                    self.carried_xy = active[1]["xy"]
                    self.start_side = self._side(self.carried_xy[0])
                else:
                    self.carried_id = None
                    self.carried_xy = None
                    self.start_side = None
                self.state = "carrying"
                self.low_since = None
                self._log(t, "pickup")
            return

        # state == "carrying": seguir el aro cargado por su id (o el mas activo como respaldo)
        if self.carried_id is not None and self.carried_id in tracker.tracks:
            self.carried_xy = tracker.tracks[self.carried_id]["xy"]
        elif active is not None:
            self.carried_xy = active[1]["xy"]

        if z_cm is not None:
            if not lifted:
                if self.low_since is None:
                    self.low_since = t
                elif t - self.low_since > 1.0 and any_grip:
                    # arrastrando el aro por la mesa: transferencia invalida
                    self.errors += 1
                    self._log(t, "touch_table")
                    self.low_since = None
            else:
                self.low_since = None

        if not any_grip:
            # solto el aro: usar la ULTIMA posicion conocida del aro cargado
            xy = self.carried_xy
            if lifted:
                self.errors += 1
                self._log(t, "drop")
            elif xy is not None:
                crossed = self.start_side is not None and self._side(xy[0]) != self.start_side
                if crossed and self._near_peg(xy):
                    self.transfers += 1
                    self._log(t, "place_ok")
                elif crossed:
                    self.errors += 1
                    self._log(t, "place_off_peg")
                else:
                    self._log(t, "released_same_side")
            else:
                self._log(t, "released")
            self.state = "idle"
            self.start_side = None
            self.carried_id = None
            self.carried_xy = None
