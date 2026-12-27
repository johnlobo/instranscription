#!/usr/bin/env node
// Instranscription CLI: reel URL (or local media file) in, JSON report out.
// Everything runs on this machine: yt-dlp download, ffmpeg decoding, Whisper
// transcription (CPU) and the LLM analysis configured in .env.
// Batch modes: --list (e.g. Instagram's saved_posts.json) and --x-bookmarks (X API).
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const envFile = join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { setAiLogger } = await import('./lib/ai.mjs');
const { WHISPER_MODELS, LANGUAGES } = await import('./lib/transcribe.mjs');
const { createProcessor } = await import('./lib/process.mjs');

const HELP = `Uso: instranscription <enlace de Instagram o de X | archivo> [opciones]
     instranscription --list <saved_posts.json | lista.txt> [opciones]
     instranscription --x-login
     instranscription --x-bookmarks [opciones]

Descarga un reel o carrusel de Instagram, un post de X (público, sin sesión) o lee un
vídeo/audio local, lo transcribe y lo analiza con IA. Escribe un JSON con toda la información.

Opciones:
  -o, --output <ruta>      Un reel: guarda el JSON en el archivo (por defecto, salida estándar)
                           Por lotes: carpeta de resultados (por defecto: reels, o x-guardados)
  -w, --whisper <modelo>   Modelo de Whisper: tiny | base | small (por defecto: base);
                           con TINYASR_URL solo se usa si TinyASR no está disponible
  -l, --lang <idioma>      Idioma del audio: ${Object.keys(LANGUAGES).join(' | ')} | auto (por defecto: es)
      --frames <carpeta>   Guarda una imagen JPG de cada momento clave en la carpeta
                           (por lotes, una subcarpeta por publicación; en X también sus imágenes)
      --keep-video <ruta>  Guarda también el vídeo descargado (solo con un reel; en carruseles, el primero)
      --explain            Amplía la información de cada concepto (una llamada extra a la IA por concepto)
      --no-ai              Solo transcripción, sin resumen ni análisis
  -q, --quiet              Sin mensajes de progreso
  -h, --help               Muestra esta ayuda

Instagram por lotes:
      --list <archivo>     Procesa todos los enlaces de reels/posts del archivo: el saved_posts.json
                           de la exportación de datos de Instagram o un texto con un enlace por línea.
                           Guarda <carpeta>/<código>.json por reel y un resumen en <carpeta>/_lote.json.
                           Se puede relanzar: omite los reels ya procesados con éxito.
      --pause <segundos>   Espera entre descargas para no saturar a Instagram (por defecto: 5)

Guardados de X (Twitter), con la API oficial:
      --x-login            Autoriza el acceso a tus guardados (una vez; pide pegar una dirección)
      --x-bookmarks        Descarga los guardados nuevos y analiza cada post: texto, imágenes y,
                           si tiene vídeo, su transcripción. <carpeta>/<id>.json por post.
                           Se puede relanzar: solo pide a X los guardados nuevos.
      --all                Con --x-bookmarks, vuelve a pedir todos los guardados a X (no solo los nuevos)
      --max-minutes <n>    Con --x-bookmarks, no transcribe vídeos más largos (por defecto: 15);
                           sin -l, cada vídeo se transcribe en el idioma de su post

Configuración (.env o variables de entorno):
  AI_BASE_URL, AI_API_KEY, AI_MODEL   Proveedor de IA (ver .env.example)
  TINYASR_URL                         Servicio TinyASR para transcribir (sin él, Whisper)
  YTDLP_ARGS                          Argumentos extra para yt-dlp, p. ej. "--cookies /ruta/cookies.txt"
  X_CLIENT_ID, X_CLIENT_SECRET        App de console.x.com (el secreto solo si la app es "Web App")
  X_REDIRECT_URI                      Callback registrada en la app (por defecto: http://127.0.0.1:8765/callback)

Códigos de salida: 0 todo bien · 1 error · 2 uso incorrecto · 3 transcripción lista pero el análisis con IA falló
Por lotes: 0 todos bien · 1 alguno falló o quedó sin análisis · 2 uso incorrecto`;

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      whisper: { type: 'string', short: 'w', default: process.env.WHISPER_MODEL || 'base' },
      lang: { type: 'string', short: 'l' },
      frames: { type: 'string' },
      'keep-video': { type: 'string' },
      explain: { type: 'boolean', default: false },
      'no-ai': { type: 'boolean', default: false },
      list: { type: 'string' },
      pause: { type: 'string', default: '5' },
      'max-minutes': { type: 'string', default: '15' },
      'x-login': { type: 'boolean', default: false },
      'x-bookmarks': { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
} catch (err) {
  console.error(`${err.message}\n\n${HELP}`);
  process.exit(2);
}
const opt = args.values;
// X posts come in many languages: without -l, each video is transcribed in its post's language.
const langGiven = opt.lang !== undefined;
opt.lang ??= 'es';
const input = args.positionals[0];
const usage = (msg) => { console.error(msg); process.exit(2); };
const modes = [input, opt.list, opt['x-login'], opt['x-bookmarks']].filter(Boolean).length;
if (opt.help || !modes) {
  (opt.help ? console.log : console.error)(HELP);
  process.exit(opt.help ? 0 : 2);
}
if (modes > 1) usage('Usa solo uno: un enlace, --list, --x-login o --x-bookmarks.');
if (opt['keep-video'] && !input) usage('--keep-video solo funciona con un reel.');
if (opt.all && !opt['x-bookmarks']) usage('--all solo funciona con --x-bookmarks.');
const pauseSec = Number(opt.pause);
if (!Number.isFinite(pauseSec) || pauseSec < 0) usage(`--pause no válido: ${opt.pause}`);
const maxMinutes = Number(opt['max-minutes']);
if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) usage(`--max-minutes no válido: ${opt['max-minutes']}`);
if (!WHISPER_MODELS[opt.whisper]) usage(`Modelo de voz desconocido: ${opt.whisper} (usa tiny, base o small)`);
if (opt.lang !== 'auto' && !LANGUAGES[opt.lang]) {
  usage(`Idioma desconocido: ${opt.lang} (usa ${Object.keys(LANGUAGES).join(', ')} o auto)`);
}

