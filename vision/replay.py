#!/usr/bin/env python
"""Reproduce OFFLINE una sesion grabada contra el motor de vision.

Permite cambiar umbrales o logica y ver el efecto sobre LOS MISMOS datos en segundos,
sin repetir la tarea con los robots. Tambien sirve para comparar el resultado del replay
con el que el sistema calculo en vivo (guardado en el manifest).

Uso:
    # reproducir con el config que se uso al grabar
    python -m vision.replay recordings/sess_123

    # probar con el config ACTUAL del sistema
    python -m vision.replay recordings/sess_123 --config vision_config.json

    # probar un umbral distinto sin tocar ningun archivo (repetible)
    python -m vision.replay recordings/sess_123 --set place_radius_cm=3.0
    python -m vision.replay recordings/sess_123 --set board.midline_x_cm=15.5

    # ver los eventos detectados y/o guardar los frames con el overlay dibujado
    python -m vision.replay recordings/sess_123 --events --save_overlay out_overlay/
"""

import argparse
import json
from pathlib import Path

import cv2

from . import config as cfgmod
from .engine import MetricsEngine


def _load_jsonl(path: Path) -> list:
    if not path.exists():
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def _apply_override(cfg: dict, expr: str):
    """'place_radius_cm=3.0' o 'board.midline_x_cm=15' (valor en JSON o texto)."""
    key, sep, raw = expr.partition("=")
    if not sep:
        raise SystemExit(f"--set debe ser clave=valor (recibido: '{expr}')")
    try:
        val = json.loads(raw)
    except json.JSONDecodeError:
        val = raw
    node, parts = cfg, key.split(".")
    for p in parts[:-1]:
        node = node.setdefault(p, {})
    node[parts[-1]] = val


