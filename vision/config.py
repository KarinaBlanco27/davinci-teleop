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
    # Que canal de video cumple cada rol (nombres = salas de follower_webrtc).
    # wrist_left/wrist_right = las camaras en las MUÑECAS de los brazos (para detectar
    # el agarre/handoff por vision, independiente del bus serial). Suelen ser los mismos
    # canales que los brazos ("left"/"right").
    "cameras": {"top": "general1", "side": "general2", "wrist_left": "left", "wrist_right": "right"},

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
    "seat_debounce_s": 0.4,        # anti-rebote para OCUPAR un poste (rapido)
    "vacate_debounce_s": 2.0,      # anti-rebote para VACIAR (lento): tolera que el brazo
                                   # tape un aro asentado sin contarlo como quitado+recolocado
    "init_settle_s": 2.5,          # ventana (desde el 1er frame procesado) para fijar que postes
                                   # empiezan ocupados, sin contarlos. No transferir en estos seg.
    "lift_z_cm": 2.0,              # altura minima (cm) para "levantado" (solo camara lateral)

    # Umbral de "pinza cerrada". Ponlo JUSTO por encima del valor de cerrado, NO a la mitad:
    # durante la tarea la pinza a veces abre solo un poco al soltar, y si el umbral esta muy
    # alto ese "abierto parcial" no cruza el umbral -> no se detecta el flanco de agarre.
    # Con cerrado ~1-8 y abierto ~99, 15 funciona bien (cerrado <15, cualquier apertura >15).
    #  - Si CERRADA da un valor BAJO (default): usa gripper_closed_below.
    #  - Si CERRADA da un valor ALTO: pon gripper_closed_above y deja below en null.
    "gripper_closed_below": 15.0,
    "gripper_closed_above": None,

    # --- Fuente del AGARRE para el handoff ---
    # "gripper": posicion del gripper (abierto ~99 vs cerrado <15). Simple y probado.
    # "wrist":   camaras de muñeca (un aro sujeto llena la vista). No depende del bus
    #            serial, pero se cae si una camara de brazo falla.
    # "motor":   posicion Y esfuerzo del motor del gripper (corriente/alarma) — al cerrar
    #            sobre un aro el motor no alcanza su objetivo y se fuerza (es lo que
    #            enciende el LED rojo). Requiere arrancar con --gripper_sensors.
    "grasp_source": "gripper",

    # Umbrales de grasp_source="motor". Se calibran mirando 'cur=' y 'st=' en el overlay
    # con la pinza: (a) abierta, (b) cerrada al vacio, (c) cerrada sujetando un aro.
    #  - grasp_min_current: corriente minima para considerar que sujeta algo. null = no usar.
    #  - grasp_status_mask: bits de alarma del registro Status que indican sobrecarga.
    #    null = no usar. Si no sabes que bits son, deja null y usa la corriente; o pon 255
    #    (cualquier alarma) si con la pinza al vacio 'st=0' y sujetando 'st' es distinto de 0.
    # Si ambos quedan en null, "motor" se comporta como "gripper" (solo posicion).
    "grasp_min_current": None,
    "grasp_status_mask": None,
    # Un aro esta SUJETO si su blob ocupa >= esta fraccion del area de la camara de muñeca
    # y esta en la zona baja (la punta de la pinza). Calibra con el % que muestra el overlay
    # de muñeca. Medido en hardware: sujetando 20-31%, abierto cerca de aros ~15%, vacio 0%
    # -> 0.17 separa "aproximando" de "sujetando". Sube si un aro cercano marca SUJETO en falso.
    "wrist_grasp_area_frac": 0.17,
    "wrist_grasp_min_y_frac": 0.20,   # el aro sujeto esta por debajo de este % de altura

    # --- FASE 1: fusion cinematica (handoff bimanual por POSICION del gripper) ---
    # Por defecto el AGARRE se detecta por POSICION (abierto ~99 vs cerrado <35): es
    # limpio y suficiente para los flancos abrir/cerrar del handoff. La carga del motor
    # (grasp_min_load) SOLO se usa si arrancas el follower con --gripper_load; en los
    # STS3215 con aros ligeros la carga no distingue agarre (solo sube al moverse), asi
    # que normalmente se deja apagada. Si la activas, calibra grasp_min_load con el 'ld'
    # del overlay (cerrado al vacio vs cerrado con aro).
    "grasp_min_load": 50.0,
    # HANDOFF bimanual = AMBOS brazos agarraron el aro desde la ultima colocacion. No usa
    # la linea media (el aro queda ocluido por los brazos en el centro), solo los agarres.

    # Pesos de la CALIDAD del movimiento (deben sumar 1.0). El score final es
    # calidad*finalizacion - castigo_errores (ver metrics.py): la finalizacion multiplica
    # (0 aros -> ~0) y cada error resta, asi que aqui solo van las 4 metricas de calidad.
    "weights": {"time": 0.20, "economy": 0.25, "smoothness": 0.35, "bimanual": 0.20},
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
