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
El sistema usa **3 cámaras**: una por brazo (`--arm ...:indice`) y la cenital
(`--camera general1:indice`), que es con la que se evalúa:
```powershell
python examples\davinci_sim\follower_webrtc.py ^
    --arm left:COM4:follower_left:3 ^
    --arm right:COM5:follower_right:1 ^
    --camera general1:2 ^
    --signal_url=ws://192.168.10.104:8090/signal
```
- `--arm` es `nombre:puerto:id:indice_camara` (cámara del brazo). Usa `-1` si un brazo no tiene cámara.
- `--camera` es `nombre:indice_camara` (cámara general, sin brazo).
- **Cada cámara necesita su propio índice** (no se puede abrir la misma dos veces).
- Los nombres de las cámaras generales (`general1`, `general2`) deben coincidir con la
  lista `VIEWS` de `web/core.js` (la lateral `general2` se retiro: no se usaba).

### En la consola web
Pulsa **«Conectar»**. Veras las 3 cámaras y la telemetria de ambos brazos.
Al mover cada brazo maestro, su esclavo correspondiente lo replica.

### Modo Oculus (operación en VR)
Pulsa **«🥽 Oculus»**. Dentro del entorno VR el operador puede: seleccionar la actividad
(peg transfer, etc.), acomodar las cámaras (gatillo para agarrar, stick para acercar/alejar)
y pulsar **«Iniciar sesión»**. Un HUD muestra la tarea, el cronómetro y **«Finalizar»**.

---

## 3. Añadir o quitar brazos / cámaras

Para cambiar el número de brazos o cámaras generales, ajusta en los lugares
correspondientes (los nombres deben coincidir en todos):

**Brazos:**
1. `leader_bridge.py`: un `--arm nombre:puerto:id` por brazo
2. `follower_webrtc.py`: un `--arm nombre:puerto:id:cam` por brazo
3. `web/core.js`: la línea `const ARMS = ["left", "right"];`

**Cámaras generales (sin brazo):**
1. `follower_webrtc.py`: un `--camera nombre:cam` por cámara
2. `web/core.js`: la línea `const VIEWS = ["general1"];`

---

## 4. Consola en Vercel + token de acceso

La carpeta `web/` es estatica y se aloja en Vercel (HTTPS). La consola se conecta al
`leader_bridge` de tu PC maestra mediante parametros en la URL:

```
https://tu-app.vercel.app/?server=wss://HOST_MAESTRA:8090&token=MI_CLAVE
```

- `?server=` — direccion del `leader_bridge`. **Debe ser `wss://`** (TLS): un frontend
  HTTPS en Vercel NO puede abrir `ws://` inseguro (mixed-content lo bloquea).
- `?token=` — clave compartida (ver abajo). El esclavo usa la misma con `--token`.

**Como exponer la maestra por `wss://` sin Cloudflare:**
- **Tailscale** (recomendado, gratis): IP `100.x.y.z` estable entre tus dispositivos.
  Aun asi el navegador exige `wss://`, asi que pon un proxy TLS local (ej. `caddy reverse-proxy
  --from https://TU-NOMBRE.ts.net --to localhost:8090`) o usa el certificado de Tailscale.
- **Túnel con TLS** de tu preferencia (ngrok, localtunnel, bore, etc.) apuntando al 8090.
- **Red local**: si abres la consola servida por el propio `leader_bridge`
  (`http://IP-LOCAL:8090`, no desde Vercel), puedes usar `ws://` normal sin TLS.

### Token de acceso (protege tus robots)
```powershell
# Maestra
python examples\davinci_sim\leader_bridge.py --arm ... --token=MI_CLAVE
# Esclava
python examples\davinci_sim\follower_webrtc.py --arm ... --token=MI_CLAVE --signal_url=wss://HOST:8090/signal
```
Sin token, cualquiera que alcance el puerto puede mover los brazos. Con token, la
consola debe incluir `&token=MI_CLAVE` en la URL. Solo se admite **una consola a la vez**
por sistema (la segunda se rechaza).

