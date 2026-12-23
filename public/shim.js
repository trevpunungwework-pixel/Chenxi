// Provides window.claude.use() for the standalone server, with the same shape the claude.ai runtime offers.
(() => {
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'chenxi' };
  const err = (code, message) => Object.assign(new Error(message || code), { code });
  async function call(method, url, body) {
    const r = await fetch(url, { method, headers: H, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    if (r.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.hash); throw err('revoked', 'Signed out'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw err(j.error || 'unavailable', j.message);
    return j;
  }
  const snap = (id, d) => ({ id, exists: !!d, data: () => d ? Object.freeze({ ...d.data }) : undefined, metadata: { fromCache: false, hasPendingWrites: false } });

  /* live updates: one event stream, listeners per collection */
  const colListeners = new Map(), docListeners = new Map(), cache = new Map();
  let es = null;
  function stream() {
    if (es) return;
    es = new EventSource('/api/events');
    es.onmessage = ev => {
      const m = JSON.parse(ev.data), col = m.path.split('/').slice(0, -1).join('/'), id = m.path.split('/').pop();
      const c = cache.get(col); if (c) { if (m.op === 'delete') c.delete(id); else c.set(id, { data: m.data, version: m.version }); (colListeners.get(col) || []).forEach(f => f()); }
      (docListeners.get(m.path) || []).forEach(f => f(m.op === 'delete' ? null : { data: m.data, version: m.version }));
    };
    es.onerror = () => { setTimeout(() => { if (es && es.readyState === 2) { es = null; stream(); } }, 5000); };
  }
  async function load(col) { if (!cache.has(col)) { const rows = await call('GET', '/api/col?path=' + encodeURIComponent(col)); cache.set(col, new Map(rows.map(r => [r.id, { data: r.data, version: r.version }]))); } return cache.get(col); }
  function apply(rows, q) {
    let out = [...rows];
    for (const [f, op, v] of q.where) out = out.filter(([, d]) => cmp(d.data[f], op, v));
    if (q.orderBy) out.sort((a, b) => ord(a[1].data[q.orderBy], b[1].data[q.orderBy]) * (q.dir === 'desc' ? -1 : 1));
    if (q.limit) out = out.slice(0, q.limit);
    return out.map(([id, d]) => snap(id, d));
  }
  const cmp = (a, op, v) => ({ '==': a === v, '!=': a !== v, '<': a < v, '<=': a <= v, '>': a > v, '>=': a >= v, in: Array.isArray(v) && v.includes(a), 'array-contains': Array.isArray(a) && a.includes(v) })[op] ?? true;
  const ord = (a, b) => a == null && b == null ? 0 : a == null ? 1 : b == null ? -1 : a > b ? 1 : a < b ? -1 : 0;
  const qsnap = docs => ({ docs, size: docs.length, empty: !docs.length, docChanges: () => docs.map((d, i) => ({ type: 'added', doc: d, oldIndex: -1, newIndex: i })), metadata: { fromCache: false, hasPendingWrites: false } });

  function query(col, q) {
    const self = {
      where: (f, op, v) => query(col, { ...q, where: [...q.where, [f, op, v]] }),
      orderBy: (f, dir) => query(col, { ...q, orderBy: f, dir: dir || 'asc' }),
      limit: n => query(col, { ...q, limit: n }),
      get: async () => { if (q.where.length || q.limit) { const p = new URLSearchParams({ path: col }); if (q.orderBy) { p.set('orderBy', q.orderBy); p.set('dir', q.dir); } if (q.limit) p.set('limit', q.limit); if (q.where[0]) p.set('where', JSON.stringify(q.where[0])); const rows = await call('GET', '/api/col?' + p); return qsnap(rows.map(r => snap(r.id, { data: r.data, version: r.version }))); } return qsnap(apply([...(await load(col))], q)); },
      onSnapshot: (next, error) => { let on = true; const fire = () => { if (on) next(qsnap(apply([...cache.get(col)], q))); }; load(col).then(() => { stream(); if (!colListeners.has(col)) colListeners.set(col, []); colListeners.get(col).push(fire); fire(); }).catch(e => error && error(e)); return () => { on = false; const l = colListeners.get(col) || []; const i = l.indexOf(fire); if (i >= 0) l.splice(i, 1); }; },
      doc: id => doc(col + '/' + (id || Math.random().toString(36).slice(2, 11) + Date.now().toString(36))),
      add: async data => { const d = self.doc(); await d.set(data); return d; },
      path: col,
    };
    return self;
  }
  function doc(p) {
    const parts = p.split('/'); if (parts.length % 2) throw new TypeError('Document path needs an even number of segments: ' + p);
    return {
      id: parts[parts.length - 1], path: p,
      get: async () => { const j = await call('GET', '/api/doc?path=' + encodeURIComponent(p)); return snap(parts[parts.length - 1], j.exists ? { data: j.data, version: j.version } : null); },
      set: data => call('POST', '/api/doc', { op: 'set', path: p, data }).then(() => {}),
      update: data => call('POST', '/api/doc', { op: 'update', path: p, data }).then(() => {}),
      delete: () => call('POST', '/api/doc', { op: 'delete', path: p }).then(() => {}),
      acquire: async () => ({ acquired: true }),
      onSnapshot: (next, error) => { let on = true; const fire = d => { if (on) next(snap(parts[parts.length - 1], d)); }; call('GET', '/api/doc?path=' + encodeURIComponent(p)).then(j => { stream(); if (!docListeners.has(p)) docListeners.set(p, []); docListeners.get(p).push(fire); fire(j.exists ? { data: j.data, version: j.version } : null); }).catch(e => error && error(e)); return () => { on = false; }; },
      collection: sub => query(p + '/' + sub, { where: [] }),
    };
  }
  const db = { collection: col => { if (col.split('/').length % 2 === 0) throw new TypeError('Collection path needs an odd number of segments: ' + col); return query(col, { where: [] }); }, doc };

  let mePromise = null; const me = () => mePromise || (mePromise = call('GET', '/api/me'));
  const user = {
    isOwner: async () => (await me()).canEdit, canEdit: async () => (await me()).canEdit,
    can: async n => n === 'data.write' ? (await me()).canWrite : n === 'assets.write' ? (await me()).canWrite : (await me()).canEdit,
    id: async () => (await me()).id, me: async () => { const m = await me(); return { id: m.id, name: m.name, avatarUrl: m.avatarUrl, color: '#b4522e', email: null, isOwner: m.canEdit, canEdit: m.canEdit }; },
    name: async () => (await me()).name, avatarUrl: async () => (await me()).avatarUrl, email: async () => null,
    profiles: async ids => { const list = await users(); const out = {}; for (const i of [].concat(ids)) { const u = list.find(x => x.id === i); out[i] = { id: i, name: u ? u.name : '', avatarUrl: u ? u.avatarUrl : '', color: '#b4522e', email: null, isMe: false, guest: false, roles: null }; } return out; },
    search: async q => (await users()).filter(u => !q || u.name.toLowerCase().includes(q.toLowerCase())).slice(0, 8).map(u => ({ ...u, color: '#b4522e', email: null, isMe: false, guest: false, roles: null })),
  };
  let usersCache = null, usersAt = 0; async function users() { if (!usersCache || Date.now() - usersAt > 60000) { usersCache = await call('GET', '/api/users'); usersAt = Date.now(); } return usersCache; }

  const assets = {
    upload: async blob => { const fd = new FormData(); fd.append('file', blob, blob.name || 'file'); const r = await fetch('/api/assets', { method: 'POST', body: fd, headers: { 'X-Requested-With': 'chenxi' }, credentials: 'same-origin' }); const j = await r.json().catch(() => ({})); if (!r.ok) throw err(j.error || 'unavailable', j.message); return j; },
    list: async () => ({ assets: [], usage: {} }), delete: async () => {},
  };
  const downloads = { save: async ({ filename, data }) => { const blob = data instanceof Blob ? data : new Blob([data]); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); return { status: 'saved' }; } };

  const caps = { db, user, assets, downloads };
  window.claude = { use: async name => (await me().then(m => m.canWrite || name !== 'assets' ? caps[name] || null : null)) };
  window.__standalone = true;
})();
