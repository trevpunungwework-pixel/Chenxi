// Chenxi Compliance – standalone server. Own accounts, server-enforced roles, Postgres document store, SSE live updates.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const store = require('./store').open();

const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET not set: sessions will not survive a restart.');
const PORT = process.env.PORT || 3000;
const SECURE = process.env.NODE_ENV === 'production';
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cookieParser());
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });

/* ---------- auth ---------- */
const ROLES = ['approver', 'contributor', 'viewer'];
const LEVEL = { viewer: 'view', contributor: 'interact', approver: 'admin' };
const id = () => crypto.randomBytes(9).toString('base64url');
const token = u => jwt.sign({ sub: u.id, v: 1 }, SECRET, { expiresIn: '12h' });
const setCookie = (res, u) => res.cookie('cx', token(u), { httpOnly: true, sameSite: 'lax', secure: SECURE, maxAge: 12 * 3600e3 });
async function currentUser(req) {
  try { const t = req.cookies.cx; if (!t) return null; const p = jwt.verify(t, SECRET); const u = await store.userById(p.sub); return u && u.active !== false ? u : null; } catch (e) { return null; }
}
const attempts = new Map();
function throttle(key) { const now = Date.now(); const a = attempts.get(key) || []; const recent = a.filter(t => now - t < 15 * 60e3); attempts.set(key, recent); return recent.length >= 10; }
async function requireUser(req, res, next) { req.user = await currentUser(req); if (!req.user) return res.status(401).json({ error: 'not_signed_in' }); if (req.method !== 'GET' && req.get('x-requested-with') !== 'chenxi') return res.status(403).json({ error: 'bad_request' }); next(); }

/* ---------- rules (mirror of the artifact's declared rules) ---------- */
const RULES = [
  { path: '', read: 'view', write: 'admin' },
  { path: 'works', read: 'view', write: 'interact' },
  { path: 'incidents', read: 'view', write: 'interact' },
  { path: 'requests', read: 'view', write: 'admin' },
  { path: 'requests/{self}', read: 'view', write: 'interact' },
  { path: 'people', read: 'view', write: 'admin' },
  { path: 'people/{self}', read: 'view', write: 'interact' },
];
const RANK = { view: 0, interact: 1, admin: 2 };
function needed(docPath, uid, kind) {
  let best = null;
  for (const r of RULES) {
    const rp = r.path.replace('{self}', uid);
    if (rp === '' || docPath === rp || docPath.startsWith(rp + '/')) { if (!best || rp.length > best.rp.length) best = { rp, r }; }
  }
  return best.r[kind] || 'view';
}
const allowed = (u, docPath, kind) => RANK[LEVEL[u.role]] >= RANK[needed(docPath, u.id, kind)];
const okPath = p => /^[A-Za-z0-9_.~:@+-]+(\/[A-Za-z0-9_.~:@+-]+)*$/.test(p) && p.length < 1000;
const colOf = p => p.split('/').slice(0, -1).join('/');

