#!/usr/bin/env python
"""Calibracion de las camaras de evaluacion (correr en la PC esclava, con el
follower DETENIDO para que las camaras esten libres).

    python -m vision.calibrate --top_index 2 --side_index 0

Pasos:
  1. CENITAL: clic en las 4 esquinas del tablero (orden: sup-izq, sup-der,
     inf-der, inf-izq) -> homografia pixel->cm.
  2. CENITAL: clic en cada clavija (6) -> posiciones en cm.
  3. LATERAL: clic en la linea de la mesa y luego en la parte superior de un
     objeto de altura conocida -> escala Z.

Si tu OpenCV es "headless" (sin ventanas), el script guarda capturas
(calib_top.png / calib_side.png) y te pide teclear las coordenadas de pixel
(puedes leerlas abriendo la imagen en Paint: el cursor las muestra abajo).
Resultado: actualiza vision_config.json junto a follower_webrtc.py.
"""

import argparse
from pathlib import Path

import numpy as np

import cv2

from . import config as cfgmod

CONFIG_PATH = Path(__file__).parent.parent / "vision_config.json"


def grab(index: int):
    cap = cv2.VideoCapture(index, cv2.CAP_DSHOW)
    ok, frame = cap.read()
    cap.release()
    if not ok:
        raise RuntimeError(f"No se pudo capturar de la camara index={index}")
    return frame


def has_gui() -> bool:
    try:
        cv2.namedWindow("t")
        cv2.destroyWindow("t")
        return True
    except cv2.error:
        return False


def click_points(frame, n: int, title: str) -> list:
    """Recoge n clics sobre la imagen (GUI) o pide coordenadas por teclado."""
    pts = []
    if has_gui():
        disp = frame.copy()
        print(f"\n[{title}] Haz {n} clic(s) en la ventana. ESC para abortar.")

        def cb(ev, x, y, *_):
            if ev == cv2.EVENT_LBUTTONDOWN and len(pts) < n:
                pts.append((float(x), float(y)))
                cv2.circle(disp, (x, y), 6, (0, 255, 0), -1)
                cv2.putText(disp, str(len(pts)), (x + 8, y - 8),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 0), 2)

        cv2.namedWindow(title)
        cv2.setMouseCallback(title, cb)
        while len(pts) < n:
            cv2.imshow(title, disp)
            if cv2.waitKey(30) & 0xFF == 27:
                raise SystemExit("Calibracion abortada.")
        cv2.destroyWindow(title)
    else:
        fname = f"calib_{title}.png"
        cv2.imwrite(fname, frame)
        print(f"\n[{title}] OpenCV sin GUI. Se guardo '{fname}': abrela (ej. en Paint,")
        print("el cursor muestra la coordenada abajo-izquierda) y teclea los puntos.")
        for i in range(n):
            raw = input(f"  punto {i + 1}/{n} como 'x,y': ").strip()
            x, y = raw.split(",")
            pts.append((float(x), float(y)))
    return pts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top_index", type=int, required=True, help="indice de la camara cenital")
    ap.add_argument("--side_index", type=int, required=True, help="indice de la camara lateral")
    ap.add_argument("--width_cm", type=float, default=30.0, help="ancho del tablero (cm)")
    ap.add_argument("--height_cm", type=float, default=20.0, help="alto del tablero (cm)")
    ap.add_argument("--ref_height_cm", type=float, default=5.0,
                    help="altura del objeto de referencia para la camara lateral (cm)")
    ap.add_argument("--n_pegs", type=int, default=6)
    args = ap.parse_args()

    cfg = cfgmod.load(CONFIG_PATH)
    W, H = args.width_cm, args.height_cm

    # --- 1. Homografia cenital ---
    top = grab(args.top_index)
    corners = click_points(top, 4, "top")
    dst = np.array([[0, 0], [W, 0], [W, H], [0, H]], dtype=np.float64)
    Hmat, _ = cv2.findHomography(np.array(corners), dst)
    cfg["homography"] = Hmat.tolist()
    cfg["board"]["width_cm"], cfg["board"]["height_cm"] = W, H
    cfg["board"]["midline_x_cm"] = W / 2.0
    print(f"Homografia OK. Linea media en x={W / 2.0} cm.")

    # --- 2. Clavijas ---
    pegs_px = click_points(top, args.n_pegs, "pegs")
    pts = np.array(pegs_px, dtype=np.float64).reshape(-1, 1, 2)
    pegs_cm = cv2.perspectiveTransform(pts, Hmat).reshape(-1, 2)
    cfg["board"]["pegs"] = [[round(float(x), 2), round(float(y), 2)] for x, y in pegs_cm]
    print(f"Clavijas (cm): {cfg['board']['pegs']}")

    # --- 3. Escala Z lateral ---
    side = grab(args.side_index)
    (mesa, tope) = click_points(side, 2, "side")
    px = abs(mesa[1] - tope[1])
    cfg["side"]["table_y_px"] = float(mesa[1])
    cfg["side"]["px_per_cm"] = px / args.ref_height_cm
    print(f"Lateral: mesa y={mesa[1]:.0f}px, escala={cfg['side']['px_per_cm']:.2f} px/cm")

    # Guarda SOLO lo calibrado (no el config entero): asi el archivo local no congela los
    # parametros de algoritmo del dia ni bloquea las mejoras posteriores del codigo.
    cfgmod.update({
        "homography": cfg["homography"],
        "board": {k: cfg["board"][k] for k in ("width_cm", "height_cm", "midline_x_cm", "pegs")},
        "side": cfg["side"],
    }, CONFIG_PATH)
    print(f"\nGuardado en {CONFIG_PATH}. Ya puedes arrancar follower_webrtc.py.")


if __name__ == "__main__":
    main()
