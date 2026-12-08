// X (Twitter) API v2 access for the CLI: OAuth 2.0 login (PKCE) and the user's bookmarks.
// Config: X_CLIENT_ID (and X_CLIENT_SECRET for "Web App" clients), X_REDIRECT_URI.
// Tokens are stored outside the project, in the cache directory (or X_TOKEN_FILE).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const API = process.env.X_API_BASE || 'https://api.x.com/2'; // override only for tests
const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
const SCOPES = 'tweet.read users.read bookmark.read offline.access';

export class XError extends Error {}

function xConfig() {
  const cacheDir = process.env.INSTRANSCRIPTION_CACHE || join(homedir(), '.cache', 'instranscription');
  return {
    clientId: (process.env.X_CLIENT_ID || '').trim(),
    clientSecret: (process.env.X_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.X_REDIRECT_URI || 'http://127.0.0.1:8765/callback').trim(),
    tokenFile: process.env.X_TOKEN_FILE || join(cacheDir, 'x-token.json'),
  };
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Token endpoint call. Public clients ("Native App") send client_id in the body;
// confidential clients ("Web App") authenticate with Basic auth.
async function tokenRequest(cfg, params) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams(params);
  if (cfg.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
  else body.set('client_id', cfg.clientId);
  const res = await fetch(`${API}/oauth2/token`, { method: 'POST', headers, body, signal: AbortSignal.timeout(30000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new XError(`X rechazó la autorización: ${data.error_description || data.error || `HTTP ${res.status}`}`);
  }
  return data;
}

async function saveToken(cfg, data, extra = {}) {
  const prev = existsSync(cfg.tokenFile) ? JSON.parse(await readFile(cfg.tokenFile, 'utf8')) : {};
  const token = {
    ...prev,
    ...extra,
    access_token: data.access_token,
    refresh_token: data.refresh_token || prev.refresh_token,
    expires_at: Date.now() + (data.expires_in || 7200) * 1000,
    scope: data.scope || prev.scope,
  };
  await mkdir(dirname(cfg.tokenFile), { recursive: true });
  await writeFile(cfg.tokenFile, JSON.stringify(token, null, 2), { mode: 0o600 });
  await chmod(cfg.tokenFile, 0o600);
  return token;
}

// Interactive: prints the authorization link, then reads back the address the browser
// ended on (the redirect page itself doesn't need to load: the code is in its URL).
export async function login({ log = console.error } = {}) {
  const cfg = xConfig();
  if (!cfg.clientId) throw new XError('Falta X_CLIENT_ID en .env (el Client ID de tu app en console.x.com).');
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(12));
  const url = `${AUTHORIZE_URL}?${new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: SCOPES,
    state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  })}`;
  log(`\n1. Abre este enlace en tu navegador (con tu cuenta de X) y pulsa "Autorizar":\n\n${url}\n`);
  log(`2. El navegador irá a ${cfg.redirectUri}?… y mostrará un error de conexión: es normal.`);
  log('   Copia la dirección completa de la barra del navegador y pégala aquí.\n');

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  let answer;
  try {
    answer = (await rl.question('Dirección: ')).trim();
  } finally {
    rl.close();
  }
  let code = answer, gotState = state;
  if (/^https?:\/\//.test(answer)) {
    const params = new URL(answer).searchParams;
    if (params.get('error')) throw new XError(`Autorización cancelada: ${params.get('error')}`);
    code = params.get('code');
    gotState = params.get('state');
  }
  if (!code) throw new XError('La dirección pegada no contiene el código de autorización.');
  if (gotState !== state) throw new XError('La dirección pegada es de otro intento de autorización. Repite --x-login.');

  const data = await tokenRequest(cfg, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: verifier,
  });
  let token = await saveToken(cfg, data);
  const me = await xGet('/users/me', {}, token);
  token = await saveToken(cfg, data, { user_id: me.data.id, username: me.data.username });
  return { username: token.username, tokenFile: cfg.tokenFile };
}

async function currentToken() {
  const cfg = xConfig();
  if (!existsSync(cfg.tokenFile)) throw new XError('No hay sesión de X. Ejecuta primero: instranscription --x-login');
  let token = JSON.parse(await readFile(cfg.tokenFile, 'utf8'));
  if (Date.now() > token.expires_at - 60000) token = await refresh(token);
  return token;
}

async function refresh(token) {
  const cfg = xConfig();
  if (!token.refresh_token) throw new XError('La sesión de X ha caducado. Ejecuta de nuevo: instranscription --x-login');
  try {
    // X rotates refresh tokens: the new one must be saved before anything else.
    return await saveToken(cfg, await tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: token.refresh_token }));
  } catch (err) {
    throw new XError(`${err.message}. Ejecuta de nuevo: instranscription --x-login`);
  }
}

