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
import logging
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
           quiet: bool = False, collect: bool = False) -> dict:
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
    wrist_samples: dict[str, list] = {}
    for group in cycles:
        t = max(fr["t"] for fr in group.values())
        while ti < len(tel) and tel[ti]["t"] <= t:      # telemetria hasta este instante
            engine.ingest_telemetry(tel[ti]["arm"], tel[ti]["pos"], tel[ti]["t"])
            ti += 1
        top = load(group[top_ch]) if top_ch in group else None
        side = load(group[side_ch]) if side_ch in group else None
        wrists = {ch: load(group[ch]) for ch in wrist_chs if ch in group}
        engine._process_cycle(t, top, side, wrists, record=False)
        if collect:      # serie temporal del area de cada muñeca (para calibrar el umbral)
            for ch, pkt in wrists.items():
                ann = engine._wrist_annot.get(ch)
                if pkt is None or ann is None:
                    continue
                _holding, frac, blob = ann
                y_ok = blob is not None and blob[1] >= engine.wrist.min_y_frac * pkt[0].shape[0]
                wrist_samples.setdefault(ch, []).append((pkt[1], frac, bool(y_ok)))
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
    out["_wrist"] = wrist_samples
    out["_fsm"] = {
        "transfers": engine.fsm.transfers, "valid": engine.fsm.valid_transfers,
        "no_handoff": engine.fsm.no_handoff, "handoffs": engine.fsm.handoffs,
        "grasps": engine.fsm.grasps, "errors": engine.fsm.errors,
    }
    return out


def _episodes(rows, thr: float):
    """(episodios, frames) en que la muñeca dio 'sujetando' con ese umbral. Un episodio es
    una subida no->si: deberian ser ~2 por transferencia (agarra un brazo, agarra el otro)."""
    ep, held, prev = 0, 0, False
    for _t, frac, y_ok in rows:
        cur = frac >= thr and y_ok
        if cur:
            held += 1
            if not prev:
                ep += 1
        prev = cur
    return ep, held


def print_gripper_stats(tel: list, cfg: dict):
    """Corriente y posicion del gripper por brazo a lo largo de la sesion, y cuantos agarres
    daria cada umbral. Sirve para ver si un agarre real se perdio por quedar bajo el umbral."""
    thr = cfg.get("grasp_min_current")
    closed_below = cfg.get("gripper_closed_below", 15.0)
    by_arm: dict[str, list] = {}
    for r in tel:
        pos = r.get("pos", {})
        cur = pos.get("gripper.current")
        if cur is not None:
            by_arm.setdefault(r["arm"], []).append((r["t"], pos.get("gripper.pos"), cur))
    if not by_arm:
        print("\n(la grabacion no trae gripper.current: se grabo sin --gripper_sensors)")
        return
    for arm, rows in sorted(by_arm.items()):
        curs = sorted(c for _t, _p, c in rows)
        print(f"\nGRIPPER '{arm}'  ({len(rows)} muestras con corriente)")
        print("  corriente: " + "  ".join(
            f"p{p}={curs[min(len(curs) - 1, int(p / 100 * len(curs)))]:.0f}"
            for p in (50, 75, 90, 95, 99, 100)))
        print(f"  umbral -> agarres (cerrado pos<{closed_below:.0f} Y corriente>=umbral):")
        for cand in (40, 60, 80, 100, 120, 150, 200, 250):
            ep, prev = 0, False
            for _t, p, c in rows:
                cur_g = (p is not None and p < closed_below) and c >= cand
                if cur_g and not prev:
                    ep += 1
                prev = cur_g
            mark = "   <-- actual" if thr is not None and abs(cand - thr) < 1e-9 else ""
            print(f"    {cand:>5} -> {ep:>4} agarres{mark}")


def print_wrist_stats(samples: dict, thr_now: float, n_rings: int = 6):
    """Distribucion del area detectada en cada muñeca + cuantos agarres daria cada umbral.
    Sirve para elegir wrist_grasp_area_frac sin repetir la tarea con los robots."""
    bins = [(0, .02), (.02, .05), (.05, .10), (.10, .15), (.15, .20),
            (.20, .25), (.25, .30), (.30, .40), (.40, 1.01)]
    for ch, rows in sorted(samples.items()):
        vals = sorted(r[1] for r in rows)
        if not vals:
            continue
        print(f"\nMUNECA '{ch}'  ({len(rows)} frames)")
        pcts = [50, 75, 90, 95, 99, 100]
        print("  area detectada: " +
              "  ".join(f"p{p}={vals[min(len(vals) - 1, int(p / 100 * len(vals)))] * 100:.1f}%"
                        for p in pcts))
        print("  histograma:")
        for lo, hi in bins:
            n = sum(1 for v in vals if lo <= v < hi)
            if n:
                print(f"    {lo * 100:>4.0f}-{hi * 100:<4.0f}% {'#' * min(40, 1 + n * 40 // len(vals))} {n}")
        print(f"  umbral -> agarres detectados (lo esperable es ~{2 * n_rings} en total, "
              f"{n_rings} por muñeca):")
        for thr in (.05, .08, .10, .12, .15, .17, .20, .22, .25, .30):
            ep, held = _episodes(rows, thr)
            mark = "   <-- actual" if abs(thr - thr_now) < 1e-9 else ""
            print(f"    {thr * 100:>5.0f}% -> {ep:>4} agarres, {held:>5} frames sujetando{mark}")


