'use strict';
// The gallery client (server/crowd/gallery.js) against OpenVibe.Design's contract: a share is POST
// /api/v1/gallery/listings with the person's own Bearer token and { document: bot.crowd-mixer@1, source: 'bot',
// source_id, remix_of? } (OpenVibe.Design server/elements/gallery.js validateMixer); a listing is read only when it is a
// published mixer with code. Design's refusal is passed on in its own words.
const assert = require('assert');
const { createMixerGallery } = require('../server/crowd/gallery');

(async () => {
    const calls = [];
    let reply = { status: 201, body: { id: 'del_1', slug: 'gentle' } };
    const fetchImpl = async (url, opts = {}) => {
        calls.push({ url: String(url), method: opts.method, auth: opts.headers && opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
    };
    const g = createMixerGallery({ config: { design: { url: 'http://design.test', publicUrl: 'https://openvibe.design' } }, fetchImpl, log: { warn() {} } });
    const mixer = { id: 'mix_abc123', name: 'Gentle', description: 'Half', source: 'function mix(){ return { axes: {} }; }', remix_of: null };

    const ok = await g.share({ token: 'person-token', mixer });
    assert.deepStrictEqual(ok, { ok: true, listing: { id: 'del_1', slug: 'gentle' } });
    assert.deepStrictEqual(calls[0], { url: 'http://design.test/api/v1/gallery/listings', method: 'POST', auth: 'Bearer person-token',
        body: { document: { mixer: 'bot.crowd-mixer@1', name: 'Gentle', description: 'Half', source: mixer.source }, source: 'bot', source_id: 'mix_abc123' } });
    await g.share({ token: 'person-token', mixer: { ...mixer, remix_of: 'del_orig1' } });
    assert.strictEqual(calls[1].body.remix_of, 'del_orig1', 'a copy from the gallery is shared back as its remix');

    reply = { status: 422, body: { detail: 'The mixer is not valid: A mixer\'s code defines mix(inputs, config, state).' } };
    assert.deepStrictEqual(await g.share({ token: 't', mixer }), { ok: false, status: 422, reason: 'The mixer is not valid: A mixer\'s code defines mix(inputs, config, state).' });
    assert.strictEqual((await g.share({ token: null, mixer })).status, 401, 'no token: nothing sent');
    const sent = calls.length;

    reply = { status: 200, body: { id: 'del_2', kind: 'mixer', status: 'published', document: { source: 'function mix(){}' } } };
    assert.strictEqual((await g.listing('del_2')).id, 'del_2');
    assert.strictEqual(calls[sent].url, 'http://design.test/api/v1/gallery/listings/del_2');
    reply = { status: 200, body: { id: 'del_3', kind: 'element', status: 'published', document: { look: {} } } };
    assert.strictEqual(await g.listing('del_3'), null, 'an element is not a mixer');
    reply = { status: 404, body: { code: 'gallery.missing' } };
    assert.strictEqual(await g.listing('del_4'), null);
    assert.strictEqual(await g.listing('../etc'), null, 'an id that is not one is never asked for');
    assert.strictEqual(g.url({ slug: 'gentle' }), 'https://openvibe.design/gallery/gentle');
    console.log('crowd gallery client: shares as the person, reads only published mixers');
})().catch((e) => { console.error(e); process.exit(1); });
