"""Fusion de metricas y calculo del score global para Peg Transfer.

Pesos por defecto (ajustables en vision_config.json > weights):
  finalizacion 30% · tiempo 15% · economia 15% · suavidad 25% · bimanual 15%
La longitud de trayectoria se reporta como metrica informativa (ya esta
capturada indirectamente por la economia de movimiento). Los errores se
reportan aparte (no entran al score).
"""

import numpy as np

# Pesos por defecto. Se usan como respaldo por-clave: si vision_config.json trae unos
# pesos viejos (p.ej. sin 'completion'), esa clave cae aqui en vez de valer 0.
DEFAULT_WEIGHTS = {
    "completion": 0.30,
    "time": 0.15,
    "economy": 0.15,
    "smoothness": 0.25,
    "bimanual": 0.15,
}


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


def completion_score(valid_transfers, n_rings: int) -> float | None:
    """% de la tarea completada = transferencias validas / total de aros. La finalizacion
    es el resultado de la tarea: sin ella, mover suave no deberia dar un score alto."""
    if not n_rings or n_rings <= 0:
        return None
    return float(np.clip(100.0 * (valid_transfers or 0) / n_rings, 0, 100))


def level_for(total) -> str:
    # Debe coincidir con App.scoreLevel del frontend (80/60)
    if total is None:
        return "—"
    if total >= 80:
        return "Avanzado"
    if total >= 60:
        return "Intermedio"
    return "Principiante"


def compute_score(metrics: dict, target_sec: float, weights: dict, n_rings: int = 6) -> dict:
    """Combina las metricas en un score 0-100. Las metricas None se excluyen y sus pesos
    se renormalizan. El peso de cada componente sale de `weights`, con respaldo por-clave
    en DEFAULT_WEIGHTS (tolera configs con pesos viejos que no incluyen todas las claves)."""
    parts = {
        "completion": completion_score(metrics.get("validTransfers"), n_rings),
        "time": time_score(metrics.get("completionTimeSec") or 0, target_sec)
        if metrics.get("completionTimeSec") else None,
        "economy": metrics.get("economyOfMotion"),
        "smoothness": metrics.get("smoothness"),
        "bimanual": metrics.get("bimanualSync"),
    }
    avail = {k: v for k, v in parts.items() if v is not None}
    if not avail:
        return {"total": None, "level": level_for(None)}

    def wt(k):
        w = weights.get(k)
        return DEFAULT_WEIGHTS.get(k, 0.0) if w is None else w

    wsum = sum(wt(k) for k in avail)
    if wsum <= 0:
        return {"total": None, "level": level_for(None)}
    total = int(round(sum(v * wt(k) for k, v in avail.items()) / wsum))
    total = int(np.clip(total, 0, 100))
    return {"total": total, "level": level_for(total)}
