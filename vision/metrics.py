"""Fusion de metricas y calculo del score global para Peg Transfer.

Modelo de score:
    total = CALIDAD (ponderada) * FINALIZACION - CASTIGO_POR_ERRORES

  - CALIDAD = promedio ponderado de tiempo, economia, suavidad y bimanual (0-100).
  - FINALIZACION = aros colocados en el lado destino / n_rings (0-1). Multiplica: dejar la
    tarea a medias hunde el score aunque el movimiento sea bueno.
  - CASTIGO = suma de los errores, cada tipo con su peso (una caida pesa mas que un reagarre).

IMPORTANTE — la FINALIZACION cuenta las colocaciones, NO las validas. Antes usaba las validas
y una colocacion sin handoff castigaba DOS veces (bajaba la finalizacion Y sumaba error): con
calidad 80 costaba ~21 puntos, frente a los 8 de una caida. Es decir, el sistema penalizaba
2.7x mas olvidar el handoff que dejar caer un aro — al reves de lo que importa en cirugia.
Ahora cada fallo cuenta una sola vez, con su peso.
"""

import numpy as np

# Pesos por defecto de la CALIDAD (respaldo por-clave si el config trae pesos viejos).
DEFAULT_WEIGHTS = {
    "time": 0.20,
    "economy": 0.25,
    "smoothness": 0.35,
    "bimanual": 0.20,
}

# Puntos que resta cada error, por tipo. Una CAIDA es el fallo mas grave (en cirugia soltar
# un objeto lo es); colocar sin handoff es un fallo de tecnica; un reagarre es un tropiezo
# menor. PROVISIONAL: pesos por criterio, no medidos con datos de varios operadores.
DEFAULT_PENALTIES = {"drop": 10.0, "no_handoff": 6.0, "regrasp": 4.0}
ERROR_PENALTY = 8.0          # respaldo si solo se conoce el total de errores


def time_score(actual_sec: float, fast_sec: float, slow_sec: float) -> float:
    """100 si termina en <= fast_sec, 0 si tarda >= slow_sec, lineal entre medias."""
    if actual_sec <= 0 or slow_sec <= fast_sec:
        return 0.0
    if actual_sec <= fast_sec:
        return 100.0
    if actual_sec >= slow_sec:
        return 0.0
    return float(100.0 * (slow_sec - actual_sec) / (slow_sec - fast_sec))


def level_for(total) -> str:
    # Debe coincidir con App.scoreLevel del frontend (80/60)
    if total is None:
        return "—"
    if total >= 80:
        return "Avanzado"
    if total >= 60:
        return "Intermedio"
    return "Principiante"


def _penalty(metrics: dict, cfg: dict) -> float:
    """Castigo total. Usa el desglose por tipo si esta disponible; si solo hay un total de
    errores (grabaciones antiguas), cae al castigo plano."""
    pen = {**DEFAULT_PENALTIES, **(cfg.get("error_penalties") or {})}
    detail = {k: metrics.get(m) for k, m in
              (("drop", "drops"), ("no_handoff", "noHandoff"), ("regrasp", "regrasps"))}
    if all(v is None for v in detail.values()):
        return ERROR_PENALTY * (metrics.get("errors") or 0)
    return sum(pen.get(k, 0.0) * (v or 0) for k, v in detail.items())


def compute_score(metrics: dict, target_sec: float, cfg: dict | None = None) -> dict:
    """total = calidad_ponderada * fraccion_completada - castigo_errores, en 0-100."""
    cfg = cfg or {}
    weights = cfg.get("weights") or {}
    n_rings = cfg.get("n_rings", 6)
    # Anclajes de tiempo explicitos; si no estan, se derivan del objetivo de la tarea.
    fast = cfg.get("time_fast_s") or 0.6 * target_sec
    slow = cfg.get("time_slow_s") or 2.0 * target_sec

    quality_parts = {
        "time": time_score(metrics.get("completionTimeSec") or 0, fast, slow)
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

    # FINALIZACION: aros colocados en el destino (no las validas; ver nota de arriba).
    completion = 1.0
    if n_rings and n_rings > 0:
        done = metrics.get("transfers")
        if done is None:
            done = metrics.get("validTransfers") or 0
        completion = min(1.0, done / n_rings)

    total = int(np.clip(round(quality * completion - _penalty(metrics, cfg)), 0, 100))
    return {
        "total": total,
        "level": level_for(total),
        "quality": int(round(quality)),              # calidad del movimiento (sin finalizacion)
        "completion": int(round(100 * completion)),  # % de la tarea completada
        "penalty": int(round(_penalty(metrics, cfg))),
    }
