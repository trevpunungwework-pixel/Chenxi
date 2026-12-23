// Loads the sample records (marked sample:true) plus the six sites and default settings. Safe to run once on a fresh database.
const fs = require('fs'), path = require('path');
const store = require('./store').open();
(async () => {
  await store.init();
  const dir = path.join(__dirname, 'seed'); let n = 0;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const [col, id] = f.replace(/\.json$/, '').split('__'); const p = col + '/' + id;
    if (await store.get(p)) continue;
    await store.set(p, col, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), null); n++;
  }
  if (!(await store.get('settings/config'))) { await store.set('settings/config', 'settings', { rate: null, fourEyes: false, ...(process.env.APP_URL ? { appUrl: process.env.APP_URL } : {}) }, null); n++; }
  console.log('Seeded ' + n + ' documents'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
