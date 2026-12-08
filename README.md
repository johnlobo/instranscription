# Instranscription

Transcribe y analiza reels de Instagram y posts de X (Twitter): descarga el vídeo con
yt-dlp, lo transcribe con Whisper y genera con IA un resumen, momentos clave y conceptos.

Incluye:

- **Web** (`server.mjs`): pega un enlace y obtén transcripción, resumen e imágenes.
- **CLI** (`cli.mjs`): un enlace o un archivo local a JSON, o por lotes (exportación de
  guardados de Instagram con `--list`, guardados de X con `--x-bookmarks`).

## Requisitos

- Node.js 24, ffmpeg y yt-dlp (o Docker, que ya los incluye).
- Una clave de una API compatible con OpenAI para el análisis (por defecto Gemini).
  Copia `.env.example` como `.env` y rellena `AI_API_KEY`.

## Uso local

```bash
npm ci
npm start                      # web en http://127.0.0.1:5173
node cli.mjs --help            # CLI
```

## Docker

```bash
docker build -t instranscription .
docker run --rm --env-file .env -v instranscription-cache:/cache -v "$PWD:/out" \
  instranscription "https://www.instagram.com/reel/…" -o /out/reel.json
```

`bin/instranscription` envuelve ese `docker run` para usarlo como un comando normal.

## Despliegue

Cada release publicada en GitHub construye la imagen `ghcr.io/johnlobo/instranscription`
(`.github/workflows/release.yml`) y la despliega en el servidor por SSH, con una clave cuyo
único permiso es ejecutar `deploy-app instranscription`. Eso actualiza a la vez:

- la web, contenedor `instranscription` (`deploy/compose.yml`), tras Caddy + Authelia
  (`deploy/Caddyfile.snippet`);
- el CLI: la imagen `:latest` que usa `bin/instranscription` y el clon de git que usa
  CloudCLI, puesto en la última release por `deploy/post-deploy`.

Para publicar una versión:

```bash
gh release create v1.2.0 --generate-notes
```