def replay(rec_dir: Path, cfg: dict, save_overlay: Path | None = None,
           quiet: bool = False) -> dict:
    frames = sorted(_load_jsonl(rec_dir / "frames.jsonl"), key=lambda r: r["t"])
    tel = sorted(_load_jsonl(rec_dir / "telemetry.jsonl"), key=lambda r: r["t"])
    if not frames and not tel:
        raise SystemExit(f"La grabacion no tiene datos: {rec_dir}")

    engine = MetricsEngine(cfg)
    engine.active = True
    engine.session_id = "replay"
    if save_overlay:
        engine.debug = True                     # habilita annotate()
        save_overlay.mkdir(parents=True, exist_ok=True)

    t0 = min([r["t"] for r in (frames or tel)])
    engine._t0 = t0
    engine.fsm.start()

    roles = engine.roles
    top_ch, side_ch = roles.get("top"), roles.get("side")
    wrist_chs = set(engine._wrist_arm)

    # Reconstruye los CICLOS exactamente como ocurrieron: en vivo, cada ciclo del worker
    # graba como maximo un frame por canal, asi que al repetirse un canal empieza un ciclo
    # nuevo. Esto reproduce la agrupacion original sin depender de ninguna frecuencia.
    cycles: list[dict] = []
    cur: dict = {}
    for fr in frames:
        if fr["channel"] in cur:
            cycles.append(cur)
            cur = {}
        cur[fr["channel"]] = fr
    if cur:
        cycles.append(cur)

    def load(rec):
        img = cv2.imread(str(rec_dir / rec["file"]))
        return None if img is None else (img, rec["t"])

    ti, n_cycles, last_t = 0, 0, t0
    for group in cycles:
        t = max(fr["t"] for fr in group.values())
        while ti < len(tel) and tel[ti]["t"] <= t:      # telemetria hasta este instante
            engine.ingest_telemetry(tel[ti]["arm"], tel[ti]["pos"], tel[ti]["t"])
            ti += 1
        top = load(group[top_ch]) if top_ch in group else None
        side = load(group[side_ch]) if side_ch in group else None
        wrists = {ch: load(group[ch]) for ch in wrist_chs if ch in group}
        engine._process_cycle(t, top, side, wrists, record=False)
        if save_overlay and top is not None:
            img = top[0].copy()
            engine.annotate(top_ch, img)
            cv2.imwrite(str(save_overlay / f"{n_cycles:06d}.jpg"), img)
        n_cycles += 1
        last_t = t
        if not quiet and n_cycles % 100 == 0:
            print(f"  ... {n_cycles} ciclos", flush=True)
    while ti < len(tel):
        engine.ingest_telemetry(tel[ti]["arm"], tel[ti]["pos"], tel[ti]["t"])
        last_t = max(last_t, tel[ti]["t"])
        ti += 1

    out = engine._stop(now=last_t)["data"]
    out["_cycles"] = n_cycles
    out["_fsm"] = {
        "transfers": engine.fsm.transfers, "valid": engine.fsm.valid_transfers,
        "no_handoff": engine.fsm.no_handoff, "handoffs": engine.fsm.handoffs,
        "grasps": engine.fsm.grasps, "errors": engine.fsm.errors,
    }
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("recording", help="carpeta de la grabacion (recordings/<id>)")
    ap.add_argument("--config", default=None,
                    help="config a usar (por defecto: el guardado en el manifest)")
    ap.add_argument("--set", action="append", default=[], metavar="CLAVE=VALOR",
                    help="sobrescribe una clave del config, repetible. Ej: --set place_radius_cm=3.0")
    ap.add_argument("--events", action="store_true", help="imprime los eventos detectados")
    ap.add_argument("--save_overlay", default=None,
                    help="carpeta donde guardar los frames cenitales con el overlay dibujado")
    args = ap.parse_args()

    rec_dir = Path(args.recording)
    if not rec_dir.exists():
        raise SystemExit(f"No existe la grabacion: {rec_dir}")
    manifest = {}
    mpath = rec_dir / "manifest.json"
    if mpath.exists():
        manifest = json.loads(mpath.read_text(encoding="utf-8"))

    if args.config:
        cfg, src = cfgmod.load(Path(args.config)), args.config
    elif manifest.get("config"):
        cfg, src = manifest["config"], "el guardado al grabar"
    else:
        cfg, src = cfgmod.load(Path("___defaults___")), "valores por defecto"
    for expr in args.set:
        _apply_override(cfg, expr)

    print(f"Grabacion : {rec_dir}")
    print(f"  {manifest.get('duration_s', '?')}s · frames {manifest.get('frames', {})} · "
          f"telemetria {manifest.get('telemetry_samples', '?')} · {manifest.get('size_mb', '?')} MB")
    print(f"Config    : {src}" + (f"  (+{len(args.set)} override(s): {', '.join(args.set)})" if args.set else ""))
    print("Reproduciendo...")

    out = replay(rec_dir, cfg, save_overlay=Path(args.save_overlay) if args.save_overlay else None)
    f, m, s = out["_fsm"], out["metrics"], out["score"]

    print(f"\nRESULTADO ({out['_cycles']} ciclos procesados)")
    print(f"  colocaciones {f['transfers']:>4}   validas {f['valid']:>4}   "
          f"sin_handoff {f['no_handoff']:>4}")
    print(f"  handoffs     {f['handoffs']:>4}   agarres {f['grasps']:>4}   "
          f"errores     {f['errors']:>4}")
    print(f"  tiempo {m.get('completionTimeSec')}s · economia {m.get('economyOfMotion')} · "
          f"suavidad {m.get('smoothness')} · bimanual {m.get('bimanualSync')}")
    print(f"  SCORE {s.get('total')}  ({s.get('level')})")

    orig = (manifest.get("result") or {})
    if orig.get("metrics"):
        om, os_ = orig["metrics"], orig.get("score", {})
        same = (om.get("validTransfers") == m.get("validTransfers")
                and os_.get("total") == s.get("total"))
        print(f"\nCOMPARACION con la sesion en vivo   {'(identico)' if same else '(DIFIERE)'}")
        print(f"  validas {om.get('validTransfers')} -> {m.get('validTransfers')}    "
              f"score {os_.get('total')} -> {s.get('total')}")

    if args.events:
        print("\nEVENTOS")
        for e in out["events"]:
            print(f"  {e['t']:>7.2f}s  {e['label']}")
    if args.save_overlay:
        print(f"\nOverlay guardado en {args.save_overlay}/")


if __name__ == "__main__":
    main()
