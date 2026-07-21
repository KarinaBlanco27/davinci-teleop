"""FASE 1 — Evaluacion de Peg Transfer por FUSION cinematica + vision.

`PegTransferKinematic` combina lo mejor de dos mundos:

  1. CONTEO por OCUPACION DE POSTES (camara cenital) — robusto a los ids de track
     inestables y al handoff bimanual: un aro asentado (quieto) sobre un poste lo
     marca 'ocupado'; un poste que pasa de VACIO -> OCUPADO es una colocacion.

  2. VALIDACION DE TECNICA con la telemetria de los grippers:
       - AGARRE REAL = pinza cerrada Y carga del motor >= grasp_min_load. Cerrar al
         aire deja carga baja; sostener un aro deja carga alta. Distingue un agarre
         de verdad de una pinza que descansa cerrada (elimina el "carrying" falso).
       - HANDOFF = un brazo SUELTA mientras el otro AGARRA dentro de handoff_window_s,
         con un aro cerca de la linea media. Es la tecnica que exige el peg transfer
         (cambiar el aro de una pinza a la otra en el centro del circuito).

  Una COLOCACION precedida por un HANDOFF es una transferencia bimanual VALIDA. Las
  colocaciones sin handoff se cuentan aparte (tecnica incompleta), no como validas.

Entradas por tick:
  - tracker: RingTracker con las posiciones de los aros (XY en cm, vista cenital).
  - arms: {brazo: {"closed": bool, "load": float|None}} estado de cada gripper.
    'closed' viene del umbral de posicion; 'load' es la magnitud de carga (0-1000).
    Si 'load' es None (no llega la señal), el agarre cae a solo-cerrado (degradado).
  - z_cm: altura del aro (camara lateral; opcional, solo para deteccion de errores).

Sin telemetria de grippers (arms=None) se comporta como un contador de ocupacion puro.
"""

import numpy as np


class PegTransferKinematic:
    def __init__(self, cfg: dict):
        board = cfg.get("board", {})
        self.pegs = [tuple(p) for p in board.get("pegs", [])]
        self.mid_x = board.get("midline_x_cm", 15.0)
        self.place_r = cfg.get("place_radius_cm", 2.5)
        self.seat_speed = cfg.get("seat_max_speed_cm_s", 2.0)   # aro "asentado" = casi quieto
        self.debounce_s = cfg.get("seat_debounce_s", 0.4)       # anti-rebote de ocupacion
        self.init_settle_s = cfg.get("init_settle_s", 1.5)      # tiempo para fijar el estado inicial
        # Fusion cinematica
        self.grasp_min_load = cfg.get("grasp_min_load", 50.0)
        self.handoff_window_s = cfg.get("handoff_window_s", 1.5)
        self.handoff_margin = cfg.get("handoff_midline_margin_cm", 5.0)
        self.handoff_recent_s = cfg.get("handoff_recent_s", 1.5)
        self._reset()

    def _reset(self):
        n = len(self.pegs)
        self.occupied = [False] * n
        self._cand = [None] * n          # (estado_candidato, t_desde) por poste
        self.transfers = 0               # colocaciones (poste VACIO -> OCUPADO)
        self.valid_transfers = 0         # colocaciones precedidas por un handoff (tecnica correcta)
        self.no_handoff = 0              # colocaciones SIN handoff previo (tecnica incompleta)
        self.handoffs = 0                # handoffs bimanuales detectados
        self.grasps = 0                  # agarres reales detectados
        self.errors = 0                  # errores (drops, etc.)
        self.events = []
        self._t0 = None
        self._init_until = None
        # estado de grippers
        self._grasp = {}                 # brazo -> bool (agarre real en el tick previo)
        self._last_rise = None           # (brazo, t) ultimo flanco de agarre
        self._last_fall = None           # (brazo, t) ultimo flanco de soltar
        self._last_handoff_key = None    # evita contar dos veces el mismo par soltar/agarrar
        self._last_mid_t = None          # ultima vez que un aro estuvo cerca de la linea media
        self._handoff_pending = False    # hubo handoff y aun no lo consume una colocacion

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

    # ---------------------------------------------------------------- ocupacion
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

    def _ring_near_midline(self, tracker) -> bool:
        for tr in tracker.tracks.values():
            if abs(tr["xy"][0] - self.mid_x) <= self.handoff_margin:
                return True
        return False

    # ------------------------------------------------------------- grippers
    def _update_grippers(self, t: float, arms: dict, tracker):
        """Detecta agarres reales (pos+carga) y handoffs (intercambio bimanual)."""
        if self._ring_near_midline(tracker):
            self._last_mid_t = t
        for name, st in arms.items():
            load = st.get("load")
            # Agarre real: cerrado Y (con carga suficiente, o sin señal de carga -> degradado)
            grasp = bool(st.get("closed")) and (load is None or load >= self.grasp_min_load)
            prev = self._grasp.get(name, False)
            if grasp and not prev:
                self.grasps += 1
                self._log(t, f"grasp_{name}")
                self._last_rise = (name, t)
                self._check_handoff(t)
            elif prev and not grasp:
                self._log(t, f"release_{name}")
                self._last_fall = (name, t)
                self._check_handoff(t)
            self._grasp[name] = grasp

    def _check_handoff(self, t: float):
        """Handoff = flanco de agarre en un brazo y de soltar en el OTRO, cercanos en
        el tiempo, con un aro en la linea media (reciente, tolerando oclusion)."""
        if self._last_rise is None or self._last_fall is None:
            return
        ra, rt = self._last_rise
        fa, ft = self._last_fall
        if ra == fa:                                    # mismo brazo: no es handoff
            return
        if abs(rt - ft) > self.handoff_window_s:        # muy separados en el tiempo
            return
        key = (ra, round(rt, 2), fa, round(ft, 2))
        if key == self._last_handoff_key:               # ya contado
            return
        near = self._last_mid_t is not None and (t - self._last_mid_t) <= self.handoff_recent_s
        if not near:                                    # el intercambio no fue en el centro
            return
        self._last_handoff_key = key
        self.handoffs += 1
        self._handoff_pending = True
        self._log(t, f"handoff_{fa}->{ra}")

    # -------------------------------------------------------------------- tick
    def tick(self, t: float, tracker, arms: dict | None = None, z_cm=None, grip_closed=None):
        if self._t0 is None:
            self._t0 = t
            self._init_until = t + self.init_settle_s
        # Durante el asentamiento inicial NO se cuenta: solo se fija el estado de partida
        # (evita contar los aros que ya estaban en sus postes al arrancar).
        settling = self._init_until is not None and t < self._init_until

        if arms:
            self._update_grippers(t, arms, tracker)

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
                if occ:                                  # VACIO -> OCUPADO confirmado = una colocacion
                    self.transfers += 1
                    if self._handoff_pending:
                        self.valid_transfers += 1
                        self._handoff_pending = False
                        self._log(t, f"placed_peg{i}_bimanual")
                    else:
                        self.no_handoff += 1
                        self._log(t, f"placed_peg{i}_sin_handoff")
