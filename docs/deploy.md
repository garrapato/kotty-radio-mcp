# Despliegue con Docker y un proxy HTTPS

Esquema típico: kotty-radio-mcp en un contenedor, un proxy HTTPS (nginx en el ejemplo) delante con
tu dominio (`radio.example.com` en esta guía) y un cliente MCP (tu backend o agente) que habla con
`/mcp` por la red interna.

```text
tu backend ──http://kotty-radio-mcp:8787/mcp (red interna)──┐
dispositivo ──WSS──▶ radio.example.com/stream/… ──▶ nginx ──▶ kotty-radio-mcp:8787
navegador ──HTTPS──▶ radio.example.com/api/… y /listen/… ──▶ nginx ──┘
```

- **`/mcp` no se publica.** Solo lo usa tu cliente MCP por la red interna, con el token
  `MCP_AUTH_TOKEN`. Además, el compose fija `MCP_ALLOWED_HOSTS=kotty-radio-mcp`: aunque el proxy
  reenviara `/mcp` por error, una petición con `Host: radio.example.com` recibe 403.
- **`/stream/…` sí se publica.** Cada conexión necesita el token de su sesión, que solo conoce
  quien llamó a `play_station`.
- **`/api/` y `/listen/` se publican solo si activas la [API web](../README.md#api-web-para-navegadores)**
  (`WEB_API=true`) para reproductores web como [Kotty Player](https://github.com/garrapato/kotty-player):
  busca emisoras y crea sesiones MP3, y `/listen/` sirve su audio. Solo acepta los orígenes de
  `WEB_ALLOWED_ORIGINS`, con límites por IP.

## 1. DNS

Registro `A` (y `AAAA` si hay IPv6) de tu dominio apuntando al servidor.

## 2. Contenedor

```bash
git clone https://github.com/garrapato/kotty-radio-mcp.git && cd kotty-radio-mcp
echo "MCP_AUTH_TOKEN=$(openssl rand -hex 32)" > .env
echo "PUBLIC_BASE_URL=wss://radio.example.com" >> .env
# Opcional: API web para navegadores
echo "WEB_API=true" >> .env
echo "WEB_ALLOWED_ORIGINS=https://player.example.com" >> .env
chmod 600 .env
docker compose up -d --build
docker compose logs -f            # "ffmpeg detected", "MCP server listening on Streamable HTTP"
docker compose ps                 # STATUS debe pasar a "healthy"
```

| Variable (`.env`) | Por defecto | Para qué |
|---|---|---|
| `MCP_AUTH_TOKEN` | *(obligatoria)* | Token Bearer de `/mcp`; el mismo valor va en tu cliente MCP. |
| `PUBLIC_BASE_URL` | *(obligatoria)* | Base `wss://` de las `wsUrl` que devuelve `play_station`. |
| `MCP_ALLOWED_HOSTS` | `kotty-radio-mcp` | Nombres (CSV) con los que se acepta `/mcp`, además de loopback. |
| `WEB_API` | `false` | `true` publica `/api/v1` y `/listen/`. |
| `WEB_ALLOWED_ORIGINS` | *(vacío)* | Orígenes (CSV) de los reproductores web autorizados. |
| `WEB_TRUST_PROXY` | `true` | Toma la IP del cliente de `X-Real-IP` (pon `false` sin proxy). |
| `RADIO_PORT` | `8787` | Puerto en `127.0.0.1` del host. |
| `TZ` | `UTC` | Zona horaria del contenedor (logs). |

El resto de opciones están en la [configuración](../README.md#configuración). El contenedor corre
como usuario sin privilegios, con sistema de archivos de solo lectura y sin capabilities. Incluye
ffmpeg (mp3, opus, pcm16, pcm16_24k_mono y emisoras HLS).

El `.env` y el `docker-compose.override.yml` son de cada servidor: git los ignora. Para actualizar:
`git pull && docker compose up -d --build`.

### Proxy o cliente MCP en otros contenedores

Conéctalos a la misma red de Docker con un `docker-compose.override.yml` junto al
`docker-compose.yml` (compose lo mezcla solo). Así el proxy y tu backend llegan a
`kotty-radio-mcp:8787`:

```yaml
services:
  kotty-radio-mcp:
    networks: [proxy]
networks:
  proxy:
    external: true
    name: mi-red-del-proxy
```

Si los clientes usan otro nombre de host para el servicio (por ejemplo un alias de red), añádelo a
`MCP_ALLOWED_HOSTS`.

## 3. nginx

[`deploy/nginx/proxy.example.conf`](../deploy/nginx/proxy.example.conf) es un ejemplo completo:
cambia `radio.example.com` por tu dominio. Reenvía solo `/stream/` (WebSocket), `/listen/` (audio
HTTP sin buffer) y `/api/`, con `X-Real-IP` para los límites por IP; `/mcp` y `/health` dan 404.

- **nginx en otro contenedor de la misma red:** `set $radio http://kotty-radio-mcp:8787;` con el
  resolver interno de Docker (`resolver 127.0.0.11`), como en el ejemplo.
- **nginx en el mismo host, fuera de Docker:** `set $radio http://127.0.0.1:8787;` y sin `resolver`.

Puntos importantes del ejemplo:

- `/stream/` y `/listen/`: `proxy_buffering off` y `proxy_read_timeout 1h` (audio en directo; el
  servidor envía ping cada 30 s) y `access_log off`, porque la URL lleva el token de la sesión.
- `/api/`: `client_max_body_size 4k`.

`nginx -t && nginx -s reload` (o el equivalente de tu contenedor de nginx).

## 4. Comprobación

```bash
# Salud (dentro del contenedor)
docker compose exec kotty-radio-mcp wget -qO- http://127.0.0.1:8787/health

# /mcp no responde por el dominio público
curl -s -o /dev/null -w "%{http_code}\n" https://radio.example.com/mcp            # 404 (nginx)

# Un stream sin token se rechaza
curl -s -o /dev/null -w "%{http_code}\n" -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGVzdA==" \
  https://radio.example.com/stream/00000000-0000-4000-8000-000000000000         # 404
```

La API web, si la activaste:

```bash
O="Origin: https://player.example.com"
curl -s -H "$O" "https://radio.example.com/api/v1/tags?limit=3"                 # {"tags":[…]}
curl -s -o /dev/null -w "%{http_code}\n" -H "Origin: https://evil.example" \
  https://radio.example.com/api/v1/tags                                         # 403
# Una emisora completa: crear la sesión y escuchar 5 s de MP3
S=$(curl -s -X POST -H "$O" -H 'content-type: application/json' \
  -d '{"id":"960cf833-0601-11e8-ae97-52543be04c81"}' https://radio.example.com/api/v1/play)
curl -s --max-time 5 "$(echo "$S" | sed -E 's/.*"listenUrl":"([^"]+)".*/\1/')" -o /tmp/radio.mp3; ls -l /tmp/radio.mp3
```

Para una prueba de audio completa por WebSocket hace falta una sesión: llama a `play_station` desde
tu cliente MCP (o desde el MCP Inspector por un túnel SSH a `127.0.0.1:8787`) y conecta
`examples/cli-player.js` a la `wsUrl` devuelta.

## Ancho de banda

Por cada dispositivo escuchando en `pcm16_24k_mono`: 24 000 muestras/s × 2 bytes = **48 KB/s
(≈ 384 kbps)** de salida. Varios oyentes de la misma emisora comparten una única conexión con la
emisora y un único ffmpeg, pero cada uno recibe su propio flujo.

Por cada oyente de un reproductor web: unos **16 KB/s (128 kbps)** en MP3.
