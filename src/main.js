// Instranscription front end.
// 1. Gets the media: a reel via the local server (/api/video) or a local file.
// 2. Decodes the audio to 16 kHz mono and runs Whisper in the browser (transformers.js).
// 3. Optionally asks the server (Claude) for a summary, key moments and key concepts,
//    captures a frame for each key moment, and expands concepts on demand.
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1';

const $ = (id) => document.getElementById(id);
const els = {
  form: $('url-form'), url: $('url'), go: $('go'), file: $('file'), drop: $('drop'),
  model: $('model'), lang: $('lang'), ai: $('ai'), aiOff: $('ai-off'),
  status: $('status'), msg: $('msg'), bar: $('bar'), retryAi: $('retry-ai'),
  result: $('result'), video: $('player'), audio: $('aplayer'),
  summary: $('summary'), points: $('points'), moments: $('moments'), concepts: $('concepts'),
  segments: $('segments'), ts: $('ts'),
  copy: $('copy'), dlTxt: $('dl-txt'), dlSrt: $('dl-srt'), dlMd: $('dl-md'), dlJson: $('dl-json'),
};

const LANG_NAMES = {
  spanish: 'español', english: 'inglés', portuguese: 'portugués',
  french: 'francés', italian: 'italiano', german: 'alemán',
};

let busy = false;
let aiAvailable = false;
let state = null; // { name, blob, isVideo, meta, segments, analysis }
const pipes = new Map();

// ---------- UI helpers ----------
function setStatus(text, { progress = null, error = false, retry = false } = {}) {
  els.status.hidden = false;
  els.retryAi.hidden = !retry;
  els.msg.textContent = text;
  els.msg.classList.toggle('err', error);
  const bar = els.bar.parentElement;
  bar.hidden = error;
  bar.classList.toggle('indet', progress === null);
  els.bar.style.width = progress === null ? '' : `${Math.round(progress)}%`;
}
const hideStatus = () => { els.status.hidden = true; };

function setBusy(b) {
  busy = b;
  els.go.disabled = b;
  els.url.disabled = b;
  els.drop.style.pointerEvents = b ? 'none' : '';
}

