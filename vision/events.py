"""FASE 1 — Evaluacion de Peg Transfer por FUSION cinematica + vision.

`PegTransferKinematic` combina lo mejor de dos mundos:

  1. CONTEO por OCUPACION DE POSTES (camara cenital) — robusto a los ids de track
     inestables: un aro asentado (quieto) sobre un poste lo marca 'ocupado'; un poste
     que pasa de VACIO -> OCUPADO es una colocacion. Anti-rebote ASIMETRICO: ocupar es
     rapido, vaciar es lento, para que un brazo que tapa un aro asentado no lo cuente
     como quitado+recolocado (esto causaba sobreconteo masivo, COLOC=50 para 5 aros).

  2. VALIDACION DE TECNICA con la telemetria de los grippers:
       - AGARRE = señal que calcula el engine segun cfg.grasp_source (posicion del gripper,
         camara de muñeca, o posicion + esfuerzo del motor).
       - HANDOFF BIMANUAL = AMBOS brazos agarraron el aro desde la ultima colocacion.
         No se detecta el instante exacto del intercambio (el aro queda OCLUIDO por los
         brazos en el centro), sino el hecho de que las dos pinzas lo tomaron durante la
         transferencia. Es la tecnica del peg transfer (pasar el aro de una pinza a la
         otra) y es inmune a la oclusion porque se apoya en los agarres, que si son fiables.

  Una COLOCACION precedida por un HANDOFF es una transferencia bimanual VALIDA. Las
  colocaciones sin handoff se cuentan aparte (tecnica incompleta), no como validas.

Entradas por tick:
  - tracker: RingTracker con las posiciones de los aros (XY en cm, vista cenital).
  - arms: {brazo: {"closed": bool}} — 'closed' es la señal de AGARRE ya resuelta por el
    engine (ver MetricsEngine._arms_state y cfg.grasp_source).
  - z_cm: altura del aro (camara lateral; opcional, solo para deteccion de errores).

Sin telemetria de grippers (arms=None) se comporta como un contador de ocupacion puro.
"""

import numpy as np

# Antiguedad maxima (s) de un track para tenerlo en cuenta en la ocupacion. El RingTracker
# conserva los tracks que deja de ver hasta LOST_SEC, y esos ya no dicen donde esta el aro.
STALE_TRACK_S = 0.5


