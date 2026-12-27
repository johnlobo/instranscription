// Instranscription front end. The server does all the work (download, Whisper, AI) with
// the same engine as the CLI; this page sends the link or file, follows the job's progress
// and shows the report: media, summary, key moments, concepts and transcript.
const $ = (id) => document.getElementById(id);
const els = {
  form: $('url-form'), url: $('url'), go: $('go'), file: $('file'), drop: $('drop'),
  model: $('model'), lang: $('lang'), ai: $('ai'), aiOff: $('ai-off'),
  status: $('status'), msg: $('msg'), bar: $('bar'), log: $('log'), logBox: $('log-box'),
  result: $('result'), source: $('source'), gallery: $('gallery'),
  summary: $('summary'), points: $('points'), images: $('images'), moments: $('moments'), concepts: $('concepts'),
  segments: $('segments'), ts: $('ts'), postText: $('post-text'), links: $('links'),
  copy: $('copy'), dlTxt: $('dl-txt'), dlSrt: $('dl-srt'), dlMd: $('dl-md'), dlJson: $('dl-json'),
};

let busy = false;
let report = null;   // the job's result (same JSON as the CLI)
let players = [];    // <video>/<audio> per video, in order (video 1, 2…)
let pollTimer = null;

// ---------- helpers ----------
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function fmt(t, srt = false) {
  if (t == null || Number.isNaN(t)) t = 0;
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  const ms = Math.round((t % 1) * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  if (srt) return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function setStatus(text, { error = false, log = null } = {}) {
  els.status.hidden = false;
  els.msg.textContent = text;
  els.msg.classList.toggle('err', error);
  els.bar.parentElement.hidden = error;
  if (log) els.log.textContent = log.join('\n');
  els.logBox.hidden = !els.log.textContent;
}

function setBusy(b) {
  busy = b;
  els.go.disabled = b;
  els.url.disabled = b;
  els.drop.style.pointerEvents = b ? 'none' : '';
}

async function api(path, init) {
  const res = await fetch(path, init);
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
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

// Video `n` (1-based) at time t.
function seek(t, n = 1) {
  const p = players[(n || 1) - 1] || players[0];
  if (!p) return;
  p.currentTime = Math.max(0, t || 0);
  p.play().catch(() => {});
  p.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

const multi = () => (report?.transcription?.videos?.length || 0) > 1;
const stamp = (t, v) => (multi() && v ? `V${v} · ${fmt(t)}` : fmt(t));
const segs = () => report?.transcription?.segments || [];
const baseName = () => {
  const s = report.source;
  return (s.type === 'x' ? `x-${s.id}` : s.type === 'instagram' ? `ig-${s.id || 'post'}` : (s.file_name || 'archivo').replace(/\.[^.]+$/, '')) || 'transcripcion';
};

// ---------- jobs ----------
// `query`: options for file uploads (their body is the file itself).
async function start(init, query = '') {
  if (busy) return;
  setBusy(true);
  els.result.hidden = true;
  els.log.textContent = '';
  setStatus(init.body instanceof Blob ? 'Subiendo el archivo…' : 'Enviando…');
  try {
    const { id } = await api(`/api/jobs${query ? `?${query}` : ''}`, init);
    history.replaceState(null, '', `#${id}`);
    follow(id);
  } catch (e) {
    setStatus(e.message, { error: true });
    setBusy(false);
  }
}

function follow(id) {
  clearTimeout(pollTimer);
  setBusy(true);
  const tick = async () => {
    let job;
    try {
      job = await api(`/api/jobs/${id}`);
    } catch (e) {
      setStatus(e.message, { error: true });
      history.replaceState(null, '', location.pathname);
      return setBusy(false);
    }
    if (job.status === 'queued') {
      setStatus(`En cola: hay ${job.position - 1 || 'otro'} trabajo${job.position > 2 ? 's' : ''} antes.`, { log: job.log });
    } else if (job.status === 'running') {
      setStatus(job.log.at(-1)?.replace(/^\[\d+s\] /, '') || 'Procesando…', { log: job.log });
    } else if (job.status === 'error') {
      setStatus(job.error, { error: true, log: job.log });
      return setBusy(false);
    } else {
      els.status.hidden = true;
      render(job.result);
      return setBusy(false);
    }
    pollTimer = setTimeout(tick, 1500);
  };
  tick();
}

// ---------- render ----------
function render(r) {
  report = r;
  renderSource(r);
  renderGallery(r);
  const a = r.analysis;
  tabBtn('summary').hidden = !a;
  tabBtn('moments').hidden = !a?.key_moments.length;
  tabBtn('concepts').hidden = !a;
  tabBtn('transcript').hidden = !segs().length;
  tabBtn('text').hidden = !r.source.description;
  els.dlMd.hidden = !a;
  if (a) {
    renderSummary(a);
    renderMoments(a);
    renderConcepts(a);
  }
  renderTranscript();
  renderPostText(r.source);
  els.result.hidden = false;
  showTab(a ? 'summary' : segs().length ? 'transcript' : 'text');
}

function renderSource(r) {
  const s = r.source;
  const kind = { instagram: 'Instagram', x: 'X', file: 'Archivo' }[s.type] || s.type;
  const who = s.type === 'x' ? [s.author_name, s.uploader].filter(Boolean).join(' · ') : s.uploader;
  const date = s.upload_date ? new Date(s.upload_date).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  const nv = (s.media || []).filter((m) => m.type === 'video').length;
  const np = (s.media || []).filter((m) => m.type !== 'video').length;
  const parts = [
    nv && `${nv} vídeo${nv > 1 ? 's' : ''}`,
    np && `${np} ${np > 1 ? 'imágenes' : 'imagen'}`,
    s.duration && fmt(s.duration),
  ].filter(Boolean).join(' · ');
  const warnings = (r.errors || []).filter((e) => e.stage !== 'explain');
  els.source.replaceChildren(...[
    el('div', { className: 'src-head' },
      el('span', { className: 'kind', textContent: kind }),
      el('strong', { textContent: who || s.file_name || '' }),
      date && el('span', { className: 'muted', textContent: date }),
      s.url && el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Abrir original' }),
    ),
    parts && el('div', { className: 'muted small', textContent: parts }),
    warnings.length ? el('ul', { className: 'warnings' }, ...warnings.map((e) => el('li', {
      textContent: `${e.video ? `Vídeo ${e.video}: ` : e.index ? `Archivo ${e.index}: ` : ''}${e.message}`,
    }))) : null,
  ].filter(Boolean));
}

function renderGallery(r) {
  players = [];
  const media = r.source.media || [];
  const nvideos = media.filter((m) => m.type === 'video' && m.file).length;
  let v = 0;
  const items = media.filter((m) => m.file).map((m) => {
    if (m.type === 'video') {
      v++;
      const audioOnly = /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(m.file);
      const p = el(audioOnly ? 'audio' : 'video', { src: m.file, controls: true, preload: 'metadata', playsInline: true });
      players.push(p);
      return el('figure', { className: audioOnly ? 'audio' : '' }, p, nvideos > 1 ? el('figcaption', { textContent: `Vídeo ${v}` }) : null);
    }
    return el('figure', {}, el('a', { href: m.file, target: '_blank' }, el('img', { src: m.file, alt: m.alt || 'Imagen', loading: 'lazy' })));
  });
  els.gallery.hidden = !items.length;
  els.gallery.classList.toggle('single', items.length === 1);
  els.gallery.replaceChildren(...items);
}

function renderSummary(a) {
  els.summary.textContent = a.summary;
  els.points.replaceChildren(...a.key_points.map((p) => el('li', { textContent: p })));
  const imgs = a.images || [];
  els.images.replaceChildren(...(imgs.length ? [
    el('h3', { textContent: 'Imágenes' }),
    ...imgs.map((im) => el('div', { className: 'imgdesc' },
      el('strong', { textContent: `Imagen ${im.index}` }),
      el('p', { textContent: im.description }),
      im.text ? el('blockquote', { textContent: im.text }) : null,
    )),
  ] : []));
}

function renderMoments(a) {
  els.moments.replaceChildren(...a.key_moments.map((m) => {
    const thumb = m.frame
      ? el('img', { src: m.frame, alt: m.title, loading: 'lazy' })
      : el('div', { className: 'noimg', textContent: fmt(m.time) });
    const card = el('button', { type: 'button', className: 'moment' },
      el('div', { className: 'thumb' }, thumb, el('span', { className: 'badge', textContent: stamp(m.time, m.video) })),
      el('div', { className: 'mtext' }, el('strong', { textContent: m.title }), el('p', { textContent: m.description })),
    );
    card.onclick = () => seek(m.time, m.video);
    return card;
  }));
}

function renderConcepts(a) {
  if (!a.concepts.length) {
    els.concepts.replaceChildren(el('p', { className: 'hint', textContent: 'No se han detectado elementos que necesiten explicación.' }));
    return;
  }
  const timed = segs().length > 0;
  els.concepts.replaceChildren(...a.concepts.map((c) => {
    const more = el('div', { className: 'more', hidden: true });
    const btn = el('button', { type: 'button', className: 'ghost small', textContent: 'Ampliar información' });
    btn.onclick = () => expandConcept(c, btn, more);
    const jump = timed ? el('button', { type: 'button', className: 'link', textContent: `Mencionado en ${stamp(c.time, c.video)}` }) : null;
    if (jump) jump.onclick = () => seek(c.time, c.video);
    return el('article', { className: 'concept' },
      el('div', { className: 'chead' }, el('h3', { textContent: c.term }), el('span', { className: 'kind', textContent: c.kind })),
      el('p', { textContent: c.explanation }),
      el('div', { className: 'cactions' }, jump, btn),
      more,
    );
  }));
}

async function expandConcept(c, btn, more) {
  if (c.details) { more.hidden = !more.hidden; btn.textContent = more.hidden ? 'Ampliar información' : 'Ocultar'; return; }
  btn.disabled = true;
  btn.textContent = 'Consultando…';
  more.hidden = false;
  more.replaceChildren(el('p', { className: 'hint', textContent: 'Consultando a la IA…' }));
  try {
    const context = segs().length ? segs() : [{ start: 0, text: report.source.description || '' }];
    const { text } = await api('/api/explain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ term: c.term, explanation: c.explanation, segments: context, language: 'español' }),
    });
    c.details = text;
    more.replaceChildren(...text.split(/\n{2,}/).map((p) => el('p', { textContent: p.trim() })));
    btn.textContent = 'Ocultar';
  } catch (e) {
    more.replaceChildren(el('p', { className: 'err', textContent: e.message }));
    btn.textContent = 'Reintentar';
  } finally {
    btn.disabled = false;
  }
}

function renderTranscript() {
  let lastVideo = null;
  const rows = [];
  for (const s of segs()) {
    if (multi() && s.video !== lastVideo) {
      lastVideo = s.video;
      rows.push(el('div', { className: 'vhead', textContent: `Vídeo ${s.video}` }));
    }
    const row = el('div', { className: 'seg' }, el('time', { textContent: fmt(s.start) }), el('span', { textContent: s.text }));
    row.onclick = () => seek(s.start, s.video);
    rows.push(row);
  }
  els.segments.replaceChildren(...rows);
  els.segments.classList.toggle('plain', !els.ts.checked);
}

function renderPostText(s) {
  els.postText.textContent = s.description || '';
  els.links.replaceChildren(...(s.links || []).map((l) => el('li', {}, el('a', { href: l, target: '_blank', rel: 'noopener noreferrer', textContent: l }))));
}

// ---------- exports ----------
const vprefix = (s) => (multi() ? `[V${s.video}] ` : '');
const plainText = () => report.transcription?.text || '';
const timedText = () => segs().map((s) => `${vprefix(s)}[${fmt(s.start)}] ${s.text}`).join('\n');
const srtText = () => segs().map((s, i) => `${i + 1}\n${fmt(s.start, true)} --> ${fmt(s.end, true)}\n${vprefix(s)}${s.text}\n`).join('\n');
function reportMd() {
  const a = report.analysis;
  const s = report.source;
  return [
    `# ${s.uploader || s.file_name || baseName()}`,
    s.url ? `\n${s.url}` : '',
    '', '## Resumen', '', a.summary, '',
    ...a.key_points.map((p) => `- ${p}`),
    ...(a.images?.length ? ['', '## Imágenes', '', ...a.images.map((im) => `- **Imagen ${im.index}**: ${im.description}${im.text ? `\n  > ${im.text.replace(/\n/g, ' ')}` : ''}`)] : []),
    ...(a.key_moments.length ? ['', '## Momentos clave', '', ...a.key_moments.map((m) => `- **${stamp(m.time, m.video)} — ${m.title}**: ${m.description}`)] : []),
    '', '## Conceptos', '',
    ...a.concepts.map((c) => `- **${c.term}** (${c.kind}): ${c.explanation}${c.details ? `\n\n  ${c.details.replace(/\n+/g, '\n\n  ')}` : ''}`),
    ...(segs().length ? ['', '## Transcripción', '', timedText()] : []),
    ...(s.description ? ['', '## Texto de la publicación', '', s.description] : []),
    '',
  ].join('\n');
}

function download(name, text, type = 'text/plain') {
  const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- events ----------
const opts = () => ({ lang: els.lang.value, whisper: els.model.value, ai: els.ai.checked });

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  start({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: els.url.value.trim(), ...opts() }) });
});

function useFile(f) {
  if (!f) return;
  start({
    method: 'POST',
    headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name) },
    body: f,
  }, new URLSearchParams(opts()).toString());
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
els.dlTxt.addEventListener('click', () => download(`${baseName()}.txt`, els.ts.checked ? timedText() : plainText()));
els.dlSrt.addEventListener('click', () => download(`${baseName()}.srt`, srtText()));
els.dlMd.addEventListener('click', () => download(`${baseName()}.md`, reportMd(), 'text/markdown'));
els.dlJson.addEventListener('click', () => download(`${baseName()}.json`, JSON.stringify(report, null, 2), 'application/json'));

// ---------- init ----------
api('/api/status')
  .then((s) => {
    els.ai.disabled = !s.ai;
    els.ai.checked = !!s.ai;
    els.aiOff.hidden = !!s.ai;
    if (s.whisper) els.model.value = s.whisper;
    if (s.asr === 'tinyasr') $('model-label').textContent = 'Whisper de reserva (si falla TinyASR)';
  })
  .catch(() => {});
// A reload (or a shared link) continues with the job in the address.
if (location.hash.length > 1) follow(location.hash.slice(1));
