"""Maquina de estados de Peg Transfer, anclada en los FLANCOS del gripper.

Entradas por tick (desde el worker de vision + telemetria):
  - tracker: RingTracker con las posiciones de los aros (XY en cm, vista cenital)
  - z_cm:  altura del aro en el aire (camara lateral; None si no hay o sin calibrar)
  - grip_closed: {"left": bool, "right": bool} desde la telemetria del gripper

Diseno robusto (sin depender de los ids de track, que son inestables con varios aros):
  - PICKUP solo en el FLANCO de cierre del gripper (estaba abierto -> ahora cerrado) +
    un aro moviendose de verdad (velocidad >= carry_min_speed). Esto evita el "carrying"
    falso cuando el brazo descansa con la pinza cerrada.
  - El aro cargado se sigue por su MOVIMIENTO (el unico que se mueve durante la
    transferencia es el cargado), no por su id.
  - RELEASE en el FLANCO de apertura del gripper: decide con la ultima posicion conocida.
"""

import numpy as np


class PegTransferCounter:
    """Cuenta transferencias por OCUPACION DE POSTES — robusto al handoff bimanual,
    a los ids de track inestables y al timing del gripper.

    Idea: un aro asentado (quieto) sobre un poste lo marca 'ocupado'. Cuando un poste
    pasa de VACIO -> OCUPADO (con anti-rebote) es que un aro acaba de colocarse ahi =
    una transferencia. No usa el gripper ni sigue aros por id. Cuenta bien tanto un
    sentido (todos los aros arrancan de un lado) como un circuito completo (ida y vuelta).
    """

    def __init__(self, cfg: dict):
        board = cfg.get("board", {})
        self.pegs = [tuple(p) for p in board.get("pegs", [])]
        self.mid_x = board.get("midline_x_cm", 15.0)
        self.place_r = cfg.get("place_radius_cm", 2.5)
        self.seat_speed = cfg.get("seat_max_speed_cm_s", 2.0)   # aro "asentado" = casi quieto
        self.debounce_s = cfg.get("seat_debounce_s", 0.4)       # anti-rebote de ocupacion
        self.init_settle_s = cfg.get("init_settle_s", 1.5)      # tiempo para fijar el estado inicial
        self._reset()

    def _reset(self):
        n = len(self.pegs)
        self.occupied = [False] * n
        self._cand = [None] * n     # (estado_candidato, t_desde)
        self.transfers = 0
        self.errors = 0
        self.events = []
        self._t0 = None
        self._init_until = None

    def start(self, t0: float):
        self._reset()
        self._t0 = t0
        self._init_until = t0 + self.init_settle_s

    @property
    def state(self) -> str:
        return f"{sum(self.occupied)}/{len(self.pegs)} postes"

    def side_counts(self):
        left = sum(1 for i, occ in enumerate(self.occupied) if occ and self.pegs[i][0] < self.mid_x)
        right = sum(1 for i, occ in enumerate(self.occupied) if occ and self.pegs[i][0] >= self.mid_x)
        return left, right

    def _log(self, t, label):
        self.events.append({"t": round(t - (self._t0 or t), 2), "label": label})

    def _peg_occupied(self, peg, tracker) -> bool:
        """True si hay un aro ASENTADO (dentro del radio y casi quieto) sobre el poste.
        La condicion 'casi quieto' evita contar un aro que solo pasa por encima."""
        for tr in tracker.tracks.values():
            if np.hypot(tr["xy"][0] - peg[0], tr["xy"][1] - peg[1]) <= self.place_r:
                dt = tr["t"] - tr["prev_t"]
                v = np.hypot(tr["xy"][0] - tr["prev"][0], tr["xy"][1] - tr["prev"][1]) / dt if dt > 0 else 0.0
                if v <= self.seat_speed:
                    return True
        return False

    def tick(self, t: float, tracker, z_cm=None, grip_closed=None):
        if self._t0 is None:
            self._t0 = t
            self._init_until = t + self.init_settle_s
        # Durante el asentamiento inicial NO se cuenta: solo se fija el estado de partida
        # (evita contar los aros que ya estaban en sus postes al arrancar).
        settling = self._init_until is not None and t < self._init_until

        for i, peg in enumerate(self.pegs):
            occ = self._peg_occupied(peg, tracker)
            if settling:
                self.occupied[i] = occ
                self._cand[i] = None
                continue
            if occ == self.occupied[i]:
                self._cand[i] = None
                continue
            # cambio con anti-rebote
            if self._cand[i] is None or self._cand[i][0] != occ:
                self._cand[i] = (occ, t)
            elif t - self._cand[i][1] >= self.debounce_s:
                self.occupied[i] = occ
                self._cand[i] = None
                if occ:                          # VACIO -> OCUPADO confirmado = una colocacion
                    self.transfers += 1
                    self._log(t, f"placed_peg{i}")


