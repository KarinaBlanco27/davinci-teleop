#!/usr/bin/env python
"""Limpia vision_config.json dejando SOLO lo que describe este equipo.

Por que: pick_pegs guarda el config COMPLETO (no solo los postes), asi que el archivo local
acaba con copias de todos los parametros de algoritmo tal como estaban ese dia. Como el
archivo tiene prioridad sobre los valores del codigo, esas copias viejas BLOQUEAN las mejoras
que se van haciendo (paso con place_radius_cm: el codigo ya usaba 3.5 y el equipo seguia
con 2.5, perdiendo colocaciones).

Regla: se conserva lo que es propio de ESTE montaje (tablero, postes, camaras, marcadores,
color de los aros, umbrales medidos en estos servos) y se elimina el resto, que pasa a
tomarse de vision/config.py y asi se actualiza solo con cada git pull.

Uso:
    python -m vision.prune_config            # muestra que haria, sin tocar nada
    python -m vision.prune_config --write    # aplica (deja copia .bak)
"""

import argparse
import json
import shutil
from pathlib import Path

from . import config as cfgmod

CONFIG_PATH = Path(__file__).parent.parent / "vision_config.json"

# Propio de este equipo -> se queda en el archivo local.
KEEP = {
    "cameras":              "que canal de video es cada camara",
    "board":                "medidas del tablero y posiciones de los postes (pick_pegs)",
    "aruco":                "marcadores usados para la homografia",
    "homography":           "homografia manual (respaldo si no hay ArUco)",
    "side":                 "calibracion de la camara lateral",
    "hsv":                  "color de los aros / iluminacion de la sala",
    "min_ring_area_px":     "tamaño minimo del aro en pixeles",
    "n_rings":              "numero de aros de la tarea",
    "gripper_closed_below": "umbral de pinza cerrada (medido en estos servos)",
    "gripper_closed_above": "idem, para grippers invertidos",
    "grasp_min_current":    "corriente de agarre (medida en estos servos)",
    "grasp_status_mask":    "bits de alarma del motor (medidos en estos servos)",
}
# Nota: place_radius_cm NO se conserva a proposito. Es tolerancia del algoritmo, no una
# propiedad del montaje, y su valor bueno (3.5) se calibro con --sweep sobre una sesion real
# y vive en el codigo; dejar el 2.5 viejo en el archivo era justo lo que perdia colocaciones.


def prune(cfg: dict) -> tuple[dict, list]:
    kept = {k: v for k, v in cfg.items() if k in KEEP}
    removed = sorted(k for k in cfg if k not in KEEP)
    return kept, removed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--write", action="store_true", help="aplica los cambios (crea un .bak)")
    ap.add_argument("--path", default=str(CONFIG_PATH), help="ruta del vision_config.json")
    args = ap.parse_args()

    path = Path(args.path)
    if not path.exists():
        raise SystemExit(f"No existe {path} (nada que limpiar: ya se usan los valores del codigo).")
    cfg = json.loads(path.read_text(encoding="utf-8"))
    kept, removed = prune(cfg)

    print(f"{path}\n")
    print("SE CONSERVAN (propios de este equipo):")
    for k in sorted(kept):
        print(f"  {k:<22} {KEEP[k]}")
    print("\nSE ELIMINAN (pasan a tomarse de vision/config.py y se actualizan con git pull):")
    defaults = cfgmod.DEFAULTS
    for k in removed:
        d = defaults.get(k, "(ya no existe en el codigo)")
        print(f"  {k:<22} tenia {json.dumps(cfg[k], ensure_ascii=False)}  ->  ahora {json.dumps(d, ensure_ascii=False) if k in defaults else d}")
    if not removed:
        print("  (nada: el archivo ya esta limpio)")

    if not args.write:
        print("\nEsto fue una simulacion. Para aplicarlo:  python -m vision.prune_config --write")
        return

    shutil.copy2(path, path.with_suffix(".json.bak"))
    with open(path, "w", encoding="utf-8") as f:
        json.dump(kept, f, indent=2, ensure_ascii=False)
    print(f"\nHecho. Copia de seguridad en {path.with_suffix('.json.bak').name}")
    # Verificacion: el config efectivo (defaults + archivo) sigue teniendo lo esencial
    eff = cfgmod.load(path)
    print(f"Config efectivo: {len(eff['board']['pegs'])} postes, "
          f"place_radius_cm={eff['place_radius_cm']}, grasp_source={eff['grasp_source']}, "
          f"grasp_min_current={eff['grasp_min_current']}")


if __name__ == "__main__":
    main()