def main():
    # La homografia la aporta ArUco en cada frame, asi que el aviso "vision SIN calibrar"
    # del arranque del motor solo genera ruido al reproducir (y encima una vez por barrido).
    logging.getLogger("vision.engine").setLevel(logging.ERROR)
    ap = argparse.ArgumentParser()
    ap.add_argument("recording", help="carpeta de la grabacion (recordings/<id>)")
    ap.add_argument("--config", default=None,
                    help="config a usar (por defecto: el guardado en el manifest)")
    ap.add_argument("--set", action="append", default=[], metavar="CLAVE=VALOR",
                    help="sobrescribe una clave del config, repetible. Ej: --set place_radius_cm=3.0")
    ap.add_argument("--events", action="store_true", help="imprime los eventos detectados")
    ap.add_argument("--save_overlay", default=None,
                    help="carpeta donde guardar los frames cenitales con el overlay dibujado")
    ap.add_argument("--stats", action="store_true",
                    help="diagnostico de las camaras de muñeca: distribucion del area y cuantos "
                         "agarres daria cada umbral (para calibrar wrist_grasp_area_frac)")
    ap.add_argument("--sweep", default=None, metavar="CLAVE=v1,v2,v3",
                    help="reproduce una vez por valor y compara. Ej: "
                         "--sweep wrist_grasp_area_frac=0.15,0.20,0.25")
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
    dropped = manifest.get("dropped") or 0
    if dropped:
        # Sin esos frames el replay procesa MENOS ciclos que la sesion en vivo, asi que su
        # resultado puede diferir legitimamente: no es un fallo de la logica.
        print(f"  AVISO: {dropped} frames descartados al grabar (disco lento) -> el replay "
              f"no reproduce exactamente la sesion en vivo")
    print(f"Config    : {src}" + (f"  (+{len(args.set)} override(s): {', '.join(args.set)})" if args.set else ""))
    # Echo de los parametros que mas afectan al conteo: el config por defecto es el GRABADO,
    # asi que un cambio posterior en vision_config.json (o en los defaults) NO se aplica aqui
    # salvo que se pase --config o --set. Verlos evita reproducir con valores viejos sin notarlo.
    print(f"  grasp_source={cfg.get('grasp_source')} "
          f"grasp_min_current={cfg.get('grasp_min_current')} "
          f"place_radius_cm={cfg.get('place_radius_cm')} "
          f"seat_max_speed_cm_s={cfg.get('seat_max_speed_cm_s')} "
          f"gripper_closed_below={cfg.get('gripper_closed_below')}")

    if args.sweep:                      # barrido: una reproduccion por valor
        import copy
        key, _, raw = args.sweep.partition("=")
        values = [v.strip() for v in raw.split(",") if v.strip()]
        print(f"Barrido de {key} sobre {len(values)} valores (esto tarda ~"
              f"{len(values) * 20}s)...\n")
        print(f"  {'valor':>10}  {'coloc':>6} {'validas':>8} {'sin_hand':>9} "
              f"{'handoffs':>9} {'agarres':>8} {'score':>6}")
        for v in values:
            c = copy.deepcopy(cfg)
            _apply_override(c, f"{key}={v}")
            o = replay(rec_dir, c, quiet=True)
            f = o["_fsm"]
            print(f"  {v:>10}  {f['transfers']:>6} {f['valid']:>8} {f['no_handoff']:>9} "
                  f"{f['handoffs']:>9} {f['grasps']:>8} {o['score']['total']:>6}")
        return

    print("Reproduciendo...")
    out = replay(rec_dir, cfg, save_overlay=Path(args.save_overlay) if args.save_overlay else None,
                 collect=args.stats)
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

    per = m.get("perTransfer") or []
    if per:
        print("\nPOR TRANSFERENCIA")
        print(f"  {'#':>2} {'poste':>5} {'seg':>6} {'camino':>7} {'econ':>5} {'suav':>5} "
              f"{'agarres':>7}  fallos")
        for r in per:
            fallos = " ".join(filter(None, [
                "" if r["bimanual"] else "SIN_HANDOFF",
                f"{r['drops']}caida" if r["drops"] else "",
                f"{r['regrasps']}reagarre" if r["regrasps"] else ""])) or "-"
            f = lambda v, d=1: "--" if v is None else f"{v:.{d}f}"
            print(f"  {r['n']:>2} {r['peg']:>5} {r['durationSec']:>6.1f} "
                  f"{f(r['pathLength'], 2):>7} {f(r['economyOfMotion']):>5} "
                  f"{f(r['smoothness']):>5} {r['grasps']:>7}  {fallos}")

    if args.stats:
        print_gripper_stats(_load_jsonl(rec_dir / "telemetry.jsonl"), cfg)
        if cfg.get("grasp_source") == "wrist":
            print_wrist_stats(out.get("_wrist", {}),
                              cfg.get("wrist_grasp_area_frac", 0.17),
                              cfg.get("n_rings", 6))
    if args.events:
        print("\nEVENTOS")
        for e in out["events"]:
            print(f"  {e['t']:>7.2f}s  {e['label']}")
    if args.save_overlay:
        print(f"\nOverlay guardado en {args.save_overlay}/")


if __name__ == "__main__":
    main()
