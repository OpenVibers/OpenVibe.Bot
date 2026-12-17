'use strict';
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
(async () => {
  const t = await boot();
  try {
    const alex = t.network.newUser('alex');
    const cookie = { Cookie: `ov_token=${t.network.signUser(alex)}` };
    for (const p of ['/robots', '/models']) {
      await check(`${p} signed out names the sign-in gate`, async () => {
        const r = await fetch(t.base + p); assert.strictEqual(r.status, 200); const html = await r.text();
        assert.ok(html.includes('Sign in to submit a robot'));
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-cache');
        assert.match(r.headers.get('vary') || '', /Cookie/i);
      });
      await check(`${p} signed in shows Submit a robot`, async () => {
        const r = await fetch(t.base + p, { headers: cookie }); assert.strictEqual(r.status, 200); const html = await r.text();
        assert.ok(html.includes('Submit a robot') && !html.includes('Sign in to submit a robot'));
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-cache');
        assert.match(r.headers.get('vary') || '', /Cookie/i);
      });
    }
  } finally { await done(t); }
})().catch((e) => { console.error(e); process.exit(1); });
