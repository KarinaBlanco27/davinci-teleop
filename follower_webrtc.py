#!/usr/bin/env python
"""
=== PC ESCLAVO (donde esta el brazo follower + camara) ===

Peer WebRTC con aiortc. Se conecta al servidor de señalizacion que corre en la
PC maestra (leader_bridge.py), establece una conexion P2P con el navegador del
operador y:
  - Envia el video de la camara wrist (track de video WebRTC, H.264/VP8).
  - Recibe comandos de posicion por un DataChannel y los aplica al SO-101 follower.
  - Devuelve telemetria (posicion real del follower) y responde pings de latencia.

Uso (en la PC del brazo esclavo):
    python follower_webrtc.py --port=COM24 --id=my_awesome_follower_arm \
        --camera_index=2 --signal_url=ws://IP_DEL_MAESTRO:8080/signal

Para detener: Ctrl+C
"""

import argparse
import asyncio
import json
import logging
import time

import cv2
from aiohttp import ClientSession, WSMsgType
from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from av import VideoFrame

from lerobot.robots.so101_follower import SO101Follower, SO101FollowerConfig

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("follower_webrtc")


# ---------------------------------------------------------------------------
# Track de video: lee la camara con OpenCV y la entrega a WebRTC
# ---------------------------------------------------------------------------
class CameraTrack(VideoStreamTrack):
    def __init__(self, index, width, height, fps):
        super().__init__()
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
        video_frame = VideoFrame.from_ndarray(frame, format="bgr24")
        video_frame.pts = pts
        video_frame.time_base = time_base
        return video_frame

    def stop(self):
        super().stop()
        if self.cap is not None:
            self.cap.release()


# ---------------------------------------------------------------------------
# Logica principal
# ---------------------------------------------------------------------------
async def run(args):
    # Brazo follower SIN camara (la camara la maneja el track de video aparte,
    # para no abrir el dispositivo dos veces).
    robot = SO101Follower(SO101FollowerConfig(port=args.port, id=args.id, cameras={}))
    logger.info("Conectando brazo esclavo (usando calibracion existente)...")
    robot.connect(calibrate=False)
    logger.info("Brazo esclavo conectado.")

    ice_servers = [RTCIceServer(urls=["stun:stun.l.google.com:19302"])]
    if args.turn_url:
        ice_servers.append(
            RTCIceServer(urls=[args.turn_url], username=args.turn_user, credential=args.turn_pass)
        )
    pc = RTCPeerConnection(RTCConfiguration(iceServers=ice_servers))

    camera_track = CameraTrack(args.camera_index, args.width, args.height, args.fps)
    pc.addTrack(camera_track)

    last_cmd_time = [time.time()]
    watchdog_ms = args.watchdog_timeout_ms

    @pc.on("datachannel")
    def on_datachannel(channel):
        logger.info(f"DataChannel abierto: {channel.label}")

        # Enviar telemetria del follower periodicamente
        async def telemetry_loop():
            while True:
                try:
                    obs = await asyncio.get_running_loop().run_in_executor(None, robot.get_observation)
                    pos = {k: v for k, v in obs.items() if k.endswith(".pos")}
                    if channel.readyState == "open":
                        channel.send(json.dumps({"type": "telemetry", "data": pos}))
                except Exception as e:
                    logger.error(f"Error de telemetria: {e}")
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
            except Exception as e:
                logger.error(f"Error procesando mensaje: {e}")

    # --- Señalizacion: conectarse al servidor en la PC maestra ---
    async with ClientSession() as session:
        async with session.ws_connect(f"{args.signal_url}?peer=follower") as ws:
            logger.info(f"Conectado a la señalizacion en {args.signal_url}. Esperando offer del navegador...")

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
                    await send_signal(
                        {"type": "answer", "sdp": pc.localDescription.sdp}
                    )
                    logger.info("Answer enviado. Conexion P2P estableciendose...")

                elif data["type"] == "ice" and data.get("candidate"):
                    from aiortc.sdp import candidate_from_sdp

                    c = data["candidate"]
                    cand = candidate_from_sdp(c["candidate"].split(":", 1)[1])
                    cand.sdpMid = c.get("sdpMid")
                    cand.sdpMLineIndex = c.get("sdpMLineIndex")
                    await pc.addIceCandidate(cand)

    camera_track.stop()
    await pc.close()
    robot.disconnect()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True, help="Puerto serial del brazo esclavo, ej. COM24")
    parser.add_argument("--id", default="follower_arm")
    parser.add_argument("--camera_index", type=int, default=2)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument(
        "--signal_url", required=True, help="ws://IP_DEL_MAESTRO:8080/signal"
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
