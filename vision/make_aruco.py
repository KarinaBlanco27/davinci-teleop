#!/usr/bin/env python
"""Genera una hoja A4 imprimible con los marcadores ArUco de las esquinas del tablero,
listos para RECORTAR y PEGAR en las 4 esquinas fisicas.

Los marcadores NO van en sus posiciones del tablero (eso no cabe en A4): van en una
rejilla a TAMANO REAL (3 cm por defecto). Cada uno viene etiquetado con la esquina a la
que pertenece, con borde blanco (zona silenciosa que ArUco necesita) y linea de corte.
Se imprimen 2 juegos por defecto (--copies) por si uno se daña.

Orden de ids (debe coincidir con vision_config.json > aruco > ids):
    id0 = SUP-IZQ (0,0)   id1 = SUP-DER (W,0)   id2 = INF-DER (W,H)   id3 = INF-IZQ (0,H)

Uso:
    python -m vision.make_aruco --marker_cm 3 --copies 2

IMPRIME:
  - Papel A4, orientacion VERTICAL.
  - En el dialogo de impresion elige "Ajustar a pagina" / "Fit to page" (la imagen YA
    tiene proporcion A4, asi la escala sale exacta). Verifica con la regla de la hoja.
"""

import argparse

import numpy as np

import cv2

A4_W_CM, A4_H_CM = 21.0, 29.7
CORNERS = ["SUP-IZQ (0,0)", "SUP-DER (W,0)", "INF-DER (W,H)", "INF-IZQ (0,H)"]


def marker_image(dictionary, marker_id, size_px):
    if hasattr(cv2.aruco, "generateImageMarker"):
        return cv2.aruco.generateImageMarker(dictionary, marker_id, size_px)
    return cv2.aruco.drawMarker(dictionary, marker_id, size_px)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--marker_cm", type=float, default=3.0, help="lado del marcador (cm)")
    ap.add_argument("--copies", type=int, default=2, help="juegos completos de 4 marcadores")
    ap.add_argument("--dict", default="DICT_4X4_50")
    ap.add_argument("--ids", default="0,1,2,3", help="orden: sup-izq,sup-der,inf-der,inf-izq")
    ap.add_argument("--dpi", type=int, default=300)
    ap.add_argument("--out", default="aruco_markers_A4.png")
    args = ap.parse_args()

    dictionary = cv2.aruco.getPredefinedDictionary(getattr(cv2.aruco, args.dict))
    ids = [int(x) for x in args.ids.split(",")]
    assert len(ids) == 4, "se necesitan exactamente 4 ids"

    ppc = args.dpi / 2.54
    W = int(round(A4_W_CM * ppc))
    H = int(round(A4_H_CM * ppc))
    canvas = np.full((H, W, 3), 255, np.uint8)

    m = int(round(args.marker_cm * ppc))          # lado del marcador negro
    quiet = int(round(0.4 * ppc))                 # zona silenciosa blanca (obligatoria)
    block = m + 2 * quiet                          # bloque marcador+zona
    label_h = int(round(0.9 * ppc))               # espacio para la etiqueta debajo
    cell_h = block + label_h + int(round(0.5 * ppc))

    cols = 2
    margin_x = int(round(1.2 * ppc))
    margin_top = int(round(1.2 * ppc))
    col_w = (W - 2 * margin_x) // cols

    # Lista de (id, etiqueta) para todos los juegos
    items = []
    for c in range(args.copies):
        for mid, corner in zip(ids, CORNERS):
            tag = f"id{mid} - {corner}" + (f"  (juego {c + 1})" if args.copies > 1 else "")
            items.append((mid, tag))

    for k, (mid, tag) in enumerate(items):
        r, c = divmod(k, cols)
        cx = margin_x + c * col_w + col_w // 2
        y0 = margin_top + r * cell_h
        # marcador con su zona silenciosa
        mk = cv2.cvtColor(marker_image(dictionary, mid, m), cv2.COLOR_GRAY2BGR)
        bx = cx - m // 2
        canvas[y0 + quiet:y0 + quiet + m, bx:bx + m] = mk
        # linea de corte alrededor del bloque
        cv2.rectangle(canvas, (cx - block // 2, y0), (cx - block // 2 + block, y0 + block),
                      (150, 150, 150), 1)
        # etiqueta
        cv2.putText(canvas, tag, (cx - block // 2, y0 + block + int(0.55 * ppc)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5 * args.dpi / 150, (0, 0, 0),
                    max(1, args.dpi // 200))

    # Referencia de escala (5 cm) para verificar la impresion
    ry = H - int(round(1.2 * ppc))
    rx = margin_x
    cv2.line(canvas, (rx, ry), (rx + int(round(5 * ppc)), ry), (0, 0, 0), max(2, args.dpi // 150))
    for tick_cm in range(6):
        tx = rx + int(round(tick_cm * ppc))
        cv2.line(canvas, (tx, ry - 8), (tx, ry + 8), (0, 0, 0), max(1, args.dpi // 250))
    cv2.putText(canvas, "5 cm - verifica con regla (debe medir 5.0 cm)",
                (rx, ry - int(0.3 * ppc)), cv2.FONT_HERSHEY_SIMPLEX,
                0.5 * args.dpi / 150, (0, 0, 0), max(1, args.dpi // 200))

    cv2.imwrite(args.out, canvas)
    print(f"Guardado {args.out}  (A4 {args.dpi} DPI, {len(items)} marcadores, "
          f"{args.marker_cm} cm, {args.dict})")
    print("  Imprime en A4 VERTICAL con 'Ajustar a pagina'. Verifica la regla de 5 cm.")
    print("  Recorta por las lineas grises y pega cada marcador en su esquina (ver etiqueta).")


if __name__ == "__main__":
    main()