### TURN (si el video no conecta por NAT estricto)
```powershell
python examples\davinci_sim\follower_webrtc.py ... ^
    --turn_url=turn:tu-servidor:3478 --turn_user=USUARIO --turn_pass=CLAVE
```

---

## 5. Resolucion de video por camara

Cada camara puede fijar su resolucion con `@ANCHOxALTO` (util: alta en las principales,
baja en las secundarias para ahorrar ancho de banda):
```powershell
--arm left:COM4:follower_left:3@1280x720  --camera general1:2@1280x720  --camera general2:0@640x480
```

---

## 6. Firewall de Windows

En la PC MAESTRA, permite el puerto **8090/TCP** entrante:
```powershell
New-NetFirewallRule -DisplayName "LeRobot 8090" -Direction Inbound -Protocol TCP -LocalPort 8090 -Action Allow -Profile Any
```

---

## 7. Seguridad y robustez

- **Paro de emergencia (E-STOP):** boton rojo **PARO** en la barra (2D) y en el visor VR
  (siempre a la vista); atajo **barra espaciadora**. Detiene el envio de comandos al
  instante; el SO-101 retiene la ultima posicion (torque activo, protegido por watchdog).
- **HUD de latencia:** RTT por brazo visible en 2D y en VR; se pone en ambar/rojo y marca
  el borde de los paneles si la latencia sube o un brazo se cae (umbrales en `web/core.js`
  > `App.SAFETY`).
- **Reconexion automatica:** si la señalizacion o un brazo se caen, la consola y el
  follower reintentan con backoff y renegocian solos.
- **Envio de comandos inmune a segundo plano:** un Web Worker marca el ritmo de 50 Hz aun
  si la pestaña del visor pasa a segundo plano.
- El checkbox **«Enviar comandos»** corta el envio a TODOS los brazos sin cerrar el video.

---

## 8. Evaluacion automatica (Peg Transfer) — modulo de vision

El paquete `vision/` corre DENTRO de `follower_webrtc.py` (PC esclava) sin afectar
la teleoperacion: el analisis va en un hilo aparte a ~12 Hz.

**Como funciona (Fase 1 — fusion cinematica + vision):** al pulsar «Iniciar sesion»
(vista Evaluacion o Modo Oculus), el navegador avisa al esclavo por el DataChannel. El
esclavo fusiona DOS fuentes:

- **Telemetria de motores (50 Hz, sin oclusion):** posiciones de las 6 juntas de ambos
  brazos → cinematica directa → trayectoria 3D del efector (para tiempo, economia,
  suavidad y coordinacion). Ademas lee la **carga del motor del gripper**
  (`Present_Load`): sostener un aro deja carga alta, cerrar al aire la deja baja → asi
  distingue un **agarre real** de una pinza que descansa cerrada.
- **Camara cenital (`general1`):** posicion XY de los aros (color HSV + homografia ArUco
  pixel→cm) y **ocupacion de postes** — la verdad-terreno de donde acabo cada aro.

`PegTransferKinematic` cuenta una **colocacion** cuando un poste pasa de VACIO→OCUPADO
(aro asentado). Y valida la **tecnica bimanual**: detecta el **handoff** (un brazo suelta
mientras el otro agarra, cerca de la linea media). Una colocacion precedida por un handoff
es una **transferencia valida**; las colocaciones sin handoff se cuentan aparte (tecnica
incompleta). Al finalizar, el esclavo calcula y envia:

| Metrica | Fuente |
|---|---|
| Tiempo de finalizacion | reloj de sesion |
| Transferencias validas (con handoff) | vision (ocupacion) + gripper (carga/handoff) |
| Handoffs bimanuales / colocaciones sin handoff | gripper (carga + intercambio) |
| Economia de movimiento (%) | telemetria (recta/recorrido por segmento) |
| Longitud de trayectoria (m) | telemetria (cinematica directa) |
| Suavidad /100 | telemetria (LDLJ, anti-temblor) |
| Coordinacion bimanual (%) | telemetria (balance + correlacion de velocidad) |
| Errores (caidas + colocar sin handoff) | vision + fusion |

