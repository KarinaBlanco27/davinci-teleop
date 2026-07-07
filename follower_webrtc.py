#!/usr/bin/env python
"""
=== PC ESCLAVO (donde estan los brazos follower + camaras) ===

Peer WebRTC con aiortc. Maneja UNO O VARIOS brazos esclavos; cada brazo:
  - Se conecta al servidor de señalizacion de la PC maestra (leader_bridge.py)
    en su propia SALA ("room"), para emparejarse con su maestro correspondiente.
  - Envia el video de su camara (track de video WebRTC, H.264/VP8).
  - Recibe comandos de posicion por un DataChannel y los aplica al SO-101 follower.
  - Devuelve telemetria (posicion real del follower) y responde pings de latencia.

Uso con DOS brazos esclavos (left y right):
    python follower_webrtc.py ^
        --arm left:COM4:my_awesome_follower_arm:1 ^
        --arm right:COM5:my_second_follower_arm:2 ^
        --signal_url=ws://IP_DEL_MAESTRO:8090/signal

Cada --arm es  nombre:puerto:id:indice_camara  (el nombre debe coincidir con el
del maestro y con la lista ARMS en web/app.js). Usa indice_camara = -1 si ese
brazo no tiene camara.

Para detener: Ctrl+C
"""

import argparse
import asyncio
import json
import logging
import time
from pathlib import Path

import cv2
from aiohttp import ClientSession, WSMsgType
from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from av import VideoFrame

from lerobot.robots.so101_follower import SO101Follower, SO101FollowerConfig

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("follower_webrtc")

# --- Motor de evaluacion (vision + telemetria). Opcional: si falta algo, la
# teleoperacion sigue funcionando sin metricas. ---
try:
    from vision.engine import MetricsEngine

    ENGINE = MetricsEngine.load(Path(__file__).parent / "vision_config.json")
    logger.info("Motor de evaluacion (vision) cargado.")
except Exception as e:  # deps faltantes, config rota, etc.
    ENGINE = None
    logger.warning(f"Motor de evaluacion no disponible ({e}). Teleoperacion normal.")


# ---------------------------------------------------------------------------
# Track de video: lee la camara con OpenCV y la entrega a WebRTC
# ---------------------------------------------------------------------------
class CameraTrack(VideoStreamTrack):
    def __init__(self, index, width, height, fps, name=None):
        super().__init__()
        self.name = name  # canal ("left", "general1", ...) para el motor de vision
        # En Windows CAP_DSHOW suele ser mas estable
        self.cap = cv2.VideoCapture(index, cv2.CAP_DSHOW)
        self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
        self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
        self.cap.set(cv2.CAP_PROP_FPS, fps)
        if not self.cap.isOpened():
            raise RuntimeError(f"No se pudo abrir la camara index={index}")
        self.fps = fps

    async def recv(self) -> VideoFrame:
        pts, time_base = await self.next_timestamp()
        ok, frame = self.cap.read()
        if not ok:
            # Frame negro si falla la captura, para no romper el stream
            import numpy as np

            frame = np.zeros((480, 640, 3), dtype="uint8")
        elif ENGINE is not None and self.name:
            # Copia barata de referencia; el analisis corre en otro hilo
            ENGINE.offer_frame(self.name, frame)
        video_frame = VideoFrame.from_ndarray(frame, format="bgr24")
        video_frame.pts = pts
        video_frame.time_base = time_base
        return video_frame

    def stop(self):
        super().stop()
        if self.cap is not None:
            self.cap.release()


# ---------------------------------------------------------------------------
# Helper: bucle de señalizacion (lo comparten brazos y camaras)
# ---------------------------------------------------------------------------
def make_ice_servers(args):
    ice_servers = [RTCIceServer(urls=["stun:stun.l.google.com:19302"])]
    if args.turn_url:
        ice_servers.append(
            RTCIceServer(urls=[args.turn_url], username=args.turn_user, credential=args.turn_pass)
        )
    return ice_servers


