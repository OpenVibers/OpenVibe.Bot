'use strict';
/**
 * GET /api/v1/feed/public (server/web/feed-source.js, openvibe-shared/feed-source; carried over from the draft #784):
 * Bot's newest listed robots as feed.item@1, the list Network's feed reads from every open site. Only a listed robot is
 * in it, newest listing first, each with a link to its page and a picture; ?limit= pages it; a whole list says so.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { normaliseItem } = require('openvibe-shared/feed-source');

const ORIGIN = 'https://openvibe.bot';

(async () => {
    const t = await boot({ openre: false, env: { BASE_URL: ORIGIN } });
    const alex = t.network.newUser('alex');
    const sam = t.network.newUser('sam');
    const get = (p, headers = {}) => fetch(t.base + p, { headers });

    const { robot: rover } = await t.robot(alex, { name: 'Arena rover', profile_id: 'sim.rover', access_policy: 'queue' });
    const { robot: car } = await t.robot(sam, { name: 'Garage car', profile_id: 'adeept.adr036' });
    const { robot: secret } = await t.robot(alex, { name: 'Kitchen secret', profile_id: 'sim.rover' });
    await t.domain.robots.setListed(rover.id, true);
    t.clock.offset += 60_000;
    await t.domain.robots.setListed(car.id, true);

    await check('feed/public: listed robots only, newest first, each with its page, a picture and its owner', async () => {
        const r = await get('/api/v1/feed/public');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'anyone may read it, no sign-in');
        assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
        assert.strictEqual(r.headers.get('set-cookie'), null);
        const text = await r.text();
        const body = JSON.parse(text);
        assert.strictEqual(body.site, 'bot', 'the id Network reads Bot under (its sites list: openvibe.bot)');
        assert.strictEqual(body.site_name, 'Bot');
        assert.ok(Number.isFinite(Date.parse(body.generated_at)));
        assert.deepStrictEqual(body.items.map((i) => i.id), [car.id, rover.id], 'newest listing first');
        const [first] = body.items;
        assert.strictEqual(first.type, 'robot');
        assert.strictEqual(first.kind, 'update');
        assert.strictEqual(first.title, 'Garage car');
        assert.strictEqual(first.text, 'Adeept ADR036 4WD Smart Car', 'the model, in words');
        assert.strictEqual(first.url, `${ORIGIN}/r/${car.id}`);
        assert.deepStrictEqual(first.actor, { subject: sam.subject });
        for (const item of body.items) {
            assert.match(item.picture, /^https:\/\/openvibe\.bot\/shared\/social\/bot\.jpg\?v=[0-9a-f]+$/, 'a JPEG Network can show');
            assert.deepStrictEqual(normaliseItem(item, { origin: ORIGIN }), item, 'every item is one the feed takes whole');
        }
        assert.ok(!text.includes(secret.id) && !text.includes('Kitchen secret'), 'a robot nobody listed stays out');
        assert.ok(!/device|credential|pairing|limits/.test(text), 'nothing behind the panel');
        assert.strictEqual(body.complete, true, 'fewer than the limit: every listed robot is here');
        assert.strictEqual(body.total, 2);

        const pic = await get(new URL(first.picture).pathname + new URL(first.picture).search);
        assert.strictEqual(pic.status, 200, 'the picture is served here');
        assert.match(pic.headers.get('content-type'), /^image\/jpeg/);

        const etag = r.headers.get('etag');
        assert.ok(etag);
        assert.strictEqual((await get('/api/v1/feed/public', { 'If-None-Match': etag })).status, 304);
    });

    await check('feed/public: ?limit= pages it, and a cut list is not whole', async () => {
        const body = await (await get('/api/v1/feed/public?limit=1')).json();
        assert.deepStrictEqual(body.items.map((i) => i.id), [car.id]);
        assert.strictEqual(body.complete, false, 'Network removes nothing a cut list leaves out');
    });

    await check('feed/public: a robot taken out of the directory leaves the list', async () => {
        await t.domain.robots.setListed(car.id, false);
        const body = await (await get('/api/v1/feed/public')).json();
        assert.deepStrictEqual(body.items.map((i) => i.id), [rover.id]);
        assert.strictEqual(body.complete, true);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