Score global = **CALIDAD × FINALIZACION − CASTIGO_ERRORES**. La calidad es el promedio
ponderado de tiempo/economia/suavidad/bimanual (pesos en `vision_config.json > weights`,
por defecto 20/25/35/20); la finalizacion (transferencias validas / n_aros) **multiplica**
—completar 0 aros da ~0 aunque el movimiento sea suave—; y cada error (colocar sin handoff)
resta puntos. La **sesion se cierra sola** al completar las 6 transferencias validas.

**Overlay de depuracion visual:** dibuja sobre el video de las camaras cenital/lateral
lo que el detector esta viendo (contorno del tablero, linea media, postes con su radio,
aros detectados en magenta, ids de track, contadores de colocaciones/handoffs, y por
brazo el valor del gripper `pos(C/O)` + carga `ld` con `*` cuando hay agarre real).
Se activa con el checkbox **«Vision overlay (debug)»** de la consola (vista Operate) o
arrancando el follower con `--debug`. Funciona aunque no haya sesion de evaluacion
activa — ideal para ajustar el tablero fisico, los rangos HSV y los umbrales mirando
en vivo. No afecta las metricas (solo cuentan durante una sesion).

**Grabacion y replay de sesiones (para depurar sin repetir la tarea):** con `--record`,
el esclavo guarda en `recordings/<id>/` los frames que procesa el motor de vision + la
telemetria, con timestamps. Despues se puede **reproducir la sesion offline** y ver el
efecto de cualquier cambio sobre los MISMOS datos, en segundos y sin los robots:

```powershell
# grabar (solo las SESIONES de evaluacion; el modo debug no se graba)
python follower_webrtc.py --arm ... --lan --record

# reproducir la sesion tal cual se grabo (compara contra el resultado en vivo)
python -m vision.replay recordings/sess_123

# probar OTRO umbral sobre los mismos datos, sin tocar ningun archivo
python -m vision.replay recordings/sess_123 --set wrist_grasp_area_frac=0.19
python -m vision.replay recordings/sess_123 --set place_radius_cm=3.0 --events

# usar el config actual del sistema, y/o exportar los frames con el overlay dibujado
python -m vision.replay recordings/sess_123 --config vision_config.json --save_overlay out/

# CALIBRAR el umbral de agarre por muñeca sobre datos reales:
#  --stats  = distribucion del area vista por cada muñeca + cuantos agarres daria cada umbral
#  --sweep  = reproduce una vez por valor y compara validas/handoffs/score
python -m vision.replay recordings/sess_123 --stats
python -m vision.replay recordings/sess_123 --sweep wrist_grasp_area_frac=0.15,0.20,0.25,0.30
```

El replay reconstruye los ciclos exactamente como ocurrieron, asi que reproduce el mismo
resultado que la sesion en vivo (lo verifica el manifest: imprime `identico` o `DIFIERE`).
Ojo con el espacio en disco: ~2 MB/s de sesion (ajustable con `--record_quality`).

**Fuente del agarre (`vision_config.json > grasp_source`):** el handoff se detecta a partir
de "esta pinza sujeta el aro". Hay tres fuentes:

| valor | señal | cuando usarla |
|---|---|---|
| `motor` (def) | posicion **Y** corriente del motor del gripper | la mas fiel a "sujeta un aro"; requiere `--gripper_sensors` |
| `gripper` | posicion del gripper (abierto ~99 vs cerrado <15) | respaldo simple; no necesita nada extra |
| `wrist` | camara de muñeca (un aro sujeto llena la vista) | no depende del bus serial, pero se cae si una camara de brazo falla |

**Agarre por ESFUERZO DEL MOTOR (por defecto):** al cerrar sobre un aro, el motor del
gripper no alcanza su posicion objetivo y la corriente se dispara (es el mismo esfuerzo que
enciende el **LED rojo** del servo). Medido en este hardware con `--gripper_sensors`, el
valor `cur=` del overlay:

| | abierta | cerrada al vacio | **cerrada con aro** |
|---|---|---|---|
| izquierdo | 0 | 4 | **280** |
| derecho | 13 | 13 | **214** |