/* ---------- live events ---------- */
const clients = new Set();
function broadcast(ev) { const s = `data: ${JSON.stringify(ev)}\n\n`; for (const c of clients) c.write(s); }
app.get('/api/events', requireUser, (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': ok\n\n'); clients.add(res); const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

/* ---------- documents ---------- */
app.get('/api/col', requireUser, async (req, res) => {
  const col = String(req.query.path || ''); if (!okPath(col) || col.split('/').length % 2 === 0) return res.status(400).json({ error: 'invalid_argument' });
  if (!allowed(req.user, col, 'read')) return res.json([]);
  const q = {}; if (req.query.orderBy) { q.orderBy = String(req.query.orderBy); q.dir = req.query.dir === 'desc' ? 'desc' : 'asc'; }
  if (req.query.limit) q.limit = Math.min(1000, Number(req.query.limit) || 100);
  if (req.query.where) { try { q.where = JSON.parse(String(req.query.where)); } catch (e) {} }
  const rows = await store.list(col, q); res.json(rows.map(d => ({ id: d.path.split('/').pop(), data: d.data, version: d.version })));
});
app.get('/api/doc', requireUser, async (req, res) => {
  const p = String(req.query.path || ''); if (!okPath(p) || p.split('/').length % 2) return res.status(400).json({ error: 'invalid_argument' });
  if (!allowed(req.user, p, 'read')) return res.json({ exists: false });
  const d = await store.get(p); res.json(d ? { exists: true, data: d.data, version: d.version } : { exists: false });
});
app.post('/api/doc', requireUser, async (req, res) => {
  const { op, path: p, data } = req.body || {};
  if (!okPath(p || '') || p.split('/').length % 2) return res.status(400).json({ error: 'invalid_argument' });
  if (!allowed(req.user, p, 'write')) return res.status(403).json({ error: 'invalid_argument', message: 'You don\'t have permission to do that.' });
  if (op === 'delete') { await store.del(p); broadcast({ op: 'delete', path: p }); return res.json({ ok: true }); }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return res.status(400).json({ error: 'invalid_argument' });
  if (JSON.stringify(data).length > 256 * 1024) return res.status(400).json({ error: 'invalid_argument', message: 'Document too large' });
  let body = data;
  if (op === 'update') { const cur = await store.get(p); if (!cur) return res.status(400).json({ error: 'invalid_argument', message: 'Document does not exist' }); body = { ...cur.data, ...data }; }
  const r = await store.set(p, colOf(p), body, null);
  broadcast({ op: 'set', path: p, data: r.doc.data, version: r.doc.version }); res.json({ version: r.doc.version });
});

/* ---------- users (who am I, directory) ---------- */
const pub = u => ({ id: u.id, name: u.name, role: u.role, dept: u.dept || '', avatarUrl: avatar(u.name) });
const avatar = n => { const i = (n || '?').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase(); return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="#b4522e"/><text x="16" y="21" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#fff">${i}</text></svg>`); };
app.get('/api/me', requireUser, (req, res) => res.json({ ...pub(req.user), canEdit: req.user.role === 'approver', canWrite: req.user.role !== 'viewer' }));
app.get('/api/users', requireUser, async (req, res) => { const q = String(req.query.q || '').toLowerCase(); const us = (await store.listUsers()).filter(u => u.active !== false && (!q || u.name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))); res.json(us.map(pub)); });

/* ---------- assets ---------- */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const TYPES = /^(image\/(png|jpeg|webp|gif)|application\/pdf|text\/(csv|plain)|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))$/;
app.post('/api/assets', requireUser, (req, res, next) => { if (req.user.role === 'viewer') return res.status(403).json({ error: 'invalid_argument' }); next(); }, upload.single('file'), async (req, res) => {
  const f = req.file; if (!f) return res.status(400).json({ error: 'bad_request' });
  if (!TYPES.test(f.mimetype)) return res.status(400).json({ error: 'unsupported_type', message: 'That file type is not accepted' });
  const a = { id: id(), name: f.originalname.slice(0, 200), contentType: f.mimetype, size: f.size, uploadedBy: req.user.id, createdAt: Date.now() };
  await store.putAsset(a, f.buffer); res.json({ id: a.id, url: '/_blob/' + a.id, sizeBytes: a.size, contentType: a.contentType });
});
app.get('/_blob/:id', async (req, res) => {
  const u = await currentUser(req); if (!u) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  const a = await store.getAsset(req.params.id); if (!a) return res.status(404).send('Not found');
  res.setHeader('Content-Type', a.contentType); res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(a.name)}"`); res.setHeader('Cache-Control', 'private, max-age=3600'); res.send(a.buf);
});