// GET on the v2 API with the user's token. Refreshes once on 401 and waits out rate limits.
async function xGet(path, params = {}, token, { log = () => {} } = {}) {
  token ||= await currentToken();
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status === 401 && attempt === 0) { token = await refresh(token); continue; }
    if (res.status === 429) {
      const reset = Number(res.headers.get('x-rate-limit-reset')) * 1000;
      const wait = Math.min(Math.max((reset || Date.now() + 60000) - Date.now(), 5000), 15 * 60000);
      log(`X: límite de peticiones alcanzado; esperando ${Math.ceil(wait / 1000)}s…`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const detail = data.detail || data.title || data.errors?.[0]?.message || `HTTP ${res.status}`;
    if (res.status === 402) throw new XError(`X no tiene crédito para esta petición (${detail}). Revisa la facturación en console.x.com.`);
    if (res.status === 401 || res.status === 403) throw new XError(`X denegó el acceso (${detail}). Si cambiaste permisos de la app, repite --x-login.`);
    throw new XError(`Error de la API de X: ${detail}`);
  }
  throw new XError('La API de X sigue limitando las peticiones. Prueba más tarde.');
}

// Turns an API tweet (+ includes) into what the CLI needs: full text with real links,
// author and media with direct URLs (best MP4 for videos).
function normalize(tweet, users, media) {
  const author = users.get(tweet.author_id) || {};
  const long = tweet.note_tweet;
  let text = long?.text || tweet.text || '';
  const urls = long?.entities?.urls || tweet.entities?.urls || [];
  const links = [];
  for (const u of urls) {
    if (u.media_key) { text = text.replace(u.url, ''); continue; } // pic.x.com links to the attached media
    text = text.replace(u.url, u.expanded_url || u.url);
    if (u.expanded_url && !links.includes(u.expanded_url)) links.push(u.expanded_url);
  }
  // Media links without media_key (older payloads) are the trailing t.co after the text.
  if ((tweet.attachments?.media_keys || []).length) text = text.replace(/\s*https:\/\/t\.co\/\w+\s*$/, '');
  return {
    id: tweet.id,
    url: `https://x.com/${author.username || 'i'}/status/${tweet.id}`,
    author: { username: author.username || null, name: author.name || null },
    created_at: tweet.created_at || null,
    lang: tweet.lang || null,
    text: text.trim(),
    links,
    media: (tweet.attachments?.media_keys || []).map((k) => media.get(k)).filter(Boolean).map((m) => {
      const mp4 = (m.variants || []).filter((v) => v.content_type === 'video/mp4').sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0))[0];
      return {
        type: m.type, // photo | video | animated_gif
        url: m.type === 'photo' ? m.url : mp4?.url || null,
        preview: m.preview_image_url || null,
        duration: m.duration_ms ? m.duration_ms / 1000 : null,
        alt: m.alt_text || null,
      };
    }),
  };
}

// Newest bookmarks first. Stops paging at the first page that contains an id in `known`
// (everything after it was fetched on a previous run), unless `all` is set.
// The API returns at most the ~800 most recent bookmarks.
export async function fetchBookmarks({ known = new Set(), all = false, log = () => {} } = {}) {
  const token = await currentToken();
  const userId = token.user_id || (await xGet('/users/me', {}, token)).data.id;
  const posts = [];
  let pagination_token;
  for (let page = 1; ; page++) {
    const data = await xGet(`/users/${userId}/bookmarks`, {
      max_results: '100',
      expansions: 'author_id,attachments.media_keys',
      'tweet.fields': 'created_at,lang,entities,note_tweet,attachments',
      'user.fields': 'username,name',
      'media.fields': 'type,url,preview_image_url,variants,duration_ms,alt_text',
      ...(pagination_token ? { pagination_token } : {}),
    }, null, { log });
    const users = new Map((data.includes?.users || []).map((u) => [u.id, u]));
    const media = new Map((data.includes?.media || []).map((m) => [m.media_key, m]));
    const tweets = data.data || [];
    let reachedKnown = false;
    for (const t of tweets) {
      if (known.has(t.id)) { reachedKnown = true; continue; }
      posts.push(normalize(t, users, media));
    }
    log(`X: página ${page} de guardados, ${tweets.length} posts (${posts.length} nuevos en total).`);
    pagination_token = data.meta?.next_token;
    if (!pagination_token || (reachedKnown && !all)) break;
  }
  return posts;
}

