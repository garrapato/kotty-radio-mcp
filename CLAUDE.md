# CLAUDE.md — kotty-radio-mcp

> Este repo es público: nada de datos de un despliegue concreto (servidores, IPs, rutas, puertos
> propios, redes de Docker de un proxy). Eso vive fuera del repo; aquí solo va el despliegue genérico
> (`docker-compose.yml`, `docs/deploy.md`, `deploy/nginx/proxy.example.conf`).

Servidor **MCP (Model Context Protocol)** que expone la API pública de [radio-browser.info](https://www.radio-browser.info) para que un asistente o agente de IA pueda buscar y reproducir estaciones de radio por internet. El audio se entrega al cliente **en streaming vía WebSockets**.

Lee este archivo completo antes de escribir código. Si algo aquí entra en conflicto con lo que pida el usuario en el chat, gana el usuario.

---

## 1. Objetivo

Cuando el usuario de un asistente diga algo como *"pon música"*, *"quiero jazz francés tranquilo"*, *"algo como Soda Stereo"* o *"sorpréndeme"*, el agente debe poder:

1. **Modo aleatorio**: ofrecer estaciones al azar (con filtros opcionales).
2. **Modo inferido**: deducir la estación más adecuada a partir del prompt: estilo, género, país, idioma, década, estado de ánimo, artista o álbum.
3. **Reproducir**: abrir una sesión de streaming y devolver una URL `ws://` / `wss://` por la que el cliente recibe el audio en binario más eventos de metadatos (título de la canción en curso).

El servidor MCP **no reproduce audio**: busca, recomienda y hace de proxy del stream hacia WebSocket.

---

## 2. Stack y convenciones

- **Runtime**: Node.js ≥ 20 (usa `fetch` nativo / `undici`).
- **Lenguaje**: JavaScript moderno con **ESM** (`"type": "module"`). Tipos con **JSDoc** + `// @ts-check`; no migrar a TypeScript salvo que se pida.
- **MCP SDK**: `@modelcontextprotocol/sdk` (oficial).
- **Validación**: `zod` para los esquemas de entrada de las herramientas.
- **WebSocket**: `ws`.
- **HTTP**: servidor `node:http` (o `fastify` si hace falta más routing; preferir lo mínimo).
- **Transcodificación** (opcional): `ffmpeg` del sistema mediante `child_process.spawn`. No usar `fluent-ffmpeg` (abandonado).
- **Logs**: `pino`. **Nunca escribir en `stdout`** cuando el transporte sea stdio (rompe el protocolo MCP): todos los logs van a `stderr`.
- **Tests**: `vitest`. Mocks HTTP con `MockAgent` de `undici`.
- **Lint/format**: `eslint` (flat config) + `prettier`.
- Código, nombres y comentarios en inglés; documentación de usuario (README) en español.
- Funciones pequeñas y puras donde se pueda; los efectos de red quedan aislados en `src/radio-browser/client.js` y `src/stream/`.

---

## 3. Estructura del proyecto

```
kotty-radio-mcp/
├── package.json
├── .env.example
├── README.md
├── src/
│   ├── index.js                  # Entry: lee config, arranca MCP + servidor HTTP/WS
│   ├── config.js                 # Variables de entorno con defaults (validado con zod)
│   ├── logger.js
│   ├── mcp/
│   │   ├── server.js             # Crea McpServer, registra tools/resources/prompts
│   │   ├── transports.js         # stdio y Streamable HTTP
│   │   ├── tools/
│   │   │   ├── searchStations.js
│   │   │   ├── randomStations.js
│   │   │   ├── recommendStations.js
│   │   │   ├── getStation.js
│   │   │   ├── listFacets.js     # tags, countries, languages, codecs
│   │   │   ├── playStation.js
│   │   │   ├── stopStream.js
│   │   │   ├── nowPlaying.js
│   │   │   └── voteStation.js
│   │   ├── resources.js          # radio://tags, radio://countries, radio://languages
│   │   └── prompts.js            # Prompt "play-music" para guiar al agente
│   ├── radio-browser/
│   │   ├── discovery.js          # Descubrimiento de mirrors + failover
│   │   ├── client.js             # Wrapper de la API REST
│   │   ├── cache.js              # LRU con TTL
│   │   └── normalize.js          # Station -> DTO compacto para el LLM
│   ├── intent/
│   │   ├── parsePrompt.js        # Prompt libre -> criterios estructurados
│   │   ├── dictionaries/
│   │   │   ├── genres.js         # Sinónimos ES/EN -> tags de radio-browser
│   │   │   ├── moods.js          # "relajante", "para correr"… -> tags
│   │   │   ├── countries.js      # Nombres/gentilicios ES/EN -> ISO 3166-1 alpha-2
│   │   │   ├── languages.js      # "en español", "francés"… -> language de la API
│   │   │   └── artists.js        # Semilla artista -> géneros/país (ampliable)
│   │   └── rank.js               # Puntuación y desempate de candidatos
│   ├── stream/
│   │   ├── sessionManager.js     # Sesiones de reproducción, tokens, expiración
│   │   ├── upstream.js           # Conexión HTTP a la radio (ICY, redirects, reintentos)
│   │   ├── icyParser.js          # Transform stream que separa audio y metadatos ICY
│   │   ├── transcoder.js         # ffmpeg opcional (mp3 / opus / pcm16)
│   │   ├── hub.js                # Fan-out: 1 upstream -> N clientes WS
│   │   └── wsServer.js           # Upgrade HTTP -> WS, auth, backpressure
│   └── security/
│       └── urlGuard.js           # Anti-SSRF: bloquear IPs privadas/loopback
├── examples/
│   ├── cli-player.js             # Cliente WS -> stdout (pipe a ffplay/mpv)
│   └── web-player/index.html     # Demo en navegador (MediaSource / Web Audio)
└── test/
    ├── unit/
    └── integration/
```

---

## 4. API de radio-browser: lo que hay que saber

Documentación oficial: https://api.radio-browser.info, que es la fuente de verdad. Si un endpoint o parámetro descrito aquí no coincide con la documentación, **ajusta el código a la documentación** y deja una nota en el README.

### 4.1 Servidores y descubrimiento
- No hay un único host: existen varios mirrors (`de1`, `de2`, `fi1`, `nl1`, etc. bajo `*.api.radio-browser.info`).
- Descubrimiento recomendado: resolver DNS `all.api.radio-browser.info` (registros A/AAAA), hacer **reverse DNS** de cada IP para obtener el hostname y usar HTTPS contra ese hostname. Alternativa: el registro SRV `_api._tcp.radio-browser.info`.
- Fallback: `GET https://all.api.radio-browser.info/json/servers`.
- Elegir un servidor al azar, y si falla (timeout, 5xx) rotar al siguiente. Cachear la lista 1 h.
- Lista estática de respaldo en `config.js` por si todo el DNS falla.

### 4.2 Reglas de uso
- **Enviar siempre un `User-Agent` descriptivo**: `kotty-radio-mcp/<version> (+<repo-url>)`. Lo piden expresamente.
- Usar `hidebroken=true` en búsquedas.
- Al reproducir una estación, llamar `GET /json/url/{stationuuid}`: cuenta el *click* (ayuda a la comunidad) y devuelve la URL resuelta. Máximo **un click por estación por IP cada 24 h** (lo controla la API, pero no hay que llamarlo en bucle).
- Votos: `GET /json/vote/{stationuuid}`, solo cuando el usuario lo pida explícitamente.
- Timeouts cortos (5 s) y caché agresiva: facetas (tags/countries/languages) 24 h y búsquedas 5 min.

### 4.3 Endpoints usados
| Uso | Endpoint |
|---|---|
| Búsqueda avanzada | `GET /json/stations/search` |
| Por UUID | `GET /json/stations/byuuid?uuids=a,b,c` |
| Más populares | `GET /json/stations/topclick/{n}` / `topvote/{n}` |
| Click + URL resuelta | `GET /json/url/{stationuuid}` |
| Tags | `GET /json/tags?order=stationcount&reverse=true&hidebroken=true&limit=…` |
| Países | `GET /json/countries` (o `/json/countrycodes`) |
| Idiomas | `GET /json/languages` |
| Códecs | `GET /json/codecs` |
| Votar | `GET /json/vote/{stationuuid}` |

Parámetros principales de `/json/stations/search`: `name`, `nameExact`, `country`, `countrycode`, `state`, `language`, `languageExact`, `tag`, `tagExact`, `tagList` (separados por coma, AND), `codec`, `bitrateMin`, `bitrateMax`, `has_geo_info`, `is_https`, `order` (`name|votes|clickcount|clicktrend|bitrate|random|…`), `reverse`, `offset`, `limit`, `hidebroken`.

**Aleatorio** = `order=random` sobre `/json/stations/search` con los filtros que haya.

### 4.4 Campos relevantes de una estación
`stationuuid`, `name`, `url`, `url_resolved`, `homepage`, `favicon`, `tags` (CSV), `country`, `countrycode`, `state`, `language` (CSV), `codec`, `bitrate`, `hls` (0/1), `lastcheckok` (0/1), `votes`, `clickcount`, `clicktrend`.

### 4.5 DTO compacto para el LLM (`normalize.js`)
No devolver el objeto crudo (gasta muchos tokens). Devolver:
```js
{
  id: "stationuuid",
  name: "…",
  tags: ["jazz", "smooth jazz"],      // máx. 6
  country: "France", countryCode: "FR",
  language: ["french"],
  codec: "MP3", bitrate: 128, hls: false,
  popularity: { votes, clicks },
  homepage, favicon,
  matchReason: "tag:jazz + country:FR" // solo en recomendaciones
}
```

---

## 5. Herramientas MCP

Cada tool: nombre en `snake_case`, `description` clara (es lo que lee el LLM para decidir), esquema `zod`, y salida en `content` como texto JSON **más** `structuredContent` cuando el SDK lo soporte. Limitar resultados por defecto a **10** (máx. 50).

| Tool | Propósito | Entradas clave |
|---|---|---|
| `search_stations` | Búsqueda directa con filtros explícitos | `name?, tags?[], countryCode?, language?, codec?, minBitrate?, order?, limit?` |
| `get_random_stations` | Estaciones al azar, con filtros opcionales | `count=5, tags?[], countryCode?, language?` |
| `recommend_stations` | **Inferencia desde el prompt del usuario** (ver §6) | `prompt` (texto libre) + `hints?` estructurados + `limit=5` |
| `get_station` | Detalle por UUID | `id` |
| `list_tags` / `list_countries` / `list_languages` | Facetas para que el agente mapee términos | `filter?, limit?` |
| `play_station` | Crea sesión de streaming y devuelve URL WS | `id, format="passthrough"\|"mp3"\|"opus"\|"pcm16"` |
| `stop_stream` | Cierra la sesión | `sessionId` |
| `now_playing` | Último metadato ICY (`StreamTitle`) de la sesión | `sessionId` |
| `vote_station` | Votar por una estación | `id` |

### Resources
- `radio://tags/top`, `radio://countries` y `radio://languages`: listas cacheadas que el agente puede leer como contexto.

### Prompt MCP `play-music`
Plantilla que guía al agente:
1. Si el usuario pide "algo aleatorio", "sorpréndeme" o no da pistas, usa `get_random_stations` y ofrece 3 opciones.
2. Si hay pistas, usa `recommend_stations` pasando el prompt original **y** los `hints` que el propio agente pueda deducir (por ejemplo, de un artista saca el género y el país).
3. Presenta como máximo 3 opciones con `name`, país, género y por qué encaja; o, si la confianza es alta, reproduce directamente la primera.
4. Llama a `play_station` y entrega al cliente la `wsUrl`.

---

## 6. Inferencia desde el prompt (`recommend_stations`)

radio-browser **no tiene búsqueda por artista ni por álbum**, solo por metadatos de la estación. La estrategia combina **dos capas**:

### 6.1 Capa del agente (preferente)
El LLM que llama a la tool es quien mejor entiende el prompt. Por eso `recommend_stations` acepta `hints` estructurados que el agente rellena:
```js
hints: {
  genres: ["rock en español", "rock"],
  countryCodes: ["AR"],
  languages: ["spanish"],
  moods: ["energetic"],
  decade: "80s",
  artist: "Soda Stereo",   // informativo; se traduce a géneros/país
  album: null
}
```
La `description` de la tool debe pedir explícitamente al agente que traduzca artistas y álbumes a géneros, país, idioma y década antes de llamar.

### 6.2 Capa del servidor (fallback determinista, `parsePrompt.js`)
Si no llegan `hints`, o llegan incompletos, el servidor extrae criterios del texto con diccionarios ES/EN:
- **Géneros**: sinónimos → tags reales (`"música clásica"` → `classical`; `"lofi"`/`"lo-fi"` → `lofi`; `"electrónica"` → `electronic`, `house`, `techno`).
- **Estados de ánimo**: `"para estudiar"` → `lofi, ambient, chillout`; `"para correr"`/`"gym"` → `dance, edm, workout`.
- **País**: nombres y gentilicios → ISO (`"mexicana"` → `MX`, `"francés"` → `FR`, ambiguo con idioma: ver abajo).
- **Idioma**: `"en español"` → `spanish`; `"en inglés"` → `english`.
- **Década**: `"de los 80"`, `"80s"`, `"ochentera"` → tag `80s`.
- **Artista**: diccionario semilla `artists.js` (artista → géneros + país), pequeño y ampliable; nunca bloquear si no está.
- Ambigüedad gentilicio/idioma (`"música francesa"`): aplicar país **e** idioma en consultas separadas y fusionar.
- Normalizar acentos y minúsculas (`str.normalize('NFD').replace(/\p{Diacritic}/gu, '')`).
- Validar los tags inferidos contra `list_tags` cacheado; descartar los que no existan o tengan menos de 3 estaciones.

### 6.3 Búsqueda y ranking (`rank.js`)
1. Lanzar en paralelo consultas de especificidad decreciente (todas con `hidebroken=true`):
   - Q1: todos los criterios (`tagList` + país + idioma).
   - Q2: tag principal + país.
   - Q3: tag principal + idioma.
   - Q4: solo tag principal, ordenado por `clickcount`.
2. Fusionar sin duplicados (por `stationuuid` y por `url_resolved`).
3. Puntuar:
   - +3 por cada tag coincidente (el primero vale doble).
   - +3 país y +2 idioma.
   - +1 si `bitrate ≥ 128` y +1 si `is_https`.
   - Popularidad: `log10(clickcount + 1) + log10(votes + 1)`, con tope de 3.
   - −5 si `lastcheckok = 0`; descartar códecs no reproducibles si el formato es `passthrough` y el cliente es navegador.
4. Variedad: no más de 2 resultados con el mismo `name` normalizado.
5. Devolver `matchReason` y un `confidence` 0–1 para que el agente decida si reproducir directo u ofrecer opciones.
6. Si no hay resultados, relajar criterios y, como último recurso, `topclick` filtrado por idioma o país.

---

## 7. Streaming de audio por WebSocket

### 7.1 Flujo
```
Agente ──play_station(id)──▶ MCP server
                              ├─ GET /json/url/{id}  (click + url_resolved)
                              ├─ crea sesión {sessionId, token, stationId, format}
                              └─ devuelve { sessionId, wsUrl, format, mime, station }
Cliente ──WS connect wsUrl?token=…──▶ wsServer
                              └─ hub: reutiliza/abre upstream HTTP a la radio
                                      ├─ icyParser: audio ▸ binario / meta ▸ JSON
                                      └─ (opcional) ffmpeg transcode
```

### 7.2 Respuesta de `play_station`
```json
{
  "sessionId": "c1f…",
  "wsUrl": "ws://localhost:8787/stream/c1f…?token=…",
  "format": "mp3",
  "mime": "audio/mpeg",
  "expiresAt": "2026-12-03T19:00:00Z",
  "station": { "id": "…", "name": "…", "country": "…", "tags": ["…"] }
}
```
`wsUrl` se construye con `PUBLIC_BASE_URL` (no con el `Host` del request).

### 7.3 Protocolo de mensajes WS
- **Frames binarios**: chunks de audio crudo en el formato acordado.
- **Frames de texto (JSON)**, siempre con campo `type`:
  - servidor → cliente: `{"type":"ready","format","mime","sampleRate?","channels?"}` al conectar; `{"type":"metadata","title":"Artista - Canción","at":…}` cuando cambia el ICY; `{"type":"reconnecting","attempt":n}`; `{"type":"error","code","message"}`; `{"type":"ended","reason"}`.
  - cliente → servidor: `{"type":"stop"}`, `{"type":"ping"}` (además del ping/pong nativo de WS).

### 7.4 Upstream (`upstream.js`)
- Pedir con header `Icy-MetaData: 1` y el mismo `User-Agent`.
- Seguir redirects (máx. 5) y **validar cada salto con `urlGuard`**.
- Si la respuesta trae `icy-metaint`, pasar por `icyParser` (cada `metaint` bytes de audio viene 1 byte de longitud × 16 bytes de metadatos; extraer `StreamTitle='…';`, decodificar UTF-8 con fallback latin1).
- Probar `url_resolved` y luego `url`. Las playlists `.pls`/`.m3u` se parsean para tomar la primera URL. **HLS** (`hls=1` o `.m3u8`) requiere ffmpeg; sin ffmpeg, error claro `HLS_REQUIRES_FFMPEG`.
- Reintentos con backoff exponencial (1 s, 2 s, 4 s; máx. 5) y aviso `reconnecting` a los clientes.

### 7.5 Formatos
| `format` | Proceso | MIME |
|---|---|---|
| `passthrough` (default) | Bytes tal cual del upstream (sin ICY) | el del upstream (`audio/mpeg`, `audio/aac`, `audio/ogg`…) |
| `mp3` | ffmpeg `-c:a libmp3lame -b:a 128k -f mp3` | `audio/mpeg` |
| `opus` | ffmpeg `-c:a libopus -b:a 96k -f webm` | `audio/webm;codecs=opus` |
| `pcm16` | ffmpeg `-f s16le -ar 48000 -ac 2` | `audio/L16;rate=48000;channels=2` |

Si se pide transcodificar y `ffmpeg` no está en el PATH, responder con un error descriptivo (no fallar en silencio). Detectarlo al arrancar y exponerlo en `/health`.

### 7.6 Hub y recursos
- Una sola conexión upstream por `(stationId, format)` compartida por todos los clientes (fan-out).
- **Backpressure**: si `ws.bufferedAmount > WS_MAX_BUFFER` (default 1 MB), descartar chunks para ese cliente (es radio en vivo; mejor saltar que acumular) y, si persiste más de 10 s, cerrarlo con código `4008`.
- Cerrar el upstream 15 s después de que se vaya el último cliente.
- Sesiones con TTL (`SESSION_TTL`, default 2 h) y renovables al reconectar. Límites: `MAX_SESSIONS` y `MAX_CLIENTS_PER_SESSION`.
- Heartbeat WS cada 30 s; terminar las conexiones sin pong.
- Apagado ordenado con `SIGINT`/`SIGTERM`: cerrar WS (`1001`), matar ffmpeg y abortar fetches.

### 7.7 Seguridad
- **Solo se transmiten URLs de estaciones obtenidas de radio-browser por UUID.** Nunca aceptar una URL arbitraria desde la tool ni desde el WS.
- `urlGuard`: resolver DNS y rechazar loopback, privadas (RFC 1918), link-local, CGNAT, `::1`, `fc00::/7` y metadata cloud (`169.254.169.254`). Solo `http:` y `https:`.
- Token de sesión aleatorio (`crypto.randomBytes(24).toString('base64url')`) validado en el upgrade WS; comparar con `timingSafeEqual`.
- `ALLOWED_ORIGINS` para el upgrade WS desde navegador.
- Si se expone el transporte MCP por HTTP, exigir `MCP_AUTH_TOKEN` (Bearer). Por defecto, bind a `127.0.0.1`.
- No registrar tokens en logs.

---

## 8. Transportes MCP

- **stdio** (default): para Claude Desktop/Claude Code y agentes locales. El servidor HTTP/WS de audio arranca igualmente en `HTTP_PORT`.
- **Streamable HTTP** (`MCP_TRANSPORT=http`): endpoint `POST/GET /mcp` en el mismo servidor HTTP que el WS. Usar el transporte Streamable HTTP del SDK (no el SSE legacy).
- Endpoints HTTP extra: `GET /health` (estado, ffmpeg disponible, servidor radio-browser activo y sesiones abiertas).

Ejemplo de registro en un cliente MCP (stdio):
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

---

## 9. Configuración (`.env.example`)

```
MCP_TRANSPORT=stdio            # stdio | http
HTTP_HOST=127.0.0.1
HTTP_PORT=8787
PUBLIC_BASE_URL=ws://localhost:8787
MCP_AUTH_TOKEN=                # requerido si MCP_TRANSPORT=http y HTTP_HOST no es loopback
ALLOWED_ORIGINS=http://localhost:5173
RB_USER_AGENT=kotty-radio-mcp/0.1.0 (+https://github.com/<user>/kotty-radio-mcp)
RB_TIMEOUT_MS=5000
SESSION_TTL=7200
MAX_SESSIONS=50
MAX_CLIENTS_PER_SESSION=5
WS_MAX_BUFFER=1048576
FFMPEG_PATH=ffmpeg
DEFAULT_FORMAT=passthrough
LOG_LEVEL=info
```

---

## 10. Scripts (`package.json`)

```json
{
  "scripts": {
    "start": "node src/index.js",
    "dev": "node --watch src/index.js",
    "start:http": "MCP_TRANSPORT=http node src/index.js",
    "inspect": "npx @modelcontextprotocol/inspector node src/index.js",
    "test": "vitest run",
    "test:watch": "vitest",
    "lint": "eslint .",
    "format": "prettier --write ."
  },
  "bin": { "kotty-radio-mcp": "src/index.js" }
}
```

---

## 11. Ejemplos de cliente

- `examples/cli-player.js`: se conecta a la `wsUrl`, escribe los frames binarios en `stdout`, imprime los `metadata` en `stderr`.
  Uso: `node examples/cli-player.js "<wsUrl>" | ffplay -nodisp -i -`
- `examples/web-player/index.html`: un único HTML sin build.
  - `mp3` / `opus`: `MediaSource` + `SourceBuffer` en modo `sequence`, con los chunks encolados mientras `updating`.
  - `pcm16`: `AudioWorklet` con ring buffer.
  - Muestra el título actual a partir de los mensajes `metadata`.
  - Si más adelante se quiere una versión React, va en `examples/react-player/` (Vite) y no forma parte del núcleo.

---

## 12. Tests mínimos obligatorios

**Unitarios**
- `parsePrompt`: al menos 25 casos ES/EN; por ejemplo:
  - "pon jazz francés tranquilo" → tags jazz/smooth jazz/chillout, FR, french.
  - "algo como Soda Stereo" → rock en español, AR, spanish, 80s.
  - "sorpréndeme" → modo random.
  - "música para estudiar" → lofi/ambient.
  - "cumbia mexicana" → cumbia, MX.
- `icyParser`: stream sintético con `metaint=16000`, metadatos en el límite de chunks y metadatos vacíos (byte 0).
- `rank`: orden estable, deduplicación y penalización de `lastcheckok=0`.
- `urlGuard`: rechaza `127.0.0.1`, `10.x`, `192.168.x`, `169.254.169.254`, `[::1]`, y redirects hacia IP privada.
- `discovery`: failover cuando el primer mirror da timeout.

**Integración**
- Cliente MCP del SDK contra el servidor in-process: `list_tools`, `recommend_stations` y `play_station`.
- Servidor HTTP falso que emite audio con ICY → `play_station` → cliente WS recibe `ready`, binario y `metadata`.
- Dos clientes WS sobre la misma sesión comparten un solo upstream.
- Desconexión del upstream → mensaje `reconnecting` → reanudación.

Ningún test debe depender de la red real; un test opcional `test/live/*.live.test.js` (excluido por defecto) puede tocar la API real.

---

## 13. Plan de implementación (en este orden)

1. Scaffold: `package.json`, ESLint/Prettier, `config.js`, `logger.js` (a stderr).
2. `radio-browser/`: discovery + client + cache + normalize, con tests.
3. MCP server con stdio y las tools de solo lectura (`search`, `random`, `get`, `list_*`). Probar con MCP Inspector.
4. `intent/` + `recommend_stations` + tests de `parsePrompt` y `rank`.
5. `stream/`: urlGuard → upstream → icyParser → hub → wsServer (passthrough). Tests de integración.
6. `play_station`, `stop_stream` y `now_playing`.
7. Transcoder ffmpeg (mp3/opus/pcm16) + detección en `/health`.
8. Transporte Streamable HTTP + auth.
9. Ejemplos (CLI y web) + README en español con capturas de uso desde un agente.

Al terminar cada paso: `npm run lint && npm test` en verde antes de seguir.

---

## 14. Criterios de aceptación

- Desde MCP Inspector, `recommend_stations({ prompt: "quiero rock argentino de los 80" })` devuelve ≤5 estaciones relevantes con `matchReason` y `confidence`.
- `get_random_stations({ count: 3 })` devuelve 3 estaciones distintas y funcionales (`lastcheckok=1`).
- `play_station` devuelve una `wsUrl`, y `node examples/cli-player.js <wsUrl> | ffplay -` suena en menos de 3 s.
- El título de la canción llega como `metadata` en estaciones con ICY.
- Ninguna salida espuria en stdout en modo stdio.
- Un intento de abrir una estación cuya URL resuelve a IP privada se rechaza con `UNSAFE_UPSTREAM`.

---

## 15. Fuera de alcance (no implementar sin pedirlo)

- Grabación de streams o descarga de audio a disco.
- Reconocimiento de canciones (fingerprinting).
- Búsqueda en servicios de terceros (Spotify, Last.fm, MusicBrainz) para enriquecer artistas. Se puede proponer como mejora futura detrás de una interfaz `ArtistResolver`.
- Cuentas de usuario o persistencia en base de datos.
