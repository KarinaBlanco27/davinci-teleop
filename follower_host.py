#!/usr/bin/env python
"""
Corre esto en la PC conectada al brazo ESCLAVO (follower / SO-101).

Abre dos sockets ZMQ:
  - PULL en port_zmq_cmd: recibe la posicion objetivo enviada por la PC maestra
  - PUSH en port_zmq_observations: envia el estado del brazo + imagen de camara

Uso:
    python follower_host.py --port=COM24 --id=my_awesome_follower_arm \
        --cmd_port=5555 --obs_port=5556 --camera_index=2

Para detener: Ctrl+C
"""

import argparse
import base64
import json
import logging
import time

import cv2
import zmq

from lerobot.cameras.opencv.configuration_opencv import OpenCVCameraConfig
from lerobot.robots.so101_follower import SO101Follower, SO101FollowerConfig

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True, help="Puerto serial del brazo esclavo, ej. COM24")
    parser.add_argument("--id", default="follower_arm")
    parser.add_argument("--cmd_port", type=int, default=5555)
    parser.add_argument("--obs_port", type=int, default=5556)
    parser.add_argument("--camera_index", default=2, help="Indice o path de la camara (ej. 2 o /dev/video2)")
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--watchdog_timeout_ms", type=int, default=300)
    parser.add_argument("--max_loop_freq_hz", type=int, default=60)
    args = parser.parse_args()

    cameras = {
        "wrist": OpenCVCameraConfig(
            index_or_path=args.camera_index, fps=args.fps, width=args.width, height=args.height
        )
    }

    robot_config = SO101FollowerConfig(port=args.port, id=args.id, cameras=cameras)
    robot = SO101Follower(robot_config)

    logging.info("Conectando brazo esclavo...")
    robot.connect()

    context = zmq.Context()
    cmd_socket = context.socket(zmq.PULL)
    cmd_socket.setsockopt(zmq.CONFLATE, 1)  # solo nos importa el comando mas reciente
    cmd_socket.bind(f"tcp://*:{args.cmd_port}")

    obs_socket = context.socket(zmq.PUSH)
    obs_socket.setsockopt(zmq.CONFLATE, 1)
    obs_socket.bind(f"tcp://*:{args.obs_port}")

    logging.info(f"Host listo. cmd_port={args.cmd_port} obs_port={args.obs_port}")
    logging.info("Esperando comandos de la PC maestra...")

    last_cmd_time = time.time()
    watchdog_active = False

    try:
        while True:
            loop_start = time.time()

            try:
                msg = cmd_socket.recv_string(zmq.NOBLOCK)
                action = json.loads(msg)
                robot.send_action(action)
                last_cmd_time = time.time()
                watchdog_active = False
            except zmq.Again:
                pass
            except Exception as e:
                logging.error(f"Error procesando comando: {e}")

            now = time.time()
            if (now - last_cmd_time) * 1000 > args.watchdog_timeout_ms and not watchdog_active:
                logging.warning(
                    f"Sin comando por mas de {args.watchdog_timeout_ms} ms. "
                    "Manteniendo ultima posicion (failsafe)."
                )
                watchdog_active = True

            observation = robot.get_observation()

            for cam_key in cameras:
                frame = observation.get(cam_key)
                if frame is not None:
                    ok, buffer = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
                    observation[cam_key] = base64.b64encode(buffer).decode("utf-8") if ok else ""

            try:
                obs_socket.send_string(json.dumps(observation), flags=zmq.NOBLOCK)
            except zmq.Again:
                pass

            elapsed = time.time() - loop_start
            time.sleep(max(1 / args.max_loop_freq_hz - elapsed, 0))

    except KeyboardInterrupt:
        logging.info("Interrumpido por el usuario.")
    finally:
        logging.info("Cerrando conexiones...")
        robot.disconnect()
        obs_socket.close()
        cmd_socket.close()
        context.term()


if __name__ == "__main__":
    main()
