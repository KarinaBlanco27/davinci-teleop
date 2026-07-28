"""Cinematica directa aproximada del SO-101 y metricas cinematicas de trayectoria.

Las longitudes de eslabon son nominales: afectan la ESCALA absoluta (longitud de
trayectoria en metros) pero no las metricas relativas (suavidad, coordinacion,
economia). Ajustalas si necesitas precision absoluta.
"""

import math
import threading

import numpy as np

# Longitudes aproximadas (m) del SO-101
BASE_H = 0.0563
L_UPPER = 0.1127
L_FORE = 0.1349
L_TOOL = 0.09

# Umbral de velocidad (m/s) para considerar que el efector "se esta moviendo"
V_MOVE = 0.02


def fk_effector(pos: dict) -> tuple:
    """Posicion 3D aproximada (m) del efector a partir de angulos en grados.

    Cadena nominal: pan (yaw) + lift/elbow/wrist_flex (pitch encadenados).
    Adecuada para longitud de camino, suavidad y coordinacion; la pose absoluta
    puede tener offset respecto al robot real.
    """
    pan = math.radians(pos.get("shoulder_pan.pos", 0.0))
    a1 = math.radians(pos.get("shoulder_lift.pos", 0.0))
    a2 = a1 + math.radians(pos.get("elbow_flex.pos", 0.0))
    a3 = a2 + math.radians(pos.get("wrist_flex.pos", 0.0))
    r = L_UPPER * math.cos(a1) + L_FORE * math.cos(a2) + L_TOOL * math.cos(a3)
    z = BASE_H + L_UPPER * math.sin(a1) + L_FORE * math.sin(a2) + L_TOOL * math.sin(a3)
    return (r * math.cos(pan), r * math.sin(pan), z)


class TrajectoryRecorder:
    """Acumula (t, xyz, gripper) de un brazo durante la sesion. Thread-safe."""

    def __init__(self):
        self._lock = threading.Lock()
        self.t, self.xyz, self.grip, self.load = [], [], [], []
        self._sensors = {}      # ultimo valor de los sensores del gripper (current/status)

    def add(self, t: float, pos: dict):
        p = fk_effector(pos)
        g = pos.get("gripper.pos", 0.0)
        ld = pos.get("gripper.load")  # magnitud de carga 0-1000 (None si no llega)
        with self._lock:
            self.t.append(t)
            self.xyz.append(p)
            self.grip.append(g)
            self.load.append(ld)
            # Sensores del motor del gripper (solo el ultimo valor; --gripper_sensors)
            for k in ("current", "status"):
                v = pos.get(f"gripper.{k}")
                if v is not None:
                    self._sensors[k] = v

    def arrays(self):
        with self._lock:
            if len(self.t) < 3:
                return None, None, None
            return np.asarray(self.t), np.asarray(self.xyz), np.asarray(self.grip)

    def last_gripper(self):
        with self._lock:
            return self.grip[-1] if self.grip else None

    def last_load(self):
        with self._lock:
            return self.load[-1] if self.load else None

    def last_sensor(self, name: str):
        """Ultimo valor de un sensor del gripper ('current' o 'status'), o None."""
        with self._lock:
            return self._sensors.get(name)

    def path_length_so_far(self) -> float:
        _, P, _ = self.arrays()
        return 0.0 if P is None else path_length(P)


def path_length(P: np.ndarray) -> float:
    return float(np.sum(np.linalg.norm(np.diff(P, axis=0), axis=1)))


def _speed(T: np.ndarray, P: np.ndarray) -> np.ndarray:
    v = np.gradient(P, T, axis=0)
    return np.linalg.norm(v, axis=1)


