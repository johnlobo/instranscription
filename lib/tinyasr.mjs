// Client for a local TinyASR service with an OpenAI-style API (TINYASR_URL, e.g. http://tinyasr:8080).
// Much lighter and faster than Whisper on CPU; lib/transcribe.mjs falls back to Whisper without it.

export const tinyasrUrl = () => (process.env.TINYASR_URL || '').replace(/\/+$/, '');

// Float32Array at 16 kHz mono -> 16-bit WAV.
export function toWav(audio) {
  const b = Buffer.alloc(44 + audio.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + audio.length * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(audio.length * 2, 40);
  for (let i = 0; i < audio.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, audio[i])) * 32767), 44 + i * 2);
  return b;
}

// language: ISO code or 'auto' (the service detects it). Returns { language, segments }.
export async function transcribeTinyasr(audio, language) {
  const form = new FormData();
  form.append('file', new Blob([toWav(audio)], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', 'tinyasr');
  form.append('language', language);
  form.append('response_format', 'verbose_json');
  const minutes = audio.length / 16000 / 60;
  const res = await fetch(`${tinyasrUrl()}/v1/audio/transcriptions`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(120_000 + minutes * 60_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Error ${res.status}`);
  return {
    language: data.language,
    segments: data.segments.map(({ start, end, text }) => ({ start, end, text: text.trim() })).filter((s) => s.text),
  };
}
