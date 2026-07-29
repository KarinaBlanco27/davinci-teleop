#!/usr/bin/env python
"""
=== PC MAESTRO (este equipo) ===

Un solo servidor que hace tres cosas:
  1. Sirve la interfaz web del operador (carpeta web/) en http://localhost:8090
  2. Expone un WebSocket local /positions que transmite la posicion de CADA brazo
     MAESTRO (SO-101 leader) a ~60 Hz. Cada mensaje viene etiquetado con el nombre
     del brazo ("arm"), para que la consola lo reenvie al esclavo correspondiente.
  3. Actua como servidor de SEÑALIZACION (/signal) con SALAS ("room"): intercambia
     el handshake WebRTC (SDP + ICE) entre el navegador y la PC esclava, manteniendo
     cada par maestro/esclavo en su propia sala. El video y los comandos viajan
     despues directo P2P, NO por aqui.

Uso con DOS brazos maestros (left y right):
    python leader_bridge.py ^
        --arm left:COM22:my_awesome_leader_arm ^
        --arm right:COM23:my_second_leader_arm ^
        --http_port=8090

Cada --arm es  nombre:puerto:id  (el nombre debe coincidir con el del esclavo
y con la lista ARMS en web/app.js).

Luego abre en el navegador: http://localhost:8090
"""

import argparse
import asyncio
import json
import logging
from pathlib import Path

from aiohttp import WSMsgType, web

from lerobot.teleoperators.so101_leader import SO101Leader, SO101LeaderConfig

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("leader_bridge")

WEB_DIR = Path(__file__).parent / "web"


# ---------------------------------------------------------------------------
# Estado compartido
# ---------------------------------------------------------------------------
class ArmState:
    """Un brazo maestro y su ultima lectura."""

    def __init__(self, name: str, leader: SO101Leader):
        self.name = name
        self.leader = leader
        self.latest_action: dict[str, float] = {}


class AppState:
    def __init__(self, arms: dict[str, ArmState], read_hz: int, token: str | None = None):
        self.arms = arms  # nombre -> ArmState
        self.read_hz = read_hz
        # Clave compartida: si esta definida, todo WS debe traer ?token=...
        self.token = token
        # Consolas web suscritas al stream de posiciones (todos los brazos)
        self.position_clients: set[web.WebSocketResponse] = set()
        # Salas de señalizacion: nombre_sala -> {websocket: nombre_peer}
        self.signal_rooms: dict[str, dict[web.WebSocketResponse, str]] = {}


def authorized(request: web.Request) -> bool:
    token = request.app["state"].token
    return not token or request.query.get("token") == token


# ---------------------------------------------------------------------------
# Bucle de lectura de TODOS los brazos maestros
# ---------------------------------------------------------------------------
async def read_leaders_loop(state: AppState):
    loop = asyncio.get_running_loop()
    period = 1.0 / state.read_hz
    arms = list(state.arms.values())
    while True:
        try:
            # Leemos todos los brazos en paralelo (cada lectura serial va a un hilo)
            actions = await asyncio.gather(
                *[loop.run_in_executor(None, arm.leader.get_action) for arm in arms]
            )
            for arm, action in zip(arms, actions):
                arm.latest_action = action
                if state.position_clients:
                    msg = json.dumps({"type": "positions", "arm": arm.name, "data": action})
                    dead = []
                    for ws in state.position_clients:
                        try:
                            await ws.send_str(msg)
                        except ConnectionResetError:
                            dead.append(ws)
                    for ws in dead:
                        state.position_clients.discard(ws)
        except Exception as e:
            logger.error(f"Error leyendo brazos maestros: {e}")
        await asyncio.sleep(period)


# ---------------------------------------------------------------------------
# Endpoints WebSocket
# ---------------------------------------------------------------------------
async def positions_ws(request: web.Request) -> web.WebSocketResponse:
    """El navegador se conecta aqui para recibir la posicion de todos los maestros."""
    if not authorized(request):
        raise web.HTTPUnauthorized(text="token invalido")
    state: AppState = request.app["state"]
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    state.position_clients.add(ws)
    logger.info("Consola web conectada al stream de posiciones.")
    try:
        async for _ in ws:  # solo mantenemos la conexion abierta
            pass
    finally:
        state.position_clients.discard(ws)
        logger.info("Consola web desconectada del stream de posiciones.")
    return ws