def economy_of_motion(T: np.ndarray, P: np.ndarray) -> float | None:
    """% = (suma de distancias rectas entre extremos de cada segmento de movimiento)
    / (camino realmente recorrido en esos segmentos). 100 = movimiento perfecto."""
    s = _speed(T, P)
    moving = s > V_MOVE
    if not moving.any():
        return None
    # localizar segmentos contiguos de movimiento
    idx = np.flatnonzero(np.diff(moving.astype(int)) != 0) + 1
    bounds = np.concatenate(([0], idx, [len(moving)]))
    direct, real = 0.0, 0.0
    for a, b in zip(bounds[:-1], bounds[1:]):
        if not moving[a] or b - a < 3:
            continue
        seg = P[a:b]
        real += path_length(seg)
        direct += float(np.linalg.norm(seg[-1] - seg[0]))
    if real < 1e-6:
        return None
    return float(np.clip(100.0 * direct / real, 0, 100))


# Ventana de suavizado (muestras) del filtro pasa-bajos antes de derivar. El encoder del
# STS3215 cuantiza a ~0.088 grados y ese ruido, al derivar 3 veces para el jerk, se dispara.
# Un promedio movil corto lo atenua sin borrar las correcciones reales del movimiento.
SMOOTH_WINDOW = 5


def _lowpass(P: np.ndarray, w: int) -> np.ndarray:
    """Promedio movil por eje (atenua el ruido de cuantizacion antes de derivar)."""
    if w <= 1 or len(P) < w:
        return P
    kernel = np.ones(w) / w
    out = np.empty_like(P, dtype=float)
    for k in range(P.shape[1]):
        out[:, k] = np.convolve(P[:, k], kernel, mode="same")
    return out


def ldlj(T: np.ndarray, P: np.ndarray) -> float | None:
    """LDLJ (log dimensionless jerk) sobre la trayectoria FILTRADA. Mas alto = mas suave.
    None si faltan datos. Es el valor SIN mapear a 0-100; se usa para calibrar el rango."""
    if len(T) < 10:
        return None
    P = _lowpass(np.asarray(P, dtype=float), SMOOTH_WINDOW)
    v = np.gradient(P, T, axis=0)
    a = np.gradient(v, T, axis=0)
    j = np.gradient(a, T, axis=0)
    dur = float(T[-1] - T[0])
    vpeak = float(np.max(np.linalg.norm(v, axis=1)))
    if dur <= 0 or vpeak < 1e-4:
        return None
    integ = float(np.trapz(np.sum(j**2, axis=1), T))
    return float(-math.log(max(dur**3 / vpeak**2 * integ, 1e-12)))


def submovement_density(T: np.ndarray, P: np.ndarray) -> float | None:
    """Submovimientos (picos del perfil de velocidad) por segundo de movimiento activo.
    Cada pico extra es un titubeo/correccion; menos = mas suave. Usa la VELOCIDAD (1a
    derivada), que el ruido de cuantizacion del encoder amplifica ~100x menos que el jerk
    -> es medible en este hardware, a diferencia del LDLJ."""
    if len(T) < 10:
        return None
    v = np.gradient(np.asarray(P, dtype=float), T, axis=0)
    sp = np.linalg.norm(v, axis=1)
    sp = np.convolve(sp, np.ones(SMOOTH_WINDOW) / SMOOTH_WINDOW, mode="same")  # quita ruido
    if sp.max() < 1e-4:
        return None
    moving = sp > V_MOVE
    dur = float(T[-1] - T[0])
    active = float(np.count_nonzero(moving)) / len(sp) * dur    # tiempo en movimiento (aprox)
    if active < 0.5:
        return None
    thr = 0.10 * float(sp.max())
    peaks = int(np.count_nonzero((sp[1:-1] > sp[:-2]) & (sp[1:-1] >= sp[2:]) & (sp[1:-1] > thr)))
    return peaks / active


# Rango del mapeo densidad-de-submovimientos -> 0-100 (picos/s).
# Medido en sesiones reales de este sistema: 0.84 - 1.32 submov/s. Con el rango anterior
# (1.0 -> 3.5) todo eso caia en 87-100 y la metrica quedaba saturada: cuatro medidas de dos
# sesiones muy distintas dieron 99, 99, 100, 100 — no discriminaba nada.
# PROVISIONAL: el extremo "tembloroso" no se ha podido medir (haria falta un operador
# novato; es parte del dataset de la Fase 3). Ajustar cuando haya datos de varios niveles.
SUBMOV_SMOOTH, SUBMOV_SHAKY = 0.8, 2.0


