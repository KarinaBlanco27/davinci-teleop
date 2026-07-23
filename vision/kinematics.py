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

    def add(self, t: float, pos: dict):
        p = fk_effector(pos)
        g = pos.get("gripper.pos", 0.0)
        ld = pos.get("gripper.load")  # magnitud de carga 0-1000 (None si no llega)
        with self._lock:
            self.t.append(t)
            self.xyz.append(p)
            self.grip.append(g)
            self.load.append(ld)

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


def ldlj(T: np.ndarray, P: np.ndarray) -> float | None:
    """LDLJ crudo (log dimensionless jerk). Mas alto = menos temblor. None si faltan datos.
    Es el valor SIN mapear; se usa para calibrar el rango del score de suavidad."""
    if len(T) < 10:
        return None
    v = np.gradient(P, T, axis=0)
    a = np.gradient(v, T, axis=0)
    j = np.gradient(a, T, axis=0)
    dur = float(T[-1] - T[0])
    vpeak = float(np.max(np.linalg.norm(v, axis=1)))
    if dur <= 0 or vpeak < 1e-4:
        return None
    integ = float(np.trapz(np.sum(j**2, axis=1), T))
    return float(-math.log(max(dur**3 / vpeak**2 * integ, 1e-12)))


# Rango empirico del mapeo LDLJ -> 0-100 (a calibrar con corridas reales, Paso 3).
LDLJ_SHAKY, LDLJ_SMOOTH = -12.0, -4.0


def smoothness_score(T: np.ndarray, P: np.ndarray) -> float | None:
    """Suavidad 0-100 basada en LDLJ. Mas alto = menos temblor."""
    val = ldlj(T, P)
    if val is None:
        return None
    return float(np.clip(100.0 * (val - LDLJ_SHAKY) / (LDLJ_SMOOTH - LDLJ_SHAKY), 0, 100))


def bimanual_score(TL, PL, TR, PR) -> float | None:
    """Coordinacion bimanual 0-100: 50% balance de actividad + 50% correlacion temporal
    de los perfiles de velocidad de ambos brazos."""
    if TL is None or TR is None:
        return None
    t0, t1 = max(TL[0], TR[0]), min(TL[-1], TR[-1])
    if t1 - t0 < 2.0:
        return None
    grid = np.arange(t0, t1, 0.05)
    sL = np.interp(grid, TL, _speed(TL, PL))
    sR = np.interp(grid, TR, _speed(TR, PR))
    eL, eR = path_length(PL), path_length(PR)
    balance = 1.0 - abs(eL - eR) / max(eL + eR, 1e-6)
    if np.std(sL) < 1e-6 or np.std(sR) < 1e-6:
        corr = 0.0
    else:
        corr = float(np.corrcoef(sL, sR)[0, 1])
    return float(np.clip(100.0 * (0.5 * balance + 0.5 * max(corr, 0.0)), 0, 100))
