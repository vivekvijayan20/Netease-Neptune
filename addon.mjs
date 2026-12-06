// Adapted from OpenTune's services/lossless-addon/worker.mjs. See LICENSE.
const NETEASE = 'https://music.163.com';
const METING = 'https://api.qijieya.cn/meting/';
const UA = 'Neptune-NetEase-Meting/1.0';
const MAX_JSON = 2 * 1024 * 1024;
const MAX_HEADER = 42;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept', 'Access-Control-Expose-Headers': 'Retry-After' };
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});
class SourceError extends Error {
  constructor(message, status = 502, retryAfter = null) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

const manifest = {
  id: 'org.opentune.netease.meting.local',
  name: 'Neptune - NetEase via Meting',
  version: '1.0.0',
  resources: ['search', 'stream'],
  allowDownloads: true,
  checkValidLossless: false,
  settings: [{ key: 'quality', default: 'best', options: [{ label: 'Verified FLAC', value: 'best' }] }],
};
function opaque(value) {
  return btoa(String.fromCharCode(...encoder.encode(JSON.stringify(value)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function unpack(value) {
  if (!/^[\w-]{1,1000}$/.test(value)) throw new SourceError('Invalid recording ID', 400);
  try { return JSON.parse(decoder.decode(Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)))); }
  catch { throw new SourceError('Invalid recording ID', 400); }
}
function text(value) { return typeof value === 'string' ? value.trim() : ''; }
function names(value) { return (Array.isArray(value) ? value : [value]).map(v => typeof v === 'string' ? v : v?.name || v?.displayName || '').filter(Boolean).join(', '); }
function neteaseMediaUrl(value, base) {
  let url;
  try { url = new URL(value, base); } catch { throw new SourceError('Invalid NetEase audio link'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(url.hostname === 'music.126.net' || url.hostname.endsWith('.music.126.net'))) {
    throw new SourceError('The source returned an unsupported audio host');
  }
  return url.toString();
}
/** Native FLAC STREAMINFO; never infer precision from file size or a requested tier. */
export function flacInfo(bytes) {
  if (bytes.length < 42 || decoder.decode(bytes.subarray(0, 4)) !== 'fLaC' ||
      (bytes[4] & 127) !== 0 || bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 34) {
    throw new SourceError('The source did not return a native FLAC file');
  }
  const b = bytes.subarray(8, 42);
  const sampleRate = b[10] * 4096 + b[11] * 16 + (b[12] >> 4);
  const channels = ((b[12] >> 1) & 7) + 1;
  const bitDepth = ((b[12] & 1) << 4 | b[13] >> 4) + 1;
  const samples = (b[13] & 15) * 2 ** 32 + b[14] * 2 ** 24 + b[15] * 2 ** 16 + b[16] * 256 + b[17];
  if (sampleRate < 8000 || sampleRate > 768000 || bitDepth < 8 || bitDepth > 32 || samples <= 0) {
    throw new SourceError('The source returned invalid or incomplete FLAC metadata');
  }
  return { sampleRate, bitDepth, channels, duration: samples / sampleRate };
}
async function readBounded(response, limit, prefix = false) {
  const reader = response.body?.getReader();
  if (!reader) throw new SourceError('The source returned an empty response');
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!prefix && size + value.length > limit) throw new SourceError('The source response exceeded the size limit');
      const chunk = value.subarray(0, limit - size); chunks.push(chunk); size += chunk.length;
      if (prefix && size >= limit) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
export function createAddon({ fetcher = fetch, now = Date.now } = {}) {
  const cache = new Map(), pending = new Map(), cooldown = new Map();
  function memo(key, ttl, fn) {
    const hit = cache.get(key);
    if (hit && hit.until > now()) return Promise.resolve(hit.value);
    if (pending.has(key)) return pending.get(key);
    const task = fn().then(value => {
      if (cache.size >= 100) cache.delete(cache.keys().next().value);
      cache.set(key, { until: now() + ttl, value }); return value;
    }).finally(() => pending.delete(key));
    pending.set(key, task); return task;
  }
  async function request(url, { media = false, signal, neteaseLink = false, neteaseMedia = false } = {}) {
    const host = new URL(url).host;
    const wait = Math.ceil(((cooldown.get(host) || 0) - now()) / 1000);
    if (wait > 0) throw new SourceError('Source rate limit: please retry later', 429, wait);
    const deadline = AbortSignal.timeout(15000);
    try {
      const options = { redirect: 'manual', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'User-Agent': UA, Accept: media ? 'audio/flac, application/octet-stream' : 'application/json',
          ...(media ? { Range: `bytes=0-${MAX_HEADER - 1}` } : {}) } };
      let address = neteaseMedia ? neteaseMediaUrl(url) : url;
      let r = await fetcher(address, options);
      // Only this source follows a discovered media location. Validate every
      // redirect before sending a request, and never send app proofs upstream.
      if (neteaseMedia) for (let hop = 0; r.status >= 300 && r.status < 400 && hop < 3; hop++) {
        const location = r.headers.get('Location'); await r.body?.cancel();
        if (!location) throw new SourceError('The source returned an empty audio redirect');
        address = neteaseMediaUrl(location, address); r = await fetcher(address, options);
      }
      if (r.status === 429) {
        const raw = r.headers.get('Retry-After');
        const numeric = raw && /^\d+$/.test(raw) ? Number(raw) : (Date.parse(raw || '') - now()) / 1000;
        const wait = Math.max(1, Math.min(3600, Math.ceil(Number.isFinite(numeric) ? numeric : 60)));
        cooldown.set(host, now() + wait * 1000); await r.body?.cancel();
        throw new SourceError('Source rate limit: please retry later', 429, wait);
      }
      if (neteaseLink && [301, 302, 303, 307, 308].includes(r.status)) {
        const location = r.headers.get('Location'); await r.body?.cancel();
        if (!location) throw new SourceError('The source returned an empty audio link');
        return neteaseMediaUrl(location, url);
      }
      if (![200, 206].includes(r.status)) {
        await r.body?.cancel();
        const message = r.status === 401 || r.status === 403 ? 'Source refused access' : 'Source request failed';
        throw new SourceError(`${message} (HTTP ${r.status})`, r.status === 404 ? 404 : 502);
      }
      if (neteaseLink) { await r.body?.cancel(); throw new SourceError('Meting did not return an available audio link', 404); }
      if (media && r.status === 206 && !/^bytes 0-\d+\/\d+$/.test(r.headers.get('Content-Range') || '')) {
        await r.body?.cancel(); throw new SourceError('The source returned an invalid byte range');
      }
      const bytes = await readBounded(r, media ? MAX_HEADER : MAX_JSON, media);
      if (media) return flacInfo(bytes);
      try { return JSON.parse(decoder.decode(bytes)); } catch { throw new SourceError('The source returned invalid JSON'); }
    } catch (e) {
      if (e instanceof SourceError) throw e;
      throw new SourceError(signal?.aborted || deadline.aborted ? 'Source request timed out' : 'Source network request failed', 503);
    }
  }
  async function searchNetease(q) {
    const params = new URLSearchParams({ s: q, type: '1', limit: '20' });
    const data = await request(`${NETEASE}/api/cloudsearch/pc?${params}`);
    if (data.code !== 200 || (!Array.isArray(data.result?.songs) && data.result?.songCount !== 0)) {
      throw new SourceError('NetEase returned an unavailable catalogue');
    }
    return (data.result.songs || []).slice(0, 20).flatMap(t => {
      if (!t) return [];
      const id = String(t.id || ''), title = text(t.name), artist = names(t.ar || t.artists);
      const duration = Number(t.dt || t.duration) / 1000;
      if (!/^[1-9][0-9]{0,15}$/.test(id) || !title || !artist || !(duration > 0 && duration <= 86400)) return [];
      return [{ id: opaque(['netease', id]), title, artist, duration,
        album: text(t.al?.name || t.album?.name), artworkURL: text(t.al?.picUrl || t.album?.picUrl).replace(/^http:\/\//, 'https://'),
        isrc: text(t.isrc), sourcePage: `${NETEASE}/song?id=${id}` }];
    });
  }

  async function resolve(token) {
    const id = unpack(token);
    if (!Array.isArray(id) || id.length !== 2 || id[0] !== 'netease' ||
        typeof id[1] !== 'string' || !/^[1-9][0-9]{0,15}$/.test(id[1])) {
      throw new SourceError('Invalid recording ID', 400);
    }
    const params = new URLSearchParams({ server: 'netease', type: 'url', id: id[1], br: '999000' });
    const url = await request(METING + '?' + params, { neteaseLink: true });
    const measured = await request(url, { media: true, neteaseMedia: true });
    return { url, codec: 'flac', format: 'flac', container: 'flac', manifest: 'none', encrypted: false, ...measured };
  }

  return async req => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    const url = new URL(req.url);
    try {
      if (url.pathname === '/manifest.json') return json(manifest);
      if (url.pathname === '/search') {
        const query = (url.searchParams.get('q') || '').trim();
        if (query.length > 200) return json({ error: 'Search is too long' }, 400);
        const tracks = query ? await memo('search:' + query, 60_000, () => searchNetease(query)) : [];
        return json({ tracks });
      }
      const match = /^\/stream\/([\w-]+)$/.exec(url.pathname);
      if (match) return json(await memo('stream:' + match[1], 30_000, () => resolve(match[1])));
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      if (!(e instanceof SourceError)) return json({ error: 'Invalid upstream response' }, 502);
      return json({ error: e.message }, e.status, e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {});
    }
  };
}