function fmt(t, srt = false) {
  if (t == null || Number.isNaN(t)) t = 0;
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  const ms = Math.round((t % 1) * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  if (srt) return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

const player = () => (state?.isVideo ? els.video : els.audio);
function seek(t) {
  const p = player();
  p.currentTime = Math.max(0, t || 0);
  p.play().catch(() => {});
  p.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function showTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.dataset.panel !== name;
}
document.querySelector('.tabs').addEventListener('click', (e) => {
  const t = e.target.closest('.tab');
  if (t) showTab(t.dataset.tab);
});
const tabBtn = (name) => document.querySelector(`.tab[data-tab="${name}"]`);

async function postJson(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

// ---------- Media ----------
async function fetchReel(url) {
  setStatus('Descargando el reel… (puede tardar unos segundos)');
  const res = await fetch(`/api/video?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    let msg = `Error ${res.status}`;
    try { msg = (await res.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  let meta = {};
  try { meta = JSON.parse(decodeURIComponent(res.headers.get('X-Reel-Meta') || '')); } catch {}
  const blob = new Blob([await res.arrayBuffer()], { type: 'video/mp4' });
  return { blob, isVideo: true, meta };
}

async function decodeTo16k(blob) {
  setStatus('Decodificando audio…');
  const buf = await blob.arrayBuffer();
  const ctx = new AudioContext();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(buf);
  } catch {
    throw new Error('No se pudo decodificar el audio de este archivo.');
  } finally {
    ctx.close();
  }
  const sr = 16000;
  const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * sr), sr);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  return rendered.getChannelData(0);
}

// Grabs a JPEG frame at each requested time from a hidden <video>.
async function captureFrames(blob, times) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.src = URL.createObjectURL(blob);
  try {
    await new Promise((ok, fail) => {
      v.onloadeddata = ok;
      v.onerror = () => fail(new Error('No se pudo leer el vídeo'));
    });
    const w = 360;
    const h = Math.round((v.videoHeight / v.videoWidth) * w) || 640;
    const canvas = el('canvas', { width: w, height: h });
    const ctx = canvas.getContext('2d');
    const frames = [];
    for (const t of times) {
      // Half a second in avoids black transition frames at cut points.
      const target = Math.min(Math.max(0, t + 0.5), Math.max(0, v.duration - 0.1));
      await new Promise((ok) => {
        v.onseeked = ok;
        v.currentTime = target;
      });
      ctx.drawImage(v, 0, 0, w, h);
      frames.push(canvas.toDataURL('image/jpeg', 0.8));
    }
    return frames;
  } finally {
    URL.revokeObjectURL(v.src);
  }
}

// ---------- Whisper ----------
async function getPipe(model) {
  if (pipes.has(model)) return pipes.get(model);
  const files = new Map();
  const gpu = !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null));
  const p = pipeline('automatic-speech-recognition', model, {
    ...(gpu
      ? { device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }
      : { device: 'wasm' }),
    progress_callback: (e) => {
      if (e.status === 'progress' && e.total) {
        files.set(e.file, [e.loaded, e.total]);
        let l = 0, t = 0;
        for (const [a, b] of files.values()) { l += a; t += b; }
        setStatus(`Descargando modelo de voz (solo la primera vez)… ${(l / 1e6).toFixed(0)} / ${(t / 1e6).toFixed(0)} MB`, { progress: (l / t) * 100 });
      }
    },
  });
  pipes.set(model, p);
  try { return await p; } catch (e) { pipes.delete(model); throw e; }
}

async function transcribe(audio) {
  const asr = await getPipe(els.model.value);
  const secs = audio.length / 16000;
  setStatus(`Transcribiendo ${fmt(secs)} de audio…`);
  const opts = { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true, task: 'transcribe' };
  if (els.lang.value) opts.language = els.lang.value;
  const out = await asr(audio, opts);
  const chunks = out.chunks?.length ? out.chunks : [{ text: out.text, timestamp: [0, secs] }];
  return chunks
    .map((c) => ({ start: c.timestamp[0] ?? 0, end: c.timestamp[1] ?? (c.timestamp[0] ?? 0) + 2, text: c.text.trim() }))
    .filter((s) => s.text);
}

// ---------- Render ----------
function renderMedia() {
  const url = URL.createObjectURL(state.blob);
  els.video.hidden = !state.isVideo;
  els.audio.hidden = state.isVideo;
  (state.isVideo ? els.video : els.audio).src = url;
}

function renderTranscript() {
  els.segments.replaceChildren(...state.segments.map((s) => {
    const row = el('div', { className: 'seg' }, el('time', { textContent: fmt(s.start) }), el('span', { textContent: s.text }));
    row.onclick = () => seek(s.start);
    return row;
  }));
  els.segments.classList.toggle('plain', !els.ts.checked);
}

function renderSummary(a) {
  els.summary.textContent = a.summary;
  els.points.replaceChildren(...a.key_points.map((p) => el('li', { textContent: p })));
}

function renderMoments(a, frames = []) {
  els.moments.replaceChildren(...a.key_moments.map((m, i) => {
    const thumb = frames[i]
      ? el('img', { src: frames[i], alt: m.title, loading: 'lazy' })
      : el('div', { className: 'noimg', textContent: fmt(m.time) });
    const card = el('button', { type: 'button', className: 'moment' },
      el('div', { className: 'thumb' }, thumb, el('span', { className: 'badge', textContent: fmt(m.time) })),
      el('div', { className: 'mtext' }, el('strong', { textContent: m.title }), el('p', { textContent: m.description })),
    );
    card.onclick = () => seek(m.time);
    return card;
  }));
}

function renderConcepts(a) {
  if (!a.concepts.length) {
    els.concepts.replaceChildren(el('p', { className: 'hint', textContent: 'No se han detectado elementos que necesiten explicación.' }));
    return;
  }
  els.concepts.replaceChildren(...a.concepts.map((c) => {
    const more = el('div', { className: 'more', hidden: true });
    const btn = el('button', { type: 'button', className: 'ghost small', textContent: 'Ampliar información' });
    btn.onclick = () => expandConcept(c, btn, more);
    const jump = el('button', { type: 'button', className: 'link', textContent: `Mencionado en ${fmt(c.time)}` });
    jump.onclick = () => seek(c.time);
    return el('article', { className: 'concept' },
      el('div', { className: 'chead' }, el('h3', { textContent: c.term }), el('span', { className: 'kind', textContent: c.kind })),
      el('p', { textContent: c.explanation }),
      el('div', { className: 'cactions' }, jump, btn),
      more,
    );
  }));
}

async function expandConcept(c, btn, more) {
  if (c.more) { more.hidden = !more.hidden; return; }
  btn.disabled = true;
  btn.textContent = 'Consultando…';
  more.hidden = false;
  more.replaceChildren(el('p', { className: 'hint', textContent: 'Consultando a la IA…' }));
  try {
    c.more = await postJson('/api/explain', {
      term: c.term, explanation: c.explanation, segments: state.segments, language: outLanguage(),
    });
    const nodes = c.more.text.split(/\n{2,}/).map((p) => el('p', { textContent: p.trim() }));
    if (c.more.sources.length) {
      nodes.push(el('div', { className: 'sources' }, el('span', { textContent: 'Fuentes: ' }),
        ...c.more.sources.map((s) => el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', textContent: s.title }))));
    }
    more.replaceChildren(...nodes);
    btn.textContent = 'Ocultar';
    btn.onclick = () => {
      more.hidden = !more.hidden;
      btn.textContent = more.hidden ? 'Ampliar información' : 'Ocultar';
    };
  } catch (e) {
    more.replaceChildren(el('p', { className: 'err', textContent: e.message }));
    btn.textContent = 'Reintentar';
    delete c.more;
  } finally {
    btn.disabled = false;
  }
}

const outLanguage = () => LANG_NAMES[els.lang.value] || 'el mismo idioma que la transcripción';

// ---------- Exports ----------
const plainText = () => state.segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
const timedText = () => state.segments.map((s) => `[${fmt(s.start)}] ${s.text}`).join('\n');
const srtText = () => state.segments.map((s, i) => `${i + 1}\n${fmt(s.start, true)} --> ${fmt(s.end, true)}\n${s.text}\n`).join('\n');
function reportMd() {
  const a = state.analysis;
  return [
    `# ${state.name}`,
    '', '## Resumen', '', a.summary, '',
    ...a.key_points.map((p) => `- ${p}`),
    '', '## Momentos clave', '',
    ...a.key_moments.map((m) => `- **${fmt(m.time)} — ${m.title}**: ${m.description}`),
    '', '## Conceptos', '',
    ...a.concepts.map((c) => `- **${c.term}** (${c.kind}, ${fmt(c.time)}): ${c.explanation}${c.more ? `\n\n  ${c.more.text.replace(/\n+/g, '\n\n  ')}` : ''}`),
    '', '## Transcripción', '', timedText(), '',
  ].join('\n');
}

// Everything known about the reel in one document. Times are in seconds.
function reportJson() {
  const a = state.analysis;
  const m = state.meta || {};
  const doc = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    source: {
      type: state.source,
      url: m.url || state.url || null,
      id: m.id || null,
      file_name: state.fileName || null,
      uploader: m.uploader || null,
      title: m.title || null,
      description: m.description || null,
      upload_date: m.upload_date || null,
      duration: state.duration ?? m.duration ?? null,
    },
    transcription: {
      engine: 'whisper (transformers.js, en el navegador)',
      model: state.whisperModel,
      language: state.language || 'auto',
      text: plainText(),
      segments: state.segments,
    },
    analysis: a
      ? {
          model: a.model || null,
          summary: a.summary,
          key_points: a.key_points,
          key_moments: a.key_moments,
          concepts: a.concepts.map(({ more, ...c }) => ({ ...c, details: more?.text ?? null })),
        }
      : null,
  };
  return JSON.stringify(doc, null, 2);
}

function download(name, text, type = 'text/plain') {
  const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- Flow ----------
async function analyze() {
  for (const n of ['summary', 'moments', 'concepts']) tabBtn(n).hidden = false;
  showTab('summary');
  els.summary.textContent = '';
  els.points.replaceChildren();
  els.moments.replaceChildren();
  els.concepts.replaceChildren();
  setStatus('Generando resumen, momentos clave y conceptos con IA…');

  const a = await postJson('/api/analyze', { segments: state.segments, meta: state.meta, language: outLanguage() });
  state.analysis = a;
  renderSummary(a);
  renderMoments(a);
  renderConcepts(a);
  els.dlMd.hidden = false;

  if (state.isVideo && a.key_moments.length) {
    setStatus('Capturando fotogramas de los momentos clave…');
    try {
      renderMoments(a, await captureFrames(state.blob, a.key_moments.map((m) => m.time)));
    } catch (e) {
      console.warn('Capturas no disponibles:', e);
    }
  }
}

// Returns true on success; on failure leaves an error with a retry button.
async function runAnalysis() {
  try {
    await analyze();
    return true;
  } catch (e) {
    console.error(e);
    setStatus(`Transcripción lista, pero el análisis con IA falló: ${e.message}`, { error: true, retry: true });
    return false;
  }
}

els.retryAi.addEventListener('click', async () => {
  if (busy || !state?.segments.length) return;
  setBusy(true);
  els.retryAi.hidden = true;
  try {
    if (await runAnalysis()) hideStatus();
  } finally {
    setBusy(false);
  }
});

async function run(getMedia, name) {
  if (busy) return;
  setBusy(true);
  els.result.hidden = true;
  for (const n of ['summary', 'moments', 'concepts']) tabBtn(n).hidden = true;
  els.dlMd.hidden = true;
  try {
    const media = await getMedia();
    state = {
      name, ...media, segments: [], analysis: null,
      whisperModel: els.model.value, language: els.lang.value,
    };
    const audio = await decodeTo16k(media.blob);
    state.duration = Math.round((audio.length / 16000) * 10) / 10;
    state.segments = await transcribe(audio);
    if (!state.segments.length) throw new Error('No se ha detectado voz en el audio.');

    renderMedia();
    renderTranscript();
    els.result.hidden = false;
    showTab('transcript');

    if (aiAvailable && els.ai.checked) {
      if (!(await runAnalysis())) return;
    }
    hideStatus();
  } catch (e) {
    console.error(e);
    setStatus(e.message || String(e), { error: true });
  } finally {
    setBusy(false);
  }
}

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = els.url.value.trim();
  const id = url.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/)?.[1];
  run(async () => ({ ...(await fetchReel(url)), source: 'instagram', url }), id ? `reel-${id}` : 'transcripcion');
});