async def signaling_loop(pc, name, args, log):
    """Conecta a la sala 'name' del servidor y procesa el handshake WebRTC."""
    async with ClientSession() as session:
        url = f"{args.signal_url}?room={name}&peer=follower"
        async with session.ws_connect(url) as ws:
            log.info(f"Conectado a la señalizacion (sala '{name}'). Esperando offer del navegador...")

            async def send_signal(obj):
                await ws.send_str(json.dumps(obj))

            @pc.on("icecandidate")
            async def on_icecandidate(candidate):
                if candidate:
                    await send_signal(
                        {
                            "type": "ice",
                            "candidate": {
                                "candidate": candidate.to_sdp(),
                                "sdpMid": candidate.sdpMid,
                                "sdpMLineIndex": candidate.sdpMLineIndex,
                            },
                        }
                    )

            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)

                if data["type"] == "offer":
                    await pc.setRemoteDescription(
                        RTCSessionDescription(sdp=data["sdp"], type="offer")
                    )
                    answer = await pc.createAnswer()
                    await pc.setLocalDescription(answer)
                    await send_signal({"type": "answer", "sdp": pc.localDescription.sdp})
                    log.info("Answer enviado. Conexion P2P estableciendose...")

                elif data["type"] == "ice" and data.get("candidate"):
                    from aiortc.sdp import candidate_from_sdp

                    c = data["candidate"]
                    cand = candidate_from_sdp(c["candidate"].split(":", 1)[1])
                    cand.sdpMid = c.get("sdpMid")
                    cand.sdpMLineIndex = c.get("sdpMLineIndex")
                    await pc.addIceCandidate(cand)


# ---------------------------------------------------------------------------
# Logica de UN brazo esclavo (robot + camara + comandos)
# ---------------------------------------------------------------------------
async def run_arm(cfg: dict, args):
    name = cfg["name"]
    log = logging.getLogger(f"follower[{name}]")

    # Brazo follower SIN camara (la camara la maneja el track de video aparte,
    # para no abrir el dispositivo dos veces).
    robot = SO101Follower(SO101FollowerConfig(port=cfg["port"], id=cfg["id"], cameras={}))
    log.info(f"Conectando brazo esclavo '{name}' en {cfg['port']} (usando calibracion existente)...")
    robot.connect(calibrate=False)
    log.info(f"Brazo esclavo '{name}' conectado.")

    pc = RTCPeerConnection(RTCConfiguration(iceServers=make_ice_servers(args)))

    camera_track = None
    if cfg["cam"] >= 0:
        camera_track = CameraTrack(cfg["cam"], args.width, args.height, args.fps, name=name)
        pc.addTrack(camera_track)
    else:
        log.info(f"Brazo '{name}' sin camara (indice -1).")

    last_cmd_time = [time.time()]

    @pc.on("datachannel")
    def on_datachannel(channel):
        log.info(f"DataChannel abierto: {channel.label}")

        # Telemetria a 10 Hz + metricas parciales de la evaluacion a ~1 Hz
        async def telemetry_loop():
            tick = 0
            while True:
                try:
                    obs = await asyncio.get_running_loop().run_in_executor(None, robot.get_observation)
                    pos = {k: v for k, v in obs.items() if k.endswith(".pos")}
                    if ENGINE is not None:
                        ENGINE.ingest_telemetry(name, pos)
                    if channel.readyState == "open":
                        channel.send(json.dumps({"type": "telemetry", "data": pos}))
                        tick += 1
                        if ENGINE is not None and tick % 10 == 0:
                            snap = ENGINE.live_snapshot()
                            if snap:
                                channel.send(json.dumps({"type": "metrics_live", "data": snap}))
                except Exception as e:
                    log.error(f"Error de telemetria: {e}")
                await asyncio.sleep(0.1)  # 10 Hz

        asyncio.ensure_future(telemetry_loop())

        @channel.on("message")
        def on_message(message):
            try:
                msg = json.loads(message)
                if msg.get("type") == "ping":
                    # Eco inmediato para medir RTT en el navegador
                    channel.send(json.dumps({"type": "pong", "t": msg.get("t")}))
                elif msg.get("type") == "command":
                    action = msg["data"]
                    robot.send_action(action)
                    last_cmd_time[0] = time.time()
                elif msg.get("type") == "session" and ENGINE is not None:
                    reply = ENGINE.handle_session(msg)
                    if reply and channel.readyState == "open":
                        channel.send(json.dumps(reply))
            except Exception as e:
                log.error(f"Error procesando mensaje: {e}")

    await signaling_loop(pc, name, args, log)

    if camera_track is not None:
        camera_track.stop()
    await pc.close()
    robot.disconnect()


