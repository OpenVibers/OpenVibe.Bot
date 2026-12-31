'use strict';
// The map's own Markdown twin: a crawler that names the Markdown form of the map (/llms.txt.md, or
// /llms.txt?format=markdown) gets the map, not the agent layer's "# Not found". The canonical address
// keeps answering text/plain, and every page twin keeps answering as before.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ openre: false });
    const get = (p) => fetch(t.base + p);
    try {
        await check('GET /llms.txt.md and /llms.txt?format=markdown: 200 text/markdown, the same map as /llms.txt', async () => {
            const plain = await get('/llms.txt');
            assert.strictEqual(plain.status, 200, '/llms.txt');
            assert.match(plain.headers.get('content-type') || '', /^text\/plain/, '/llms.txt stays plain text');
            const map = await plain.text();
            assert.ok(map.startsWith('# OpenVibe.Bot\n'), 'the map starts with the site name');

            for (const p of ['/llms.txt.md', '/llms.txt?format=markdown']) {
                const r = await get(p);
                assert.strictEqual(r.status, 200, `${p} answers`);
                assert.match(r.headers.get('content-type') || '', /^text\/markdown/, `${p} is Markdown`);
                assert.strictEqual(await r.text(), map, `${p} is the map itself`);
            }
        });

        await check('a page twin and a missing page are unchanged: /try.md answers, /nope.md is a 404', async () => {
            const twin = await get('/try.md');
            assert.strictEqual(twin.status, 200, '/try.md');
            assert.match(twin.headers.get('content-type') || '', /^text\/markdown/, '/try.md');
            assert.strictEqual((await get('/nope.md')).status, 404, '/nope.md');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
