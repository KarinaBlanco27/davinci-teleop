"""Fusion de metricas y calculo del score global para Peg Transfer.

Pesos propuestos (ajustables en vision_config.json > weights):
  tiempo 20% · economia 20% · suavidad 20% · bimanual 15% · errores 25%
La longitud de trayectoria se reporta como metrica informativa (ya esta
capturada indirectamente por la economia de movimiento).
"""

import numpy as np


def time_score(actual_sec: float, target_sec: float) -> float:
    """100 si terminas en <= 60% del objetivo; decae linealmente hasta 0 en 2x objetivo."""
    if actual_sec <= 0:
        return 0.0
    fast, slow = 0.6 * target_sec, 2.0 * target_sec
    if actual_sec <= fast:
        return 100.0
    if actual_sec >= slow:
        return 0.0
    return float(100.0 * (slow - actual_sec) / (slow - fast))


def errors_score(n_errors: int) -> float:
    return float(max(0.0, 100.0 - 15.0 * n_errors))


def level_for(total) -> str:
    # Debe coincidir con App.scoreLevel del frontend (80/60)
    if total is None:
        return "—"
    if total >= 80:
        return "Avanzado"
    if total >= 60:
        return "Intermedio"
    return "Principiante"


def compute_score(metrics: dict, target_sec: float, weights: dict) -> dict:
    """Combina las metricas (dict con las claves de la sesion) en un score 0-100.
    Las metricas None se excluyen y sus pesos se renormalizan."""
    parts = {
        "time": time_score(metrics.get("completionTimeSec") or 0, target_sec)
        if metrics.get("completionTimeSec") else None,
        "economy": metrics.get("economyOfMotion"),
        "smoothness": metrics.get("smoothness"),
        "bimanual": metrics.get("bimanualSync"),
        "errors": errors_score(metrics.get("errors")) if metrics.get("errors") is not None else None,
    }
    avail = {k: v for k, v in parts.items() if v is not None}
    if not avail:
        return {"total": None, "level": level_for(None)}
    wsum = sum(weights.get(k, 0) for k in avail)
    if wsum <= 0:
        return {"total": None, "level": level_for(None)}
    total = int(round(sum(v * weights.get(k, 0) for k, v in avail.items()) / wsum))
    total = int(np.clip(total, 0, 100))
    return {"total": total, "level": level_for(total)}