function useFile(f) {
  if (!f) return;
  const name = f.name.replace(/\.[^.]+$/, '') || 'transcripcion';
  run(async () => ({ blob: f, isVideo: f.type.startsWith('video/'), meta: {}, source: 'file', fileName: f.name }), name);
}
els.file.addEventListener('change', () => useFile(els.file.files[0]));
els.drop.addEventListener('dragover', (e) => { e.preventDefault(); els.drop.classList.add('over'); });
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('over'));
els.drop.addEventListener('drop', (e) => {
  e.preventDefault();
  els.drop.classList.remove('over');
  useFile(e.dataTransfer.files[0]);
});

els.ts.addEventListener('change', () => els.segments.classList.toggle('plain', !els.ts.checked));
els.copy.addEventListener('click', async () => {
  await navigator.clipboard.writeText(els.ts.checked ? timedText() : plainText());
  els.copy.textContent = 'Copiado';
  setTimeout(() => { els.copy.textContent = 'Copiar'; }, 1200);
});
els.dlTxt.addEventListener('click', () => download(`${state.name}.txt`, els.ts.checked ? timedText() : plainText()));
els.dlSrt.addEventListener('click', () => download(`${state.name}.srt`, srtText()));
els.dlMd.addEventListener('click', () => download(`${state.name}.md`, reportMd(), 'text/markdown'));
els.dlJson.addEventListener('click', () => download(`${state.name}.json`, reportJson(), 'application/json'));

// ---------- Init ----------
fetch('/api/status')
  .then((r) => r.json())
  .then((s) => {
    aiAvailable = !!s.ai;
    els.ai.disabled = !aiAvailable;
    els.ai.checked = aiAvailable;
    els.aiOff.hidden = aiAvailable;
  })
  .catch(() => { els.aiOff.hidden = false; els.ai.disabled = true; els.ai.checked = false; });
