/* Archivio dell'app su GitHub.
   Sostituisce window.claude.use('db' | 'assets') di claude.ai con un repository privato:
   - ogni documento è un file JSON in db/<collezione>/<id>.json
   - ogni creativa caricata è un file in assets/<id>
   Il token GitHub resta solo in questo browser (localStorage) e va solo verso api.github.com. */
(() => {
  const CFG = {
    owner: 'Lorybala',
    repo: 'ads-app-dati',
    branch: 'main',
    api: ['localhost', '127.0.0.1'].includes(location.hostname) ? location.origin + '/api' : 'https://api.github.com',
  };
  const TOKEN_KEY = 'ads-gh-token';
  const R = `/repos/${CFG.owner}/${CFG.repo}`;
  const token = () => localStorage.getItem(TOKEN_KEY) || '';

  async function gh(path, opts = {}) {
    const res = await fetch(CFG.api + path, {
      ...opts,
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token(), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    });
    if (!res.ok) {
      let msg = ''; try { msg = (await res.json()).message || ''; } catch {}
      const e = new Error(msg || ('GitHub ' + res.status)); e.status = res.status; e.code = res.status === 401 ? 'bad_token' : res.status === 403 || res.status === 404 ? 'no_access' : 'github'; throw e;
    }
    return res.status === 204 ? null : res.json();
  }

  /* ---------- utilità ---------- */
  const te = new TextEncoder(), td = new TextDecoder();
  function b64FromBytes(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
  function bytesFromB64(b) { const s = atob(b.replace(/\n/g, '')); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
  const newId = (n = 20) => { const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; const r = crypto.getRandomValues(new Uint8Array(n)); return [...r].map(x => c[x % c.length]).join(''); };
  const hexId = () => [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
  const clone = o => o === undefined ? undefined : JSON.parse(JSON.stringify(o));

  /* cache dei documenti per sha del file: al riavvio si scaricano solo quelli cambiati */
  const CACHE_KEY = 'ads-doc-cache-v1';
  let blobCache = {};
  try { blobCache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { blobCache = {}; }
  let cacheTimer = null;
  function saveCache(keep) {
    clearTimeout(cacheTimer);
    cacheTimer = setTimeout(() => {
      const out = {}; for (const sha of keep) if (blobCache[sha] !== undefined) out[sha] = blobCache[sha];
      blobCache = out;
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(out)); } catch { try { localStorage.removeItem(CACHE_KEY); } catch {} }
    }, 800);
  }

  /* ---------- stato ---------- */
  const docs = new Map();       // 'groups/abc' -> oggetto
  const shas = new Map();       // 'db/groups/abc.json' -> sha del file su GitHub
  let head = null;              // ultimo commit letto
  const colL = new Map(), docL = new Map();
  let ready = null, status = { state: 'loading', error: null, lastSync: 0, pending: 0 };
  const statusL = new Set();
  const setStatus = p => { Object.assign(status, p); statusL.forEach(f => { try { f({ ...status }); } catch {} }); };

  function snapOf(col) {
    const pre = col + '/';
    const list = [...docs.entries()].filter(([k]) => k.startsWith(pre) && !k.slice(pre.length).includes('/'))
      .map(([k, v]) => ({ id: k.slice(pre.length), data: () => clone(v) }));
    return { docs: list, size: list.length, empty: !list.length };
  }
  function docSnap(path) { const v = docs.get(path); return { id: path.split('/').pop(), exists: v !== undefined, data: () => clone(v) }; }
  function emit(paths) {
    const cols = new Set([...paths].map(p => p.split('/').slice(0, -1).join('/')));
    for (const c of cols) (colL.get(c) || []).forEach(f => { try { f(snapOf(c)); } catch (e) { console.error(e); } });
    for (const p of paths) (docL.get(p) || []).forEach(f => { try { f(docSnap(p)); } catch (e) { console.error(e); } });
  }

  /* ---------- lettura ---------- */
  async function readTree() {
    const ref = await gh(`${R}/git/ref/heads/${CFG.branch}`);
    const sha = ref.object.sha;
    if (sha === head) return null;
    const commit = await gh(`${R}/git/commits/${sha}`);
    const tree = await gh(`${R}/git/trees/${commit.tree.sha}?recursive=1`);
    return { sha, entries: tree.tree.filter(e => e.type === 'blob') };
  }
  async function fetchDoc(sha) {
    if (blobCache[sha] !== undefined) return blobCache[sha];
    const b = await gh(`${R}/git/blobs/${sha}`);
    const txt = td.decode(bytesFromB64(b.content));
    const val = JSON.parse(txt);
    blobCache[sha] = val;
    return val;
  }
  async function pool(list, n, fn) { let i = 0; await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; await fn(list[k]); } })); }

  let syncing = null;
  function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        if (writeQ.size || flushing) return;          // le mie modifiche in corso hanno la precedenza
        const t = await readTree(); if (!t) { setStatus({ state: 'on', lastSync: Date.now() }); return; }
        const want = new Map(t.entries.filter(e => e.path.startsWith('db/') && e.path.endsWith('.json')).map(e => [e.path, e.sha]));
        const changed = new Set();
        await pool([...want.entries()].filter(([p, s]) => shas.get(p) !== s), 8, async ([p, s]) => {
          const v = await fetchDoc(s); const key = p.slice(3, -5);
          if (writeQ.has(key)) return;
          docs.set(key, v); shas.set(p, s); changed.add(key);
        });
        for (const p of [...shas.keys()]) if (!want.has(p)) { const key = p.slice(3, -5); if (writeQ.has(key)) continue; shas.delete(p); docs.delete(key); changed.add(key); }
        head = t.sha;
        saveCache(want.values());
        setStatus({ state: 'on', error: null, lastSync: Date.now() });
        if (changed.size) emit(changed);
      } catch (e) { setStatus({ state: status.state === 'loading' ? 'off' : status.state, error: e }); throw e; }
      finally { syncing = null; }
    })();
    return syncing;
  }

  /* ---------- scrittura: le modifiche vicine nel tempo vanno in un solo commit ---------- */
  const writeQ = new Map();     // chiave documento ('groups/x') o 'assets/x' -> { content, b64 } | null (= cancella)
  let flushing = null, flushTimer = null;
  function queue(key, val) { writeQ.set(key, val); setStatus({ pending: writeQ.size }); clearTimeout(flushTimer); flushTimer = setTimeout(() => flush().catch(() => {}), 350); return flush.lazy(); }
  flush.waiters = [];
  flush.lazy = () => new Promise((res, rej) => flush.waiters.push({ res, rej }));
  async function flush() {
    if (flushing) { await flushing.catch(() => {}); if (!writeQ.size) return; }
    if (!writeQ.size) return;
    const batch = new Map(writeQ); writeQ.clear();
    const waiters = flush.waiters.splice(0);
    flushing = (async () => {
      const blobs = new Map();
      for (const [key, v] of batch) {
        const path = key.startsWith('assets/') ? key : 'db/' + key + '.json';
        if (v === null) { blobs.set(path, null); continue; }
        const body = v.b64 ? { content: v.b64, encoding: 'base64' } : { content: v.text, encoding: 'utf-8' };
        const b = await gh(`${R}/git/blobs`, { method: 'POST', body: JSON.stringify(body) });
        blobs.set(path, b.sha);
      }
      for (let tries = 0; ; tries++) {
        const ref = await gh(`${R}/git/ref/heads/${CFG.branch}`);
        const parent = ref.object.sha;
        const pc = await gh(`${R}/git/commits/${parent}`);
        const tree = await gh(`${R}/git/trees`, { method: 'POST', body: JSON.stringify({ base_tree: pc.tree.sha, tree: [...blobs].map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })) }) });
        const what = [...batch.keys()].map(k => k.split('/')[0]); const n = batch.size;
        const msg = `app: ${n} ${n === 1 ? 'modifica' : 'modifiche'} (${[...new Set(what)].join(', ')})`;
        const c = await gh(`${R}/git/commits`, { method: 'POST', body: JSON.stringify({ message: msg, tree: tree.sha, parents: [parent] }) });
        try {
          await gh(`${R}/git/refs/heads/${CFG.branch}`, { method: 'PATCH', body: JSON.stringify({ sha: c.sha, force: false }) });
          for (const [path, sha] of blobs) { if (!path.startsWith('db/')) continue; if (sha) shas.set(path, sha); else shas.delete(path); }
          if (parent === head) head = c.sha;          // se nel frattempo il robot ha scritto, la prossima lettura lo vede
          break;
        } catch (e) {
          if (tries >= 4 || e.status !== 422) throw e;  // 422 = qualcuno ha scritto nel frattempo: riprovo sopra il suo commit
          await new Promise(r => setTimeout(r, 600 * (tries + 1)));
        }
      }
    })();
    try { await flushing; waiters.forEach(w => w.res()); setStatus({ pending: writeQ.size, error: null }); }
    catch (e) { waiters.forEach(w => w.rej(e)); setStatus({ pending: writeQ.size, error: e }); for (const k of batch.keys()) if (!k.startsWith('assets/')) { /* torno allo stato del server */ } setTimeout(() => { head = null; shas.clear(); sync().catch(() => {}); }, 500); throw e; }
    finally { flushing = null; if (writeQ.size) { clearTimeout(flushTimer); flushTimer = setTimeout(() => flush().catch(() => {}), 50); } }
  }

  function writeDoc(key, val) {
    if (val === null) docs.delete(key); else docs.set(key, clone(val));
    emit([key]);
    return queue(key, val === null ? null : { text: JSON.stringify(val, null, 1) });
  }

  /* ---------- interfaccia uguale a quella di claude.ai ---------- */
  function docRef(path) {
    return {
      id: path.split('/').pop(), path,
      async get() { await ready; return docSnap(path); },
      set(data) { return writeDoc(path, { ...data }); },
      update(part) { const cur = docs.get(path); if (cur === undefined) return Promise.reject(Object.assign(new Error('Documento non trovato: ' + path), { code: 'not_found' })); return writeDoc(path, { ...cur, ...part }); },
      delete() { return docs.has(path) ? writeDoc(path, null) : Promise.resolve(); },
      onSnapshot(cb, err) { if (!docL.has(path)) docL.set(path, new Set()); docL.get(path).add(cb); ready.then(() => cb(docSnap(path))).catch(e => err && err(e)); return () => docL.get(path).delete(cb); },
    };
  }
  function colRef(name) {
    return {
      doc(id) { return docRef(name + '/' + (id || newId())); },
      async get() { await ready; return snapOf(name); },
      onSnapshot(cb, err) { if (!colL.has(name)) colL.set(name, new Set()); colL.get(name).add(cb); ready.then(() => cb(snapOf(name))).catch(e => err && err(e)); return () => colL.get(name).delete(cb); },
    };
  }
  const db = { doc: docRef, collection: colRef };

  const assets = {
    async upload(blob, opts) {
      const id = hexId();
      const u8 = new Uint8Array(await blob.arrayBuffer());
      try { const c = await caches.open('ads-assets-v1'); await c.put(new Request(new URL('_blob/' + id, location.href).href), new Response(blob, { headers: { 'Content-Type': (opts && opts.type) || blob.type || 'application/octet-stream' } })); } catch {}
      await queue('assets/' + id, { b64: b64FromBytes(u8) });
      return { id, sizeBytes: u8.length, type: (opts && opts.type) || blob.type };
    },
    async delete(id) { if (!/^[a-zA-Z0-9_-]+$/.test(id)) return; try { const c = await caches.open('ads-assets-v1'); await c.delete(new URL('_blob/' + id, location.href).href); } catch {} return queue('assets/' + id, null); },
  };

  /* ---------- robot (GitHub Actions) ---------- */
  const robot = {
    async run(workflow, inputs) {
      await flush().catch(() => {}); await (flushing || Promise.resolve());
      return gh(`${R}/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: CFG.branch, inputs: inputs || {} }) });
    },
    async runs(n = 8) { const r = await gh(`${R}/actions/runs?per_page=${n}`); return (r.workflow_runs || []).map(x => ({ id: x.id, name: x.name, status: x.status, conclusion: x.conclusion, created: x.created_at, updated: x.updated_at, url: x.html_url, title: x.display_title })); },
  };

  /* ---------- service worker: serve le creative del repository privato agli <img>/<video> ---------- */
  async function startWorker() {
    if (!('serviceWorker' in navigator)) return;
    const reg = await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    const send = () => { const w = navigator.serviceWorker.controller || reg.active; if (w) w.postMessage({ type: 'cfg', token: token(), api: CFG.api, repo: `${CFG.owner}/${CFG.repo}`, branch: CFG.branch }); };
    send();
    navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'need-cfg') send(); });
    if (!navigator.serviceWorker.controller && !sessionStorage.getItem('ads-sw-reload')) { sessionStorage.setItem('ads-sw-reload', '1'); location.reload(); return new Promise(() => {}); }
  }

  async function start() {
    await startWorker();
    ready = sync();
    await ready;
    setInterval(() => { if (document.visibilityState === 'visible') sync().catch(() => {}); }, 30000);
    window.addEventListener('focus', () => sync().catch(() => {}));
  }

  async function checkToken(t) {
    const prev = token(); localStorage.setItem(TOKEN_KEY, t);
    try { const r = await gh(R); if (!r.permissions || !r.permissions.push) throw Object.assign(new Error('Il token non può scrivere nel repository ' + CFG.repo + '.'), { code: 'no_access' }); return true; }
    catch (e) { if (prev) localStorage.setItem(TOKEN_KEY, prev); else localStorage.removeItem(TOKEN_KEY); throw e; }
  }

  window.adsStore = {
    CFG, hasToken: () => !!token(), checkToken, start, robot, sync,
    logout() { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(CACHE_KEY); caches.delete('ads-assets-v1').catch(() => {}); location.reload(); },
    onStatus(f) { statusL.add(f); f({ ...status }); return () => statusL.delete(f); },
    use(name) { if (name === 'db') return Promise.resolve(db); if (name === 'assets') return Promise.resolve(assets); return Promise.reject(Object.assign(new Error('non disponibile'), { code: 'not_granted' })); },
  };
})();
