// Media helpers shared by the web server and the CLI: download a reel with
// yt-dlp, decode its audio with ffmpeg and grab still frames.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { basename, join } from 'node:path';

// Accepts /reel/ID, /p/ID, /tv/ID, optionally prefixed by a username (/user/reel/ID).
export const IG_URL = /^https:\/\/(www\.)?instagram\.com\/([A-Za-z0-9._]+\/)?(reel|reels|p|tv)\/[A-Za-z0-9_-]+\/?(\?.*)?$/;

export class MediaError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

// Runs a command; resolves with stdout as a Buffer.
export function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    const out = [];
    let stderr = '';
    proc.stdout.on('data', (d) => out.push(d));
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') reject(new MediaError(`${cmd} no está instalado.`, 501));
      else reject(err);
    });
    proc.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new MediaError(stderr.trim().split('\n').pop() || `${cmd} terminó con código ${code}`));
    });
  });
}

const isoDate = (d) => (/^\d{8}$/.test(d || '') ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : null);

// Downloads the reel (video + audio, ≤720p) into `dir`. Extra yt-dlp args
// (e.g. --cookies) come from YTDLP_ARGS. Returns { videoPath, meta }.
export async function downloadReel(url, dir) {
  const extra = (process.env.YTDLP_ARGS || '').split(/\s+/).filter(Boolean);
  try {
    await run('yt-dlp', [
      '--no-playlist', '--quiet', '--no-warnings',
      '-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--write-info-json',
      ...extra,
      '-o', join(dir, 'reel.%(ext)s'),
      url,
    ]);
  } catch (err) {
    if (err.status === 501) throw new MediaError('yt-dlp no está instalado (macOS: brew install yt-dlp; Linux: pipx install yt-dlp).', 501);
    throw new MediaError(`No se pudo descargar el reel: ${err.message}`);
  }
  const files = await readdir(dir);
  const video = files.find((f) => f.startsWith('reel.') && !f.endsWith('.json'));
  if (!video) throw new MediaError('yt-dlp no generó ningún archivo');

  let meta = { url };
  try {
    const info = JSON.parse(await readFile(join(dir, 'reel.info.json'), 'utf8'));
    meta = {
      id: info.id || '',
      url: info.webpage_url || url,
      upload_date: isoDate(info.upload_date),
      title: info.title || '',
      description: (info.description || '').slice(0, 2000),
      uploader: info.uploader || info.channel || '',
      duration: info.duration || null,
    };
  } catch {}
  return { videoPath: join(dir, video), meta };
}

// Downloads every item of a post: one for a reel, all slides of a carousel.
// Videos go through yt-dlp (from the already-extracted info, so Instagram is asked once);
// photo slides have no video formats and are fetched as images.
// Returns { items: [{ type: 'video' | 'photo', path }], meta }.
export async function downloadPost(url, dir) {
  const extra = (process.env.YTDLP_ARGS || '').split(/\s+/).filter(Boolean);
  let info;
  try {
    info = JSON.parse((await run('yt-dlp', ['-J', '--ignore-no-formats-error', '--no-warnings', ...extra, url])).toString());
  } catch (err) {
    if (err.status === 501) throw new MediaError('yt-dlp no está instalado (macOS: brew install yt-dlp; Linux: pipx install yt-dlp).', 501);
    throw new MediaError(`No se pudo descargar el reel: ${err.message}`);
  }
  const entries = info._type === 'playlist' ? (info.entries || []).filter(Boolean) : [info];
  const items = [];
  for (const [i, e] of entries.entries()) {
    const base = join(dir, `item-${String(i + 1).padStart(2, '0')}`);
    if (e.formats?.length) {
      await writeFile(`${base}.info.json`, JSON.stringify(e));
      try {
        await run('yt-dlp', [
          '--quiet', '--no-warnings',
          '-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
          '--merge-output-format', 'mp4',
          ...extra,
          '--load-info-json', `${base}.info.json`,
          '-o', `${base}.%(ext)s`,
        ]);
      } catch (err) {
        throw new MediaError(`No se pudo descargar el vídeo ${i + 1}: ${err.message}`);
      }
      const file = (await readdir(dir)).find((f) => f.startsWith(basename(base) + '.') && !f.endsWith('.json'));
      if (file) items.push({ type: 'video', path: join(dir, file) });
    } else {
      const thumb = [...(e.thumbnails || [])].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || e.thumbnail;
      if (!thumb) continue;
      const res = await fetch(thumb, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) continue;
      await writeFile(`${base}.jpg`, Buffer.from(await res.arrayBuffer()));
      items.push({ type: 'photo', path: `${base}.jpg` });
    }
  }
  if (!items.length) throw new MediaError('La publicación no tiene vídeos ni imágenes descargables.');
  const first = entries[0] || {};
  return {
    items,
    meta: {
      id: info.id || '',
      url: info.webpage_url || url,
      upload_date: isoDate(first.upload_date || info.upload_date),
      title: info.title || '',
      description: (info.description || first.description || '').slice(0, 2000),
      uploader: first.uploader || first.channel || info.uploader || info.channel || '',
      duration: items.length === 1 ? first.duration || null : null,
    },
  };
}

// Decodes any audio/video file to 16 kHz mono float samples (what Whisper expects).
export async function decodeAudio16k(path) {
  let buf;
  try {
    buf = await run('ffmpeg', ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1']);
  } catch (err) {
    if (err.status === 501) throw new MediaError('ffmpeg no está instalado (macOS: brew install ffmpeg; Linux: apt install ffmpeg).', 501);
    if (!(await hasStream(path, 'a'))) throw new MediaError('El vídeo no tiene sonido.');
    throw new MediaError(`No se pudo leer el audio: ${err.message}`);
  }
  if (!buf.length) throw new MediaError('El archivo no tiene pista de audio.');
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
}

async function hasStream(path, kind) {
  try {
    const out = await run('ffprobe', ['-v', 'error', '-select_streams', `${kind}:0`, '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path]);
    return out.toString().trim().length > 0;
  } catch {
    return false;
  }
}

export const hasVideoStream = (path) => hasStream(path, 'v');

// Saves one JPEG frame (360 px wide) at time `t` seconds.
export async function extractFrame(videoPath, t, outPath) {
  await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, t)), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '3', outPath]);
}