class PegTransferKinematic:
    def __init__(self, cfg: dict):
        board = cfg.get("board", {})
        self.pegs = [tuple(p) for p in board.get("pegs", [])]
        self.mid_x = board.get("midline_x_cm", 15.0)
        self.place_r = cfg.get("place_radius_cm", 2.5)
        self.seat_speed = cfg.get("seat_max_speed_cm_s", 2.0)   # aro "asentado" = casi quieto
        self.seat_debounce_s = cfg.get("seat_debounce_s", 0.4)  # anti-rebote para OCUPAR (rapido)
        # Anti-rebote para VACIAR: mucho mas lento, tolera que el brazo tape el aro sin
        # contarlo como quitado+recolocado (elimina el sobreconteo por oclusion).
        self.vacate_debounce_s = cfg.get("vacate_debounce_s", 2.0)
        self.init_settle_s = cfg.get("init_settle_s", 1.5)      # tiempo para fijar el estado inicial
        self.drop_debounce_s = cfg.get("drop_debounce_s", 0.8)  # aro suelto en reposo = caida
        self.max_grasps_per_transfer = cfg.get("max_grasps_per_transfer", 2)
        self._reset()

    def _reset(self):
        n = len(self.pegs)
        self.occupied = [False] * n
        self._cand = [None] * n          # (estado_candidato, t_desde) por poste
        self._ever_counted = [False] * n # cada poste cuenta UNA colocacion (anti-parpadeo)
        self.transfers = 0               # colocaciones (poste VACIO -> OCUPADO)
        self.valid_transfers = 0         # colocaciones precedidas por un handoff (tecnica correcta)
        self.no_handoff = 0              # colocaciones SIN handoff previo (tecnica incompleta)
        self.handoffs = 0                # handoffs bimanuales detectados
        self.grasps = 0                  # agarres reales detectados
        self.drops = 0                   # aros caidos en el tablero (fuera de todo poste)
        self.regrasps = 0                # agarres de mas (un handoff limpio necesita 2)
        self._grasps_seg = 0             # agarres en la transferencia en curso
        self._drops_seg = 0              # caidas ya penalizadas en la transferencia en curso
        self.errors = 0                  # errores totales (caidas + colocar sin handoff)
        self._drop_since = None          # instante en que se vio el aro suelto
        self._drop_open = False          # caida actual ya contada (se rearma al recogerlo)
        self._drop_grasps = 0            # agarres que habia al contarla (para saber si se recogio)
        self._origin_side = None         # -1 izq / +1 der: lado donde empiezan los aros
        self.events = []
        # Una entrada por colocacion, con su instante ABSOLUTO: permite cortar las
        # trayectorias por transferencia y sacar metricas de cada aro (ver engine._per_transfer)
        self.placements = []
        self._t0 = None
        self._init_until = None
        # estado de grippers
        self._grasp = {}                 # brazo -> bool (agarre en el tick previo)
        self._grabbed_since_place = {}   # brazo -> bool (agarro desde la ultima colocacion)
        self._seen_open = {}             # brazo -> bool (estuvo abierto en el tramo actual)
        self._handoff_pending = False    # ambos brazos agarraron -> handoff, aun sin colocar

    def start(self, t0: float | None = None):
        # NO se fija _t0 aqui: la ventana de arranque (settling, para fijar el baseline de
        # postes ya ocupados) debe empezar en el PRIMER tick real — con homografia lista y
        # aros ya detectados — no al activar el debug. Si arrancara aqui, los segundos que
        # tardan ArUco y la camara en estar listos consumirian el settling y nunca se fijaria
        # el baseline: los aros iniciales de la derecha se contarian como colocaciones (COLOC=12).
        self._reset()

    @property
    def state(self) -> str:
        return f"{sum(self.occupied)}/{len(self.pegs)} postes"

    def side_counts(self):
        left = sum(1 for i, occ in enumerate(self.occupied) if occ and self.pegs[i][0] < self.mid_x)
        right = sum(1 for i, occ in enumerate(self.occupied) if occ and self.pegs[i][0] >= self.mid_x)
        return left, right

    @property
    def origin_label(self) -> str:
        """Lado donde arrancaron los aros ('' si aun no se ha determinado)."""
        return {None: "", 0: "?", -1: "IZQ", 1: "DER"}[self._origin_side]

    def _log(self, t, label):
        self.events.append({"t": round(t - (self._t0 or t), 2), "label": label})

    # ---------------------------------------------------------------- ocupacion
    def _resting_rings(self, tracker, now: float | None = None):
        """Aros EN REPOSO en este tick: [(indice del poste mas cercano, distancia_cm), ...].
        Filtra los tracks obsoletos y los que se estan moviendo."""
        out = []
        if not self.pegs:
            return out
        for tr in tracker.tracks.values():
            if now is not None and now - tr["t"] > STALE_TRACK_S:
                continue
            dt = tr["t"] - tr["prev_t"]
            if dt <= 0:
                continue
            v = np.hypot(tr["xy"][0] - tr["prev"][0], tr["xy"][1] - tr["prev"][1]) / dt
            if v > self.seat_speed:
                continue
            d = [np.hypot(tr["xy"][0] - p[0], tr["xy"][1] - p[1]) for p in self.pegs]
            i = int(np.argmin(d))
            out.append((i, d[i]))
        return out

    def _occupancy(self, tracker, now: float | None = None) -> list:
        """Ocupacion de todos los postes en este tick.

        Cada aro ASENTADO (casi quieto) se asigna a UN SOLO poste: el mas cercano. Antes
        cada poste miraba por su cuenta si tenia un aro dentro del radio, y como los postes
        estan a 5 cm con place_radius 2.5 los circulos quedan tangentes: un aro colocado
        entre dos vecinos marcaba LOS DOS -> dos colocaciones con segundos de diferencia
        (y, por el limite de n_rings, otras transferencias reales se perdian).
        La condicion 'casi quieto' evita contar un aro que solo pasa por encima."""
        occ = [False] * len(self.pegs)
        for i, d in self._resting_rings(tracker, now):
            if d <= self.place_r:
                occ[i] = True
        return occ

    # ------------------------------------------------------------- grippers
    def _update_grippers(self, t: float, arms: dict):
        """Detecta agarres y handoff bimanual. El HANDOFF se infiere de que AMBOS brazos
        hayan agarrado el aro desde la ultima colocacion — inmune a la oclusion del aro en
        el centro durante el intercambio (que rompia la deteccion por 'aro en la linea
        media'). Los agarres son fiables; el handoff se apoya en ellos.

        Se cuenta como AGARRE estar cerrado habiendo estado ABIERTO antes, sin exigir la
        muestra exacta del flanco: asi es robusto a las lecturas de gripper que pierde el bus
        serial. Ese requisito de "estuvo abierto" es tambien lo que evita contar una pinza
        que simplemente descansa cerrada — por eso los agarres SI se siguen durante la
        ventana de arranque (antes se descartaban ahi, y quien empezaba a mover enseguida
        perdia su primer agarre y con el, el handoff de la primera transferencia)."""
        for name, st in arms.items():
            # 'closed' YA es la señal de agarre definitiva: el engine la calcula segun
            # cfg.grasp_source (posicion / camara de muñeca / esfuerzo del motor).
            grasp = bool(st.get("closed"))
            first = name not in self._grasp      # primera lectura: no es un flanco real
            prev = self._grasp.get(name, False)
            self._grasp[name] = grasp
            if not grasp:
                self._seen_open[name] = True     # el brazo estuvo abierto
                if prev and not first:
                    self._log(t, f"release_{name}")
                continue
            if self._seen_open.get(name):        # cerrado tras haber estado abierto = agarre
                self._grabbed_since_place[name] = True
                self._maybe_handoff(t)
                if not prev:
                    self.grasps += 1
                    self._grasps_seg += 1
                    self._log(t, f"grasp_{name}")

    # ---------------------------------------------------------------- caidas
    def _check_drop(self, t: float, resting, holding: bool):
        """Aro CAIDO: en reposo sobre el tablero pero fuera de todo poste, sin ninguna pinza
        sujetando. Es un error de la tarea (en peg transfer una caida penaliza), y el aro se
        puede recoger y seguir."""
        # Rearmado: solo tras un agarre NUEVO, o sea cuando el aro se recoge de verdad. Antes
        # bastaba con dejar de ver el aro suelto un instante, y al acercar el brazo para
        # recogerlo se tapaba: la MISMA caida se contaba dos veces.
        if self._drop_open and self.grasps > self._drop_grasps:
            self._drop_open = False
            self._drop_since = None
        # Solo tras el primer agarre: asi un aro mal puesto ANTES de empezar no cuenta como
        # caida, y no depende de que el tablero este perfecto al arrancar.
        loose = (not holding and self.grasps > 0
                 and any(d > self.place_r for _i, d in resting))
        if not loose:
            self._drop_since = None
            return
        if self._drop_since is None:
            self._drop_since = t
        elif not self._drop_open and t - self._drop_since >= self.drop_debounce_s:
            self._drop_open = True
            self._drop_grasps = self.grasps     # la siguiente caida exige recoger antes
            self.drops += 1
            self._drops_seg += 1
            self.errors += 1
            self._log(t, "drop")

    def _maybe_handoff(self, t: float):
        """Si dos brazos distintos agarraron el aro desde la ultima colocacion, es un
        handoff bimanual (se pasaron el aro de una pinza a la otra)."""
        if self._handoff_pending:
            return
        if sum(1 for g in self._grabbed_since_place.values() if g) >= 2:
            self.handoffs += 1
            self._handoff_pending = True
            self._log(t, "handoff")

    # -------------------------------------------------------------------- tick
    def tick(self, t: float, tracker, arms: dict | None = None, z_cm=None, grip_closed=None):
        if self._t0 is None:
            self._t0 = t
            self._init_until = t + self.init_settle_s
        # Durante el asentamiento inicial NO se cuenta: solo se fija el estado de partida
        # (evita contar los aros que ya estaban en sus postes al arrancar).
        settling = self._init_until is not None and t < self._init_until

        if arms:
            self._update_grippers(t, arms)
        # Un aro SUJETO no esta colocado, aunque este quieto sobre un poste. Sin esto, un aro
        # que se lleva despacio (o se detiene) sobre varios postes iba marcando cada uno como
        # una colocacion: un solo handoff generaba varias transferencias. Ademas la colocacion
        # se confirmaba antes de soltar (placed_peg0 a 30.66s con release_left a 33.14s).
        holding = any(bool(st.get("closed")) for st in (arms or {}).values())

        resting = self._resting_rings(tracker, t)
        if not settling:
            # Al terminar el arranque se fija cual es el lado de ORIGEN: el que empieza con
            # mas aros. Colocar un aro de vuelta en ese lado no es una transferencia.
            if self._origin_side is None:
                left, right = self.side_counts()
                # 0 = indeterminado (empate: p.ej. el tablero arranca vacio). En ese caso la
                # restriccion no se aplica, en vez de adivinar un lado.
                self._origin_side = 0 if left == right else (-1 if left > right else 1)
                lado = {(-1): "IZQUIERDA", 0: "INDETERMINADO", 1: "DERECHA"}[self._origin_side]
                self._log(t, f"origen_{lado.lower()}_({left}izq/{right}der)")
            self._check_drop(t, resting, holding)
        occupancy = [False] * len(self.pegs)
        for i, d in resting:
            if d <= self.place_r:
                occupancy[i] = True
        for i, occ in enumerate(occupancy):
            if settling:
                # UNION sobre toda la ventana de arranque: un aro visto en CUALQUIER momento
                # cuenta como estado inicial. Antes mandaba el ultimo instante, asi que un
                # parpadeo del detector (o un brazo tapando el poste justo al final del
                # arranque) dejaba ese poste como vacio, y al reaparecer el aro se contaba
                # como una colocacion nueva — una transferencia fantasma.
                self.occupied[i] = self.occupied[i] or occ
                self._cand[i] = None
                continue
            if occ == self.occupied[i]:
                self._cand[i] = None
                continue
            # Anti-rebote asimetrico: OCUPAR es rapido; VACIAR es lento (tolera que el
            # brazo tape un aro asentado sin contarlo como quitado+recolocado).
            deb = self.seat_debounce_s if occ else self.vacate_debounce_s
            if self._cand[i] is None or self._cand[i][0] != occ:
                self._cand[i] = (occ, t)
            elif t - self._cand[i][1] >= deb:
                # Un aro SUJETO no esta colocado: se exige que NINGUNA pinza sostenga nada.
                # No vale con "hubo un soltar": en el handoff tambien se suelta, pero el aro
                # sigue en la otra pinza — y esas colocaciones se confirmaban en el instante
                # del handoff, quitandole el credito a la colocacion real (que salia despues
                # marcada sin_handoff).
                if occ and holding:
                    continue
                self.occupied[i] = occ
                self._cand[i] = None
                # Cuenta SOLO la primera vez que este poste se ocupa (anti-parpadeo por
                # oclusion: un aro ya colocado que el brazo tapa y reaparece no recuenta).
                if occ and not self._ever_counted[i]:
                    # Devolver un aro al lado de ORIGEN no es una transferencia: la tarea es
                    # pasarlos al otro lado. Sin esto, dejar caer un aro cerca de su propio
                    # poste se contaba como una colocacion (placed_peg6 en el lado de origen).
                    side = -1 if self.pegs[i][0] < self.mid_x else 1
                    if side == self._origin_side:      # 0 (indeterminado) nunca coincide
                        self._log(t, f"returned_peg{i}")
                        continue
                    self._ever_counted[i] = True
                    self.transfers += 1
                    # VALIDA = ambos brazos agarraron el aro en ESTA transferencia.
                    bimanual = sum(1 for g in self._grabbed_since_place.values() if g) >= 2
                    if bimanual:
                        self.valid_transfers += 1
                        self._log(t, f"placed_peg{i}_bimanual")
                    else:
                        # Colocar sin handoff = error de tecnica (no cambio el aro de pinza)
                        self.no_handoff += 1
                        self.errors += 1
                        self._log(t, f"placed_peg{i}_sin_handoff")
                    # Un handoff limpio necesita 2 agarres (uno por brazo). Los de mas
                    # delatan un fallo: se solto el aro y hubo que recogerlo, o el agarre
                    # fallo y se repitio. Detecta el tropiezo aunque el aro caiga sobre un
                    # poste (ahi la caida no se puede ver geometricamente).
                    # Se descuentan las caidas ya penalizadas en esta transferencia: cada una
                    # obliga a un agarre extra, y seria el MISMO tropiezo contado dos veces.
                    extra = max(0, self._grasps_seg - self.max_grasps_per_transfer
                                - self._drops_seg)
                    if extra:
                        self.regrasps += extra
                        self.errors += extra
                        self._log(t, f"reagarres_{extra}")
                    self.placements.append({
                        "t": t, "peg": i, "bimanual": bool(bimanual),
                        "grasps": self._grasps_seg, "drops": self._drops_seg,
                        "regrasps": extra,
                    })
                    self._grasps_seg = self._drops_seg = 0
                    # Nueva transferencia: se reinicia que brazos han agarrado. OJO: NO se
                    # reinicia _seen_open. La colocacion se confirma con retraso (anti-rebote
                    # + el aro se asienta mientras la pinza aun lo sujeta), asi que para
                    # entonces el operador ya suele haber agarrado el siguiente aro. Si aqui
                    # se borrara _seen_open, ese brazo —que ya esta CERRADO— nunca volveria a
                    # marcarse como 'estuvo abierto' y su agarre no contaria en la siguiente
                    # transferencia: se perdia el handoff y se marcaba sin_handoff.
                    self._handoff_pending = False
                    self._grabbed_since_place = {}
