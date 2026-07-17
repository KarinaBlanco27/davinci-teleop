#!/usr/bin/env python
"""Genera una hoja imprimible con los 4 marcadores ArUco de las esquinas del tablero.

Los marcadores quedan colocados con su CENTRO en las 4 esquinas de un rectangulo
de WxH cm (el tablero), en el mismo orden de ids que espera vision/config.py:
    id0 = sup-izq (0,0)   id1 = sup-der (W,0)   id2 = inf-der (W,H)   id3 = inf-izq (0,H)

Uso:
    python -m vision.make_aruco --width_cm 30 --height_cm 22 --marker_cm 3

Imprime el PNG resultante AL 100% (sin "ajustar a pagina") para que la escala sea
exacta. Pega/monta la hoja bajo tu tablero de modo que los centros de los marcadores
coincidan con las esquinas fisicas. El sistema calculara la homografia solo.
"""

import argparse

import numpy as np

import cv2


def marker_image(dictionary, marker_id, size_px):
    # API nueva vs vieja de OpenCV
    if hasattr(cv2.aruco, "generateImageMarker"):
        return cv2.aruco.generateImageMarker(dictionary, marker_id, size_px)
    return cv2.aruco.drawMarker(dictionary, marker_id, size_px)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--width_cm", type=float, default=30.0)
    ap.add_argument("--height_cm", type=float, default=22.0)
    ap.add_argument("--marker_cm", type=float, default=3.0)
    ap.add_argument("--dict", default="DICT_4X4_50")
    ap.add_argument("--ids", default="0,1,2,3", help="orden: sup-izq,sup-der,inf-der,inf-izq")
    ap.add_argument("--dpi", type=int, default=96)
    ap.add_argument("--out", default="aruco_board.png")
    args = ap.parse_args()

    dictionary = cv2.aruco.getPredefinedDictionary(getattr(cv2.aruco, args.dict))
    ids = [int(x) for x in args.ids.split(",")]
    assert len(ids) == 4, "se necesitan exactamente 4 ids"

    px_per_cm = args.dpi / 2.54
    m = int(round(args.marker_cm * px_per_cm))
    margin = m  # espacio para que los marcadores centrados en las esquinas quepan
    bw = int(round(args.width_cm * px_per_cm))
    bh = int(round(args.height_cm * px_per_cm))
    canvas = np.full((bh + 2 * margin, bw + 2 * margin), 255, np.uint8)

    corners_cm = [(0, 0), (args.width_cm, 0), (args.width_cm, args.height_cm), (0, args.height_cm)]
    for mid, (cx_cm, cy_cm) in zip(ids, corners_cm):
        img = marker_image(dictionary, mid, m)
        cx = int(round(cx_cm * px_per_cm)) + margin
        cy = int(round(cy_cm * px_per_cm)) + margin
        x0, y0 = cx - m // 2, cy - m // 2
        canvas[y0:y0 + m, x0:x0 + m] = img
        cv2.putText(canvas, f"id{mid}", (x0, y0 - 4), cv2.FONT_HERSHEY_SIMPLEX, 0.5, 0, 1)

    # Rectangulo guia del tablero (donde van los postes)
    cv2.rectangle(canvas, (margin, margin), (margin + bw, margin + bh), 0, 1)
    cv2.imwrite(args.out, canvas)
    print(f"Guardado {args.out}")
    print(f"  Tablero {args.width_cm}x{args.height_cm} cm | marcadores {args.marker_cm} cm | "
          f"{args.dict} ids {ids} | {args.dpi} DPI")
    print("  IMPRIME AL 100% (sin ajustar a pagina). Verifica midiendo un marcador con regla.")


if __name__ == "__main__":
    main()
