#!/usr/bin/env python
"""
=== PC ESCLAVO (donde estan los brazos follower + camaras) ===

Peer WebRTC con aiortc. Maneja UNO O VARIOS brazos esclavos y camaras de vista.
Cada brazo/camara:
  - Se conecta a la señalizacion de la PC maestra (leader_bridge.py) en su SALA.
  - Si la señalizacion se cae, REINTENTA cada 3 s indefinidamente.
  - Si la consola se reconecta (nuevo offer), renegocia: cierra el peer anterior
    y crea uno nuevo reutilizando la misma camara (CameraSource compartida).
  - Envia video, recibe comandos por DataChannel, devuelve telemetria y pings.

Uso con DOS brazos + DOS camaras generales:
    python follower_webrtc.py ^
        --arm left:COM4:follower_left:3 ^
        --arm right:COM5:follower_right:1 ^
        --camera general1:2@1280x720 ^
        --camera general2:0 ^
        --signal_url=ws://IP_DEL_MAESTRO:8090/signal --token=MI_CLAVE

Formato de indice de camara: "N" o "N@ANCHOxALTO" (resolucion por camara).
Usa -1 si un brazo no tiene camara. Para detener: Ctrl+C
"""

import argparse
import asyncio
import json
import logging
import threading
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
# Camara compartida: el dispositivo se abre UNA vez y sobrevive renegociaciones
# ---------------------------------------------------------------------------
class CameraSource:
    """Camara con hilo captador propio. El bloqueante cap.read() vive AISLADO en un
    hilo de fondo; read() solo devuelve el ultimo frame en memoria (nunca bloquea).

    Asi, si una camara USB se cuelga o se satura el bus, solo se degrada ESA camara
    (frames repetidos/negros) — el event loop de asyncio sigue vivo y la teleoperacion
    y las demas camaras no se ven afectadas. Antes, cap.read() corria dentro del
    coroutine recv() y una camara colgada congelaba TODO el proceso (consent expired).
    """

    def __init__(self, index, width, height, fps):
        # En Windows CAP_DSHOW suele ser mas estable
        self.cap = cv2.VideoCapture(index, cv2.CAP_DSHOW)
        self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
        self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
        self.cap.set(cv2.CAP_PROP_FPS, fps)
        if not self.cap.isOpened():
            raise RuntimeError(f"No se pudo abrir la camara index={index}")
        self.index = index
        self._lock = threading.Lock()
        self._latest = None          # (ok, frame) mas reciente
        self._running = True
        self._thread = threading.Thread(target=self._grab_loop, daemon=True)
        self._thread.start()

    def _grab_loop(self):
        """Lee la camara continuamente. Aislado: si cap.read() se bloquea o falla, solo
        se detiene este hilo, no el event loop."""
        while self._running:
            try:
                ok, frame = self.cap.read()
            except Exception:
                ok, frame = False, None
            with self._lock:
                self._latest = (ok, frame)
            if not ok:
                time.sleep(0.05)     # camara con problemas: no quemar CPU reintentando

    def read(self):
        """No bloqueante: devuelve una copia del ultimo frame captado (u (False, None)
        si aun no hay ninguno). La copia evita que annotate() dibuje sobre el buffer."""
        with self._lock:
            latest = self._latest
        if latest is None:
            return False, None
        ok, frame = latest
        return (ok, frame.copy()) if ok and frame is not None else (False, None)

    def release(self):
        self._running = False
        self._thread.join(timeout=1.0)   # si esta atorado en cap.read(), no esperar mas
        with self._lock:
            self.cap.release()


class CameraTrack(VideoStreamTrack):
    """Track WebRTC que lee de una CameraSource compartida."""

    def __init__(self, source: CameraSource, name: str | None = None):
        super().__init__()
        self.source = source
        self.name = name  # canal ("left", "general1", ...) para el motor de vision

    async def recv(self) -> VideoFrame:
        pts, time_base = await self.next_timestamp()
        ok, frame = self.source.read()
        if not ok:
            import numpy as np

            frame = np.zeros((480, 640, 3), dtype="uint8")
        elif ENGINE is not None and self.name:
            ENGINE.offer_frame(self.name, frame)      # copia interna para el detector
            ENGINE.annotate(self.name, frame)         # overlay de debug (si esta activo)
        video_frame = VideoFrame.from_ndarray(frame, format="bgr24")
        video_frame.pts = pts
        video_frame.time_base = time_base
        return video_frame


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------
def make_ice_servers(args):
    # --lan omite STUN: en LAN pura, STUN solo agrega candidatos de IP publica
    # inutiles (via el router) que ralentizan/ensucian la negociacion ICE.
    ice_servers = [] if args.lan else [RTCIceServer(urls=["stun:stun.l.google.com:19302"])]
    if args.turn_url:
        ice_servers.append(
            RTCIceServer(urls=[args.turn_url], username=args.turn_user, credential=args.turn_pass)
        )
    return ice_servers


