// Local web server for Instranscription.
//   GET  /api/status            -> { ai: boolean, model }
//   GET  /api/video?url=<ig>    -> reel video (mp4) downloaded with yt-dlp; metadata in X-Reel-Meta
//   POST /api/analyze           -> summary, key moments and key concepts (LLM)
//   POST /api/explain           -> deeper explanation of one concept (LLM)
// In the web version transcription runs in the browser (Whisper via transformers.js).
// For command-line use without a browser, see cli.mjs.
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IG_URL, downloadReel } from './lib/media.mjs';
import { aiConfig, analyze, explain } from './lib/ai.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));
const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1'; // 0.0.0.0 inside the web container

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const STATIC = new Set(['/index.html', '/src/main.js', '/src/styles.css']);

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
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

const bodyLanguage = (body) => (typeof body.language === 'string' && body.language ? body.language : 'español');
const bodySegments = (body) => (Array.isArray(body.segments) ? body.segments.slice(0, 2000) : []);

async function handleVideo(url, res) {
  const dir = await mkdtemp(join(tmpdir(), 'instranscription-'));
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    const { videoPath, meta } = await downloadReel(url, dir);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'X-Reel-Meta': encodeURIComponent(JSON.stringify(meta)),
    });
    const stream = createReadStream(videoPath);
    stream.pipe(res);
    stream.on('close', cleanup);
    res.on('close', () => { stream.destroy(); cleanup(); });
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function handleAnalyze(req, res) {
  const body = await readJson(req);
  const segments = bodySegments(body);
  if (!segments.length) return sendJson(res, 400, { error: 'Falta la transcripción' });
  return sendJson(res, 200, await analyze(segments, { meta: body.meta || {}, language: bodyLanguage(body) }));
}

async function handleExplain(req, res) {
  const body = await readJson(req);
  const term = String(body.term || '').slice(0, 200).trim();
  if (!term) return sendJson(res, 400, { error: 'Falta el término' });
  const { text, model } = await explain(term, { explanation: body.explanation || '', segments: bodySegments(body), language: bodyLanguage(body) });
  return sendJson(res, 200, { text, sources: [], model });
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (u.pathname === '/api/status') {
      const cfg = aiConfig();
      return sendJson(res, 200, { ai: cfg.configured, model: cfg.model });
    }

    if (u.pathname === '/api/video') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Método no permitido' });
      const target = (u.searchParams.get('url') || '').trim();
      if (!IG_URL.test(target)) return sendJson(res, 400, { error: 'URL no válida. Usa un enlace de reel o post de instagram.com.' });
      return await handleVideo(target, res);
    }

    if (u.pathname === '/api/analyze' || u.pathname === '/api/explain') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido' });
      return await (u.pathname === '/api/analyze' ? handleAnalyze : handleExplain)(req, res);
    }

    const path = u.pathname === '/' ? '/index.html' : normalize(u.pathname);
    if (!STATIC.has(path)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const body = await readFile(join(ROOT, path));
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream' });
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
