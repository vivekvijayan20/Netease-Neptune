import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from './addon.mjs';
const req = path => new Request(`https://addon.example${path}`);
const json = (value, init) => new Response(JSON.stringify(value), init);
function flac({ rate = 96000, bits = 24, channels = 2, duration = 180 } = {}) {
  const b = new Uint8Array(42); b.set(new TextEncoder().encode('fLaC')); b[4] = 128; b[7] = 34;
  const view = new DataView(b.buffer);
  view.setBigUint64(18, BigInt(rate) << 44n | BigInt(channels - 1) << 41n | BigInt(bits - 1) << 36n | BigInt(rate * duration));
  return b;
}
test('NetEase resolves catalogue identity through Meting and reports measured quality only', async () => {
  const calls = [];
  const h = createAddon({ fetcher: async (url, options) => {
    calls.push({ url, options });
    const u = new URL(url);
    if (u.host === 'music.163.com') return json({ code: 200, result: { songs: [
      { id: 2726173581, name: '295', ar: [{ name: 'Sidhu Moose Wala' }], dt: 270000, hr: { br: 999000 }, al: { name: 'Moosetape' } },
      { id: '../bad', name: 'Invalid', ar: [{ name: 'Someone' }], dt: 1000 },
    ] } });
    if (u.host === 'api.qijieya.cn') {
      assert.equal(u.searchParams.get('id'), '2726173581'); assert.equal(u.searchParams.get('br'), '999000');
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { Location: 'https://m701.music.126.net/test.flac?signature=test-only' } });
    }
    assert.equal(u.host, 'm701.music.126.net'); assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Range, 'bytes=0-41'); assert.equal(options.headers.Authorization, undefined);
    return new Response(flac({ rate: 44100, bits: 16, duration: 270 }));
  } });
  const data = await (await h(req('/search?q=295'))).json(); assert.equal(data.tracks.length, 1);
  const t = data.tracks[0]; assert.equal(t.artist, 'Sidhu Moose Wala'); assert.equal(t.duration, 270);
  assert.equal(t.bitDepth, undefined); assert.equal(t.format, undefined);
  const response = await h(req(`/stream/${t.id}`)); assert.equal(response.status, 200);
  const stream = await response.json(); assert.equal(stream.bitDepth, 16); assert.equal(stream.sampleRate, 44100);
  assert.equal(stream.codec, 'flac'); assert.equal(stream.duration, 270); assert.equal(calls.length, 3);
  assert.equal((await h(req(`/monochrome/stream/${t.id}`))).status, 404);
});
test('NetEase rejects unrelated hosts, insecure links, credentials and redirect escapes before fetching them', async () => {
  const id = Buffer.from(JSON.stringify(['netease', '123'])).toString('base64url');
  for (const target of ['http://m701.music.126.net/x', 'https://127.0.0.1/x', 'https://music.126.net.evil.test/x', 'https://u:p@m701.music.126.net/x', 'https://m701.music.126.net:444/x']) {
    let calls = 0;
    const h = createAddon({ fetcher: async () => { calls++; return new Response(null, { status: 302, headers: { Location: target } }); } });
    assert.equal((await h(req(`/stream/${id}`))).status, 502); assert.equal(calls, 1);
  }
  let calls = 0;
  const h = createAddon({ fetcher: async () => { calls++; return new Response(null, { status: 302, headers: { Location: calls === 1 ? 'https://m701.music.126.net/file' : 'https://localhost/private' } }); } });
  assert.equal((await h(req(`/stream/${id}`))).status, 502); assert.equal(calls, 2);
});
test('NetEase does not label MP3/HTML as FLAC and preserves resolver refusal and cooldown', async () => {
  const id = Buffer.from(JSON.stringify(['netease', '123'])).toString('base64url');
  const h = createAddon({ fetcher: async url => url.includes('api.qijieya.cn')
    ? new Response(null, { status: 302, headers: { Location: 'https://m701.music.126.net/file' } })
    : new Response('ID3-not-lossless') });
  const r = await h(req(`/stream/${id}`)); assert.equal(r.status, 502); assert.match((await r.json()).error, /native FLAC/);
  let calls = 0;
  const limited = createAddon({ fetcher: async () => { calls++; return new Response('', { status: 429, headers: { 'Retry-After': '60' } }); } });
  assert.equal((await limited(req(`/stream/${id}`))).status, 429);
  assert.equal((await limited(req(`/stream/${id}`))).status, 429); assert.equal(calls, 1);
  const denied = createAddon({ fetcher: async () => new Response('', { status: 403 }) });
  assert.match((await (await denied(req(`/stream/${id}`))).json()).error, /refused access/);
  const empty = createAddon({ fetcher: async () => json({ code: 200, result: { songCount: 0 } }) });
  assert.deepEqual((await (await empty(req('/search?q=missing'))).json()).tracks, []);
});


test('manifest works offline and empty searches do not call providers', async () => {
  const handle = createAddon({ fetcher: () => { throw Error('Unexpected network request'); } });
  const manifest = await (await handle(req('/manifest.json'))).json();
  assert.deepEqual(manifest.resources, ['search', 'stream']);
  assert.equal(manifest.settings[0].default, 'best');
  assert.deepEqual(await (await handle(req('/search?q='))).json(), { tracks: [] });
});
