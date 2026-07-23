"""Fusion de metricas y calculo del score global para Peg Transfer.

Modelo de score:
    total = CALIDAD (ponderada) * FINALIZACION (fraccion) - CASTIGO_ERRORES

  - CALIDAD = promedio ponderado de tiempo, economia, suavidad y bimanual (0-100).
  - FINALIZACION = transferencias validas / n_rings (0-1). Multiplica: completar 0
    aros -> score ~0 aunque el movimiento sea suave (la finalizacion es el resultado).
  - CASTIGO = ERROR_PENALTY por cada error (p.ej. colocar sin handoff).

Pesos por defecto de CALIDAD (ajustables en vision_config.json > weights):
  tiempo 20% · economia 25% · suavidad 35% · bimanual 20%
La longitud de trayectoria se reporta como metrica informativa.
"""

import numpy as np

# Pesos por defecto de la CALIDAD (respaldo por-clave si el config trae pesos viejos).
DEFAULT_WEIGHTS = {
    "time": 0.20,
    "economy": 0.25,
    "smoothness": 0.35,
    "bimanual": 0.20,
}

# Puntos que resta cada error (colocacion sin handoff, etc.).
ERROR_PENALTY = 8.0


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
    """total = calidad_ponderada * fraccion_completada - castigo_errores, en 0-100.
    Las metricas de calidad None se excluyen y sus pesos se renormalizan. El peso de cada
    componente sale de `weights`, con respaldo por-clave en DEFAULT_WEIGHTS."""
    quality_parts = {
        "time": time_score(metrics.get("completionTimeSec") or 0, target_sec)
        if metrics.get("completionTimeSec") else None,
        "economy": metrics.get("economyOfMotion"),
        "smoothness": metrics.get("smoothness"),
        "bimanual": metrics.get("bimanualSync"),
    }
    avail = {k: v for k, v in quality_parts.items() if v is not None}
    if not avail:
        return {"total": None, "level": level_for(None)}

    def wt(k):
        w = weights.get(k)
        return DEFAULT_WEIGHTS.get(k, 0.0) if w is None else w

    wsum = sum(wt(k) for k in avail)
    if wsum <= 0:
        return {"total": None, "level": level_for(None)}
    quality = sum(v * wt(k) for k, v in avail.items()) / wsum          # 0-100

    completion = 1.0
    if n_rings and n_rings > 0:
        completion = min(1.0, (metrics.get("validTransfers") or 0) / n_rings)

    penalty = ERROR_PENALTY * (metrics.get("errors") or 0)
    total = int(np.clip(round(quality * completion - penalty), 0, 100))
    return {
        "total": total,
        "level": level_for(total),
        "quality": int(round(quality)),          # calidad del movimiento (sin finalizacion)
        "completion": int(round(100 * completion)),  # % de la tarea completada
    }