def signal_url_for(args, room: str) -> str:
    url = f"{args.signal_url}?room={room}&peer=follower"
    if args.token:
        url += f"&token={args.token}"
    return url


def handle_common_message(msg: dict, channel, log) -> bool:
    """Mensajes comunes a brazos y camaras: ping y sesion. True si se atendio."""
    if msg.get("type") == "ping":
        channel.send(json.dumps({"type": "pong", "t": msg.get("t")}))
        return True
    if msg.get("type") == "session" and ENGINE is not None:
        reply = ENGINE.handle_session(msg)
        if reply and channel.readyState == "open":
            channel.send(json.dumps(reply))
        return True
    if msg.get("type") == "vision_debug" and ENGINE is not None:
        ENGINE.set_debug(bool(msg.get("on")))
        return True
    return False


# ---------------------------------------------------------------------------
# Construccion de peers (se recrean en cada renegociacion)
# ---------------------------------------------------------------------------
def build_arm_pc(robot, source, name, args, log, io_lock, latest) -> RTCPeerConnection:
    # io_lock y latest son POR ROBOT (compartidos entre renegociaciones), para que
    # dos peers solapados durante una reconexion no colisionen en el puerto serial.
    pc = RTCPeerConnection(RTCConfiguration(iceServers=make_ice_servers(args)))
    if source is not None:
        pc.addTrack(CameraTrack(source, name=name))

    @pc.on("datachannel")
    def on_datachannel(channel):
        log.info(f"DataChannel abierto: {channel.label}")
        loop = asyncio.get_running_loop()
        alive = lambda: channel.readyState not in ("closed", "closing")

        # Sensores del motor del gripper (--gripper_sensors). Se leen a la MITAD de la
        # frecuencia de telemetria y se cachean: cada lectura extra carga el bus serial,
        # que ya de por si pierde paquetes. Para detectar un agarre (que dura segundos)
        # sobra con ~5 Hz.
        # (Present_Load no se lee: medido en este hardware no distingue el agarre —
        #  abierto/cerrado dan valores solapados— y cada registro extra carga el bus.)
        sensors = {"n": 0, "vals": {}}
        SENSOR_REGS = (("current", "Present_Current"), ("status", "Status"))

        def read_positions():
            with io_lock:
                obs = robot.get_observation()
                pos = {k: v for k, v in obs.items() if k.endswith(".pos")}
                if args.gripper_sensors:
                    sensors["n"] += 1
                    if sensors["n"] % 2 == 1:
                        vals = {}
                        for name, reg in SENSOR_REGS:
                            try:
                                vals[f"gripper.{name}"] = float(int(
                                    robot.bus.read(reg, "gripper", normalize=False)))
                            except Exception:
                                pass
                        sensors["vals"] = vals
                    pos.update(sensors["vals"])
            return pos

        def write_action(action):
            with io_lock:
                robot.send_action(action)

        # Telemetria: se INGIERE a args.telemetry_hz (30 Hz por defecto) para que las
        # metricas cinematicas capten el TEMBLOR (fisiologico ~8-12 Hz; a 10 Hz se perdia
        # por Nyquist). Al navegador se envia ~10 Hz (menos trafico) y las metricas
        # parciales ~1 Hz. La escritura de comandos (teleop) va aparte a 50 Hz.
        async def telemetry_loop():
            hz = max(1, args.telemetry_hz)
            period = 1.0 / hz
            send_every = max(1, round(hz / 10.0))   # ~10 Hz al navegador
            snap_every = max(1, round(hz / 1.0))    # ~1 Hz metricas parciales
            tick = 0
            while alive():
                try:
                    pos = await loop.run_in_executor(None, read_positions)
                    if ENGINE is not None:
                        ENGINE.ingest_telemetry(name, pos)   # a hz completo -> temblor
                    tick += 1
                    if channel.readyState == "open":
                        if tick % send_every == 0:
                            channel.send(json.dumps({"type": "telemetry", "data": pos}))
                        if ENGINE is not None and tick % snap_every == 0:
                            snap = ENGINE.live_snapshot()
                            if snap:
                                channel.send(json.dumps({"type": "metrics_live", "data": snap}))
                            else:
                                # Sin sesion: estado del tablero para el panel de preparacion
                                st = ENGINE.status_snapshot()
                                if st:
                                    channel.send(json.dumps({"type": "vision_status", "data": st}))
                except Exception as e:
                    log.error(f"Error de telemetria: {e}")
                await asyncio.sleep(period)
            log.info("Bucle de telemetria terminado (canal cerrado).")

        # Escritura de comandos a ~50 Hz: aplica SIEMPRE la ultima accion recibida.
        # Desacopla la recepcion (on_message) del acceso serial y lo serializa.
        async def command_loop():
            while alive():
                action = latest["action"]
                if action is not None:
                    try:
                        await loop.run_in_executor(None, write_action, action)
                    except Exception as e:
                        log.error(f"Error aplicando comando: {e}")
                await asyncio.sleep(0.02)

        asyncio.ensure_future(telemetry_loop())
        asyncio.ensure_future(command_loop())

        @channel.on("message")
        def on_message(message):
            try:
                msg = json.loads(message)
                if handle_common_message(msg, channel, log):
                    return
                if msg.get("type") == "command":
                    latest["action"] = msg["data"]  # solo guardar; el bucle lo aplica
            except Exception as e:
                log.error(f"Error procesando mensaje: {e}")

    return pc


