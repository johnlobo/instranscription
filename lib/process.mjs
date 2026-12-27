// The processing engine shared by the CLI and the web server: downloads a post (Instagram
// reel or carousel, X post) or reads a local file, transcribes every video (TinyASR or Whisper) and
// analyzes everything with the LLM. Returns the JSON report (schema_version 1).
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { IG_URL, downloadPost, decodeAudio16k, hasVideoStream, extractFrame } from './media.mjs';
import { aiConfig, analyze, analyzePost, explain } from './ai.mjs';
import { transcribeAny, LANGUAGES } from './transcribe.mjs';

const fmt = (t) => `${Math.floor(t / 60)}m${String(Math.floor(t % 60)).padStart(2, '0')}s`;
const pad = (n) => String(n).padStart(2, '0');

// Whisper (transformers.js) can't detect the language: 'auto' would transcribe as English.
// For Instagram, guess Spanish or English from the caption (most reels are one of them).
// TinyASR does detect it, so there the guess is not used.
const ES = /\b(el|la|los|las|de|que|tu|para|con|este|esta|si|cómo|por|una|del)\b/gi;
const EN = /\b(the|and|your|you|to|this|with|for|my|how|is|of|in|it)\b/gi;
const guessLang = (t = '') => ((t.match(EN) || []).length > (t.match(ES) || []).length ? 'en' : 'es');