Vacio nunca pasa de 13 y sujetando nunca baja de 214, asi que `grasp_min_current: 120` deja
margen por ambos lados. Recalibra (mirando `cur=` en el overlay) si cambias de aros o pinza.
Si arrancas **sin** `--gripper_sensors` no llega la corriente y degrada solo a posicion (el
overlay lo avisa con `SIN CALIBRAR(solo pos)`), asi que nunca rompe la deteccion.

**Deteccion de agarre/handoff por POSICION (por defecto):** el sistema detecta el
agarre y el handoff por la **posicion** del gripper (abierto ~99 vs cerrado <35, umbral
`gripper_closed_below`), que es limpia y suficiente. En los STS3215 con aros ligeros la
**carga** (`Present_Load`) NO sirve para esto: solo sube al moverse el motor, no al
sostener el aro, y ademas su lectura contiende el bus serial. Por eso la carga esta
**apagada por defecto**. Si tu hardware si da una carga util (aros pesados / pinza que
aprieta), arranca el follower con `--gripper_load` y calibra `grasp_min_load` con el
valor `ld` del overlay (cerrado al vacio vs cerrado con aro). El overlay marca `*` cuando
confirma agarre.

**Calibracion automatica con ArUco (recomendado):** en vez de la homografia manual,
pon 4 marcadores ArUco en las esquinas del tablero y el sistema calcula la escala solo
cada frame (tolera que muevas la camara). Genera la hoja imprimible:
```powershell
python -m vision.make_aruco --marker_cm 3 --copies 2
```
Genera una hoja A4 con juegos de los 4 marcadores a tamaño real (recortalos y pegalos en
las esquinas). Imprimela **al 100%** (sin ajustar a pagina); monta el tablero de modo que los centros
de los marcadores caigan en las esquinas, y listo — con el overlay veras `[ArUco OK]` y
el contorno del tablero ajustado. Config en `vision_config.json > aruco` y `> board`
(ancho/alto y las 12 posiciones de postes, 6 izq + 6 der).

**Ajustar las posiciones de los postes (12 postes):** en vez de teclear coordenadas,
usa el selector por clic (con el follower detenido y los ArUco visibles):
```powershell
python -m vision.pick_pegs --top_index 2
```
Haz clic en cada poste fisico; convierte cada clic a cm con la homografia y guarda todo
en `vision_config.json > board.pegs`. Verifica luego con el overlay de debug que los
circulos verdes caigan sobre los postes.

**Calibracion manual (alternativa, sin ArUco):**
```powershell
cd examples\davinci_sim
python -m vision.calibrate --top_index 2 --side_index 0 --width_cm 30 --height_cm 20 --ref_height_cm 5
```
Pide marcar las 4 esquinas del tablero, las 6 clavijas y la escala vertical; guarda
`vision_config.json`. Sin calibrar, las metricas de telemetria funcionan igual y las
de vision quedan aproximadas. Los aros deben ser de un color vivo (por defecto rojo;
rangos HSV ajustables en `vision_config.json > hsv`).

---

## Archivos

| Archivo | Donde corre | Funcion |
|---|---|---|
| `leader_bridge.py` | PC maestro | Lee los brazos maestros, sirve la web y la señalizacion (salas) |
| `follower_webrtc.py` | PC esclavo | Un peer WebRTC por brazo/camara + motor de evaluacion |
| `vision/engine.py` | PC esclavo | Orquesta la evaluacion (frames + telemetria → metricas) |
| `vision/detector.py` · `events.py` | PC esclavo | Deteccion de aros (color+tracking) y fusion cinematica (ocupacion + agarre por carga + handoff) |
| `vision/kinematics.py` · `metrics.py` | PC esclavo | Cinematica directa SO-101, metricas y score |
| `vision/calibrate.py` | PC esclavo | Calibracion de camaras (homografia + escala Z) |
| `vision/recorder.py` · `replay.py` | PC esclavo | Graba sesiones (frames + telemetria) y las reproduce offline para depurar/ajustar |
| `web/` (core/teleop/session/history/oculus) | navegador | Consola del operador (multi-brazo, evaluacion, VR) |
| `follower_host.py` · `leader_client.py` | (version previa ZMQ, solo LAN, 1 brazo) | Alternativa sin WebRTC |
