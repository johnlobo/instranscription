// LLM access shared by the web server and the CLI.
// Any OpenAI-compatible chat completions API (Gemini, OpenRouter, Ollama...),
// configured with AI_BASE_URL, AI_API_KEY and AI_MODEL (comma-separated fallbacks).

export class AIError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

// Read lazily so callers can load .env before first use.
export function aiConfig() {
  const baseUrl = (process.env.AI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
  const apiKey = (process.env.AI_API_KEY || process.env.GEMINI_API_KEY || '').trim().replace(/^["']|["']$/g, '');
  const models = (process.env.AI_MODEL || 'gemini-3.6-flash').split(',').map((m) => m.trim()).filter(Boolean);
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(baseUrl);
  // Per-request limit. Overloaded providers sometimes accept a request and never answer;
  // after this many seconds the next model is tried. Local models may need more.
  const timeoutMs = (Number(process.env.AI_TIMEOUT) || (isLocal ? 300 : 75)) * 1000;
  return { baseUrl, apiKey, models, model: models.join(', '), configured: !!apiKey || isLocal, timeoutMs };
}

let log = (msg) => console.warn(msg);
export function setAiLogger(fn) { log = fn; }

// Sends one chat completion. With `schema`, asks for JSON matching it; providers
// that reject json_schema get a retry with plain JSON mode (the schema is also in
// the prompt, so the answer keeps the same shape).
// Tries each configured model in turn while the provider reports it busy (429/5xx),
// in two rounds: overload spikes are often gone a few seconds later.
export async function chat(opts) {
  const cfg = aiConfig();
  if (!cfg.configured) throw new AIError('IA no configurada: pon tu clave en AI_API_KEY dentro de .env.', 503);
  let lastError;
  for (let round = 0; round < 2; round++) {
    if (round) await new Promise((r) => setTimeout(r, 4000));
    for (const model of cfg.models) {
      try {
        return { result: await chatWith(cfg, model, opts), model };
      } catch (err) {
        lastError = err;
        if (!err.retryable) throw err;
        log(`IA: ${model} no disponible (${err.message}); probando otro modelo.`);
      }
    }
  }
  throw lastError;
}

async function chatWith(cfg, model, { system, user, schema, temperature = 0.3 }) {
  const messages = [
    { role: 'system', content: schema ? `${system}\n\nResponde solo con un objeto JSON que cumpla este esquema:\n${JSON.stringify(schema)}` : system },
    { role: 'user', content: user },
  ];
  const formats = schema
    ? [{ type: 'json_schema', json_schema: { name: 'respuesta', strict: true, schema } }, { type: 'json_object' }]
    : [undefined];

  let lastError;
  for (const response_format of formats) {
    let res;
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({ model, messages, temperature, ...(response_format ? { response_format } : {}) }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') {
        throw Object.assign(new AIError(`${model} no respondió en ${cfg.timeoutMs / 1000}s`, 504), { retryable: true });
      }
      throw new AIError(`No se pudo conectar con ${cfg.baseUrl}: ${err.cause?.message || err.message}`);
    }
    let data;
    try {
      data = await res.json();
    } catch (err) {
      if (err.name === 'TimeoutError') {
        throw Object.assign(new AIError(`${model} no respondió en ${cfg.timeoutMs / 1000}s`, 504), { retryable: true });
      }
      data = {};
    }
    if (res.ok) {
      const content = data.choices?.[0]?.message?.content;
      // Empty answers happen sporadically (safety filters, overloaded models): try another model.
      if (typeof content !== 'string' || !content.trim()) throw Object.assign(new AIError(`${model} devolvió una respuesta vacía`), { retryable: true });
      return schema ? parseJson(content) : content.trim();
    }
    const detail = data.error?.message || data[0]?.error?.message || `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new AIError(`La clave de la IA no es válida o no tiene permiso (${detail}).`, 401);
    if (res.status === 429 || res.status >= 500) {
      throw Object.assign(
        new AIError(res.status === 429 ? 'Límite de uso de la IA alcanzado. Espera un momento y reintenta.' : `La IA está saturada ahora mismo (${detail})`, res.status === 429 ? 429 : 503),
        { retryable: true },
      );
    }
    if (res.status === 404) throw new AIError(`Modelo o dirección no encontrados (${model} en ${cfg.baseUrl}): ${detail}`);
    lastError = new AIError(`Error de la IA: ${detail}`);
    if (res.status !== 400) break; // only a 400 suggests the format option is unsupported
  }
  throw lastError;
}

function parseJson(text) {
  const cleaned = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{'), end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(cleaned.slice(start, end + 1)); } catch {}
    }
    throw new AIError('La IA devolvió un JSON no válido. Prueba de nuevo.');
  }
}

// Fills in defaults so a provider that ignores part of the schema can't break callers.
function normalizeAnalysis(a) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const str = (v) => (typeof v === 'string' ? v : '');
  return {
    summary: str(a?.summary),
    key_points: (Array.isArray(a?.key_points) ? a.key_points : []).map(str).filter(Boolean),
    key_moments: (Array.isArray(a?.key_moments) ? a.key_moments : [])
      .map((m) => ({ time: num(m?.time), title: str(m?.title), description: str(m?.description) }))
      .filter((m) => m.title)
      .sort((x, y) => x.time - y.time),
    concepts: (Array.isArray(a?.concepts) ? a.concepts : [])
      .map((c) => ({ term: str(c?.term), kind: str(c?.kind) || 'otro', time: num(c?.time), explanation: str(c?.explanation) }))
      .filter((c) => c.term),
  };
}

const ANALYSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'key_points', 'key_moments', 'concepts'],
  properties: {
    summary: { type: 'string', description: 'Resumen del vídeo en 2-4 frases.' },
    key_points: { type: 'array', items: { type: 'string' }, description: 'Ideas principales, una frase cada una.' },
    key_moments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['time', 'title', 'description'],
        properties: {
          time: { type: 'number', description: 'Segundo de inicio del momento, tomado de las marcas de la transcripción.' },
          title: { type: 'string' },
          description: { type: 'string' },
        },
      },
    },
    concepts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['term', 'kind', 'time', 'explanation'],
        properties: {
          term: { type: 'string', description: 'Nombre del elemento tal y como debería escribirse (corrige errores de transcripción).' },
          kind: { type: 'string', enum: ['persona', 'lugar', 'organización', 'producto', 'técnica', 'concepto', 'obra', 'otro'] },
          time: { type: 'number', description: 'Segundo en que se menciona por primera vez.' },
          explanation: { type: 'string', description: 'Explicación breve (1-3 frases) para alguien que no lo conoce.' },
        },
      },
    },
  },
};

const ANALYZE_SYSTEM = `Analizas transcripciones de vídeos cortos (reels de Instagram) para ayudar a quien los ve a entenderlos y repasarlos.

La transcripción viene de un modelo de reconocimiento de voz automático y puede tener palabras mal reconocidas. Cuando el contexto deje claro qué se quiso decir (nombres propios, términos técnicos o deportivos), usa la forma correcta en tu respuesta, sin comentar el error.

Escribe siempre en el idioma indicado por el usuario.

- summary: qué cuenta el vídeo y para quién es útil.
- key_points: entre 3 y 6 ideas, concretas y accionables cuando el vídeo es didáctico.
- key_moments: entre 3 y 8 momentos que alguien querría volver a ver (cambios de tema, demostraciones, la parte más importante). Usa los segundos exactos de las marcas de la transcripción. Ordénalos por tiempo.
- concepts: los elementos mencionados que un espectador podría no conocer y que merece la pena explicar: personas, marcas, técnicas, jerga, lugares, obras. Entre 0 y 10. No incluyas palabras comunes.`;

const EXPLAIN_SYSTEM = `Amplías información sobre un elemento mencionado en un vídeo corto, para alguien que acaba de verlo.

Responde con lo que sabes. Si el elemento es una persona, marca o producto concreto y no estás seguro de datos actuales, dilo en vez de inventar.

Responde en el idioma indicado, en texto plano (sin Markdown ni encabezados), en 2-4 párrafos cortos: qué es, por qué es relevante en el contexto del vídeo, y un dato o consejo útil para profundizar. No repitas la explicación breve que ya tiene el usuario.`;

const CONCEPTS_FIELD = ANALYSIS_SCHEMA.properties.concepts;

function normalizeImages(result) {
  const str = (v) => (typeof v === 'string' ? v : '');
  return (Array.isArray(result?.images) ? result.images : [])
    .map((im, i) => ({ index: Number(im?.index) || i + 1, description: str(im?.description), text: str(im?.text) }));
}

// For posts (X) without speech: text + attached images, no timeline.
const POST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'key_points', 'concepts', 'images'],
  properties: {
    summary: { type: 'string', description: 'Resumen de la publicación en 2-4 frases.' },
    key_points: { type: 'array', items: { type: 'string' }, description: 'Ideas principales, una frase cada una.' },
    concepts: CONCEPTS_FIELD,
    images: {
      type: 'array',
      description: 'Una entrada por imagen adjunta, en el mismo orden.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'description', 'text'],
        properties: {
          index: { type: 'number', description: 'Número de imagen, empezando en 1.' },
          description: { type: 'string', description: 'Qué muestra la imagen y qué aporta a la publicación.' },
          text: { type: 'string', description: 'Texto legible dentro de la imagen, transcrito; vacío si no hay.' },
        },
      },
    },
  },
};

const ANALYZE_POST_SYSTEM = `Analizas publicaciones guardadas de X (Twitter): su texto y las imágenes adjuntas, para que quien las guardó pueda entenderlas y repasarlas sin volver a abrirlas.

Escribe siempre en el idioma indicado por el usuario.

- summary: qué cuenta la publicación y por qué puede ser útil o interesante. Si el texto es corto, el resumen también.
- key_points: entre 1 y 6 ideas concretas. Si es un hilo o un tutorial, los pasos o argumentos principales.
- concepts: los elementos que un lector podría no conocer y merece la pena explicar: personas, marcas, herramientas, técnicas, jerga, obras. Entre 0 y 10. Usa time 0.
- images: describe cada imagen y transcribe el texto que contenga (capturas, gráficos, código, infografías), sin inventar lo que no se lea bien.`;

// -> { summary, key_points, key_moments: [], concepts, images, model }
// `images` are data: URLs (or https URLs the provider can fetch).
export async function analyzePost(text, { author = '', images = [], links = [], language = 'español' } = {}) {
  const content = [
    `Idioma de la respuesta: ${language}`,
    author && `Autor: ${author}`,
    links.length && `Enlaces de la publicación:\n${links.join('\n')}`,
    `Imágenes adjuntas: ${images.length}`,
    `<publicacion>\n${text || '(sin texto)'}\n</publicacion>`,
  ].filter(Boolean).join('\n\n');
  const { result, model } = await chat({
    system: ANALYZE_POST_SYSTEM,
    schema: POST_SCHEMA,
    user: images.length
      ? [{ type: 'text', text: content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))]
      : content,
  });
  return { ...normalizeAnalysis({ ...result, key_moments: [] }), images: normalizeImages(result), model };
}

export function transcriptText(segments) {
  return segments.map((s) => `[${Number(s.start).toFixed(1)}s] ${String(s.text).trim()}`).join('\n');
}

// -> { summary, key_points, key_moments, concepts, model } (+ images when given)
// `images`: data: URLs of photos shown alongside the video(s), e.g. in a carousel.
// Transcripts of several videos come merged on one timeline, each marked "(vídeo N)".
export async function analyze(segments, { meta = {}, language = 'español', images = [] } = {}) {
  const context = [
    meta.uploader && `Autor: ${meta.uploader}`,
    meta.description && `Texto de la publicación:\n${meta.description}`,
    meta.videos > 1 && `La publicación tiene ${meta.videos} vídeos; sus transcripciones van seguidas en una sola línea de tiempo y cada una empieza marcada con "(vídeo N)".`,
    images.length && `Imágenes adjuntas: ${images.length}. Descríbelas en "images".`,
  ].filter(Boolean).join('\n\n');
  const text = `Idioma de la respuesta: ${language}\n\n${context ? `${context}\n\n` : ''}<transcripcion>\n${transcriptText(segments)}\n</transcripcion>`;
  const schema = images.length
    ? { ...ANALYSIS_SCHEMA, required: [...ANALYSIS_SCHEMA.required, 'images'], properties: { ...ANALYSIS_SCHEMA.properties, images: POST_SCHEMA.properties.images } }
    : ANALYSIS_SCHEMA;
  const { result, model } = await chat({
    system: ANALYZE_SYSTEM,
    schema,
    user: images.length ? [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] : text,
  });
  return { ...normalizeAnalysis(result), ...(images.length ? { images: normalizeImages(result) } : {}), model };
}

// -> { text, model }
export async function explain(term, { explanation = '', segments = [], language = 'español' } = {}) {
  const { result, model } = await chat({
    system: EXPLAIN_SYSTEM,
    user: `Idioma de la respuesta: ${language}\n\nElemento: ${term}\nExplicación breve que ya tengo: ${String(explanation).slice(0, 1000)}\n\n<transcripcion>\n${transcriptText(segments)}\n</transcripcion>`,
  });
  // Strip Markdown emphasis some models add despite the instruction.
  return { text: result.replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#+\s*/gm, ''), model };
}