def smoothness_score(T: np.ndarray, P: np.ndarray) -> float | None:
    """Suavidad 0-100. Menos submovimientos por segundo = mas suave. (El LDLJ por jerk no
    sirve en este hardware: el ruido de cuantizacion lo domina; ver ldlj/submovement_density.)"""
    d = submovement_density(T, P)
    if d is None:
        return None
    return float(np.clip(100.0 * (SUBMOV_SHAKY - d) / (SUBMOV_SHAKY - SUBMOV_SMOOTH), 0, 100))


def bimanual_parts(TL, PL, TR, PR):
    """(balance, solapamiento) de la coordinacion bimanual, o None.

    - balance: ambos brazos aportan un recorrido parecido (0-1).
    - solapamiento: de todo el tiempo en que ALGUN brazo se mueve, que fraccion se mueven
      LOS DOS. Es la destreza bimanual real en peg transfer: mientras un brazo coloca el
      aro, el otro ya deberia estar yendo a por el siguiente. Un novato mueve un brazo a
      la vez (solapamiento bajo); un experto los solapa.

    Antes se usaba la CORRELACION de los perfiles de velocidad, y en esta tarea siempre
    daba ~0: los brazos se turnan (cuando uno se mueve el otro espera), asi que sus
    velocidades estan anti-correlacionadas. El score quedaba clavado en ~50 = balance/2,
    sin discriminar nada (medido: 52.6 y 54.3 en dos sesiones muy distintas).
    """
    if TL is None or TR is None:
        return None
    t0, t1 = max(TL[0], TR[0]), min(TL[-1], TR[-1])
    if t1 - t0 < 2.0:
        return None
    grid = np.arange(t0, t1, 0.05)
    sL = np.interp(grid, TL, _speed(TL, PL))
    sR = np.interp(grid, TR, _speed(TR, PR))
    movL, movR = sL > V_MOVE, sR > V_MOVE
    active = movL | movR
    n_active = int(np.count_nonzero(active))
    if n_active < 10:
        return None
    overlap = float(np.count_nonzero(movL & movR)) / n_active
    eL, eR = path_length(PL), path_length(PR)
    balance = 1.0 - abs(eL - eR) / max(eL + eR, 1e-6)
    return float(balance), overlap


# Solapamiento (fraccion de tiempo con los DOS brazos en movimiento) que se considera
# excelente. No es 1.0: en peg transfer los brazos se turnan por necesidad — solo pueden
# solaparse durante el handoff y mientras uno coloca y el otro va a por el siguiente aro.
# PROVISIONAL: fijado por criterio; medir con operadores de distintos niveles (Fase 3).
OVERLAP_TARGET = 0.5
# Peso del balance dentro del score. Bajo a proposito: en esta tarea el balance sale ~1.0
# SIEMPRE (ambos brazos hacen lo mismo por construccion), asi que era una constante que
# ocupaba la mitad del score e impedia bajar de 50. Se queda solo como control de que
# efectivamente se usan los dos brazos.
BALANCE_WEIGHT = 0.25


def bimanual_score(TL, PL, TR, PR) -> float | None:
    """Coordinacion bimanual 0-100. Manda el SOLAPAMIENTO (la destreza que de verdad varia);
    el balance solo aporta un 25% como comprobacion de que se usan ambos brazos."""
    parts = bimanual_parts(TL, PL, TR, PR)
    if parts is None:
        return None
    balance, overlap = parts
    ov = min(overlap / OVERLAP_TARGET, 1.0) if OVERLAP_TARGET > 0 else 0.0
    return float(np.clip(100.0 * (BALANCE_WEIGHT * balance + (1 - BALANCE_WEIGHT) * ov), 0, 100))
