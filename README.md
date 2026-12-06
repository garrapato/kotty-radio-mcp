# kotty-radio-mcp

Servidor **MCP (Model Context Protocol)** que permite a un asistente de IA buscar, recomendar y
reproducir radios por internet usando la API pública y comunitaria de
[radio-browser.info](https://www.radio-browser.info) (más de 50 000 emisoras).

Cuando le dices a tu asistente _«pon jazz francés tranquilo»_, _«algo como Soda Stereo»_ o
_«sorpréndeme»_, el agente:

1. **Encuentra** emisoras: al azar, con filtros o deduciendo género, país, idioma, década y estado
   de ánimo a partir de tu frase.
2. **Abre una sesión de reproducción** y recibe una URL `ws://` por la que el cliente obtiene el
   audio en binario y el título de la canción en curso.

El servidor **no reproduce audio**: busca, recomienda y hace de proxy del stream hacia WebSocket,
opcionalmente transcodificando con ffmpeg.

```
Agente ──play_station──▶ kotty-radio-mcp ──GET /json/url/{id}──▶ radio-browser.info
   │                            │
   └─ wsUrl ─▶ Cliente ──WS──▶ hub ──HTTP/ICY/HLS──▶ emisora
                (audio binario + {"type":"metadata","title":…})
```

## Índice

- [Requisitos e instalación](#requisitos-e-instalación)
- [Despliegue con Docker](#despliegue-con-docker)
- [Conectarlo a un asistente](#conectarlo-a-un-asistente)
- [Ejemplo de uso desde un agente](#ejemplo-de-uso-desde-un-agente)
- [Escuchar: reproductores de ejemplo](#escuchar-reproductores-de-ejemplo)
- [Herramientas, recursos y prompt MCP](#herramientas-recursos-y-prompt-mcp)
- [Formatos de audio y HLS](#formatos-de-audio-y-hls)
- [Protocolo WebSocket](#protocolo-websocket)
- [API web para navegadores](#api-web-para-navegadores)
- [Configuración](#configuración)
- [Seguridad](#seguridad)
- [Desarrollo](#desarrollo)
- [Notas sobre la API de radio-browser](#notas-sobre-la-api-de-radio-browser)
- [Decisiones y desviaciones respecto a la especificación](#decisiones-y-desviaciones-respecto-a-la-especificación)

## Requisitos e instalación

- **Node.js ≥ 22.19** (lo exige `undici` 8; Node 20 está fuera de soporte desde abril de 2026).
- **ffmpeg** (opcional) en el `PATH` o en `FFMPEG_PATH`. Sin ffmpeg solo está disponible el
  formato `passthrough` y no se pueden reproducir emisoras HLS. En macOS: `brew install ffmpeg`.

```bash
git clone https://github.com/garrapato/kotty-radio-mcp.git
cd kotty-radio-mcp
npm install
cp .env.example .env   # opcional: ajusta puertos, orígenes, etc.
npm start              # MCP por stdio + servidor de audio en http://127.0.0.1:8787
```

`GET http://127.0.0.1:8787/health` informa del estado, ffmpeg detectado, mirror de radio-browser
activo y sesiones abiertas:

```json
{
  "status": "ok",
  "version": "0.1.0",
  "transport": "stdio",
  "radioBrowserServer": "https://de2.api.radio-browser.info",
  "ffmpeg": {
    "available": true,
    "version": "9.0.1",
    "formats": { "mp3": true, "opus": true, "pcm16": true, "pcm16_24k_mono": true }
  },
  "sessions": 1,
  "channels": 1,
  "clients": 1,
  "upstreamConnections": 1
}
```

## Despliegue con Docker

```bash
echo "MCP_AUTH_TOKEN=$(openssl rand -hex 32)" > .env
echo "PUBLIC_BASE_URL=wss://radio.example.com" >> .env   # tu dominio
docker compose up -d --build
```

La imagen incluye ffmpeg y corre sin privilegios, con sistema de archivos de solo lectura. El
contenedor se publica solo en `127.0.0.1` y `/mcp` responde únicamente al nombre del servicio en la
red de Docker. La guía completa, con el proxy HTTPS (nginx) y la API web, está en
[`docs/deploy.md`](docs/deploy.md).

## Conectarlo a un asistente

### stdio (Claude Desktop, Claude Code y agentes locales)

Es el modo por defecto. El cliente MCP lanza el proceso; el servidor de audio HTTP/WS arranca a la
vez en `HTTP_PORT`.

```json
{
  "mcpServers": {
    "radio-browser": {
      "command": "node",
      "args": ["/ruta/a/kotty-radio-mcp/src/index.js"],
      "env": { "HTTP_PORT": "8787", "PUBLIC_BASE_URL": "ws://localhost:8787" }
    }
  }
}
```

Con Claude Code:

```bash
claude mcp add radio-browser -e HTTP_PORT=8787 -- node /ruta/a/kotty-radio-mcp/src/index.js
```

En modo stdio **nada se escribe en stdout** salvo el protocolo MCP: todos los logs van a `stderr`.

### Streamable HTTP

Para agentes remotos o varios clientes a la vez. El endpoint es `POST/GET/DELETE /mcp` en el mismo
puerto que el audio.

```bash
MCP_TRANSPORT=http MCP_AUTH_TOKEN="$(openssl rand -hex 24)" npm start
```

```bash
claude mcp add --transport http radio-browser http://localhost:8787/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

- `MCP_AUTH_TOKEN` (mín. 16 caracteres) es **obligatorio** si `HTTP_HOST` no es una dirección de
  loopback; con loopback es opcional, pero recomendado.
- Cada cliente obtiene su propia sesión MCP (cabecera `Mcp-Session-Id`). Máximo 100 sesiones; las
  inactivas durante 30 min se cierran.
- Para escuchar desde otra máquina, `PUBLIC_BASE_URL` debe ser la URL `ws(s)://` con la que los
  clientes alcanzan este servidor (las `wsUrl` se construyen con ella, nunca con la cabecera
  `Host`).

### MCP Inspector

```bash
npm run inspect
```

## Ejemplo de uso desde un agente

Conversación de ejemplo. La respuesta de `recommend_stations` es real (API en diciembre de 2026,
abreviada); la de `play_station` es ilustrativa.

> **Usuario:** quiero rock argentino de los 80
>
> **Agente** → `recommend_stations({ prompt: "quiero rock argentino de los 80", limit: 3 })`
>
> ```json
> {
>   "confidence": 1,
>   "stations": [
>     {
>       "name": "FM 10 97.3",
>       "countryCode": "AR",
>       "matchReason": "tag:rock nacional + tag:rock en español + country:AR"
>     },
>     {
>       "name": "Radio Forra",
>       "countryCode": "AR",
>       "matchReason": "tag:rock nacional + country:AR"
>     },
>     { "name": "onda261", "countryCode": "AR", "matchReason": "tag:rock nacional + country:AR" }
>   ]
> }
> ```
>
> **Agente** → `play_station({ id: "…", format: "mp3" })`
>
> ```json
> {
>   "sessionId": "c1f…",
>   "wsUrl": "ws://localhost:8787/stream/c1f…?token=…",
>   "format": "mp3",
>   "mime": "audio/mpeg",
>   "expiresAt": "2026-12-03T21:00:00.000Z",
>   "station": {
>     "id": "…",
>     "name": "FM 10 97.3",
>     "country": "Argentina",
>     "tags": ["rock nacional", "…"]
>   }
> }
> ```
>
> **Agente:** Te pongo **FM 10 97.3** (Argentina, rock nacional). Ábrelo con:
> `node examples/cli-player.js "ws://localhost:8787/stream/c1f…?token=…" | ffplay -nodisp -i -`

Aquí el servidor dedujo todo del texto (`rock nacional`, `AR`, `spanish`, `80s`). Un agente
normalmente añade además `hints` (por ejemplo, de «algo como Soda Stereo» saca género, país y
década), que tienen prioridad sobre lo deducido.

Otros prompts verificados: _«pon jazz francés tranquilo»_ (cinco emisoras de jazz francesas),
_«música para estudiar»_ (lofi/ambient), _«cumbia mexicana»_, _«sorpréndeme»_ (modo aleatorio).

El prompt MCP **`play-music`** guía al agente por este flujo (aleatorio vs. inferido, máximo 3
opciones, reproducir directamente si la confianza es alta).

## Escuchar: reproductores de ejemplo

Los reproductores no buscan emisoras: reproducen la `wsUrl` que devuelve `play_station`. Normalmente
la pide un asistente, pero para probar sin él está `examples/get-ws-url.js`.

### Conseguir una `wsUrl` sin asistente (`examples/get-ws-url.js`)

Con el servidor en marcha por HTTP (`MCP_TRANSPORT=http npm start`), pide una emisora con texto libre,
o sin texto para una al azar. La `wsUrl` sale por `stdout`, y la emisora y los detalles por `stderr`:

```bash
node examples/get-ws-url.js "jazz francés"
node examples/get-ws-url.js "rock argentino de los 80" --format mp3      # mp3 por defecto
node examples/get-ws-url.js --format pcm16_24k_mono                      # al azar, formato de la Kotty
# todo junto:
node examples/cli-player.js "$(node examples/get-ws-url.js 'jazz francés')" | ffplay -nodisp -i -
```

```
♪ Jazzradio.fr Jazz & Classique (France · jazz, classical)
  mp3 · audio/mpeg · expires 2026-12-05T03:56:30.660Z
ws://localhost:8787/stream/…?token=…
```

Opciones: `--mcp <url>` (por defecto `http://127.0.0.1:8787/mcp`) y `--format` (`passthrough`, `mp3`,
`opus`, `pcm16`, `pcm16_24k_mono`). Si el servidor exige `MCP_AUTH_TOKEN`, ponlo en el entorno. La
`wsUrl` solo vale con el servidor que la creó y caduca con la sesión (`SESSION_TTL`).

### CLI (`examples/cli-player.js`)

Escribe el audio en `stdout` y los eventos (título, reconexiones, errores) en `stderr`:

```bash
node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -i -
node examples/cli-player.js "<wsUrl>" | mpv -
# formatos pcm16 y pcm16_24k_mono (audio crudo): indica el formato al reproductor
node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -f s16le -ar 48000 -ch_layout stereo -i -
node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -f s16le -ar 24000 -ch_layout mono -i -
```

```
[connected]
[ready] mp3 (audio/mpeg)
♪ Northcape - Mackerel Sky
```

Respeta la contrapresión del reproductor y, al cerrarlo (Ctrl+C o al cerrar ffplay), envía
`{"type":"stop"}` y sale limpiamente.

### Navegador (`examples/web-player/index.html`)

Un único HTML sin build: `mp3`, `opus` y `passthrough` (si el navegador soporta el códec) con
**MediaSource** en modo `sequence`; `pcm16` y `pcm16_24k_mono` con un **AudioWorklet** y ring buffer
(remuestreando a la frecuencia del navegador si hace falta). Muestra el
título actual, el búfer y un registro de eventos.

```bash
# Sírvelo desde un origen incluido en ALLOWED_ORIGINS (por defecto http://localhost:5173)
python3 -m http.server 5173 -d examples/web-player
# o: npx serve -l 5173 examples/web-player
```

Arranca el servidor con `ALLOWED_ORIGINS=http://localhost:5173` (o ponlo en `.env`), abre
`http://localhost:5173/`, pega la `wsUrl` y pulsa **Reproducir**. También acepta
`http://localhost:5173/?ws=<wsUrl codificada>`, útil si el agente abre la página por ti. Abrir el
HTML con `file://` **no funciona**: el navegador envía `Origin: null`, que se rechaza.

Probado en Chrome (headless) con los cuatro formatos. Usa `ManagedMediaSource` cuando existe
(Safari en iOS), aunque esa ruta no se ha probado.

## Herramientas, recursos y prompt MCP

| Tool                                                              | Para qué                                                       | Entradas principales                                                                                                      |
| ----------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `search_stations`                                                 | Búsqueda con filtros explícitos                                | `name?`, `tags?[]`, `countryCode?`, `language?`, `codec?`, `minBitrate?`, `order?`, `limit?` (10, máx. 50)                |
| `get_random_stations`                                             | Emisoras al azar (solo funcionales), con filtros opcionales    | `count` (5), `tags?[]`, `countryCode?`, `language?`                                                                       |
| `recommend_stations`                                              | **Inferencia desde el prompt** del usuario                     | `prompt`, `hints?` (`genres`, `countryCodes`, `languages`, `moods`, `decade`, `artist`, `album`), `limit` (5), `browser?` |
| `get_station`                                                     | Detalle por UUID                                               | `id`                                                                                                                      |
| `list_tags` / `list_countries` / `list_languages` / `list_codecs` | Facetas para mapear términos                                   | `filter?`, `limit?`                                                                                                       |
| `play_station`                                                    | Abre una sesión y devuelve la `wsUrl`                          | `id`, `format?` (`passthrough` \| `mp3` \| `opus` \| `pcm16` \| `pcm16_24k_mono`)                                         |
| `stop_stream`                                                     | Cierra la sesión (y sus clientes WS)                           | `sessionId`                                                                                                               |
| `now_playing`                                                     | Último título ICY, estado y oyentes                            | `sessionId`                                                                                                               |
| `vote_station`                                                    | Vota una emisora en radio-browser (solo si el usuario lo pide) | `id`                                                                                                                      |

Todas devuelven JSON en `content` y en `structuredContent`. Los errores esperables llegan con
`isError: true` y un código (`NOT_FOUND`, `UNSAFE_UPSTREAM`, `HLS_REQUIRES_FFMPEG`,
`FFMPEG_NOT_AVAILABLE`, `SESSION_LIMIT`, `SESSION_NOT_FOUND`, `UPSTREAM_TIMEOUT`…).

**Recursos:** `radio://tags/top`, `radio://countries` y `radio://languages` (listas cacheadas 24 h).

**Prompt:** `play-music` (argumento opcional `request`).

### Cómo se infiere una recomendación

radio-browser no busca por artista ni por álbum, solo por metadatos de la emisora. Por eso:

1. **El agente** traduce lo que entiende (artistas, álbumes, épocas) a `hints` estructurados; la
   descripción de la tool se lo pide explícitamente.
2. **El servidor** completa lo que falte con diccionarios ES/EN deterministas: ~80 géneros,
   estados de ánimo («para estudiar», «para correr»…), 57 países y sus gentilicios, idiomas,
   décadas («ochentera», «80s») y una semilla de 44 artistas. «música francesa» se busca a la vez
   como país **e** idioma.
3. Los tags inferidos se validan contra la lista real de tags (≥ 3 emisoras).
4. Se lanzan en paralelo consultas de especificidad decreciente, se fusionan sin duplicados, se
   puntúan (tags, país, idioma, bitrate, HTTPS, popularidad, penalización si la última
   comprobación falló) y se devuelven con `matchReason` y `confidence` (0–1). Si no hay
   resultados se relajan criterios y, en último caso, se usa `topclick` por idioma o país.

## Formatos de audio y HLS

| `format`                | Proceso                                                     | MIME                                         |
| ----------------------- | ----------------------------------------------------------- | -------------------------------------------- |
| `passthrough` (defecto) | Bytes tal cual del upstream, sin metadatos ICY intercalados | el del upstream (`audio/mpeg`, `audio/aac`…) |
| `mp3`                   | ffmpeg `libmp3lame` 128 kbps                                | `audio/mpeg`                                 |
| `opus`                  | ffmpeg `libopus` 96 kbps en WebM (clusters de 1 s)          | `audio/webm;codecs=opus`                     |
| `pcm16`                 | ffmpeg s16le 48 kHz estéreo                                 | `audio/L16;rate=48000;channels=2`            |
| `pcm16_24k_mono`        | ffmpeg s16le 24 kHz mono (dispositivos como la Kotty)       | `audio/L16;rate=24000;channels=1`            |

- ffmpeg se detecta al arrancar; si falta, pedir un formato transcodificado devuelve
  `FFMPEG_NOT_AVAILABLE` con instrucciones.
- **ffmpeg nunca accede a la red**: recibe por `stdin` los bytes que el servidor ya descargó a
  través del filtro anti-SSRF.
- **HLS** (`hls=1` o `.m3u8`): el servidor descarga las listas y segmentos él mismo (cada petición
  pasa por el filtro anti-SSRF), elige la pista de audio de una lista maestra y entrega los
  segmentos a ffmpeg. Requiere un formato transcodificado; con `passthrough` responde
  `HLS_REQUIRES_FFMPEG`. Las emisoras HLS tardan más en empezar (hay que descargar segmentos
  completos, típicamente 2–10 s) y los streams cifrados no están soportados.
- Muchas emisoras envían un _burst_ de 10–20 s de audio al conectar; los reproductores de ejemplo
  saltan cerca del directo.

## Protocolo WebSocket

`ws://<PUBLIC_BASE_URL>/stream/<sessionId>?token=<token>` (la `wsUrl` de `play_station`).

**Frames binarios:** audio en el formato acordado.

**Frames de texto (JSON, siempre con `type`)**

| Dirección          | Mensaje                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------- |
| servidor → cliente | `{"type":"ready","format","mime","sampleRate?","channels?"}` al conectar con la emisora |
|                    | `{"type":"metadata","title":"Artista - Canción","at":<ms>}` cuando cambia el título ICY |
|                    | `{"type":"reconnecting","attempt":n}` si se cae la emisora (backoff 1, 2, 4, 8, 16 s)   |
|                    | `{"type":"error","code","message"}` y `{"type":"ended","reason"}`                       |
|                    | `{"type":"pong"}` en respuesta a `ping`                                                 |
| cliente → servidor | `{"type":"stop"}`, `{"type":"ping"}` (además del ping/pong nativo cada 30 s)            |

**Rechazos del upgrade HTTP:** `403` origen no permitido · `404` sesión desconocida o caducada ·
`401` token incorrecto · `429` demasiados clientes en la sesión.

**Códigos de cierre:** `1000` parada normal (`stop`, `stop_stream`) · `1001` apagado del servidor ·
`4002` la emisora falló y se agotaron los reintentos · `4008` cliente demasiado lento.

**Compartición y contrapresión:** todos los clientes de una misma emisora y formato comparten una
única conexión upstream (y un único ffmpeg). Si un cliente acumula más de `WS_MAX_BUFFER` bytes sin
enviar, se le descarta audio (es radio en directo) y, si sigue así más de 10 s, se cierra con
`4008`. Quien se une tarde o pierde datos se reengancha en un punto decodificable: en `opus` recibe
de nuevo la cabecera WebM y empieza en el siguiente cluster; en `pcm16` y `pcm16_24k_mono` siempre recibe muestras
estéreo completas. La conexión con la emisora se cierra 15 s después de que se vaya el último
cliente.

## API web para navegadores

Para reproductores web que no hablan MCP (por ejemplo Kotty Player, en otro dominio), el servidor puede publicar una API HTTP
pequeña y el audio en MP3 por HTTP simple. Está **desactivada por defecto**; se activa con
`WEB_API=true`.

| Método   | Ruta                                       | Respuesta                                                                                                                                |
| -------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/tags` · `countries` · `languages` | `{tags \| countries \| languages: [{name, code?, stations}]}`; parámetros `filter` y `limit` (≤ 500)                                     |
| `GET`    | `/api/v1/stations`                         | `{stations: [StationDto]}`; parámetros `tag`, `countryCode`, `language`, `name`, `order`, `limit` (≤ 100), `offset`                      |
| `GET`    | `/api/v1/artists`                          | `{artists: [{name, country?, genres, decade?}]}`: los artistas que el servidor sabe traducir a emisoras; parámetro `limit` (≤ 500)       |
| `GET`    | `/api/v1/recommend`                        | `{artist, stations: [StationDto]}`: emisoras parecidas al artista; parámetros `artist` y `limit` (máx. efectivo 20; 404 si no se conoce) |
| `GET`    | `/api/v1/stats`                            | `{stations, countries, languages, tags}`: totales del directorio de radio-browser (caché de 1 h). Kotty Player los muestra en *About* |
| `POST`   | `/api/v1/play`                             | Cuerpo `{id}` → `{sessionId, token, listenUrl, mime, expiresAt, station}`                                                                |
| `GET`    | `/api/v1/sessions/:id`                     | Con `Authorization: Bearer <token>` → `{state, title, since, station, expiresAt}`                                                        |
| `DELETE` | `/api/v1/sessions/:id`                     | Con `Authorization: Bearer <token>` → cierra la sesión                                                                                   |
| `GET`    | `/listen/:id?token=…`                      | El audio de la sesión en MP3 (respuesta HTTP continua, para `<audio src>`)                                                               |

- `tag` y `language` son exactos (`rock` no incluye `hard rock`). `order`: `clickcount` (por
  defecto), `votes`, `clicktrend`, `random` o `name`.
- Las sesiones de la API se crean siempre en **MP3**, el formato que todos los navegadores
  reproducen con `<audio>`, también iOS en segundo plano y con la pantalla bloqueada. `/listen/` usa
  el mismo hub que el WebSocket, así que varios oyentes de la misma emisora comparten conexión y
  ffmpeg. El título en curso se consulta con `GET /api/v1/sessions/:id`.
- `/listen/` existe siempre (como `/stream/`, exige el token de la sesión); sin `WEB_API` solo se
  puede usar con sesiones creadas por `play_station`.
- Errores: `{error: {code, message}}` con el estado HTTP correspondiente (`400`
  `INVALID_ARGUMENT`, `404` `NOT_FOUND`, `422` emisora no reproducible, `429` `RATE_LIMITED` con
  `Retry-After`, `502`/`504` radio-browser no responde, `503` `SESSION_LIMIT`).

**Protecciones.** CORS solo para los orígenes de `WEB_ALLOWED_ORIGINS` (un `Origin` distinto recibe
403). Por IP: `WEB_RATE_LIMIT` peticiones y `WEB_PLAY_RATE_LIMIT` sesiones nuevas por minuto, y
como mucho `WEB_SESSIONS_PER_CLIENT` sesiones abiertas (al crear otra se cierra la más antigua).
Detrás de nginx, `WEB_TRUST_PROXY=true` toma la IP de `X-Real-IP`. Se siguen aplicando
`MAX_SESSIONS` y el filtro anti-SSRF, y solo se reproducen emisoras buscadas por UUID.

> **Ojo:** el `Origin` lo pone el navegador. Un script puede falsificarlo, así que, en la práctica,
> cualquiera puede usar la API para escuchar radio a través de tu servidor, dentro de los límites
> anteriores. El coste es ancho de banda: unos 128 kbps por oyente y emisora (MP3), más el upstream.

## Configuración

Variables de entorno (o fichero `.env`; ver `.env.example`):

| Variable                  | Defecto                        | Descripción                                                                   |
| ------------------------- | ------------------------------ | ----------------------------------------------------------------------------- |
| `MCP_TRANSPORT`           | `stdio`                        | `stdio` o `http`                                                              |
| `HTTP_HOST`               | `127.0.0.1`                    | Dirección de escucha del servidor HTTP/WS                                     |
| `HTTP_PORT`               | `8787`                         | Puerto (`0` = aleatorio)                                                      |
| `PUBLIC_BASE_URL`         | `ws://localhost:8787`          | Base `ws(s)://` con la que se construyen las `wsUrl`                          |
| `MCP_AUTH_TOKEN`          | —                              | Token Bearer de `/mcp`; obligatorio en modo `http` fuera de loopback          |
| `ALLOWED_ORIGINS`         | `http://localhost:5173`        | Orígenes de navegador permitidos (WS y `/mcp`), separados por comas           |
| `MCP_ALLOWED_HOSTS`       | —                              | Si se define, únicos nombres de `Host` (además de loopback) que acepta `/mcp` |
| `RB_USER_AGENT`           | `kotty-radio-mcp/0.1.0 (+…)` | User-Agent hacia radio-browser y las emisoras                                 |
| `RB_TIMEOUT_MS`           | `5000`                         | Timeout de la API de radio-browser                                            |
| `SESSION_TTL`             | `7200`                         | Vida de una sesión sin oyentes (s); con oyentes conectados no caduca          |
| `MAX_SESSIONS`            | `50`                           | Sesiones de reproducción simultáneas                                          |
| `MAX_CLIENTS_PER_SESSION` | `5`                            | Clientes WS por sesión                                                        |
| `WS_MAX_BUFFER`           | `1048576`                      | Bytes pendientes por cliente antes de descartar audio                         |
| `FFMPEG_PATH`             | `ffmpeg`                       | Ruta del binario de ffmpeg                                                    |
| `DEFAULT_FORMAT`          | `passthrough`                  | Formato si `play_station` no indica uno                                       |
| `WEB_API`                 | `false`                        | Publica la [API web](#api-web-para-navegadores) en `/api/v1`                  |
| `WEB_ALLOWED_ORIGINS`     | —                              | Orígenes (CORS) que pueden usar la API web, separados por comas               |
| `WEB_TRUST_PROXY`         | `false`                        | Toma la IP del cliente de `X-Real-IP` (detrás de nginx)                       |
| `WEB_RATE_LIMIT`          | `120`                          | Peticiones por minuto e IP a la API web                                       |
| `WEB_PLAY_RATE_LIMIT`     | `10`                           | Sesiones nuevas por minuto e IP                                               |
| `WEB_SESSIONS_PER_CLIENT` | `2`                            | Sesiones abiertas por IP; al crear otra se cierra la más antigua              |
| `LOG_LEVEL`               | `info`                         | `fatal`…`trace` o `silent` (siempre a stderr)                                 |

## Seguridad

- **Solo se transmiten URLs obtenidas de radio-browser por UUID.** Ni las tools ni el WebSocket
  aceptan URLs arbitrarias.
- **Anti-SSRF** (`src/security/urlGuard.js`): cada URL (incluidos redirects, playlists `.pls`/`.m3u`
  y segmentos HLS) se resuelve por DNS y se rechaza si apunta a loopback, redes privadas (RFC 1918),
  link-local, CGNAT, `::1`, `fc00::/7`, multicast, rangos de documentación o metadatos cloud
  (`169.254.169.254`). La conexión se hace a la IP ya validada (con SNI del hostname), lo que evita
  ataques de _DNS rebinding_. Error: `UNSAFE_UPSTREAM`.
- **TLS hacia las emisoras siempre verificado.** Si una emisora envía solo su certificado, sin el
  intermedio (habitual en servidores Icecast/AzuraCast), el servidor descarga los intermedios
  desde la URL AIA del certificado (hasta 3 niveles), igual que los navegadores. Esas descargas
  pasan por el filtro anti-SSRF, cada certificado debe ser una CA que firmó al anterior y la
  cadena se verifica contra las raíces normales. Si no se puede completar, el error es
  `UPSTREAM_TLS` y no se reintenta.
- **Tokens de sesión** aleatorios de 192 bits, validados en el upgrade WS en tiempo constante.
  Nunca se escriben en los logs.
- **`/mcp`**: Bearer `MCP_AUTH_TOKEN` (comparación en tiempo constante), cabecera `Host` limitada a
  loopback, `HTTP_HOST` y el host de `PUBLIC_BASE_URL` (contra DNS rebinding desde un navegador) y
  `Origin` limitado a `ALLOWED_ORIGINS`.
- **API web** (opcional): ver [protecciones](#api-web-para-navegadores). Es pública por diseño;
  queda apagada salvo `WEB_API=true`.
- Bind por defecto a `127.0.0.1`. Para exponerlo, ponlo detrás de un proxy TLS y usa `wss://` en
  `PUBLIC_BASE_URL`.

## Desarrollo

```bash
npm run dev         # recarga al guardar
npm run lint        # eslint (flat config)
npm test            # unitarios e integración: sin red real (servidores falsos, MockAgent)
npm run test:live   # criterios de aceptación contra la API y emisoras reales
npm run format
```

Los tests de transcodificación usan el ffmpeg real y se omiten automáticamente si no está
instalado.

```
src/
├── index.js              # arranque: config, MCP (stdio|http), HTTP/WS, apagado ordenado
├── config.js, logger.js, httpServer.js
├── mcp/                  # servidor MCP, tools, resources, prompt, transportes
├── radio-browser/        # descubrimiento de mirrors + failover, cliente REST, caché LRU, DTOs
├── intent/               # prompt libre → criterios; diccionarios ES/EN; ranking
├── stream/               # sesiones, upstream ICY/HLS, transcoder, framing, hub, servidor WS
└── security/urlGuard.js  # anti-SSRF
```

## Notas sobre la API de radio-browser

Diferencias detectadas entre la documentación oficial y el comportamiento real (verificadas en
diciembre de 2026):

- **`GET /json/countries/{filter}` siempre devuelve `[]`**, sea cual sea el filtro (`argen`,
  `Argentina`…). El cliente descarga la lista completa de países (≈240 entradas, en caché 24 h) y
  filtra localmente por nombre (sin distinguir mayúsculas ni acentos) o por código ISO exacto.
- **Los filtros de ruta de `/json/tags/{filter}` y `/json/languages/{filter}` distinguen
  mayúsculas**: `SPAN` no devuelve nada y `span` sí. El cliente siempre los envía en minúsculas.
- `clickcount` es bajo incluso en emisoras muy conocidas (cuenta clicks recientes); `votes` es una
  señal de popularidad más estable.
- Algunas emisoras marcadas como funcionales (`lastcheckok=1`) publican listas HLS caducadas cuyos
  segmentos dan 404; el cliente recibe `error` con `UPSTREAM_HTTP` en lugar de reintentar sin fin.

- El campo `ssl_error=1` indica emisoras con problemas de certificado, aunque sigan marcadas como
  funcionales (`lastcheckok=1`); muchas solo omiten el certificado intermedio, y el servidor lo
  completa por AIA (ver [Seguridad](#seguridad)).

- En diciembre de 2026 hay, en la práctica, **un solo servidor**: `de1` y `de2` resuelven a la
  misma IP y `fi1`/`nl1` ya no existen. Con un único mirror, una petición que falla por timeout se
  reintenta una vez antes de dar error.

Buenas prácticas que el servidor respeta: `User-Agent` descriptivo, `hidebroken=true` en las
búsquedas, un único `GET /json/url/{id}` (que cuenta el _click_) por cada `play_station`, votos solo
a petición explícita y caché agresiva (facetas 24 h, búsquedas 5 min, lista de mirrors 1 h).

## Decisiones y desviaciones respecto a la especificación

- **Tags de estado de ánimo «suaves».** Cuando el prompt incluye un género, los tags derivados
  del estado de ánimo («tranquilo» → `chillout`) suman +1 en vez de +3. Con el peso completo,
  emisoras genéricas de _chillout_ superaban a las del género pedido.
- **El país pesa +8 en vez de +3.** Un país pedido (o deducido de un artista) es una preferencia
  fuerte: con +3, emisoras extranjeras populares que comparten los tags del género superaban a las
  locales (con «algo como Soda Stereo» salían antes emisoras de Bolivia, México y Perú que de
  Argentina). Con +8, entre las que encajan con el género siempre van primero las del país pedido,
  pero una emisora local de otro género no supera a una del género pedido.
- **HLS sin dar URLs a ffmpeg.** En lugar de `ffmpeg -i https://…m3u8`, un lector HLS propio
  descarga listas y segmentos por el mismo camino anti-SSRF que el resto del audio.
- **Cliente HTTP propio para las emisoras.** Muchos servidores Shoutcast responden `ICY 200 OK`,
  que `fetch`/`undici` y `node:http` rechazan; el upstream usa un cliente HTTP/1.0 mínimo sobre
  `net`/`tls`.
- **Framing por formato** en el hub, para que la compartición de un upstream entre varios clientes
  funcione también con WebM/Opus y PCM.
- **Node.js ≥ 22.19 en vez de ≥ 20.** `undici` 8 (dependencia de ejecución), vitest y eslint
  requieren Node 22; Node 20 dejó de tener soporte en abril de 2026. La CI prueba Node 22 y 24.
- **API web y `/listen/` (fuera de la especificación).** Añadidos para reproductores de navegador
  que no hablan MCP; desactivada por defecto. Las sesiones de la API son siempre MP3 por HTTP
  porque el WebSocket con MediaSource no suena en segundo plano en iOS.
- **Límites del transporte HTTP de MCP** (100 sesiones, 30 min de inactividad) fijados en código;
  la especificación no los define.

## Créditos

Este servidor existe gracias a [radio-browser.info](https://www.radio-browser.info), un directorio de
emisoras de radio por internet libre, abierto y mantenido por su comunidad. Para cuidarlo, el servidor
sigue sus reglas de uso: `User-Agent` descriptivo, caché, rotación de mirrors y como máximo un *click*
por emisora reproducida (ver [Notas sobre la API de radio-browser](#notas-sobre-la-api-de-radio-browser)).
Si te resulta útil, considera apoyar al proyecto o añadir y corregir emisoras en su sitio.

## Licencia

[MIT](LICENSE). Los datos de emisoras pertenecen a la comunidad de [radio-browser.info](https://www.radio-browser.info).