const t0 = Date.now();
let prefix = '';
const log = (msg) => { if (!opt.quiet) process.stderr.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${prefix}${msg}\n`); };
setAiLogger(log);
// Inside Docker the wrapper mounts the caller's directory at /out and passes its real
// path, so messages and the JSON show paths that make sense on the host.
const HOST_CWD = process.env.INSTRANSCRIPTION_HOST_CWD;
const shown = (p) => (HOST_CWD && (p === '/out' || p.startsWith('/out/')) ? HOST_CWD + p.slice(4) : p);
const { processOne, processPost } = createProcessor({
  whisper: opt.whisper, lang: opt.lang, langGiven, ai: !opt['no-ai'], explain: opt.explain,
  maxMinutes, log, shown,
});

// ---- batches -------------------------------------------------------------------

const toJson = (v) => `${JSON.stringify(v, null, 2)}\n`;
const analysisFailed = (report) => report.errors.some((e) => e.stage === 'analysis');

async function isDone(file) {
  if (!existsSync(file)) return false;
  try { return !analysisFailed(JSON.parse(await readFile(file, 'utf8'))); } catch { return false; }
}

// items: [{ code, url, run: () => report }]. Writes <outDir>/<code>.json per item and
// <outDir>/_lote.json with the status of each; skips items already done.
async function runBatch(items, { outDir, listName, pause = 0, abortAfter = Infinity }) {
  const results = [];
  const counts = { ok: 0, partial: 0, failed: 0, skipped: 0 };
  let started = 0, failsInARow = 0, aborted = null;
  const saveSummary = () => writeFile(join(outDir, '_lote.json'), toJson({
    generated_at: new Date().toISOString(),
    list: listName,
    total: items.length,
    counts,
    ...(aborted ? { aborted } : {}),
    items: results,
  }));

  for (const [i, { code, url, run }] of items.entries()) {
    prefix = `[${i + 1}/${items.length} ${code}] `;
    const file = join(outDir, `${code}.json`);
    if (await isDone(file)) {
      counts.skipped++;
      results.push({ code, url, status: 'skipped', file: shown(file) });
      continue;
    }
    if (started++ && pause) await new Promise((r) => setTimeout(r, pause * 1000));
    try {
      const report = await run();
      await writeFile(file, toJson(report));
      failsInARow = 0;
      const status = analysisFailed(report) ? 'partial' : 'ok';
      counts[status]++;
      results.push({ code, url, status, file: shown(file), ...(status === 'partial' ? { error: report.errors.find((e) => e.stage === 'analysis').message } : {}) });
      log(status === 'ok' ? 'Listo.' : 'Guardado sin análisis (se reintentará al relanzar).');
    } catch (err) {
      counts.failed++;
      results.push({ code, url, status: 'failed', error: err.message });
      log(`Falló: ${err.message}`);
      if (++failsInARow >= abortAfter) {
        aborted = `${abortAfter} seguidos fallaron; probablemente el servidor está bloqueando las descargas. Configura cookies (ver .env.example) y relanza.`;
        prefix = '';
        log(aborted);
        break;
      }
    }
    await saveSummary();
  }
  prefix = '';
  await saveSummary();
  log(`Terminado en ${((Date.now() - t0) / 1000).toFixed(1)}s: ${counts.ok} bien, ${counts.partial} sin análisis, ${counts.failed} fallidos, ${counts.skipped} ya hechos. Resumen en ${shown(join(outDir, '_lote.json'))}`);
  return counts.partial || counts.failed || aborted ? 1 : 0;
}

// Every Instagram reel/post link in any text: the saved_posts.json export (whatever its
// exact layout), a list with one URL per line, a copied page... Deduplicated by shortcode.
function extractReelUrls(text) {
  const re = /https?:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]+\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/g;
  const byCode = new Map();
  for (const [, kind, code] of text.replace(/\\\//g, '/').matchAll(re)) {
    if (!byCode.has(code)) byCode.set(code, `https://www.instagram.com/${kind === 'reels' ? 'reel' : kind}/${code}/`);
  }
  return [...byCode].map(([code, url]) => ({ code, url }));
}

