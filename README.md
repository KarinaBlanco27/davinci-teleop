# Teleoperacion WebRTC — Simulador da Vinci (SO-101 maestro/esclavo)

Teleoperacion de baja latencia entre dos PCs (incluso entre paises) usando **WebRTC**:
el video de la camara y los comandos del brazo viajan **directo P2P** entre el
navegador del operador y la PC esclava. El servidor solo intercambia el handshake inicial.

```
ESTA PC (Maestro)                              PC ESCLAVO (follower + camara)
┌─────────────────────────────┐               ┌────────────────────────────┐
│ Navegador (consola web)     │   WebRTC P2P  │  follower_webrtc.py        │
│  • video del esclavo        │◄═══ video ════│   • camara wrist           │
│  • telemetria + RTT         │═══ comandos ═►│   • SO101Follower (COM)    │
│        ▲ ws localhost        │  DataChannel  └────────────────────────────┘
│ leader_bridge.py            │                          ▲
│  • brazo maestro (COM22)    │──── handshake SDP/ICE ───┘
│  • sirve web + señalizacion │     (solo al inicio)
└─────────────────────────────┘
```

---

## 1. Instalacion (en AMBAS PCs)

```powershell
conda activate lerobot
pip install aiortc aiohttp pyzmq
```

Cada PC necesita su brazo SO-101 ya **calibrado** (archivo de calibracion con el
mismo `--id` que usaras abajo).

---

## 2. Uso en red local (LAN) — para la primera prueba

### PC MAESTRO (este equipo)
```powershell
python examples\davinci_sim\leader_bridge.py --port=COM22 --id=my_awesome_leader_arm
```
Abre en el navegador: **http://localhost:8080**

Averigua la IP de esta PC en la LAN (la necesita el esclavo):
```powershell
ipconfig    # busca "Direccion IPv4" del adaptador WiFi, ej. 192.168.1.20
```

### PC ESCLAVO
```powershell
python examples\davinci_sim\follower_webrtc.py ^
    --port=COM24 --id=my_awesome_follower_arm --camera_index=2 ^
    --signal_url=ws://192.168.1.20:8080/signal
```

### En la consola web
Pulsa **«Conectar»**. Deberias ver el video del esclavo, la telemetria de los 6
motores (maestro vs esclavo) y el RTT en ms. Al mover el brazo maestro, el esclavo
lo replica.

---

## 3. Uso entre paises (internet)

El video/comandos van P2P, pero el **handshake** necesita que la PC esclava alcance
a la maestra en el puerto 8080. Opciones (de mas simple a mas robusta):

- **Tailscale** (recomendado, gratis): instala Tailscale en ambas PCs. Usa la IP
  `100.x.y.z` de la maestra como `--signal_url=ws://100.x.y.z:8080/signal`. Tailscale
  ya cifra y atraviesa NAT; en muchos casos ni siquiera necesitas TURN.
- **ngrok**: `ngrok http 8080` en la maestra, y el esclavo apunta al host publico.
- **Port-forwarding**: abre el 8080 TCP en el router de la maestra.

### TURN (si el video no conecta por NAT estricto)
Si la conexion WebRTC queda en `connecting`/`failed`, hace falta un servidor TURN
para reenviar el trafico. Pasa sus credenciales al esclavo:
```powershell
python examples\davinci_sim\follower_webrtc.py ... ^
    --turn_url=turn:tu-servidor:3478 --turn_user=USUARIO --turn_pass=CLAVE
```
Servicios TURN baratos: Twilio, Cloudflare Calls, o `coturn` autoalojado.

> El navegador (consola) usa solo STUN de Google por defecto. Si necesitas TURN
> tambien del lado del navegador, agrega el servidor a `ICE_SERVERS` en `web/app.js`.

---

## 4. Firewall de Windows

En la PC MAESTRA, permite conexiones entrantes al puerto **8080/TCP** (la primera vez
Windows suele preguntar; acepta «Redes privadas»). Para WebRTC P2P, ICE negocia
puertos UDP altos automaticamente; con STUN/TURN no necesitas abrirlos a mano.

---

## 5. Seguridad

El watchdog del esclavo detiene el envio si no llegan comandos por `--watchdog_timeout_ms`
(500 ms por defecto); el SO-101 retiene la ultima posicion (torque activo). El checkbox
**«Enviar comandos al esclavo»** en la consola permite cortar el envio sin desconectar
el video.

---

## Archivos

| Archivo | Donde corre | Funcion |
|---|---|---|
| `leader_bridge.py` | PC maestro | Lee brazo maestro, sirve la web y la señalizacion |
| `follower_webrtc.py` | PC esclavo | Peer WebRTC: camara → video, comandos → brazo |
| `web/index.html` · `app.js` · `style.css` | navegador | Consola del operador |
| `follower_host.py` · `leader_client.py` | (version previa ZMQ, solo LAN) | Alternativa sin WebRTC |