// Options:
//   whisper      tiny | base | small
//   lang         audio language (key of LANGUAGES) or 'auto'
//   langGiven    false: X videos use their post's language instead of `lang`
//   ai           run the LLM analysis
//   explain      expand every concept (one extra LLM call each)
//   maxMinutes   X videos longer than this are not transcribed
//   keepMedia    also copy every video into framesDir (video-NN.mp4) and always list media
//   log          progress messages
//   shown        maps a saved file path to what the report shows (host path, URL…)
//   outputLanguage  language of the analysis (default: the audio language's, or the content's)
export function createProcessor({
  whisper = 'base', lang = 'es', langGiven = false, ai = true, explain: wantExplain = false,
  maxMinutes = 15, keepMedia = false, log = () => {}, shown = (p) => p, outputLanguage,
} = {}) {
  const language = outputLanguage || LANGUAGES[lang]?.name || 'el mismo idioma del contenido';

  async function transcribeFile(mediaPath, audioLang = lang, detect = false) {
    log('Decodificando audio…');
    const audio = await decodeAudio16k(mediaPath);
    const duration = Math.round((audio.length / 16000) * 10) / 10;
    // Progress events fire for cached files too; only big totals mean a real download.
    let lastPct = -25;
    const { segments, ...asr } = await transcribeAny(audio, {
      model: whisper,
      language: audioLang,
      detect,
      log,
      onDownload: (l, t) => {
        const pct = Math.floor((l / t) * 100);
        if (t > 20e6 && pct >= lastPct + 25) { lastPct = pct; log(`Modelo de voz: ${pct}% de ${(t / 1e6).toFixed(0)} MB`); }
      },
    });
    log(`Transcrito: ${duration}s de audio, ${segments.length} segmentos.`);
    return { segments, duration, asr };
  }

  // `vids`: [{ index, duration, segments }]. One video keeps the flat shape; several
  // add `videos` and tag each segment with its video number (times local to that video).
  function transcriptionBlock(vids, audioLang = lang) {
    const all = vids.flatMap((v) => v.segments);
    // What was really used, from the first video with speech.
    const asr = (vids.find((v) => v.asr && v.segments.length) || vids.find((v) => v.asr))?.asr;
    const used = asr?.language || audioLang;
    return {
      engine: asr?.engine ?? null,
      model: asr?.model ?? null,
      language: LANGUAGES[used]?.whisper || used,
      text: all.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim(),
      segments: vids.length === 1 ? vids[0].segments : vids.flatMap((v) => v.segments.map((s) => ({ ...s, video: v.index }))),
      ...(vids.length > 1 ? {
        videos: vids.map((v) => ({ index: v.index, duration: v.duration, text: v.segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim() })),
      } : {}),
    };
  }

  // Runs an analysis function, then (with explain) the per-concept expansions.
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
      if (wantExplain) {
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
      const file = join(dir, `momento-${pad(i + 1)}${multi ? `-v${v.index}` : ''}-${fmt(m.time)}.jpg`);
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
  //   strict: a single video whose audio can't be read fails the whole item.
  async function analyzeMedia({ videos, images, audioLang, detect, meta, author, links = [], strict, errors }) {
    const vids = [];
    for (const v of videos) {
      if (videos.length > 1) log(`Vídeo ${v.index} de ${videos.length}:`);
      let r = { segments: [], duration: null };
      try {
        r = await transcribeFile(v.path, audioLang, detect);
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
    if (ai) {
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

  // Copies a downloaded video next to the frames so it outlives the work folder.
  async function keepVideoFile(dir, index, path, entry) {
    if (!keepMedia || !dir) return;
    // A file already there (an upload) is used in place.
    if (dirname(resolve(path)) === dir) { entry.file = shown(path); return; }
    await mkdir(dir, { recursive: true });
    const kept = join(dir, `video-${pad(index)}${extname(path) || '.mp4'}`);
    await copyFile(path, kept);
    entry.file = shown(kept);
  }

  // One Instagram reel or carousel (URL) or a local media file.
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
          await keepVideoFile(dir, videos.length, it.path, entry);
        } else {
          const buf = await readFile(it.path);
          images.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
          if (dir) {
            await mkdir(dir, { recursive: true });
            const kept = join(dir, `imagen-${pad(i + 1)}.jpg`);
            await copyFile(it.path, kept);
            entry.file = shown(kept);
          }
        }
      }

      const audioLang = lang === 'auto' ? guessLang(`${meta.title || ''} ${meta.description || ''}`) : lang;
      if (lang === 'auto' && videos.length) log(`Idioma probable: ${LANGUAGES[audioLang].name} (según el texto de la publicación).`);
      const { vids, analysis } = await analyzeMedia({ videos, images, audioLang, detect: lang === 'auto', meta, strict: true, errors });
      await saveFrames(vids, analysis, framesDir, errors);
      const total = vids.reduce((a, v) => a + (v.duration || 0), 0);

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
          ...(items.length > 1 || keepMedia ? { media } : {}),
        },
        transcription: vids.length ? transcriptionBlock(vids, audioLang) : null,
        analysis,
        errors,
      };
    } finally {
      if (work) await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  // One X post, as normalized by lib/x.mjs (bookmarks API or public page data).
  async function processPost(post, { framesDir } = {}) {
    const { downloadMedia } = await import('./x.mjs');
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
            errors.push({ stage: 'transcription', index: i + 1, message: `Vídeo de ${Math.round(m.duration / 60)} min: no se transcribe (límite ${maxMinutes} min).` });
            log(`Vídeo de ${Math.round(m.duration / 60)} min: se analiza sin transcribir.`);
          }
          if (m.type === 'video' && m.url && !tooLong) {
            const n = videos.length + 1;
            log(`Descargando el vídeo ${n}…`);
            const path = join(work, `video-${n}.mp4`);
            await downloadMedia(m, path);
            videos.push({ index: n, path, ...(m.preview ? { preview: () => asImage(m.preview, join(work, `preview-${n}.jpg`)) } : {}) });
            await keepVideoFile(dir, n, path, entry);
          } else {
            // Photos, GIFs and too-long videos: the AI looks at the image (a video's poster frame).
            const url = m.type === 'photo' ? m.url : m.preview;
            if (!url) continue;
            const file = join(work, `imagen-${i + 1}.jpg`);
            images.push(await asImage(url, file));
            if (dir) {
              const kept = join(dir, `imagen-${pad(i + 1)}.jpg`);
              await copyFile(file, kept);
              entry.file = shown(kept);
            }
          }
        } catch (err) {
          errors.push({ stage: 'media', index: i + 1, message: err.message });
        }
      }
      if (images.length) log(`${images.length} imagen(es) descargada(s).`);

      // Whisper can't detect the language here ('auto' ends up as English) and TinyASR only among
      // the ones it has, so X posts use
      // the language X detected for the post text, whatever it is.
      const audioLang = langGiven ? lang : post.lang && !/^(und|zxx|q)/.test(post.lang) ? post.lang : 'auto';
      const author = post.author.username ? `@${post.author.username}${post.author.name ? ` (${post.author.name})` : ''}` : '';
      const { vids, analysis } = await analyzeMedia({
        videos, images, audioLang, author, links: post.links, errors,
        meta: { description: post.text },
      });
      await saveFrames(vids, analysis, dir, errors);
      const spoken = vids.filter((v) => v.segments.length);
      const total = vids.reduce((a, v) => a + (v.duration || 0), 0);
      if (post.truncated) errors.push({ stage: 'source', message: 'El texto del post es largo y X solo da el principio sin sesión: se ha analizado incompleto.' });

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

  return { processOne, processPost };
}