async function runList(listFile) {
  const path = resolve(listFile);
  if (!existsSync(path)) usage(`No existe el archivo: ${listFile}`);
  const found = extractReelUrls(await readFile(path, 'utf8'));
  if (!found.length) usage(`No hay enlaces de reels o posts de Instagram en ${listFile}.`);
  const outDir = resolve(opt.output || 'reels');
  await mkdir(outDir, { recursive: true });
  log(`${found.length} enlaces en ${basename(path)}. Resultados en ${shown(outDir)}`);
  const items = found.map(({ code, url }) => ({
    code, url, run: () => processOne(url, { framesDir: opt.frames && join(opt.frames, code) }),
  }));
  // Several failures in a row usually mean Instagram is blocking this server.
  return runBatch(items, { outDir, listName: basename(path), pause: pauseSec, abortAfter: 3 });
}

// Bookmarks are cached in <outDir>/_x_posts.json, so a rerun only asks X for new ones
// (each post read is billed) and can retry the ones whose analysis failed.
async function runXBookmarks() {
  const { fetchBookmarks } = await import('./lib/x.mjs');
  const outDir = resolve(opt.output || 'x-guardados');
  const cacheFile = join(outDir, '_x_posts.json');
  const cached = existsSync(cacheFile) ? JSON.parse(await readFile(cacheFile, 'utf8')) : {};
  log(`Pidiendo a X los guardados ${opt.all || !Object.keys(cached).length ? '(todos)' : 'nuevos'}…`);
  const fresh = await fetchBookmarks({ known: new Set(Object.keys(cached)), all: opt.all, log });
  await mkdir(outDir, { recursive: true });
  // Newest first, then the ones from earlier runs.
  const posts = { ...Object.fromEntries(fresh.map((p) => [p.id, p])), ...cached };
  for (const p of fresh) posts[p.id] = p; // refreshed data wins
  await writeFile(cacheFile, toJson(posts));
  log(`${fresh.length} guardados nuevos, ${Object.keys(posts).length} en total. Resultados en ${shown(outDir)}`);
  const items = Object.values(posts).map((p) => ({
    code: p.id, url: p.url, run: () => processPost(p, { framesDir: opt.frames && join(opt.frames, p.id) }),
  }));
  return runBatch(items, { outDir, listName: 'X bookmarks' });
}

// ---- main ----------------------------------------------------------------------

try {
  if (opt['x-login']) {
    const { login } = await import('./lib/x.mjs');
    const { username, tokenFile } = await login({ log: (m) => console.error(m) });
    console.error(`\nConectado como @${username}. Sesión guardada en ${shown(tokenFile)}`);
  } else if (opt['x-bookmarks']) {
    process.exitCode = await runXBookmarks();
  } else if (opt.list) {
    process.exitCode = await runList(opt.list);
  } else {
    const { X_URL, fetchPublicPost } = await import('./lib/x.mjs');
    const report = X_URL.test(input)
      ? await processPost(await fetchPublicPost(input), { framesDir: opt.frames })
      : await processOne(input, { framesDir: opt.frames, keepVideo: opt['keep-video'] });
    if (opt.output) {
      await writeFile(resolve(opt.output), toJson(report));
      log(`JSON guardado en ${shown(resolve(opt.output))}`);
    } else {
      process.stdout.write(toJson(report));
    }
    log(`Terminado en ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
    process.exitCode = analysisFailed(report) ? 3 : 0;
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exitCode = err.usage ? 2 : 1;
}