def build_camera_pc(source, name, args, log) -> RTCPeerConnection:
    pc = RTCPeerConnection(RTCConfiguration(iceServers=make_ice_servers(args)))
    pc.addTrack(CameraTrack(source, name=name))

    @pc.on("datachannel")
    def on_datachannel(channel):
        @channel.on("message")
        def on_message(message):
            try:
                msg = json.loads(message)
                handle_common_message(msg, channel, log)
            except Exception as e:
                log.error(f"Error procesando mensaje: {e}")

    return pc


# ---------------------------------------------------------------------------
# Señalizacion SIMPLE (una conexion, un peer) — modelo estable del commit que
# funcionaba. Sin reconexion ni renegociacion automatica: si el navegador se
# recarga, se reinicia follower_webrtc.py. Menos "magia" = menos fallos.
# ---------------------------------------------------------------------------
async def signaling_loop(pc, name, args, log):
    async with ClientSession() as session:
        async with session.ws_connect(signal_url_for(args, name)) as ws:
            log.info(f"Señalizacion conectada (sala '{name}'). Esperando offer del navegador...")

            async def send_signal(obj):
                await ws.send_str(json.dumps(obj))

            @pc.on("icecandidate")
            async def on_icecandidate(candidate):
                if candidate:
                    await send_signal({
                        "type": "ice",
                        "candidate": {
                            "candidate": candidate.to_sdp(),
                            "sdpMid": candidate.sdpMid,
                            "sdpMLineIndex": candidate.sdpMLineIndex,
                        },
                    })

            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)
                if data.get("type") == "offer":
                    await pc.setRemoteDescription(RTCSessionDescription(sdp=data["sdp"], type="offer"))
                    answer = await pc.createAnswer()
                    await pc.setLocalDescription(answer)
                    await send_signal({"type": "answer", "sdp": pc.localDescription.sdp})
                    log.info("Answer enviado. Conexion P2P estableciendose...")
                elif data.get("type") == "ice" and data.get("candidate"):
                    from aiortc.sdp import candidate_from_sdp

                    c = data["candidate"]
                    cand = candidate_from_sdp(c["candidate"].split(":", 1)[1])
                    cand.sdpMid = c.get("sdpMid")
                    cand.sdpMLineIndex = c.get("sdpMLineIndex")
                    await pc.addIceCandidate(cand)


# ---------------------------------------------------------------------------
# Tareas por brazo y por camara
# ---------------------------------------------------------------------------
async def run_arm(cfg: dict, args):
    name = cfg["name"]
    log = logging.getLogger(f"follower[{name}]")

    # Brazo follower SIN camara en lerobot (el video lo maneja CameraTrack aparte)
    robot = SO101Follower(SO101FollowerConfig(port=cfg["port"], id=cfg["id"], cameras={}))
    log.info(f"Conectando brazo esclavo '{name}' en {cfg['port']} (usando calibracion existente)...")
    robot.connect(calibrate=False)
    log.info(f"Brazo esclavo '{name}' conectado.")

    source = None
    if cfg["cam"] >= 0:
        w = cfg.get("cam_w") or args.width
        h = cfg.get("cam_h") or args.height
        source = CameraSource(cfg["cam"], w, h, args.fps)
    else:
        log.info(f"Brazo '{name}' sin camara (indice -1).")

    # Un unico candado + estado de accion por ROBOT (serializa el puerto serial).
    io_lock = threading.Lock()
    latest = {"action": None}
    pc = build_arm_pc(robot, source, name, args, log, io_lock, latest)

    try:
        await signaling_loop(pc, name, args, log)
    finally:
        await pc.close()
        if source is not None:
            source.release()
        robot.disconnect()


