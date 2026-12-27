// Instranscription web server. The page sends a link (Instagram reel/carousel, X post) or a
// media file; the server does all the work with the same engine as the CLI (lib/process.mjs)
// and the page polls for progress and shows the report.
//   GET  /api/status                 -> { ai, model, whisper, asr }
//   POST /api/jobs                   -> { id }   JSON { url, lang, whisper, ai }, or the raw
//                                       file as body (?lang=&whisper=&ai=, X-File-Name header)
//   GET  /api/jobs/:id               -> { status, position, log, result, error }
//   GET  /api/jobs/:id/files/:name   -> frames, images and videos of the report (Range support)
//   POST /api/explain                -> deeper explanation of one concept (LLM)
// Jobs run one at a time (Whisper is CPU-heavy) and are deleted after JOB_TTL_HOURS (default 6).
import { createServer } from 'node:http';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, extname, join, normalize } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));

const { IG_URL } = await import('./lib/media.mjs');
const { X_URL, fetchPublicPost } = await import('./lib/x.mjs');
const { aiConfig, explain, setAiLogger } = await import('./lib/ai.mjs');
const { WHISPER_MODELS, LANGUAGES } = await import('./lib/transcribe.mjs');
const { tinyasrUrl } = await import('./lib/tinyasr.mjs');
const { createProcessor } = await import('./lib/process.mjs');

const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1'; // 0.0.0.0 inside the web container
const JOBS_DIR = join(process.env.JOBS_DIR || tmpdir(), 'instranscription-jobs');
const JOB_TTL = (Number(process.env.JOB_TTL_HOURS) || 6) * 3600_000;
const MAX_UPLOAD = (Number(process.env.MAX_UPLOAD_MB) || 500) * 1e6;
const DEFAULT_WHISPER = process.env.WHISPER_MODEL || 'base';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};
const STATIC = new Set(['/index.html', '/src/main.js', '/src/styles.css']);

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 2_000_000) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Cuerpo demasiado grande'), { status: 413 });
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON no válido'), { status: 400 });
  }
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });

// ---- jobs ----------------------------------------------------------------------

const jobs = new Map(); // id -> job
const queue = [];       // ids waiting
let running = null;

function options(src) {
  const lang = String(src.lang || 'auto');
  const whisper = String(src.whisper || DEFAULT_WHISPER);
  if (lang !== 'auto' && !LANGUAGES[lang]) throw bad(`Idioma desconocido: ${lang}`);
  if (!WHISPER_MODELS[whisper]) throw bad(`Modelo de voz desconocido: ${whisper}`);
  return { lang, whisper, ai: src.ai !== false && src.ai !== 'false' && src.ai !== '0' };
}

async function newJob(input, opts) {
  const id = randomBytes(9).toString('base64url');
  const dir = join(JOBS_DIR, id);
  await mkdir(dir, { recursive: true });
  const job = { id, dir, input, opts, status: 'queued', log: [], result: null, error: null, created: Date.now() };
  jobs.set(id, job);
  return job;
}

function enqueue(job) {
  queue.push(job.id);
  if (!running) runNext();
}

async function runNext() {
  const id = queue.shift();
  if (!id) { running = null; return; }
  const job = jobs.get(id);
  running = job;
  job.status = 'running';
  job.started = Date.now();
  const log = (msg) => {
    job.log.push(`[${((Date.now() - job.started) / 1000).toFixed(0)}s] ${msg}`);
    if (job.log.length > 200) job.log.splice(0, job.log.length - 200);
  };
  setAiLogger(log);
  const shown = (p) => `/api/jobs/${job.id}/files/${encodeURIComponent(basename(p))}`;
  try {
    const { input, opts } = job;
    const proc = createProcessor({
      whisper: opts.whisper, lang: opts.lang, langGiven: opts.lang !== 'auto', ai: opts.ai,
      keepMedia: true, log, shown, outputLanguage: 'español',
    });
    if (input.kind === 'x') {
      log('Leyendo el post de X…');
      const post = await fetchPublicPost(input.url);
      log(`Post de @${post.author.username}: ${post.media.length} archivo(s) adjunto(s).`);
      job.result = await proc.processPost(post, { framesDir: job.dir });
    } else {
      job.result = await proc.processOne(input.kind === 'file' ? input.path : input.url, { framesDir: job.dir });
      if (input.kind === 'file') job.result.source.file_name = input.name;
    }
    job.status = 'done';
    log('Terminado.');
  } catch (err) {
    job.status = 'error';
    job.error = err.message || String(err);
    log(`Error: ${job.error}`);
  } finally {
    job.finished = Date.now();
    setAiLogger(() => {});
    running = null;
    runNext();
  }
}

