"""Configuracion del modulo de vision (vision_config.json en examples/davinci_sim/).

Se genera/actualiza con calibrate.py. Si el archivo no existe, se usan estos
valores por defecto (la homografia identidad marca el sistema como NO calibrado:
las metricas cinematicas de telemetria funcionan igual; las de vision seran
aproximadas hasta calibrar).
"""

import copy
import json
from pathlib import Path

DEFAULTS = {
    # Que canal de video cumple cada rol (nombres = salas de follower_webrtc)
    "cameras": {"top": "general1", "side": "general2"},

    # Tablero peg transfer (cm, en coords del tablero). El origen (0,0) es la esquina
    # superior-izquierda vista desde la camara cenital. 12 postes: 6 izquierda + 6 derecha
    # (2 columnas x 3 filas por lado), tablero de 30 x 22 cm. AJUSTA estas posiciones a tu
    # tablero real mirando el overlay de debug (los circulos verdes deben caer en los postes).
    "board": {
        "width_cm": 30.0,
        "height_cm": 22.0,
        "midline_x_cm": 15.0,
        "pegs": [
            [5.0, 6.0], [5.0, 11.0], [5.0, 16.0], [10.0, 6.0], [10.0, 11.0], [10.0, 16.0],
            [20.0, 6.0], [20.0, 11.0], [20.0, 16.0], [25.0, 6.0], [25.0, 11.0], [25.0, 16.0],
        ],
    },

    # ArUco: 4 marcadores en las esquinas -> homografia automatica cada frame.
    # ids en orden: sup-izq (0,0), sup-der (W,0), inf-der (W,H), inf-izq (0,H).
    # Genera los marcadores con:  python -m vision.make_aruco --width_cm 30 --height_cm 22
    "aruco": {
        "enabled": True,
        "dict": "DICT_4X4_50",
        "ids": [0, 1, 2, 3],
        "marker_cm": 3.0,
    },

    # Homografia pixel->cm de la camara cenital (3x3). None = sin calibrar.
    # (Solo se usa como respaldo si NO se detectan los marcadores ArUco.)
    "homography": None,

    # Camara lateral: linea de la mesa (px) y escala vertical px/cm para estimar altura Z.
    "side": {"table_y_px": None, "px_per_cm": None},

    # Segmentacion HSV de los aros (por defecto: rojo, con doble rango por el wrap de H)
    "hsv": {
        "lower": [0, 120, 80], "upper": [12, 255, 255],
        "lower2": [170, 120, 80], "upper2": [180, 255, 255],
    },
    "min_ring_area_px": 150,
    "n_rings": 6,

    # Deteccion de transferencias por OCUPACION DE POSTES (PegTransferKinematic)
    "place_radius_cm": 2.5,        # radio (cm) para considerar un aro "sobre un poste"
    "seat_max_speed_cm_s": 2.0,    # un aro "asentado" en el poste va casi quieto
    "seat_debounce_s": 0.4,        # anti-rebote de ocupacion (evita conteos por parpadeo)
    "init_settle_s": 1.5,          # ventana inicial para fijar el estado de partida (no cuenta)
    "lift_z_cm": 2.0,              # altura minima (cm) para "levantado" (solo camara lateral)

    # Umbral de "pinza cerrada". Mira el valor del gripper en el overlay de debug con la
    # pinza abierta y cerrada, y pon el umbral entre ambos.
    #  - Si CERRADA da un valor BAJO (default): usa gripper_closed_below.
    #  - Si CERRADA da un valor ALTO: pon gripper_closed_above y deja below en null.
    "gripper_closed_below": 35.0,
    "gripper_closed_above": None,

    # --- FASE 1: fusion cinematica (handoff bimanual por POSICION del gripper) ---
    # Por defecto el AGARRE se detecta por POSICION (abierto ~99 vs cerrado <35): es
    # limpio y suficiente para los flancos abrir/cerrar del handoff. La carga del motor
    # (grasp_min_load) SOLO se usa si arrancas el follower con --gripper_load; en los
    # STS3215 con aros ligeros la carga no distingue agarre (solo sube al moverse), asi
    # que normalmente se deja apagada. Si la activas, calibra grasp_min_load con el 'ld'
    # del overlay (cerrado al vacio vs cerrado con aro).
    "grasp_min_load": 50.0,
    # HANDOFF = un brazo suelta mientras el otro agarra dentro de esta ventana (s),
    # con un aro cerca de la linea media. Valida la tecnica bimanual del peg transfer.
    "handoff_window_s": 1.5,          # separacion max entre soltar(un brazo) y agarrar(el otro)
    "handoff_midline_margin_cm": 5.0, # 'cerca de la linea media' = |x - midline| <= esto
    "handoff_recent_s": 1.5,          # tolera oclusion: acepta si hubo aro en la linea media hace <= esto

    # Pesos del score para peg transfer (deben sumar 1.0)
    "weights": {"time": 0.20, "economy": 0.20, "smoothness": 0.20, "bimanual": 0.15, "errors": 0.25},
}


def load(path) -> dict:
    cfg = copy.deepcopy(DEFAULTS)
    p = Path(path)
    if p.exists():
        with open(p, encoding="utf-8") as f:
            user = json.load(f)
        _deep_merge(cfg, user)
    return cfg


def save(cfg: dict, path) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)


def _deep_merge(base: dict, other: dict) -> None:
    for k, v in other.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            _deep_merge(base[k], v)
        else:
            base[k] = v