async def run_camera(cfg: dict, args):
    name = cfg["name"]
    log = logging.getLogger(f"camera[{name}]")
    w = cfg.get("cam_w") or args.width
    h = cfg.get("cam_h") or args.height
    source = CameraSource(cfg["cam"], w, h, args.fps)
    log.info(f"Camara de vista '{name}' (indice {cfg['cam']}, {w}x{h}) lista.")
    pc = build_camera_pc(source, name, args, log)
    try:
        await signaling_loop(pc, name, args, log)
    finally:
        await pc.close()
        source.release()


async def run(args):
    if ENGINE is not None and args.record:
        ENGINE.enable_recording(Path(__file__).parent / args.record_dir, args.record_quality)
    if ENGINE is not None and args.debug:
        ENGINE.set_debug(True)
    tasks = [asyncio.create_task(run_arm(cfg, args)) for cfg in args.arm]
    if args.camera:
        tasks += [asyncio.create_task(run_camera(cfg, args)) for cfg in args.camera]
    await asyncio.gather(*tasks)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def parse_cam_spec(s: str) -> tuple:
    """'2' o '2@1280x720' -> (indice, ancho|None, alto|None)."""
    if "@" in s:
        idx, res = s.split("@", 1)
        w, h = res.lower().split("x", 1)
        return int(idx), int(w), int(h)
    return int(s), None, None


def parse_arm(s: str) -> dict:
    """Convierte 'nombre:puerto:id:indice_camara[@WxH]' en un dict."""
    parts = s.split(":")
    if len(parts) != 4:
        raise argparse.ArgumentTypeError(
            f"--arm debe tener el formato nombre:puerto:id:indice_camara  (recibido: '{s}')"
        )
    cam, w, h = parse_cam_spec(parts[3])
    return {"name": parts[0], "port": parts[1], "id": parts[2], "cam": cam, "cam_w": w, "cam_h": h}


def parse_camera(s: str) -> dict:
    """Convierte 'nombre:indice_camara[@WxH]' en un dict (camara sin brazo)."""
    parts = s.split(":")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(
            f"--camera debe tener el formato nombre:indice_camara  (recibido: '{s}')"
        )
    cam, w, h = parse_cam_spec(parts[1])
    return {"name": parts[0], "cam": cam, "cam_w": w, "cam_h": h}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--arm",
        action="append",
        required=True,
        type=parse_arm,
        metavar="nombre:puerto:id:cam[@WxH]",
        help="Brazo esclavo. Repetir para varios. Ej: --arm left:COM4:my_follower:1@1280x720",
    )
    parser.add_argument(
        "--camera",
        action="append",
        default=[],
        type=parse_camera,
        metavar="nombre:cam[@WxH]",
        help="Camara de vista (solo video, sin brazo). Ej: --camera general1:2@1280x720",
    )
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument(
        "--signal_url", required=True, help="ws(s)://HOST:8090/signal de la PC maestra"
    )
    parser.add_argument("--token", default=None, help="clave compartida (--token de leader_bridge)")
    parser.add_argument(
        "--lan", action="store_true",
        help="Omite STUN (solo candidatos de red local). Usar en LAN pura: evita "
             "candidatos de IP publica que desestabilizan la negociacion ICE.",
    )
    parser.add_argument(
        "--debug", action="store_true",
        help="Arranca con el overlay de depuracion de vision activado (tambien se "
             "puede activar/desactivar desde la consola web).",
    )
    parser.add_argument(
        "--gripper_sensors", action="store_true",
        help="Lee los sensores del motor del gripper (Present_Current, Status, "
             "Present_Load) a ~5 Hz y los publica en la telemetria. Necesario para "
             "grasp_source='motor' (detectar el agarre por el esfuerzo del motor, lo mismo "
             "que enciende el LED rojo). Los valores crudos se ven en el overlay para "
             "calibrar los umbrales. Apagado por defecto: cada lectura carga el bus serial.",
    )
    parser.add_argument(
        "--telemetry_hz", type=int, default=10,
        help="Frecuencia de muestreo de la telemetria (Hz). 10 por defecto: es la que el "
             "bus serial sostiene sin fallos (a 30 Hz fallaban lecturas -> se perdian "
             "agarres/handoffs). Nota: a mayor Hz el jerk amplifica el ruido del encoder, "
             "asi que subirlo NO mejora la medicion de temblor en este hardware.",
    )
    parser.add_argument(
        "--record", action="store_true",
        help="Graba cada SESION de evaluacion (frames procesados + telemetria) en "
             "--record_dir para poder reproducirla offline con "
             "'python -m vision.replay <carpeta>'. El modo debug no se graba.",
    )
    parser.add_argument("--record_dir", default="recordings",
                        help="carpeta raiz de las grabaciones (def: recordings)")
    parser.add_argument("--record_quality", type=int, default=80,
                        help="calidad JPEG de los frames grabados 1-100 (def: 80)")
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
