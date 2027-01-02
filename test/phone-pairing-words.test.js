'use strict';
// One source for the pairing explanation. Exercise the signed-in page, not only its template.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({});
    const user = t.network.newUser('reader');
    const headers = { Cookie: 'ov_token=' + t.network.signUser(user) };
    const read = () => t.call('GET', '/link/phone', { token: null, headers });
    const original = process.env.LINK_ANDROID_APK_URL;
    const get = globalThis.fetch;
    const calls = [];
    let answer = { text: 'Only <you> & your agents can use this computer.', links: [] };
    globalThis.fetch = (url, opts) => {
        if (String(url) !== t.network.url + '/api/v1/machines/pairing-words') return get(url, opts);
        calls.push(opts);
        return Promise.resolve(Response.json(answer, { status: answer ? 200 : 503 }));
    };
    try {
        delete process.env.LINK_ANDROID_APK_URL;
        await check('an unpublished app neither pairs nor reads pairing words', async () => {
            const r = await read();
            assert.equal(r.status, 200);
            assert.ok(r.text.includes('not published yet'));
            assert.equal(t.network.pairings.length, 0);
            assert.equal(calls.length, 0);
        });
        process.env.LINK_ANDROID_APK_URL = 'https://openvibe.link/test.apk';
        await check('the phone page reads the current public line without sending the pairing or account', async () => {
            const r = await read();
            assert.equal(r.status, 200);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].method || 'GET', 'GET');
            assert.equal(calls[0].body, undefined);
            const sent = new Headers(calls[0].headers);
            assert.ok(!sent.has('authorization') && !sent.has('cookie'));
            assert.ok(r.text.includes('Only &lt;you&gt; &amp; your agents can use this computer.'));
            assert.ok(r.text.includes('nothing on the phone is automated'));
            assert.ok(r.text.includes(t.network.pairings.at(-1).code));
        });
        await check('an unavailable explanation does not hide the phone code or repeat old words', async () => {
            answer = null;
            const r = await read();
            assert.equal(r.status, 200);
            assert.equal(calls.length, 2);
            assert.ok(r.text.includes(t.network.pairings.at(-1).code));
            assert.ok(!r.text.includes('Only &lt;you&gt;'));
        });
    } finally {
        globalThis.fetch = get;
        if (original === undefined) delete process.env.LINK_ANDROID_APK_URL;
        else process.env.LINK_ANDROID_APK_URL = original;
        await t.close();
    }
    done();
})().catch(e => { console.error(e); process.exit(1); });