/* ---------- pages: login, setup, users ---------- */
const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} – Chenxi Compliance</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Source+Serif+4:opsz,wght@8..60,500&display=swap" rel="stylesheet"><style>
:root{color-scheme:light dark;--bg:light-dark(#faf9f5,#1a1918);--panel:light-dark(#fff,#232220);--ink:light-dark(#141413,#efede5);--mute:light-dark(#66655e,#a19f95);--line:light-dark(#e4e1d5,#36342f);--clay:light-dark(#b4522e,#e48d69);--bad:light-dark(#a3301f,#f19383)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 Inter,system-ui,sans-serif;min-height:100vh;display:grid;place-items:center;padding:20px}
h1{font-family:"Source Serif 4",Georgia,serif;font-weight:500;font-size:30px;margin:0 0 4px}p{color:var(--mute);margin:0 0 18px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:26px;width:min(420px,100%)}.wide{width:min(900px,100%)}
label{display:block;font-size:14px;font-weight:500;margin:12px 0 6px}input,select{width:100%;min-height:44px;border:1px solid var(--line);border-radius:10px;background:var(--bg);padding:8px 12px;font:inherit;color:inherit}
button{margin-top:18px;min-height:44px;width:100%;border-radius:10px;border:1px solid var(--ink);background:var(--ink);color:var(--bg);font:inherit;font-weight:500;cursor:pointer}button.ghost{background:none;color:var(--ink);border-color:var(--line);width:auto;padding:0 14px;margin:0;min-height:36px;font-size:14px}
.err{color:var(--bad);font-size:14px;margin-top:10px}.brand{display:flex;gap:10px;align-items:center;margin-bottom:18px}.brand b{font-family:"Source Serif 4",Georgia,serif;font-size:20px}
table{width:100%;border-collapse:collapse;font-size:14px;margin-top:10px}th{text-align:left;color:var(--mute);font-weight:500;font-size:13px;padding:10px 8px;border-bottom:1px solid var(--line)}td{padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:middle}
.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}a{color:var(--clay)}.top{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
</style></head><body><div class="card ${title === 'Users' ? 'wide' : ''}"><div class="brand"><svg width="34" height="34" viewBox="0 0 34 34"><rect width="34" height="34" rx="8" fill="var(--ink)"/><path d="M7 24 L14 12 L18 18 L21 14 L27 24 Z" fill="var(--clay)"/><circle cx="23" cy="10" r="2.4" fill="var(--bg)"/></svg><b>Chenxi</b></div>${body}</div></body></html>`;
const e = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

app.get('/setup', async (req, res) => { if (await store.countUsers()) return res.redirect('/login'); res.send(page('Set up', `<h1>Create the first approver</h1><p>This account manages everything. The page disappears once it exists.</p><form method="post"><label>Full name<input name="name" required maxlength="80"></label><label>Username<input name="username" required pattern="[A-Za-z0-9._-]{3,32}" autocomplete="username"></label><label>Password (12+ characters)<input type="password" name="password" required minlength="12" autocomplete="new-password"></label><button>Create account</button>${req.query.err ? `<p class="err">${e(req.query.err)}</p>` : ''}</form>`)); });
app.post('/setup', express.urlencoded({ extended: false }), async (req, res) => {
  if (await store.countUsers()) return res.redirect('/login');
  const { name, username, password } = req.body; if (!name || !/^[A-Za-z0-9._-]{3,32}$/.test(username || '') || (password || '').length < 12) return res.redirect('/setup?err=Check+the+fields');
  const u = { id: id(), username, name: name.slice(0, 80), passwordHash: await bcrypt.hash(password, 12), role: 'approver', dept: 'Admin', active: true, createdAt: Date.now() };
  await store.saveUser(u); setCookie(res, u); res.redirect('/');
});
app.get('/login', async (req, res) => { if (!(await store.countUsers())) return res.redirect('/setup'); if (await currentUser(req)) return res.redirect('/'); res.send(page('Sign in', `<h1>Sign in</h1><p>Chenxi Compliance</p><form method="post"><input type="hidden" name="next" value="${e(req.query.next || '/')}"><label>Username<input name="username" required autocomplete="username" autofocus></label><label>Password<input type="password" name="password" required autocomplete="current-password"></label><button>Sign in</button>${req.query.err ? `<p class="err">${e(req.query.err)}</p>` : ''}</form>`)); });
app.post('/login', express.urlencoded({ extended: false }), async (req, res) => {
  const key = req.ip + '|' + String(req.body.username || '').toLowerCase();
  if (throttle(key)) return res.redirect('/login?err=Too+many+attempts.+Try+again+in+15+minutes.');
  const u = await store.userByName(String(req.body.username || ''));
  const ok = u && u.active !== false && await bcrypt.compare(String(req.body.password || ''), u.passwordHash);
  if (!ok) { attempts.get(key).push(Date.now()); return res.redirect('/login?err=Wrong+username+or+password'); }
  setCookie(res, u); const next = String(req.body.next || '/'); res.redirect(next.startsWith('/') && !next.startsWith('//') ? next : '/');
});
app.get('/logout', (req, res) => { res.clearCookie('cx'); res.redirect('/login'); });
app.post('/logout', (req, res) => { res.clearCookie('cx'); res.redirect('/login'); });

async function requireApproverPage(req, res, next) { req.user = await currentUser(req); if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl)); if (req.user.role !== 'approver') return res.status(403).send(page('Users', '<h1>Approvers only</h1><p><a href="/">Back to the app</a></p>')); next(); }
app.get('/users', requireApproverPage, async (req, res) => {
  const us = await store.listUsers();
  res.send(page('Users', `<div class="top"><div><h1>Users</h1><p>Approvers change anything and approve. Contributors submit for approval. Viewers read.</p></div><a href="/">← Back to the app</a></div>
  <form method="post" action="/users"><div class="row"><label>Full name<input name="name" required maxlength="80"></label><label>Username<input name="username" required pattern="[A-Za-z0-9._-]{3,32}"></label><label>Temporary password (12+)<input name="password" required minlength="12" autocomplete="new-password"></label><label>Role<select name="role">${ROLES.map(r => `<option>${r}</option>`).join('')}</select></label><label>Department<select name="dept"><option></option>${['Admin', 'CSR', 'Mining & Technical Services', 'SHE', 'HR', 'Security'].map(d => `<option>${d}</option>`).join('')}</select></label></div><button style="width:auto;padding:0 18px">Add user</button>${req.query.err ? `<p class="err">${e(req.query.err)}</p>` : ''}</form>
  <table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Department</th><th>Status</th><th></th></tr></thead><tbody>${us.map(u => `<tr><td>${e(u.name)}</td><td>${e(u.username)}</td><td><form method="post" action="/users/${e(u.id)}/role" style="display:inline"><select name="role" onchange="this.form.submit()" ${u.id === req.user.id ? 'disabled' : ''}>${ROLES.map(r => `<option ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></form></td><td>${e(u.dept || '')}</td><td>${u.active === false ? 'Disabled' : 'Active'}</td><td style="white-space:nowrap">${u.id === req.user.id ? '' : `<form method="post" action="/users/${e(u.id)}/toggle" style="display:inline"><button class="ghost">${u.active === false ? 'Enable' : 'Disable'}</button></form> <form method="post" action="/users/${e(u.id)}/reset" style="display:inline" onsubmit="return confirm('Reset this password?')"><input type="hidden" name="password" value=""><button class="ghost" formaction="/users/${e(u.id)}/reset-prompt">Reset password</button></form>`}</td></tr>`).join('')}</tbody></table>`));
});
app.post('/users', requireApproverPage, express.urlencoded({ extended: false }), async (req, res) => {
  const { name, username, password, role, dept } = req.body;
  if (!name || !/^[A-Za-z0-9._-]{3,32}$/.test(username || '') || (password || '').length < 12 || !ROLES.includes(role)) return res.redirect('/users?err=Check+the+fields');
  if (await store.userByName(username)) return res.redirect('/users?err=That+username+is+taken');
  await store.saveUser({ id: id(), username, name: name.slice(0, 80), passwordHash: await bcrypt.hash(password, 12), role, dept: (dept || '').slice(0, 60), active: true, createdAt: Date.now() });
  res.redirect('/users');
});
app.post('/users/:id/role', requireApproverPage, express.urlencoded({ extended: false }), async (req, res) => { const u = await store.userById(req.params.id); if (u && u.id !== req.user.id && ROLES.includes(req.body.role)) { u.role = req.body.role; await store.saveUser(u); } res.redirect('/users'); });
app.post('/users/:id/toggle', requireApproverPage, async (req, res) => { const u = await store.userById(req.params.id); if (u && u.id !== req.user.id) { u.active = u.active === false; await store.saveUser(u); } res.redirect('/users'); });
app.post('/users/:id/reset-prompt', requireApproverPage, async (req, res) => { const u = await store.userById(req.params.id); if (!u) return res.redirect('/users'); res.send(page('Users', `<h1>Reset password</h1><p>${e(u.name)} (${e(u.username)})</p><form method="post" action="/users/${e(u.id)}/reset"><label>New temporary password (12+)<input type="password" name="password" required minlength="12" autocomplete="new-password"></label><button>Set password</button></form><p style="margin-top:14px"><a href="/users">Cancel</a></p>`)); });
app.post('/users/:id/reset', requireApproverPage, express.urlencoded({ extended: false }), async (req, res) => { const u = await store.userById(req.params.id); if (u && (req.body.password || '').length >= 12) { u.passwordHash = await bcrypt.hash(req.body.password, 12); await store.saveUser(u); } res.redirect('/users'); });
app.get('/password', async (req, res) => { const u = await currentUser(req); if (!u) return res.redirect('/login'); res.send(page('Password', `<h1>Change your password</h1><p>${e(u.name)}</p><form method="post"><label>Current password<input type="password" name="old" required autocomplete="current-password"></label><label>New password (12+)<input type="password" name="password" required minlength="12" autocomplete="new-password"></label><button>Change</button>${req.query.err ? `<p class="err">${e(req.query.err)}</p>` : ''}${req.query.ok ? '<p>Changed.</p>' : ''}</form><p style="margin-top:14px"><a href="/">Back to the app</a></p>`)); });
app.post('/password', express.urlencoded({ extended: false }), async (req, res) => { const u = await currentUser(req); if (!u) return res.redirect('/login'); if (!(await bcrypt.compare(String(req.body.old || ''), u.passwordHash))) return res.redirect('/password?err=Current+password+is+wrong'); if ((req.body.password || '').length < 12) return res.redirect('/password?err=Too+short'); u.passwordHash = await bcrypt.hash(req.body.password, 12); await store.saveUser(u); res.redirect('/password?ok=1'); });

/* ---------- app ---------- */
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
app.get('/', async (req, res) => { const u = await currentUser(req); if (!u) return res.redirect((await store.countUsers()) ? '/login' : '/setup'); res.setHeader('Cache-Control', 'no-store'); res.send(INDEX); });
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.get('/health', (req, res) => res.json({ ok: true }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'unavailable', message: err.message }); });

store.init().then(() => app.listen(PORT, () => console.log('Chenxi Compliance listening on ' + PORT))).catch(e => { console.error(e); process.exit(1); });