class PegTransferFSM:
    def __init__(self, cfg: dict):
        board = cfg.get("board", {})
        self.mid_x = board.get("midline_x_cm", 15.0)
        self.pegs = [tuple(p) for p in board.get("pegs", [])]
        self.lift_z = cfg.get("lift_z_cm", 2.0)
        self.place_r = cfg.get("place_radius_cm", 2.5)
        self.pickup_window = cfg.get("pickup_window_s", 3.0)      # margen tras el cierre
        self.carry_min_speed = cfg.get("carry_min_speed_cm_s", 3.0)  # aro "en movimiento"

        self.state = "idle"            # idle | carrying
        self.start_side = None         # -1 izquierda, +1 derecha (de la linea media)
        self.low_since = None          # para detectar arrastre por la mesa
        self.carried_xy = None         # ultima posicion conocida del aro cargado
        self._prev_grip = False        # estado del gripper en el tick anterior (para flancos)
        self._grip_close_t = None      # cuando se cerro el gripper por ultima vez
        self.transfers = 0
        self.errors = 0
        self.events = []               # [{"t": seg_desde_inicio, "label": str}]
        self._t0 = None

    def start(self, t0: float):
        self.state = "idle"
        self.start_side = None
        self.low_since = None
        self.carried_xy = None
        self._prev_grip = False
        self._grip_close_t = None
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

        # Flancos del gripper
        just_closed = any_grip and not self._prev_grip
        just_opened = (not any_grip) and self._prev_grip
        if just_closed:
            self._grip_close_t = t
        self._prev_grip = any_grip

        # Aro que se mueve de verdad (el cargado, durante una transferencia)
        active = tracker.most_active(t, min_v=self.carry_min_speed)

        if self.state == "idle":
            # PICKUP: cierre RECIENTE del gripper + un aro moviendose
            recent_close = self._grip_close_t is not None and (t - self._grip_close_t) <= self.pickup_window
            if any_grip and recent_close and active is not None:
                self.carried_xy = active[1]["xy"]
                self.start_side = self._side(self.carried_xy[0])
                self.state = "carrying"
                self.low_since = None
                self._log(t, "pickup")
            return

        # CARRYING: seguir el aro que se mueve (es el cargado). Si ninguno se mueve
        # (p.ej. justo antes de soltar), se mantiene la ultima posicion conocida.
        if active is not None:
            self.carried_xy = active[1]["xy"]

        # Arrastre por la mesa (solo con camara lateral / altura Z)
        if z_cm is not None:
            if not lifted:
                if self.low_since is None:
                    self.low_since = t
                elif t - self.low_since > 1.0:
                    self.errors += 1
                    self._log(t, "touch_table")
                    self.low_since = None
            else:
                self.low_since = None

        if just_opened:
            # RELEASE: decide con la ultima posicion conocida del aro cargado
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
            self.carried_xy = None
            self.low_since = None
