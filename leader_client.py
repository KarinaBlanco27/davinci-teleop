#!/usr/bin/env python
"""
Corre esto en la PC conectada al brazo MAESTRO (leader / SO-101).

Lee la posicion del brazo maestro localmente (USB) y la envia por la red
a la PC esclava. Recibe de vuelta el estado del brazo esclavo + imagen de
camara y la muestra en una ventana (feedback visual del teleoperador).

Uso:
    python leader_client.py --port=COM22 --id=my_awesome_leader_arm \
        --follower_ip=192.168.1.50 --cmd_port=5555 --obs_port=5556

Para detener: Ctrl+C o cierra la ventana de video con 'q'
"""

import argparse
import base64
import json
import logging
import time

import cv2
import numpy as np
import zmq

from lerobot.teleoperators.so101_leader import SO101Leader, SO101LeaderConfig

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True, help="Puerto serial del brazo maestro, ej. COM22")
    parser.add_argument("--id", default="leader_arm")
    parser.add_argument("--follower_ip", required=True, help="IP de la PC del brazo esclavo")
    parser.add_argument("--cmd_port", type=int, default=5555)
    parser.add_argument("--obs_port", type=int, default=5556)
    parser.add_argument("--fps", type=int, default=60, help="Frecuencia de lectura/envio del maestro")
    parser.add_argument("--connect_timeout_s", type=int, default=5)
    parser.add_argument("--show_video", action="store_true", default=True)
    args = parser.parse_args()

    leader_config = SO101LeaderConfig(port=args.port, id=args.id)
    leader = SO101Leader(leader_config)

    logging.info("Conectando brazo maestro...")
    leader.connect()

    context = zmq.Context()
    cmd_socket = context.socket(zmq.PUSH)
    cmd_socket.setsockopt(zmq.CONFLATE, 1)
    cmd_socket.connect(f"tcp://{args.follower_ip}:{args.cmd_port}")

    obs_socket = context.socket(zmq.PULL)
    obs_socket.setsockopt(zmq.CONFLATE, 1)
    obs_socket.connect(f"tcp://{args.follower_ip}:{args.obs_port}")

    poller = zmq.Poller()
    poller.register(obs_socket, zmq.POLLIN)
    logging.info(f"Conectando al host esclavo en {args.follower_ip} ...")
    socks = dict(poller.poll(args.connect_timeout_s * 1000))
    if obs_socket not in socks:
        raise RuntimeError(
            "No se recibio respuesta del host esclavo. Verifica IP, firewall y que "
            "follower_host.py este corriendo."
        )
    logging.info("Conexion establecida.")

    try:
        while True:
            loop_start = time.time()

            # 1. Leer posicion del brazo maestro y enviarla
            action = leader.get_action()
            cmd_socket.send_string(json.dumps(action), flags=zmq.NOBLOCK)

            # 2. Recibir el ultimo estado/observacion del esclavo (no bloqueante)
            socks = dict(poller.poll(15))
            if obs_socket in socks:
                last_msg = None
                while True:
                    try:
                        last_msg = obs_socket.recv_string(zmq.NOBLOCK)
                    except zmq.Again:
                        break
                if last_msg is not None:
                    observation = json.loads(last_msg)
                    if args.show_video and "wrist" in observation and observation["wrist"]:
                        jpg_data = base64.b64decode(observation["wrist"])
                        frame = cv2.imdecode(np.frombuffer(jpg_data, dtype=np.uint8), cv2.IMREAD_COLOR)
                        if frame is not None:
                            cv2.imshow("Camara del brazo esclavo (wrist)", frame)
                            if cv2.waitKey(1) & 0xFF == ord("q"):
                                break

            elapsed = time.time() - loop_start
            time.sleep(max(1 / args.fps - elapsed, 0))

    except KeyboardInterrupt:
        logging.info("Interrumpido por el usuario.")
    finally:
        logging.info("Cerrando conexiones...")
        leader.disconnect()
        cv2.destroyAllWindows()
        cmd_socket.close()
        obs_socket.close()
        context.term()


if __name__ == "__main__":
    main()