// ---- single public posts (no login) ------------------------------------------------

export const X_URL = /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]+|i(?:\/web)?)\/status\/(\d+)/;

// Videos for transcription don't need the 25 Mbps master: best MP4 up to ~2.5 Mbps.
function pickMp4(variants = []) {
  const mp4 = variants.filter((v) => v.content_type === 'video/mp4').sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
  return (mp4.filter((v) => (v.bitrate || 0) <= 2_600_000).at(-1) || mp4[0])?.url || null;
}

// A post the way tweets embedded in other sites get it (cdn.syndication.twimg.com): public,
// free, no account. Long posts (note_tweet) come truncated there; if this machine has an X
// session (--x-login), the full text is read from the API instead (one billed post read).
export async function fetchPublicPost(url) {
  const id = url.match(X_URL)?.[1];
  if (!id) throw new XError('URL no válida. Usa el enlace de un post de x.com.');
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  const res = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=es&token=${token}`, {
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 404) throw new XError('Ese post no existe, se borró o es de una cuenta privada.');
  const t = await res.json().catch(() => null);
  if (!res.ok || !t || t.__typename === 'TweetTombstone') throw new XError(`X no devolvió el post (HTTP ${res.status}). Puede ser de una cuenta privada o tener restricciones de edad.`);

  let text = t.text || '';
  const [from, to] = t.display_text_range || [0, text.length];
  text = [...text].slice(from, to).join('');
  const links = [];
  for (const u of t.entities?.urls || []) {
    text = text.replace(u.url, u.expanded_url || u.url);
    if (u.expanded_url && !links.includes(u.expanded_url)) links.push(u.expanded_url);
  }
  const post = {
    id: t.id_str || id,
    url: `https://x.com/${t.user?.screen_name || 'i'}/status/${t.id_str || id}`,
    author: { username: t.user?.screen_name || null, name: t.user?.name || null },
    created_at: t.created_at || null,
    lang: t.lang || null,
    text: text.trim(),
    links,
    media: (t.mediaDetails || []).map((m) => ({
      type: m.type, // photo | video | animated_gif
      url: m.type === 'photo' ? m.media_url_https : pickMp4(m.video_info?.variants),
      preview: m.type === 'photo' ? null : m.media_url_https || null,
      duration: m.video_info?.duration_millis ? m.video_info.duration_millis / 1000 : null,
      alt: m.ext_alt_text || null,
    })),
    truncated: !!t.note_tweet,
  };
  if (post.truncated && existsSync(xConfig().tokenFile)) {
    try {
      const data = await xGet(`/tweets/${post.id}`, { 'tweet.fields': 'note_tweet,entities' });
      const full = data.data?.note_tweet;
      if (full?.text) {
        let long = full.text;
        for (const u of full.entities?.urls || []) {
          if (u.media_key) { long = long.replace(u.url, ''); continue; }
          long = long.replace(u.url, u.expanded_url || u.url);
          if (u.expanded_url && !post.links.includes(u.expanded_url)) post.links.push(u.expanded_url);
        }
        post.text = long.trim();
        post.truncated = false;
      }
    } catch {}
  }
  return post;
}

// Downloads a media file from X's CDN. Photos are requested at a moderate size,
// enough for reading text in screenshots without huge uploads to the AI.
export async function downloadMedia(m, outPath) {
  const url = m.type === 'photo' ? `${m.url}${m.url.includes('?') ? '&' : '?'}name=medium` : m.url;
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new XError(`No se pudo descargar ${m.type} (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(outPath, buf);
  return buf;
}
