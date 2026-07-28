#!/usr/bin/env python
"""Selector interactivo de postes: haz clic en cada poste fisico y guarda sus
posiciones (cm) en vision_config.json > board.pegs, usando la homografia de ArUco.

Correr en la PC ESCLAVA con el follower DETENIDO (la camara debe estar libre) y los
4 marcadores ArUco visibles en el tablero:
    python -m vision.pick_pegs --top_index 2

- Con ventana (GUI): clic izquierdo = agregar poste, 'u' = deshacer el ultimo,
  's' = guardar, 'q' = salir sin guardar.
- Sin ventana (OpenCV headless): guarda 'pick_pegs.png'; abrela, anota las coordenadas
  de PIXEL de cada poste (el cursor las muestra en Paint) y teclealas aqui.

El origen (0,0) es el marcador id0 (esquina sup-izq); el tablero llega a (ancho, alto) cm.
"""

import argparse
from pathlib import Path

import numpy as np

import cv2

from . import config as cfgmod
from .detector import ArucoBoard, TopView

CONFIG_PATH = Path(__file__).parent.parent / "vision_config.json"


def has_gui() -> bool:
    try:
        cv2.namedWindow("t"); cv2.destroyWindow("t"); return True
    except cv2.error:
        return False


def grab(index):
    cap = cv2.VideoCapture(index, cv2.CAP_DSHOW)
    for _ in range(5):           # descarta primeros frames (autoexposicion)
        cap.read()
    ok, frame = cap.read()
    cap.release()
    if not ok:
        raise RuntimeError(f"No se pudo capturar de la camara index={index}")
    return frame


def draw_overlay(frame, top, pegs_px):
    img = frame.copy()
    for i, (px, py) in enumerate(pegs_px):
        cv2.circle(img, (int(px), int(py)), 8, (0, 220, 0), 2)
        cv2.putText(img, str(i + 1), (int(px) + 10, int(py) - 10),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 220, 0), 2)
    txt = f"{len(pegs_px)} postes | clic=agregar  u=deshacer  s=guardar  q=salir"
    cv2.putText(img, txt, (8, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 3)
    cv2.putText(img, txt, (8, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 255, 255), 1)
    return img


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top_index", type=int, required=True, help="indice de la camara cenital")
    args = ap.parse_args()

    cfg = cfgmod.load(CONFIG_PATH)
    frame = grab(args.top_index)

    aruco = ArucoBoard(cfg)
    if not aruco.enabled:
        raise SystemExit("ArUco esta deshabilitado en el config (aruco.enabled=false).")
    aruco.update(frame)
    if aruco.H is None:
        raise SystemExit("No se detectaron los 4 marcadores ArUco. Asegurate de que se "
                         "vean completos y bien iluminados, y vuelve a intentar.")
    top = TopView(cfg)
    top.set_homography(aruco.H)

    pegs_px = []

    def commit():
        pegs_cm = top.to_cm(pegs_px)
        pegs = [[round(float(x), 2), round(float(y), 2)] for x, y in pegs_cm]
        # Guarda SOLO los postes (no el config entero): asi el archivo local no congela los
        # parametros de algoritmo del dia ni bloquea las mejoras posteriores del codigo.
        cfgmod.update({"board": {"pegs": pegs}}, CONFIG_PATH)
        print(f"Guardados {len(pegs)} postes en {CONFIG_PATH}:")
        for i, p in enumerate(pegs):
            print(f"  poste {i + 1}: {p} cm")

    if has_gui():
        win = "Selecciona los postes"
        cv2.namedWindow(win)

        def on_mouse(ev, x, y, *_):
            if ev == cv2.EVENT_LBUTTONDOWN:
                pegs_px.append((x, y))

        cv2.setMouseCallback(win, on_mouse)
        print("Haz clic en cada poste. 'u'=deshacer, 's'=guardar, 'q'=salir.")
        while True:
            cv2.imshow(win, draw_overlay(frame, top, pegs_px))
            k = cv2.waitKey(20) & 0xFF
            if k == ord("u") and pegs_px:
                pegs_px.pop()
            elif k == ord("s"):
                commit(); break
            elif k == ord("q"):
                print("Salir sin guardar."); break
        cv2.destroyAllWindows()
    else:
        cv2.imwrite("pick_pegs.png", frame)
        print("OpenCV sin ventana. Se guardo 'pick_pegs.png'.")
        print("Abrela (ej. en Paint, el cursor muestra la coordenada abajo) y teclea el")
        print("pixel de cada poste como 'x,y'. Enter vacio para terminar.")
        while True:
            raw = input(f"  poste {len(pegs_px) + 1} (x,y o Enter para terminar): ").strip()
            if not raw:
                break
            try:
                x, y = raw.split(",")
                pegs_px.append((float(x), float(y)))
            except ValueError:
                print("  formato invalido, usa x,y")
        if pegs_px:
            commit()
        else:
            print("Sin postes; no se guardo nada.")


if __name__ == "__main__":
    main()