async def signal_ws(request: web.Request) -> web.WebSocketResponse:
    """Relay de señalizacion por SALA: reenvia cada mensaje al OTRO peer de la misma sala.
    Sin guardia de 'una sola consola' (rechazaba recargas legitimas del navegador)."""
    if not authorized(request):
        raise web.HTTPUnauthorized(text="token invalido")
    state: AppState = request.app["state"]
    room = request.query.get("room", "default")
    peer = request.query.get("peer", "?")
    ws = web.WebSocketResponse()
    await ws.prepare(request)

    members = state.signal_rooms.setdefault(room, {})
    members[ws] = peer
    logger.info(f"Señalizacion: peer '{peer}' entro a la sala '{room}' (total={len(members)})")
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                # Reenviar solo a los demas peers de ESTA sala
                for other in list(state.signal_rooms.get(room, {})):
                    if other is not ws and not other.closed:
                        await other.send_str(msg.data)
            elif msg.type == WSMsgType.ERROR:
                logger.error(f"Error en ws señalizacion (sala {room}): {ws.exception()}")
    finally:
        state.signal_rooms.get(room, {}).pop(ws, None)
        logger.info(f"Señalizacion: peer '{peer}' salio de la sala '{room}'")
    return ws


# ---------------------------------------------------------------------------
# Arranque
# ---------------------------------------------------------------------------
async def on_startup(app: web.Application):
    app["reader_task"] = asyncio.create_task(read_leaders_loop(app["state"]))


async def on_cleanup(app: web.Application):
    app["reader_task"].cancel()
    state: AppState = app["state"]
    for arm in state.arms.values():
        try:
            arm.leader.disconnect()
        except Exception:
            pass


@web.middleware
async def no_cache(request: web.Request, handler):
    """Sirve la consola SIN cache.

    Los archivos de web/ cambian con cada `git pull` y el navegador se quedaba con los
    viejos: al mezclar un index.html nuevo con un JS cacheado, la inicializacion fallaba
    (el JS viejo busca elementos que ya no existen) y la interfaz quedaba muerta — botones
    sin responder, pestañas que no cambian. Obligar a revalidar evita esa clase de fallo
    sin depender de que el operador recuerde hacer Ctrl+Shift+R.
    """
    resp = await handler(request)
    if request.path.startswith(("/positions", "/signal")):
        return resp
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Pragma"] = "no-cache"
    resp.headers["Expires"] = "0"
    return resp


def build_app(state: AppState) -> web.Application:
    app = web.Application(middlewares=[no_cache])
    app["state"] = state
    app.router.add_get("/positions", positions_ws)
    app.router.add_get("/signal", signal_ws)
    app.router.add_static("/", WEB_DIR, show_index=True)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


def parse_arm(s: str) -> dict:
    """Convierte 'nombre:puerto:id' en un dict."""
    parts = s.split(":")
    if len(parts) != 3:
        raise argparse.ArgumentTypeError(
            f"--arm debe tener el formato nombre:puerto:id  (recibido: '{s}')"
        )
    return {"name": parts[0], "port": parts[1], "id": parts[2]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--arm",
        action="append",
        required=True,
        type=parse_arm,
        metavar="nombre:puerto:id",
        help="Brazo maestro. Repetir para varios. Ej: --arm left:COM22:my_leader",
    )
    parser.add_argument("--http_port", type=int, default=8090)
    parser.add_argument("--read_hz", type=int, default=60)
    parser.add_argument(
        "--token", default=None,
        help="Clave compartida. Si se define, la consola y el esclavo deben enviarla "
             "(?token=... en la web, --token en follower_webrtc).",
    )
    args = parser.parse_args()

    arms: dict[str, ArmState] = {}
    for cfg in args.arm:
        logger.info(f"Conectando brazo maestro '{cfg['name']}' en {cfg['port']} (id={cfg['id']})...")
        leader = SO101Leader(SO101LeaderConfig(port=cfg["port"], id=cfg["id"]))
        leader.connect(calibrate=False)
        arms[cfg["name"]] = ArmState(cfg["name"], leader)
        logger.info(f"Brazo maestro '{cfg['name']}' conectado.")

    state = AppState(arms, args.read_hz, token=args.token)
    app = build_app(state)

    if args.token:
        logger.info("Acceso protegido con token.")
    else:
        logger.warning("SIN token de acceso: cualquiera que alcance este puerto puede operar. "
                       "Usa --token=CLAVE si lo expones fuera de tu red.")
    logger.info(f"Brazos: {', '.join(arms.keys())}")
    logger.info(f"Abre la consola en:  http://localhost:{args.http_port}")
    web.run_app(app, host="0.0.0.0", port=args.http_port, print=None)


if __name__ == "__main__":
    main()
