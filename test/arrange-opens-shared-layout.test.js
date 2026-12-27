'use strict';
const assert = require('node:assert/strict');
const { readSharedLayout } = require('../server/web/layouts');
const surface = require('../server/web/surface');
const catalog = surface.controlsCatalog(require('../server/profiles/looi.json'));
const layout = surface.defaultLayout(catalog, 'phone');
const config = { network: { url: 'https://network.example' } };
const token = 'a'.repeat(32);
const link = 'https://network.example/layouts/s/' + token;
(async () => {
    assert.equal(typeof readSharedLayout, 'function', 'a shared link can be opened without saving a layout');
    const seen = [];
    const open = (url, source = layout, status = 200) => readSharedLayout({ config, catalog, device: 'phone', link: url,
        fetchImpl: async (url, init) => { seen.push({ url, init }); return { status, ok: status === 200, json: async () => ({ layout: source }) }; } });
    assert.deepEqual(await open(link), layout.parts);
    assert.equal(seen[0].url, 'https://network.example/api/v1/layouts/shared/' + token);
    assert.equal(seen[0].init.method, 'GET');
    assert.equal(seen[0].init.redirect, 'error');
    assert.equal(seen[0].init.credentials, 'omit');
    assert.deepEqual(seen[0].init.headers, { Accept: 'application/json' });
    for (const bad of [link.replace('network.example', 'elsewhere.example'), link.replace('/s/', '/private/'), link + '?other=1', link.replace('network.example', 'u@network.example')]) {
        await assert.rejects(open(bad), /Network layout link/);
    }
    assert.equal(seen.length, 1, 'bad links do not make a request');
    await assert.rejects(open(link, null, 404), /no longer available/);
    await assert.rejects(open(link, null, 503), /could not read/);
    await assert.rejects(open(link, { ...layout, device: 'computer' }), /not for this panel/);
    await assert.rejects(open(link, { ...layout, surface: 'bot.overlay' }), /not for this panel/);
    await assert.rejects(open(link, { ...layout, parts: [{ id: 'absent' }] }), /not for this panel/);
    console.log('arrange-opens-shared-layout: public read only; broken links and incompatible layouts refused');
})().catch((e) => { console.error(e); process.exitCode = 1; });
