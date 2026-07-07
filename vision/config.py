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

    # Tablero peg transfer estandar FLS: 6 clavijas (cm, en coords del tablero).
    # El origen (0,0) es la esquina superior-izquierda vista desde la camara cenital.
    "board": {
        "width_cm": 30.0,
        "height_cm": 20.0,
        "midline_x_cm": 15.0,
        "pegs": [[5.0, 5.0], [5.0, 10.0], [5.0, 15.0], [25.0, 5.0], [25.0, 10.0], [25.0, 15.0]],
    },

    # Homografia pixel->cm de la camara cenital (3x3). None = sin calibrar.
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

    # Umbrales de la maquina de estados (cm)
    "lift_z_cm": 2.0,
    "place_radius_cm": 2.5,

    # Umbral de "pinza cerrada" sobre el valor del motor gripper (0=cerrada..100=abierta aprox.)
    "gripper_closed_below": 35.0,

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
