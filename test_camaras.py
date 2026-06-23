#!/usr/bin/env python
"""
Prueba visual de camaras. Abre cada indice 0..N y muestra el video real
(no solo isOpened(), que da falsos positivos con DSHOW).

Uso:  python test_camaras.py
Presiona Q en la ventana para pasar a la siguiente camara.
"""

import cv2

MAX_INDEX = 4

for i in range(MAX_INDEX):
    cap = cv2.VideoCapture(i, cv2.CAP_DSHOW)
    ok, frame = cap.read()
    if not ok or frame is None:
        print(f"Camara {i}: NO entrega video (ignorar)")
        cap.release()
        continue

    print(f"Camara {i}: ENTREGA VIDEO -> mira la ventana. Presiona Q para continuar.")
    while True:
        ok, frame = cap.read()
        if ok and frame is not None:
            cv2.putText(frame, f"INDICE {i}", (20, 50),
                        cv2.FONT_HERSHEY_SIMPLEX, 1.5, (0, 255, 0), 3)
            cv2.imshow(f"Camara indice {i}", frame)
        if cv2.waitKey(1) & 0xFF == ord("q"):
            break
    cap.release()
    cv2.destroyAllWindows()

print("Fin. Usa los indices que SI entregaron video.")