# ---------------------------------------------------------------------------
# Logica de una CAMARA sola (solo video, sin brazo ni comandos)
# ---------------------------------------------------------------------------
async def run_camera(cfg: dict, args):
    name = cfg["name"]
    log = logging.getLogger(f"camera[{name}]")

    pc = RTCPeerConnection(RTCConfiguration(iceServers=make_ice_servers(args)))
    camera_track = CameraTrack(cfg["cam"], args.width, args.height, args.fps, name=name)
    pc.addTrack(camera_track)
    log.info(f"Camara de vista '{name}' (indice {cfg['cam']}) lista.")

    @pc.on("datachannel")
    def on_datachannel(channel):
        # Pings para RTT + mensajes de sesion (inicio/fin de evaluacion).
        @channel.on("message")
        def on_message(message):
            try:
                msg = json.loads(message)
                if msg.get("type") == "ping":
                    channel.send(json.dumps({"type": "pong", "t": msg.get("t")}))
                elif msg.get("type") == "session" and ENGINE is not None:
                    reply = ENGINE.handle_session(msg)
                    if reply and channel.readyState == "open":
                        channel.send(json.dumps(reply))
            except Exception as e:
                log.error(f"Error procesando mensaje: {e}")

    await signaling_loop(pc, name, args, log)

    camera_track.stop()
    await pc.close()


# ---------------------------------------------------------------------------
# Logica principal: lanza una tarea por brazo y por camara
# ---------------------------------------------------------------------------
async def run(args):
    tasks = [asyncio.create_task(run_arm(cfg, args)) for cfg in args.arm]
    if args.camera:
        tasks += [asyncio.create_task(run_camera(cfg, args)) for cfg in args.camera]
    await asyncio.gather(*tasks)


def parse_arm(s: str) -> dict:
    """Convierte 'nombre:puerto:id:indice_camara' en un dict."""
    parts = s.split(":")
    if len(parts) != 4:
        raise argparse.ArgumentTypeError(
            f"--arm debe tener el formato nombre:puerto:id:indice_camara  (recibido: '{s}')"
        )
    return {"name": parts[0], "port": parts[1], "id": parts[2], "cam": int(parts[3])}


def parse_camera(s: str) -> dict:
    """Convierte 'nombre:indice_camara' en un dict (camara sin brazo)."""
    parts = s.split(":")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(
            f"--camera debe tener el formato nombre:indice_camara  (recibido: '{s}')"
        )
    return {"name": parts[0], "cam": int(parts[1])}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--arm",
        action="append",
        required=True,
        type=parse_arm,
        metavar="nombre:puerto:id:cam",
        help="Brazo esclavo. Repetir para varios. Ej: --arm left:COM4:my_follower:1",
    )
    parser.add_argument(
        "--camera",
        action="append",
        default=[],
        type=parse_camera,
        metavar="nombre:cam",
        help="Camara de vista (solo video, sin brazo). Ej: --camera general:2",
    )
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument(
        "--signal_url", required=True, help="ws://IP_DEL_MAESTRO:8090/signal"
    )
    parser.add_argument("--watchdog_timeout_ms", type=int, default=500)
    # TURN opcional (para NAT estricto entre paises)
    parser.add_argument("--turn_url", default=None, help="ej. turn:host:3478")
    parser.add_argument("--turn_user", default=None)
    parser.add_argument("--turn_pass", default=None)
    args = parser.parse_args()

    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        logger.info("Interrumpido por el usuario.")


if __name__ == "__main__":
    main()
