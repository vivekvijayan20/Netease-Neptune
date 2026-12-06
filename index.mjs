import { createAddon } from '../addon.mjs';

// Created once per warm serverless instance, so the 30s/60s in-memory caches
// and rate-limit cooldowns survive between requests on the same instance.
const handle = createAddon();

export default async function handler(req, res) {
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const url = new URL(req.url, `https://${host}`);
    // vercel.json rewrites every path to /api?__p=<original path>
    const path = url.searchParams.get('__p');
    url.searchParams.delete('__p');
    if (path !== null) url.pathname = '/' + path.replace(/^\/+/, '');

    const response = await handle(new Request(url, { method: req.method }));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.statusCode = 400;
    res.end('Invalid request');
  }
}
