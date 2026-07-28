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
    # 'side' (lateral) queda en null: nunca se calibro, la altura Z la aproxima la cinematica
    # y la evaluacion no la usaba. Para reactivarla: poner "general2" aqui, calibrarla con
    # vision/calibrate.py y añadirla a VIEWS en web/core.js.
    "cameras": {"top": "general1", "side": None, "wrist_left": "left", "wrist_right": "right"},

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
    # Radio (cm) para considerar un aro "sobre un poste". Cada aro se asigna al poste MAS
    # CERCANO (uno solo), asi que ampliarlo no provoca dobles conteos; lo que hace es admitir
    # aros cada vez mas descentrados respecto al poste configurado — incluidos los que se
    # caen cerca de un poste, que asi se contarian como colocados.
    # Un aro bien puesto queda a <1 cm del centro del poste, asi que 2.5 sobra. Los 3.5 de
    # antes eran un parche de cuando board.pegs estaba mal calibrado (con postes a ~5.5 cm,
    # la frontera entre vecinos cae en ~2.7 cm: por encima de eso los circulos se solapan en
    # el overlay). Con los postes bien calibrados, bajarlo hace la deteccion mas estricta.
    "place_radius_cm": 2.5,
    "seat_max_speed_cm_s": 2.0,    # un aro "asentado" en el poste va casi quieto
    "seat_debounce_s": 0.4,        # anti-rebote para OCUPAR un poste (rapido)
    "vacate_debounce_s": 2.0,      # anti-rebote para VACIAR (lento): tolera que el brazo
                                   # tape un aro asentado sin contarlo como quitado+recolocado
    "init_settle_s": 2.5,          # ventana (desde el 1er frame procesado) para fijar que postes
                                   # empiezan ocupados, sin contarlos. No transferir en estos seg.
    "drop_debounce_s": 0.8,        # un aro en reposo FUERA de todo poste, con las pinzas abiertas,
                                   # se cuenta como CAIDA pasado este tiempo (error de la tarea)
    "max_grasps_per_transfer": 2,  # un handoff limpio usa 2 agarres (uno por brazo). Cada agarre
                                   # de mas cuenta como error: delata que se solto el aro y hubo
                                   # que recogerlo, incluso si cayo sobre un poste (donde la
                                   # caida no se puede detectar geometricamente)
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
    # Por defecto "motor": es la señal mas limpia medida en este hardware. Si el follower
    # arranca SIN --gripper_sensors no llega la corriente y degrada solo a posicion.
    "grasp_source": "motor",

    # Umbral de corriente de grasp_source="motor". Calibrado sobre sesiones reales:
    #   ruido (pinza abierta o cerrada al vacio): <= 15
    #   agarre apretando fuerte: 214-332   ·   agarre SUAVE durante la tarea: ~95-151
    # 120 se quedaba corto: perdia los agarres suaves (justo los que preceden a una caida) y,
    # sin agarre, tampoco se detectaba la caida. 80 captura todos los agarres reales y sigue
    # 5x por encima del ruido. Verificalo con: replay --stats (agarres por umbral).
    "grasp_min_current": 80.0,
    # Bits de alarma del registro Status (lo que enciende el LED rojo). En este hardware
    # 'st' se quedo en 0 siempre, asi que no se usa: basta la corriente. Pon 255 (cualquier
    # alarma) solo si observas que 'st' cambia al sujetar. null = no usar.
    "grasp_status_mask": None,
    # Un aro esta SUJETO si su blob ocupa >= esta fraccion del area de la camara de muñeca
    # y esta en la zona baja (la punta de la pinza). Calibra con el % que muestra el overlay
    # de muñeca. Medido en hardware: sujetando 20-31%, abierto cerca de aros ~15%, vacio 0%
    # -> 0.17 separa "aproximando" de "sujetando". Sube si un aro cercano marca SUJETO en falso.
    "wrist_grasp_area_frac": 0.17,
    "wrist_grasp_min_y_frac": 0.20,   # el aro sujeto esta por debajo de este % de altura

    # HANDOFF bimanual = AMBOS brazos agarraron el aro desde la ultima colocacion. No usa
    # la linea media (el aro queda ocluido por los brazos en el centro), solo los agarres.

    # Pesos de la CALIDAD del movimiento (deben sumar 1.0). El score final es
    # calidad*finalizacion - castigo_errores (ver metrics.py): la finalizacion multiplica
    # (0 aros -> ~0) y cada error resta, asi que aqui solo van las 4 metricas de calidad.
    "weights": {"time": 0.20, "economy": 0.25, "smoothness": 0.35, "bimanual": 0.20},

    # Anclajes del componente TIEMPO (segundos para las 6 transferencias): fast=100 puntos,
    # slow=0, lineal entre medias. Antes se derivaban del objetivo de la tarea (0.6x y 2x de
    # 300 s = 180 y 600), asi que TODO lo que bajara de 180 s puntuaba 100 y el componente era
    # una constante inutil: dos sesiones de 108 y 117 s daban ambas 100.
    # Referencia: un operador CON PRACTICA hace la tarea en ~110 s. Se pone el extremo rapido
    # algo por debajo (90 s) para que quede margen de mejora, y el lento en 360 s para que la
    # escala cubra tambien a un principiante (que tarda bastante mas).
    "time_fast_s": 90.0,
    "time_slow_s": 360.0,

    # Puntos que resta cada error segun su tipo. Una caida es el fallo mas grave; colocar sin
    # handoff es de tecnica; un reagarre es un tropiezo menor. PROVISIONAL (por criterio).
    "error_penalties": {"drop": 10.0, "no_handoff": 6.0, "regrasp": 4.0},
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


def update(changes: dict, path) -> dict:
    """Guarda SOLO las claves indicadas, fusionandolas con lo que ya hubiera en el archivo.

    Los scripts de calibracion deben usar esto en vez de save(load(...)): guardar el config
    COMPLETO congela en el archivo los parametros de algoritmo del dia y, como el archivo tiene
    prioridad sobre estos DEFAULTS, bloquea cualquier mejora posterior del codigo. (Paso de
    verdad: place_radius_cm se quedo en 2.5 en un equipo mientras el codigo ya usaba 3.5.)"""
    p = Path(path)
    local = {}
    if p.exists():
        with open(p, encoding="utf-8") as f:
            local = json.load(f)
    _deep_merge(local, changes)
    save(local, p)
    return local


def _deep_merge(base: dict, other: dict) -> None:
    for k, v in other.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            _deep_merge(base[k], v)
        else:
            base[k] = v
