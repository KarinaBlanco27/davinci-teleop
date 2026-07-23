"""Deteccion de aros por color (HSV) y tracking simple por vecino mas cercano.

- Camara CENITAL: posiciones XY de los aros en cm (via homografia pixel->cm).
- Camara LATERAL: altura Z (cm) del aro mas alto sobre la mesa (asume que solo
  un aro esta en el aire a la vez, como en peg transfer estandar).
"""

import numpy as np

import cv2


class ColorRingDetector:
    def __init__(self, cfg: dict):
        c = cfg.get("hsv", {})
        self.lo1 = np.array(c.get("lower", [0, 120, 80]), dtype=np.uint8)
        self.hi1 = np.array(c.get("upper", [12, 255, 255]), dtype=np.uint8)
        self.lo2 = np.array(c.get("lower2", [170, 120, 80]), dtype=np.uint8)
        self.hi2 = np.array(c.get("upper2", [180, 255, 255]), dtype=np.uint8)
        self.min_area = cfg.get("min_ring_area_px", 150)

    def detect(self, bgr) -> list:
        """Devuelve [(cx_px, cy_px, area_px), ...] de los blobs color-aro."""
        hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
        mask = cv2.inRange(hsv, self.lo1, self.hi1) | cv2.inRange(hsv, self.lo2, self.hi2)
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        out = []
        for c in contours:
            a = cv2.contourArea(c)
            if a < self.min_area:
                continue
            m = cv2.moments(c)
            if m["m00"] == 0:
                continue
            out.append((m["m10"] / m["m00"], m["m01"] / m["m00"], a))
        return out


class WristGraspDetector:
    """Detecta si la pinza SUJETA un aro usando la camara de su muñeca.

    Un aro sujeto queda pegado a la punta de la pinza -> llena buena parte de la vista
    (blob grande) y esta en la zona baja del cuadro. Un aro lejano (en un poste) se ve
    pequeño y no cuenta. Es una señal de agarre INDEPENDIENTE del bus serial (viaja por el
    canal de video), asi que es robusta a los drops del serial que rompen la telemetria del
    gripper. El umbral de area se calibra mirando el % del overlay (pinza vacia vs. con aro).
    """

    def __init__(self, cfg: dict):
        self.detector = ColorRingDetector(cfg)
        self.area_frac = cfg.get("wrist_grasp_area_frac", 0.05)
        self.min_y_frac = cfg.get("wrist_grasp_min_y_frac", 0.30)

    def detect(self, bgr):
        """Devuelve (holding: bool, area_frac: float, blob|None) del aro mas grande."""
        h, w = bgr.shape[:2]
        blobs = self.detector.detect(bgr)
        if not blobs:
            return False, 0.0, None
        cx, cy, a = max(blobs, key=lambda b: b[2])       # blob mas grande
        frac = a / float(h * w)
        holding = frac >= self.area_frac and cy >= self.min_y_frac * h
        return holding, frac, (cx, cy, a)


class TopView:
    """Transforma detecciones de la camara cenital a coordenadas del tablero (cm)."""

    def __init__(self, cfg: dict):
        H = cfg.get("homography")
        self.H = np.asarray(H, dtype=np.float64) if H else None
        self.calibrated = self.H is not None
        # Fallback sin calibrar: escala fija px->cm (aproximada) solo para no romper
        self.fallback_px_per_cm = 20.0

    def to_cm(self, px_points: list) -> list:
        if not px_points:
            return []
        pts = np.array([[p[0], p[1]] for p in px_points], dtype=np.float64).reshape(-1, 1, 2)
        if self.calibrated:
            out = cv2.perspectiveTransform(pts, self.H).reshape(-1, 2)
        else:
            out = pts.reshape(-1, 2) / self.fallback_px_per_cm
        return [tuple(p) for p in out]

    def to_px(self, cm_points: list) -> list:
        """Proyeccion inversa (cm del tablero -> pixeles). Para el overlay de debug."""
        if not cm_points:
            return []
        pts = np.array([[p[0], p[1]] for p in cm_points], dtype=np.float64).reshape(-1, 1, 2)
        if self.calibrated:
            out = cv2.perspectiveTransform(pts, np.linalg.inv(self.H)).reshape(-1, 2)
        else:
            out = pts.reshape(-1, 2) * self.fallback_px_per_cm
        return [tuple(p) for p in out]

    def set_homography(self, H):
        """Fija la homografia en caliente (la usa ArucoBoard cada frame)."""
        self.H = np.asarray(H, dtype=np.float64)
        self.calibrated = True


