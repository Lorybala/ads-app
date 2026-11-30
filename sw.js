/* Service worker: quando la pagina chiede _blob/<id>, prende il file da assets/<id> del repository privato
   (con il token che la pagina gli passa) e lo tiene in cache. Le creative non cambiano mai, quindi la cache è per sempre. */
const CACHE = 'ads-assets-v1';
let cfg = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'cfg') {
    cfg = e.data;
    e.waitUntil(caches.open('ads-cfg').then(c => c.put('/cfg', new Response(JSON.stringify(cfg)))));
  }
});

async function getCfg() {
  if (cfg && cfg.token) return cfg;
  try { const r = await (await caches.open('ads-cfg')).match('/cfg'); if (r) cfg = await r.json(); } catch {}
  if (!cfg || !cfg.token) {
    for (const c of await self.clients.matchAll()) c.postMessage({ type: 'need-cfg' });
    await new Promise(r => setTimeout(r, 400));
  }
  return cfg;
}

function sniff(u8) {
  const s = (a, b) => String.fromCharCode(...u8.subarray(a, b));
  if (u8[0] === 0xff && u8[1] === 0xd8) return 'image/jpeg';
  if (u8[0] === 0x89 && s(1, 4) === 'PNG') return 'image/png';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'image/webp';
  if (s(0, 3) === 'GIF') return 'image/gif';
  if (s(4, 8) === 'ftyp') return 'video/mp4';
  if (u8[0] === 0x1a && u8[1] === 0x45) return 'video/webm';
  return 'application/octet-stream';
}

async function load(id, url) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url);
  if (hit) return hit;
  const c = await getCfg();
  if (!c || !c.token) return new Response('token mancante', { status: 401 });
  const r = await fetch(`${c.api}/repos/${c.repo}/contents/assets/${id}?ref=${c.branch}`, {
    headers: { Authorization: 'Bearer ' + c.token, Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '2022-11-28' }, cache: 'no-store',
  });
  if (!r.ok) return new Response('non trovato', { status: r.status });
  const buf = new Uint8Array(await r.arrayBuffer());
  const res = new Response(buf, { headers: { 'Content-Type': sniff(buf), 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes' } });
  await cache.put(url, res.clone());
  return res;
}

async function serve(req, id) {
  const url = new URL(req.url); url.search = '';
  const full = await load(id, url.href);
  const range = req.headers.get('range');
  if (!range || !full.ok) return full;
  // i video chiedono pezzi del file: rispondo con il pezzo richiesto
  const buf = await full.clone().arrayBuffer();
  const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
  const size = buf.byteLength;
  let start = m[1] ? +m[1] : 0, end = m[2] ? +m[2] : size - 1;
  if (!m[1] && m[2]) { start = size - +m[2]; end = size - 1; }
  end = Math.min(end, size - 1);
  if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(buf.slice(start, end + 1), { status: 206, headers: {
    'Content-Type': full.headers.get('Content-Type'), 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } });
}

self.addEventListener('fetch', e => {
  const m = /\/_blob\/([A-Za-z0-9_-]+)$/.exec(new URL(e.request.url).pathname);
  if (m && e.request.method === 'GET') e.respondWith(serve(e.request, m[1]));
});
