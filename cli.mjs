#!/usr/bin/env node
// Instranscription CLI: reel URL (or local media file) in, JSON report out.
// Everything runs on this machine: yt-dlp download, ffmpeg decoding, Whisper
// transcription (CPU) and the LLM analysis configured in .env.
// Batch modes: --list (e.g. Instagram's saved_posts.json) and --x-bookmarks (X API).
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const envFile = join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { IG_URL, downloadPost, decodeAudio16k, hasVideoStream, extractFrame } = await import('./lib/media.mjs');
const { aiConfig, analyze, analyzePost, explain, setAiLogger } = await import('./lib/ai.mjs');
const { transcribe, WHISPER_MODELS, LANGUAGES } = await import('./lib/transcribe.mjs');

const HELP = `Uso: instranscription <enlace-del-reel | archivo> [opciones]
     instranscription --list <saved_posts.json | lista.txt> [opciones]
     instranscription --x-login
     instranscription --x-bookmarks [opciones]

Descarga un reel de Instagram (o lee un vídeo/audio local), lo transcribe con
Whisper y lo analiza con IA. Escribe un JSON con toda la información.

Opciones:
  -o, --output <ruta>      Un reel: guarda el JSON en el archivo (por defecto, salida estándar)
                           Por lotes: carpeta de resultados (por defecto: reels, o x-guardados)
  -w, --whisper <modelo>   Modelo de voz: tiny | base | small (por defecto: base)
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
const fmt = (t) => `${Math.floor(t / 60)}m${String(Math.floor(t % 60)).padStart(2, '0')}s`;
// Inside Docker the wrapper mounts the caller's directory at /out and passes its real
// path, so messages and the JSON show paths that make sense on the host.
const HOST_CWD = process.env.INSTRANSCRIPTION_HOST_CWD;
const shown = (p) => (HOST_CWD && (p === '/out' || p.startsWith('/out/')) ? HOST_CWD + p.slice(4) : p);
const language = LANGUAGES[opt.lang]?.name || 'el mismo idioma del contenido';
const wantAi = () => !opt['no-ai'];

// ---- shared steps --------------------------------------------------------------

async function transcribeFile(mediaPath, audioLang = opt.lang) {
  log('Decodificando audio…');
  const audio = await decodeAudio16k(mediaPath);
  const duration = Math.round((audio.length / 16000) * 10) / 10;
  // Progress events fire for cached files too; only big totals mean a real download.
  let lastPct = -25;
  log(`Transcribiendo con Whisper ${opt.whisper} (la primera vez descarga el modelo)…`);
  const segments = await transcribe(audio, {
    model: opt.whisper,
    language: audioLang,
    onDownload: (l, t) => {
      const pct = Math.floor((l / t) * 100);
      if (t > 20e6 && pct >= lastPct + 25) { lastPct = pct; log(`Modelo de voz: ${pct}% de ${(t / 1e6).toFixed(0)} MB`); }
    },
  });
  log(`Transcrito: ${duration}s de audio, ${segments.length} segmentos.`);
  return { segments, duration };
}

// `vids`: [{ index, duration, segments }]. One video keeps the old flat shape; several
// add `videos` and tag each segment with its video number (times local to that video).
function transcriptionBlock(vids, audioLang = opt.lang) {
  const all = vids.flatMap((v) => v.segments);
  return {
    engine: 'whisper (transformers.js, Node)',
    model: WHISPER_MODELS[opt.whisper],
    language: audioLang === 'auto' ? 'auto' : LANGUAGES[audioLang].whisper,
    text: all.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim(),
    segments: vids.length === 1 ? vids[0].segments : vids.flatMap((v) => v.segments.map((s) => ({ ...s, video: v.index }))),
    ...(vids.length > 1 ? {
      videos: vids.map((v) => ({ index: v.index, duration: v.duration, text: v.segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim() })),
    } : {}),
  };
}

// Runs an analysis function, then (with --explain) the per-concept expansions.
// `context` is what explain() gets as source material.
async function runAnalysis(fn, context, errors) {
  if (!aiConfig().configured) {
    errors.push({ stage: 'analysis', message: 'IA no configurada (AI_API_KEY en .env).' });
    return null;
  }
  try {
    log(`Analizando con IA (${aiConfig().model})…`);
    const a = await fn();
    const analysis = { ...a, concepts: a.concepts.map((c) => ({ ...c, details: null })) };
    log(`Análisis listo con ${a.model}: ${a.key_moments.length} momentos, ${a.concepts.length} conceptos${a.images ? `, ${a.images.length} imágenes` : ''}.`);
    if (opt.explain) {
      for (const c of analysis.concepts) {
        log(`Ampliando "${c.term}"…`);
        try {
          c.details = (await explain(c.term, { explanation: c.explanation, segments: context, language })).text;
        } catch (err) {
          errors.push({ stage: 'explain', term: c.term, message: err.message });
        }
      }
    }
    return analysis;
  } catch (err) {
    errors.push({ stage: 'analysis', message: err.message });
    log(`El análisis con IA falló: ${err.message}`);
    return null;
  }
}

// Extracts one still per key moment from the video it belongs to.
async function saveFrames(vids, analysis, framesDir, errors) {
  if (!framesDir || !analysis?.key_moments.length || !vids.length) return;
  const dir = resolve(framesDir);
  await mkdir(dir, { recursive: true });
  log(`Guardando ${analysis.key_moments.length} fotogramas en ${shown(dir)}…`);
  const multi = vids.length > 1;
  for (const [i, m] of analysis.key_moments.entries()) {
    const v = vids.find((x) => x.index === (m.video || 1)) || vids[0];
    const file = join(dir, `momento-${String(i + 1).padStart(2, '0')}${multi ? `-v${v.index}` : ''}-${fmt(m.time)}.jpg`);
    try {
      if (!(await hasVideoStream(v.path))) throw new Error('El archivo no tiene vídeo.');
      // Half a second in avoids black transition frames at cut points.
      await extractFrame(v.path, Math.min(m.time + 0.5, Math.max(0, (v.duration || m.time + 1) - 0.1)), file);
      m.frame = shown(file);
    } catch (err) {
      errors.push({ stage: 'frames', time: m.time, ...(multi ? { video: v.index } : {}), message: err.message });
    }
  }
}

// Shared by reels, carousels and X posts: transcribes every video, then analyzes the
// speech (all videos on one timeline, plus any images) or, with no speech, the post text
// and images. Key moments and concepts get their time (and video number) back.
//   videos: [{ index, path, preview?: () => data URL }]   images: data URLs
//   strict: a single video whose audio can't be read fails the whole item (old behaviour).
async function analyzeMedia({ videos, images, audioLang, meta, author, links = [], strict, errors }) {
  const vids = [];
  for (const v of videos) {
    if (videos.length > 1) log(`Vídeo ${v.index} de ${videos.length}:`);
    let r = { segments: [], duration: null };
    try {
      r = await transcribeFile(v.path, audioLang);
    } catch (err) {
      if (strict && videos.length === 1) throw err;
      errors.push({ stage: 'transcription', ...(videos.length > 1 ? { video: v.index } : {}), message: err.message });
    }
    vids.push({ ...v, ...r });
    // No speech (music, silent clip): let the AI at least see the video, through its
    // poster image (X) or a frame from its first seconds.
    if (!r.segments.length) {
      try {
        if (v.preview) {
          images.push(await v.preview());
        } else if (await hasVideoStream(v.path)) {
          const still = `${v.path}.still.jpg`;
          await extractFrame(v.path, Math.min(1, Math.max(0, (r.duration || 2) / 2)), still);
          images.push(`data:image/jpeg;base64,${(await readFile(still)).toString('base64')}`);
        }
      } catch {}
    }
  }
  const spoken = vids.filter((v) => v.segments.length);
  if (vids.length && !spoken.length) errors.push({ stage: 'transcription', message: 'No se ha detectado voz en el audio.' });

  // One timeline for the AI: each video starts after the previous one ends.
  const offsets = new Map();
  const merged = [];
  let offset = 0;
  for (const v of spoken) {
    offsets.set(v.index, offset);
    v.segments.forEach((s, k) => merged.push({
      start: s.start + offset,
      end: s.end + offset,
      text: k === 0 && vids.length > 1 ? `(vídeo ${v.index}) ${s.text}` : s.text,
    }));
    offset += (v.duration || v.segments.at(-1).end) + 1;
  }
  const toLocal = (t) => {
    if (vids.length < 2) return { time: t };
    let best = spoken[0];
    for (const v of spoken) if (offsets.get(v.index) <= t) best = v;
    return { video: best.index, time: Math.round((t - offsets.get(best.index)) * 10) / 10 };
  };

  let analysis = null;
  if (wantAi()) {
    if (merged.length) {
      analysis = await runAnalysis(
        () => analyze(merged, { meta: { uploader: author ?? meta.uploader, description: meta.description, videos: vids.length }, language, images }),
        merged, errors,
      );
      if (analysis) {
        analysis.key_moments = analysis.key_moments.map((m) => ({ ...m, ...toLocal(m.time) }));
        analysis.concepts = analysis.concepts.map((c) => ({ ...c, ...toLocal(c.time) }));
      }
    } else if (meta.description || images.length) {
      const context = [{ start: 0, text: meta.description || '(solo imágenes)' }];
      analysis = await runAnalysis(
        () => analyzePost(meta.description, { author: author ?? meta.uploader, images, links, language }),
        context, errors,
      );
    }
  }
  return { vids, analysis };
}

// ---- one reel, carousel or media file ------------------------------------------

// Throws only when there is nothing to report (bad input, failed download or decoding).
async function processOne(source, { framesDir, keepVideo } = {}) {
  const isUrl = /^https?:\/\//i.test(source);
  const errors = [];
  let work;
  try {
    let meta = {}, items;
    if (isUrl) {
      if (!IG_URL.test(source)) throw Object.assign(new Error('URL no válida. Usa un enlace de reel o post de instagram.com.'), { usage: true });
      work = await mkdtemp(join(tmpdir(), 'instranscription-'));
      log('Descargando la publicación…');
      ({ items, meta } = await downloadPost(source, work));
      const nv = items.filter((i) => i.type === 'video').length, np = items.length - nv;
      if (items.length > 1) log(`Carrusel: ${nv} vídeo(s) y ${np} foto(s).`);
      const firstVideo = items.find((i) => i.type === 'video');
      if (keepVideo && firstVideo) {
        await copyFile(firstVideo.path, resolve(keepVideo));
        log(`Vídeo guardado en ${shown(resolve(keepVideo))}`);
      }
    } else {
      const path = resolve(source);
      if (!existsSync(path)) throw Object.assign(new Error(`No existe el archivo: ${source}`), { usage: true });
      items = [{ type: 'video', path }];
    }

    const dir = framesDir && resolve(framesDir);
    const images = [];
    const media = [];
    const videos = [];
    for (const [i, it] of items.entries()) {
      const entry = { type: it.type, file: null };
      media.push(entry);
      if (it.type === 'video') {
        videos.push({ index: videos.length + 1, path: it.path });
      } else {
        const buf = await readFile(it.path);
        images.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
        if (dir) {
          await mkdir(dir, { recursive: true });
          const kept = join(dir, `imagen-${String(i + 1).padStart(2, '0')}.jpg`);
          await copyFile(it.path, kept);
          entry.file = shown(kept);
        }
      }
    }

    const { vids, analysis } = await analyzeMedia({ videos, images, audioLang: opt.lang, meta, strict: true, errors });
    await saveFrames(vids, analysis, framesDir, errors);
    const total = vids.reduce((a, v) => a + (v.duration || 0), 0);

    // Same structure as the web app's "JSON completo" (+ media for carousels).
    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      source: {
        type: isUrl ? 'instagram' : 'file',
        url: isUrl ? meta.url || source : null,
        id: meta.id || null,
        file_name: isUrl ? null : basename(items[0].path),
        uploader: meta.uploader || null,
        title: meta.title || null,
        description: meta.description || null,
        upload_date: meta.upload_date || null,
        duration: vids.length ? Math.round(total * 10) / 10 : null,
        ...(items.length > 1 ? { media } : {}),
      },
      transcription: vids.length ? transcriptionBlock(vids) : null,
      analysis,
      errors,
    };
  } finally {
    if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- one X post (from the bookmarks API) ---------------------------------------

async function processPost(post, { framesDir } = {}) {
  const { downloadMedia } = await import('./lib/x.mjs');
  const errors = [];
  const work = await mkdtemp(join(tmpdir(), 'instranscription-x-'));
  try {
    const dir = framesDir && resolve(framesDir);
    if (dir && post.media.length) await mkdir(dir, { recursive: true });
    const images = []; // data: URLs for the AI
    const media = [];
    const videos = [];
    const asImage = async (url, file) => `data:image/jpeg;base64,${(await downloadMedia({ type: 'photo', url }, file)).toString('base64')}`;

    for (const [i, m] of post.media.entries()) {
      const entry = { type: m.type, url: m.url, alt: m.alt, file: null };
      media.push(entry);
      try {
        const tooLong = m.type === 'video' && m.duration > maxMinutes * 60;
        if (tooLong) {
          errors.push({ stage: 'transcription', index: i + 1, message: `Vídeo de ${Math.round(m.duration / 60)} min: no se transcribe (límite --max-minutes ${maxMinutes}).` });
          log(`Vídeo de ${Math.round(m.duration / 60)} min: se analiza sin transcribir.`);
        }
        if (m.type === 'video' && m.url && !tooLong) {
          const n = videos.length + 1;
          log(`Descargando el vídeo ${n}…`);
          const path = join(work, `video-${n}.mp4`);
          await downloadMedia(m, path);
          videos.push({ index: n, path, ...(m.preview ? { preview: () => asImage(m.preview, join(work, `preview-${n}.jpg`)) } : {}) });
        } else {
          // Photos, GIFs and too-long videos: the AI looks at the image (a video's poster frame).
          const url = m.type === 'photo' ? m.url : m.preview;
          if (!url) continue;
          const file = join(work, `imagen-${i + 1}.jpg`);
          images.push(await asImage(url, file));
          if (dir) {
            const kept = join(dir, `imagen-${String(i + 1).padStart(2, '0')}.jpg`);
            await copyFile(file, kept);
            entry.file = shown(kept);
          }
        }
      } catch (err) {
        errors.push({ stage: 'media', index: i + 1, message: err.message });
      }
    }
    if (images.length) log(`${images.length} imagen(es) descargada(s).`);

    const audioLang = langGiven ? opt.lang : LANGUAGES[post.lang] ? post.lang : 'auto';
    const author = post.author.username ? `@${post.author.username}${post.author.name ? ` (${post.author.name})` : ''}` : '';
    const { vids, analysis } = await analyzeMedia({
      videos, images, audioLang, author, links: post.links, errors,
      meta: { description: post.text },
    });
    await saveFrames(vids, analysis, dir, errors);
    const spoken = vids.filter((v) => v.segments.length);
    const total = vids.reduce((a, v) => a + (v.duration || 0), 0);

    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      source: {
        type: 'x',
        url: post.url,
        id: post.id,
        file_name: null,
        uploader: post.author.username ? `@${post.author.username}` : null,
        author_name: post.author.name,
        title: null,
        description: post.text,
        upload_date: post.created_at,
        duration: vids.length ? Math.round(total * 10) / 10 : null,
        lang: post.lang,
        links: post.links,
        media,
      },
      transcription: spoken.length ? transcriptionBlock(vids, audioLang) : null,
      analysis: analysis && !analysis.images ? { ...analysis, images: [] } : analysis,
      errors,
    };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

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
    const report = await processOne(input, { framesDir: opt.frames, keepVideo: opt['keep-video'] });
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
