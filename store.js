// Document store: Postgres when DATABASE_URL is set, otherwise a JSON file (local development only).
const fs = require('fs');
const path = require('path');

class FileStore {
  constructor(file) {
    this.file = file;
    this.docs = new Map();
    this.users = new Map();
    this.assets = new Map();
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); (j.docs || []).forEach(d => this.docs.set(d.path, d)); (j.users || []).forEach(u => this.users.set(u.id, u)); } catch (e) {}
    this.assetDir = file.replace(/\.json$/, '-assets'); fs.mkdirSync(this.assetDir, { recursive: true });
  }
  flush() { fs.writeFileSync(this.file, JSON.stringify({ docs: [...this.docs.values()], users: [...this.users.values()] })); }
  async init() {}
  async get(p) { return this.docs.get(p) || null; }
  async list(col, q = {}) {
    let rows = [...this.docs.values()].filter(d => d.collection === col);
    if (q.where) { const [f, op, v] = q.where; rows = rows.filter(d => cmp(d.data[f], op, v)); }
    if (q.orderBy) rows.sort((a, b) => ord(a.data[q.orderBy], b.data[q.orderBy]) * (q.dir === 'desc' ? -1 : 1));
    if (q.limit) rows = rows.slice(0, q.limit);
    return rows;
  }
  async set(p, col, data, ifVersion) {
    const cur = this.docs.get(p);
    if (ifVersion != null && (cur ? cur.version : 0) !== ifVersion) return { conflict: true, current: cur || null };
    const doc = { path: p, collection: col, data, version: (cur ? cur.version : 0) + 1, updatedAt: Date.now() };
    this.docs.set(p, doc); this.flush(); return { doc };
  }
  async del(p) { this.docs.delete(p); this.flush(); return {}; }
  async countUsers() { return this.users.size; }
  async userByName(n) { return [...this.users.values()].find(u => u.username.toLowerCase() === n.toLowerCase()) || null; }
  async userById(id) { return this.users.get(id) || null; }
  async listUsers() { return [...this.users.values()]; }
  async saveUser(u) { this.users.set(u.id, u); this.flush(); return u; }
  async putAsset(a, buf) { fs.writeFileSync(path.join(this.assetDir, a.id), buf); this.assets.set(a.id, a); fs.writeFileSync(path.join(this.assetDir, a.id + '.json'), JSON.stringify(a)); return a; }
  async getAsset(id) { try { const meta = JSON.parse(fs.readFileSync(path.join(this.assetDir, id + '.json'), 'utf8')); return { ...meta, buf: fs.readFileSync(path.join(this.assetDir, id)) }; } catch (e) { return null; } }
}

class PgStore {
  constructor(url) { const { Pool } = require('pg'); this.pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } }); }
  async init() {
    await this.pool.query(`create table if not exists documents(path text primary key, collection text not null, data jsonb not null, version int not null default 1, updated_at bigint not null);
      create index if not exists documents_collection on documents(collection);
      create table if not exists users(id text primary key, username text unique not null, name text not null, password_hash text not null, role text not null, dept text default '', active boolean default true, created_at bigint not null);
      create table if not exists assets(id text primary key, name text, content_type text, size int, uploaded_by text, created_at bigint, body bytea not null);`);
  }
  row(r) { return r ? { path: r.path, collection: r.collection, data: r.data, version: r.version, updatedAt: Number(r.updated_at) } : null; }
  async get(p) { const r = await this.pool.query('select * from documents where path=$1', [p]); return this.row(r.rows[0]); }
  async list(col, q = {}) {
    let rows = (await this.pool.query('select * from documents where collection=$1', [col])).rows.map(r => this.row(r));
    if (q.where) { const [f, op, v] = q.where; rows = rows.filter(d => cmp(d.data[f], op, v)); }
    if (q.orderBy) rows.sort((a, b) => ord(a.data[q.orderBy], b.data[q.orderBy]) * (q.dir === 'desc' ? -1 : 1));
    if (q.limit) rows = rows.slice(0, q.limit);
    return rows;
  }
  async set(p, col, data, ifVersion) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const cur = this.row((await client.query('select * from documents where path=$1 for update', [p])).rows[0]);
      if (ifVersion != null && (cur ? cur.version : 0) !== ifVersion) { await client.query('rollback'); return { conflict: true, current: cur }; }
      const version = (cur ? cur.version : 0) + 1, now = Date.now();
      await client.query('insert into documents(path,collection,data,version,updated_at) values($1,$2,$3,$4,$5) on conflict(path) do update set data=$3,version=$4,updated_at=$5', [p, col, data, version, now]);
      await client.query('commit');
      return { doc: { path: p, collection: col, data, version, updatedAt: now } };
    } catch (e) { await client.query('rollback'); throw e; } finally { client.release(); }
  }
  async del(p) { await this.pool.query('delete from documents where path=$1', [p]); return {}; }
  async countUsers() { return Number((await this.pool.query('select count(*) from users')).rows[0].count); }
  urow(r) { return r ? { id: r.id, username: r.username, name: r.name, passwordHash: r.password_hash, role: r.role, dept: r.dept, active: r.active, createdAt: Number(r.created_at) } : null; }
  async userByName(n) { return this.urow((await this.pool.query('select * from users where lower(username)=lower($1)', [n])).rows[0]); }
  async userById(id) { return this.urow((await this.pool.query('select * from users where id=$1', [id])).rows[0]); }
  async listUsers() { return (await this.pool.query('select * from users order by created_at')).rows.map(r => this.urow(r)); }
  async saveUser(u) { await this.pool.query('insert into users(id,username,name,password_hash,role,dept,active,created_at) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(id) do update set username=$2,name=$3,password_hash=$4,role=$5,dept=$6,active=$7', [u.id, u.username, u.name, u.passwordHash, u.role, u.dept || '', u.active !== false, u.createdAt]); return u; }
  async putAsset(a, buf) { await this.pool.query('insert into assets(id,name,content_type,size,uploaded_by,created_at,body) values($1,$2,$3,$4,$5,$6,$7)', [a.id, a.name, a.contentType, a.size, a.uploadedBy, a.createdAt, buf]); return a; }
  async getAsset(id) { const r = (await this.pool.query('select * from assets where id=$1', [id])).rows[0]; return r ? { id: r.id, name: r.name, contentType: r.content_type, size: r.size, buf: r.body } : null; }
}

function cmp(a, op, v) { switch (op) { case '==': return a === v; case '!=': return a !== v; case '<': return a < v; case '<=': return a <= v; case '>': return a > v; case '>=': return a >= v; case 'in': return Array.isArray(v) && v.includes(a); case 'array-contains': return Array.isArray(a) && a.includes(v); default: return true; } }
function ord(a, b) { if (a == null && b == null) return 0; if (a == null) return 1; if (b == null) return -1; return a > b ? 1 : a < b ? -1 : 0; }

module.exports = { open: () => process.env.DATABASE_URL ? new PgStore(process.env.DATABASE_URL) : new FileStore(path.join(__dirname, 'data', 'db.json')) };
