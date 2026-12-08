// Speech-to-text in Node with Whisper (transformers.js + onnxruntime, CPU).
// Same models as the browser version; downloaded once to ~/.cache/instranscription.
import { homedir } from 'node:os';
import { join } from 'node:path';

export const WHISPER_MODELS = {
  tiny: 'onnx-community/whisper-tiny',
  base: 'onnx-community/whisper-base',
  small: 'onnx-community/whisper-small',
};

export const LANGUAGES = {
  es: { whisper: 'spanish', name: 'español' },
  en: { whisper: 'english', name: 'inglés' },
  pt: { whisper: 'portuguese', name: 'portugués' },
  fr: { whisper: 'french', name: 'francés' },
  it: { whisper: 'italian', name: 'italiano' },
  de: { whisper: 'german', name: 'alemán' },
};

const pipes = new Map();

async function getPipe(modelId, onProgress) {
  if (pipes.has(modelId)) return pipes.get(modelId);
  const { pipeline, env } = await import('@huggingface/transformers');
  env.cacheDir = process.env.INSTRANSCRIPTION_CACHE || join(homedir(), '.cache', 'instranscription');
  const files = new Map();
  // transformers.js prints harmless download notices to the console; keep the CLI output clean.
  const noisy = /content-length|dtype not specified/i;
  const { warn, log } = console;
  console.warn = (...a) => { if (!noisy.test(String(a[0]))) warn(...a); };
  console.log = (...a) => { if (!noisy.test(String(a[0]))) log(...a); };
  const p = pipeline('automatic-speech-recognition', modelId, {
    dtype: { encoder_model: 'fp32', decoder_model_merged: 'fp32' },
    progress_callback: (e) => {
      if (e.status === 'progress' && e.total && onProgress) {
        files.set(e.file, [e.loaded, e.total]);
        let l = 0, t = 0;
        for (const [a, b] of files.values()) { l += a; t += b; }
        onProgress(l, t);
      }
    },
  });
  pipes.set(modelId, p);
  try {
    return await p;
  } catch (e) {
    pipes.delete(modelId);
    throw e;
  } finally {
    console.warn = warn;
    console.log = log;
  }
}

// audio: Float32Array at 16 kHz mono. Returns [{ start, end, text }] in seconds.
export async function transcribe(audio, { model = 'base', language = 'es', onDownload } = {}) {
  const modelId = WHISPER_MODELS[model] || model;
  const asr = await getPipe(modelId, onDownload);
  const secs = audio.length / 16000;
  const opts = { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true, task: 'transcribe' };
  // Known keys map to Whisper names; other ISO codes (pl, zh…) go straight to Whisper.
  const lang = LANGUAGES[language]?.whisper || (/^[a-z]{2,3}$/.test(language) && language !== 'und' ? language : null);
  if (lang) opts.language = lang;
  let out;
  try {
    out = await asr(audio, opts);
  } catch (err) {
    // A code Whisper doesn't know (X uses some of its own): transcribe without one.
    if (!lang || LANGUAGES[language] || !/language/i.test(err.message)) throw err;
    delete opts.language;
    out = await asr(audio, opts);
  }
  const chunks = out.chunks?.length ? out.chunks : [{ text: out.text, timestamp: [0, secs] }];
  return chunks
    .map((c) => ({ start: c.timestamp[0] ?? 0, end: c.timestamp[1] ?? Math.min(secs, (c.timestamp[0] ?? 0) + 2), text: c.text.trim() }))
    .filter((s) => s.text);
}