async function createJob(req, res, u) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim();
  if (type === 'application/json') {
    const body = await readJson(req);
    const url = String(body.url || '').trim();
    const opts = options(body);
    let input;
    if (IG_URL.test(url)) input = { kind: 'instagram', url };
    else if (X_URL.test(url)) input = { kind: 'x', url };
    else throw bad('Enlace no válido: usa un reel o post de instagram.com o un post de x.com.');
    const job = await newJob(input, opts);
    enqueue(job);
    return sendJson(res, 202, { id: job.id });
  }

  // Raw file upload.
  const opts = options(Object.fromEntries(u.searchParams));
  const name = basename(decodeURIComponent(String(req.headers['x-file-name'] || 'archivo'))).slice(0, 200);
  const ext = extname(name).toLowerCase();
  if (!TYPES[ext] || !/^(video|audio)\//.test(TYPES[ext])) throw bad('Formato no admitido: sube un vídeo o un audio (mp4, mov, webm, mp3, m4a, wav…).');
  if (Number(req.headers['content-length']) > MAX_UPLOAD) throw Object.assign(new Error(`Archivo demasiado grande (máximo ${MAX_UPLOAD / 1e6} MB).`), { status: 413 });
  const job = await newJob(null, opts);
  const path = join(job.dir, `original${ext}`);
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_UPLOAD) req.destroy(Object.assign(new Error('Archivo demasiado grande'), { status: 413 }));
  });
  try {
    await pipeline(req, createWriteStream(path));
  } catch (err) {
    jobs.delete(job.id);
    await rm(job.dir, { recursive: true, force: true });
    throw err;
  }
  job.input = { kind: 'file', path, name };
  enqueue(job);
  return sendJson(res, 202, { id: job.id });
}

function jobView(job) {
  return {
    id: job.id,
    status: job.status,
    position: job.status === 'queued' ? queue.indexOf(job.id) + 1 : 0,
    log: job.log.slice(-30),
    result: job.result,
    error: job.error,
  };
}

// Serves a job file; videos need Range requests so the player can seek.
async function sendFile(req, res, job, name) {
  const file = join(job.dir, basename(name));
  let info;
  try { info = await stat(file); } catch { return sendJson(res, 404, { error: 'No existe' }); }
  const type = TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : info.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : info.size - 1;
    start = Math.max(0, start); end = Math.min(end, info.size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end(); }
    res.writeHead(206, {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${info.size}`, 'Cache-Control': 'private, max-age=3600',
    });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': info.size, 'Cache-Control': 'private, max-age=3600' });
  createReadStream(file).pipe(res);
}

// Old jobs and their files go away after JOB_TTL; leftovers from a restart too.
async function sweep() {
  for (const job of jobs.values()) {
    if (job.status !== 'running' && Date.now() - (job.finished || job.created) > JOB_TTL) {
      jobs.delete(job.id);
      const i = queue.indexOf(job.id);
      if (i >= 0) queue.splice(i, 1);
      await rm(job.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
await rm(JOBS_DIR, { recursive: true, force: true }).catch(() => {});
setInterval(sweep, 10 * 60_000).unref();

// ---- concept expansion -----------------------------------------------------------

async function handleExplain(req, res) {
  const body = await readJson(req);
  const term = String(body.term || '').slice(0, 200).trim();
  if (!term) return sendJson(res, 400, { error: 'Falta el término' });
  const segments = Array.isArray(body.segments) ? body.segments.slice(0, 2000) : [];
  const language = typeof body.language === 'string' && body.language ? body.language : 'español';
  const { text, model } = await explain(term, { explanation: body.explanation || '', segments, language });
  return sendJson(res, 200, { text, sources: [], model });
}

// ---- routes --------------------------------------------------------------------

const server = createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (u.pathname === '/api/status') {
      const cfg = aiConfig();
      return sendJson(res, 200, { ai: cfg.configured, model: cfg.model, whisper: DEFAULT_WHISPER, asr: tinyasrUrl() ? 'tinyasr' : 'whisper', queue: queue.length + (running ? 1 : 0) });
    }
    if (u.pathname === '/api/jobs') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido' });
      return await createJob(req, res, u);
    }
    const m = u.pathname.match(/^\/api\/jobs\/([A-Za-z0-9_-]+)(?:\/files\/([^/]+))?$/);
    if (m) {
      const job = jobs.get(m[1]);
      if (!job) return sendJson(res, 404, { error: 'Este trabajo ya no existe (se borran a las pocas horas). Vuelve a enviarlo.' });
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Método no permitido' });
      return m[2] ? await sendFile(req, res, job, decodeURIComponent(m[2])) : sendJson(res, 200, jobView(job));
    }
    if (u.pathname === '/api/explain') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido' });
      return await handleExplain(req, res);
    }

    const path = u.pathname === '/' ? '/index.html' : normalize(u.pathname);
    if (!STATIC.has(path)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const body = await readFile(join(ROOT, path));
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch (err) {
    console.error(err.message);
    if (res.headersSent) return res.end();
    sendJson(res, err.status || 500, { error: err.message || 'Error interno' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`El puerto ${PORT} ya está en uso (¿otra instancia abierta?). Ciérrala o usa otro: PORT=5174 npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const cfg = aiConfig();
  console.log(`Instranscription en http://${HOST}:${PORT}`);
  if (cfg.configured) console.log(`IA: ${cfg.model} (${cfg.baseUrl})`);
  else console.log('Aviso: sin AI_API_KEY en .env. Transcripción OK; resumen y conceptos desactivados.');
});
