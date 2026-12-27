# Instranscription

Transcribe y analiza reels de Instagram y posts de X (Twitter): descarga el vídeo con
yt-dlp, lo transcribe (TinyASR o Whisper) y genera con IA un resumen, momentos clave y conceptos.

Incluye:

- **Web** (`server.mjs`): pega un enlace (reel, carrusel de Instagram o post público de X)
  o sube un vídeo/audio. El servidor lo procesa todo en una cola de trabajos y la página
  muestra los vídeos, el resumen, los momentos clave con sus fotogramas, los conceptos y la
  transcripción.
- **CLI** (`cli.mjs`): lo mismo a JSON desde la terminal, y por lotes (exportación de
  guardados de Instagram con `--list`, guardados de X con `--x-bookmarks`).

Los dos usan el mismo motor (`lib/process.mjs`). Los posts sueltos de X se leen sin
cuenta, como los tweets incrustados en otras webs; solo los textos de más de 280
caracteres se completan con la API de X si hay sesión (`--x-login`).

## Requisitos

- Node.js 24, ffmpeg y yt-dlp (o Docker, que ya los incluye).
- Una clave de una API compatible con OpenAI para el análisis (por defecto Gemini).
  Copia `.env.example` como `.env` y rellena `AI_API_KEY`.

## Transcripción

- **TinyASR**, si `TINYASR_URL` apunta a un servicio con la API de OpenAI
  (`POST /v1/audio/transcriptions`, `verbose_json`). Va aparte porque
  [TinyASR](https://github.com/dkaraush/tinyasr) es GPL-3.0; esta imagen no lo incluye.
- **Whisper** (transformers.js), dentro de la aplicación, si no hay `TINYASR_URL`, si el
  servicio falla o si no tiene el idioma del audio.

El JSON dice cuál se usó en `transcription.engine`.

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
