# Teleoperacion WebRTC — Simulador da Vinci (SO-101 maestro/esclavo)

Teleoperacion de baja latencia entre dos PCs (incluso entre paises) usando **WebRTC**.
Soporta **varios pares de brazos** (ej. 2 maestros + 2 esclavos): cada par se empareja
por un **nombre de brazo** ("left", "right", ...) que debe coincidir en las tres partes
(leader_bridge, follower_webrtc y la lista `ARMS` de `web/app.js`).

```
ESTA PC (Maestro)                                  PC ESCLAVO (followers + camaras)
┌─────────────────────────────┐                   ┌────────────────────────────┐
│ Navegador (consola web)     │   WebRTC P2P      │  follower_webrtc.py        │
│  • video left + right       │◄═══ video ════════│   • brazo left  (COMx, cam)│
│  • telemetria por brazo     │═══ comandos ═════►│   • brazo right (COMy, cam)│
│        ▲ ws localhost        │  (sala por brazo) └────────────────────────────┘
│ leader_bridge.py            │                              ▲
│  • brazo left  (COM22)      │──── handshake SDP/ICE ───────┘
│  • brazo right (COM23)      │     (salas: left, right)
│  • sirve web + señalizacion │
└─────────────────────────────┘
```

---

## 1. Instalacion (en AMBAS PCs)

```powershell
conda activate lerobot
pip install aiortc aiohttp pyzmq
```

Cada brazo SO-101 debe estar **calibrado** con el mismo `--id` que uses abajo.

---

## 2. Uso en red local (LAN) — DOS brazos

### PC MAESTRO (este equipo)
```powershell
python examples\davinci_sim\leader_bridge.py ^
    --arm left:COM22:my_awesome_leader_arm ^
    --arm right:COM23:my_second_leader_arm ^
    --http_port=8090
```
Cada `--arm` es `nombre:puerto:id`. Abre la consola: **http://localhost:8090**

Averigua la IP de esta PC (la necesita el esclavo):
```powershell
ipconfig    # busca "Direccion IPv4" del adaptador WiFi, ej. 192.168.10.104
```

### PC ESCLAVO
```powershell
python examples\davinci_sim\follower_webrtc.py ^
    --arm left:COM4:my_awesome_follower_arm:1 ^
    --arm right:COM5:my_second_follower_arm:2 ^
    --signal_url=ws://192.168.10.104:8090/signal
```
Cada `--arm` es `nombre:puerto:id:indice_camara`. Usa `-1` como indice si un brazo no
tiene camara. **Cada brazo necesita su propia camara** (no se puede abrir la misma dos veces).

### En la consola web
Pulsa **«Conectar»**. Veras el video y la telemetria de ambos brazos (left y right).
Al mover cada brazo maestro, su esclavo correspondiente lo replica.

---

## 3. Añadir o quitar brazos

Para usar 1, 3 o mas brazos, ajusta en los **tres** lugares (los nombres deben coincidir):

1. `leader_bridge.py`: un `--arm nombre:puerto:id` por brazo
2. `follower_webrtc.py`: un `--arm nombre:puerto:id:cam` por brazo
3. `web/app.js`: la primera linea `const ARMS = ["left", "right"];`

---

## 4. Uso entre paises (internet)

El video/comandos van P2P, pero el **handshake** necesita que la PC esclava alcance
a la maestra en el puerto 8090. Opciones (de mas simple a mas robusta):

- **Tailscale** (recomendado, gratis): instala en ambas PCs. Usa la IP `100.x.y.z` de la
  maestra: `--signal_url=ws://100.x.y.z:8090/signal`. Atraviesa NAT y cifra.
- **ngrok**: `ngrok http 8090` en la maestra; el esclavo apunta a `wss://xxxx.ngrok-free.dev/signal`.
- **Port-forwarding**: abre el 8090 TCP en el router de la maestra.

### TURN (si el video no conecta por NAT estricto)
```powershell
python examples\davinci_sim\follower_webrtc.py ... ^
    --turn_url=turn:tu-servidor:3478 --turn_user=USUARIO --turn_pass=CLAVE
```

---

## 5. Consola en Vercel (opcional)

La carpeta `web/` es estatica y se puede alojar en Vercel. Apunta al servidor con el
parametro `?server=`:
```
https://tu-app.vercel.app?server=wss://xxxx.ngrok-free.dev
```

---

## 6. Firewall de Windows

En la PC MAESTRA, permite el puerto **8090/TCP** entrante:
```powershell
New-NetFirewallRule -DisplayName "LeRobot 8090" -Direction Inbound -Protocol TCP -LocalPort 8090 -Action Allow -Profile Any
```

---

## 7. Seguridad

El SO-101 retiene la ultima posicion (torque activo) si dejan de llegar comandos. El
checkbox **«Enviar comandos»** corta el envio a TODOS los brazos sin cerrar el video.

---

## Archivos

| Archivo | Donde corre | Funcion |
|---|---|---|
| `leader_bridge.py` | PC maestro | Lee los brazos maestros, sirve la web y la señalizacion (salas) |
| `follower_webrtc.py` | PC esclavo | Un peer WebRTC por brazo: camara → video, comandos → brazo |
| `web/index.html` · `app.js` · `style.css` | navegador | Consola del operador (multi-brazo) |
| `follower_host.py` · `leader_client.py` | (version previa ZMQ, solo LAN, 1 brazo) | Alternativa sin WebRTC |
