#!/usr/bin/env python
"""
=== PC MAESTRO (este equipo) ===

Un solo servidor que hace tres cosas:
  1. Sirve la interfaz web del operador (carpeta web/) en http://localhost:8080
  2. Expone un WebSocket local /positions que transmite la posicion del brazo
     MAESTRO (SO-101 leader) a ~60 Hz, para que la consola web la reenvie al esclavo.
  3. Actua como servidor de SEÑALIZACION (/signal): intercambia el handshake
     WebRTC (SDP + ICE) entre el navegador y la PC esclava. El video y los comandos
     viajan despues directo P2P, NO por aqui.

Uso (en la PC del brazo maestro):
    python leader_bridge.py --port=COM22 --id=my_awesome_leader_arm

Luego abre en el navegador: http://localhost:8080

Para teleoperar desde otro pais, esta PC debe ser alcanzable por la PC esclava
en el puerto 8080 (port-forwarding, Tailscale, ngrok, etc.). El handshake es de
muy poco ancho de banda; el video pesado va P2P via STUN/TURN.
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
class AppState:
    def __init__(self, leader: SO101Leader, read_hz: int):
        self.leader = leader
        self.read_hz = read_hz
        self.latest_action: dict[str, float] = {}
        # Conjuntos de websockets conectados
        self.position_clients: set[web.WebSocketResponse] = set()
        self.signal_clients: set[web.WebSocketResponse] = set()


# ---------------------------------------------------------------------------
# Bucle de lectura del brazo maestro
# ---------------------------------------------------------------------------
async def read_leader_loop(state: AppState):
    loop = asyncio.get_running_loop()
    period = 1.0 / state.read_hz
    while True:
        try:
            # La lectura serial es bloqueante (~pocos ms): la mandamos a un hilo
            action = await loop.run_in_executor(None, state.leader.get_action)
            state.latest_action = action
            if state.position_clients:
                msg = json.dumps({"type": "positions", "data": action})
                dead = []
                for ws in state.position_clients:
                    try:
                        await ws.send_str(msg)
                    except ConnectionResetError:
                        dead.append(ws)
                for ws in dead:
                    state.position_clients.discard(ws)
        except Exception as e:
            logger.error(f"Error leyendo brazo maestro: {e}")
        await asyncio.sleep(period)


# ---------------------------------------------------------------------------
# Endpoints WebSocket
# ---------------------------------------------------------------------------
async def positions_ws(request: web.Request) -> web.WebSocketResponse:
    """El navegador se conecta aqui para recibir la posicion del maestro."""
    state: AppState = request.app["state"]
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    state.position_clients.add(ws)
    logger.info("Consola web conectada al stream de posiciones del maestro.")
    try:
        async for _ in ws:  # solo mantenemos la conexion abierta
            pass
    finally:
        state.position_clients.discard(ws)
        logger.info("Consola web desconectada del stream de posiciones.")
    return ws


async def signal_ws(request: web.Request) -> web.WebSocketResponse:
    """Relay de señalizacion: reenvia cada mensaje al OTRO peer de la sala."""
    state: AppState = request.app["state"]
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    state.signal_clients.add(ws)
    peer = request.query.get("peer", "?")
    logger.info(f"Peer de señalizacion conectado: {peer} (total={len(state.signal_clients)})")
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                # Reenviar a todos los demas peers conectados
                for other in list(state.signal_clients):
                    if other is not ws and not other.closed:
                        await other.send_str(msg.data)
            elif msg.type == WSMsgType.ERROR:
                logger.error(f"Error en ws señalizacion: {ws.exception()}")
    finally:
        state.signal_clients.discard(ws)
        logger.info(f"Peer de señalizacion desconectado: {peer}")
    return ws


# ---------------------------------------------------------------------------
# Arranque
# ---------------------------------------------------------------------------
async def on_startup(app: web.Application):
    app["reader_task"] = asyncio.create_task(read_leader_loop(app["state"]))


async def on_cleanup(app: web.Application):
    app["reader_task"].cancel()
    state: AppState = app["state"]
    try:
        state.leader.disconnect()
    except Exception:
        pass


def build_app(state: AppState) -> web.Application:
    app = web.Application()
    app["state"] = state
    app.router.add_get("/positions", positions_ws)
    app.router.add_get("/signal", signal_ws)
    app.router.add_static("/", WEB_DIR, show_index=True)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True, help="Puerto serial del brazo maestro, ej. COM22")
    parser.add_argument("--id", default="leader_arm")
    parser.add_argument("--http_port", type=int, default=8080)
    parser.add_argument("--read_hz", type=int, default=60)
    args = parser.parse_args()

    leader = SO101Leader(SO101LeaderConfig(port=args.port, id=args.id))
    logger.info("Conectando brazo maestro (usando calibracion existente)...")
    leader.connect(calibrate=False)
    logger.info("Brazo maestro conectado.")

    state = AppState(leader, args.read_hz)
    app = build_app(state)

    logger.info(f"Abre la consola en:  http://localhost:{args.http_port}")
    web.run_app(app, host="0.0.0.0", port=args.http_port, print=None)


if __name__ == "__main__":
    main()