class ArucoBoard:
    """Homografia AUTOMATICA a partir de 4 marcadores ArUco en las esquinas del tablero.

    Cada frame detecta los marcadores; si estan los 4 ids esperados, recalcula la
    homografia pixel->cm (mapeando el CENTRO de cada marcador a la esquina del tablero
    en cm). Cachea la ultima homografia buena para tolerar oclusiones breves.
    """

    def __init__(self, cfg: dict):
        a = cfg.get("aruco", {})
        self.enabled = a.get("enabled", False)
        self.ids = list(a.get("ids", [0, 1, 2, 3]))  # TL, TR, BR, BL
        board = cfg.get("board", {})
        w, h = board.get("width_cm", 30.0), board.get("height_cm", 22.0)
        # coords de tablero (cm) de los centros de los marcadores, en el orden de ids
        self.dst = np.array([[0, 0], [w, 0], [w, h], [0, h]], dtype=np.float64)
        self._H = None
        self._detector = None
        self._dict = None
        if not self.enabled:
            return
        try:
            dict_id = getattr(cv2.aruco, a.get("dict", "DICT_4X4_50"))
            self._dict = cv2.aruco.getPredefinedDictionary(dict_id)
            # API nueva (>=4.7) vs vieja
            try:
                params = cv2.aruco.DetectorParameters()
                self._detector = cv2.aruco.ArucoDetector(self._dict, params)
            except AttributeError:
                self._detector = None
        except Exception:
            self.enabled = False

    def update(self, bgr):
        """Detecta marcadores y actualiza la homografia si estan los 4.
        Devuelve (corners, ids) para dibujar en el overlay, o None si desactivado."""
        if not self.enabled:
            return None
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        if self._detector is not None:
            corners, ids, _ = self._detector.detectMarkers(gray)
        else:
            corners, ids, _ = cv2.aruco.detectMarkers(gray, self._dict)
        if ids is None:
            return corners, ids
        flat = ids.flatten()
        centers = {int(i): c.reshape(4, 2).mean(axis=0) for c, i in zip(corners, flat)}
        if all(k in centers for k in self.ids):
            src = np.array([centers[k] for k in self.ids], dtype=np.float64)
            H, _ = cv2.findHomography(src, self.dst)
            if H is not None:
                self._H = H
        return corners, ids

    @property
    def H(self):
        return self._H


class SideView:
    """Estima la altura Z (cm) del aro mas alto visible en la camara lateral."""

    def __init__(self, cfg: dict):
        side = cfg.get("side", {})
        self.table_y = side.get("table_y_px")
        self.px_per_cm = side.get("px_per_cm")
        self.calibrated = self.table_y is not None and self.px_per_cm

    def height_cm(self, px_points: list) -> float | None:
        if not px_points:
            return None
        y_top = min(p[1] for p in px_points)  # menor y = mas alto en la imagen
        if self.calibrated:
            return max(0.0, (self.table_y - y_top) / self.px_per_cm)
        return None  # sin calibracion lateral no se estima Z


class RingTracker:
    """Tracking por vecino mas cercano con tolerancia a oclusiones breves."""

    MATCH_CM = 5.0     # distancia maxima para asociar una deteccion a un track
    LOST_SEC = 1.5     # tiempo sin ver un track antes de descartarlo

    def __init__(self, n_rings: int):
        self.n = n_rings
        self.tracks = {}   # id -> {"xy": (x,y), "t": t, "prev": (x,y), "prev_t": t}
        self._next = 0

    def update(self, points_cm: list, t: float) -> dict:
        unmatched = list(points_cm)
        # asociar cada track a su deteccion mas cercana
        for tid, tr in list(self.tracks.items()):
            if not unmatched:
                break
            d = [np.hypot(p[0] - tr["xy"][0], p[1] - tr["xy"][1]) for p in unmatched]
            i = int(np.argmin(d))
            if d[i] <= self.MATCH_CM:
                p = unmatched.pop(i)
                tr["prev"], tr["prev_t"] = tr["xy"], tr["t"]
                tr["xy"], tr["t"] = (p[0], p[1]), t
        # crear tracks nuevos (hasta n_rings)
        for p in unmatched:
            if len(self.tracks) >= self.n:
                break
            self.tracks[self._next] = {"xy": (p[0], p[1]), "t": t, "prev": (p[0], p[1]), "prev_t": t}
            self._next += 1
        # descartar tracks perdidos
        for tid in [k for k, tr in self.tracks.items() if t - tr["t"] > self.LOST_SEC]:
            del self.tracks[tid]
        return self.tracks
