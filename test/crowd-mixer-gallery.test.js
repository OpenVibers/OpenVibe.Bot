'use strict';
// Crowd mixers on OpenVibe.Design's gallery (plan §H2 stage 3: "Mixers are shared on Design's gallery and remixed").
// A mixer whose code passed its replay is shared as its owner (their own token, document bot.crowd-mixer@1, source bot);
// its row then links to the listing, and new code clears that so the new version is shared again. "Use on your robot"
// (/mixers/from-design/<listing>) adds a copy to one of the person's crowd robots, naming the listing it came from; the
// copy must pass its own replay, and sharing it back names the original.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const LISTED = {
    id: 'del_majority01', slug: 'majority-vote', kind: 'mixer', status: 'published', name: 'Majority vote', summary: 'Votes win.',
    author: { name: 'maticus' },
    document: { mixer: 'bot.crowd-mixer@1', name: 'Majority vote', description: 'Votes win.', source: 'function mix(inputs) { return { axes: { throttle: inputs.length ? 0.4 : 0 } }; }' },
};

(async () => {
    const shared = [];
    const gallery = {
        share: async ({ token, mixer }) => {
            shared.push({ token, mixer: { id: mixer.id, name: mixer.name, source: mixer.source, remix_of: mixer.remix_of || null } });
            return { ok: true, listing: { id: `del_shared${shared.length}`, slug: `shared-${shared.length}` } };
        },
        listing: async (id) => (id === LISTED.id || id === LISTED.slug ? LISTED : null),
        url: (l) => `https://openvibe.design/gallery/${l.slug || l.id}`,
        urlOf: (id) => `https://openvibe.design/gallery/${id}`,
    };
    const t = await boot({ appOpts: { mixerGallery: gallery } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const tokenOf = new Map();
    const cookie = (user) => { const tok = tokenOf.get(user) || t.network.signUser(user); tokenOf.set(user, tok); return { Cookie: `ov_token=${tok}` }; };
    const get = (p, user) => fetch(t.base + p, { redirect: 'manual', headers: user ? cookie(user) : {} });
    const post = (p, user, form) => fetch(t.base + p, { method: 'POST', redirect: 'manual', body: new URLSearchParams(form).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(user ? cookie(user) : {}) } });

    const { robot } = await t.robot(alex, { name: 'Crowd rover', access_policy: 'crowd', limits: { crowd: { style: 'mixed', cap: 0.5 } } });
    const { robot: plain } = await t.robot(alex, { name: 'Private rover' });
    const { robot: bobs } = await t.robot(bob, { name: 'Bob rover', access_policy: 'crowd' });

    await check('share: only after a replay passed, as the owner with their own token; the row then links to the listing', async () => {
        assert.strictEqual((await post(`/robots/${robot.id}/mixers`, alex, { name: 'Gentle', description: 'Half of what they ask', source: 'function mix(inputs) { return { axes: { throttle: 0.2 } }; }' })).status, 303);
        const [m] = await t.domain.crowdMixers.list(robot.id);
        let html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.doesNotMatch(html, /Share on the gallery/, 'not before a replay');
        const early = await post(`/robots/${robot.id}/mixers/${m.id}/share`, alex, {});
        assert.strictEqual(early.status, 409);
        assert.match(await early.text(), /Replay it first/);
        assert.strictEqual(shared.length, 0);
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}/replay`, alex, {})).status, 303);
        html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, new RegExp(`/robots/${robot.id}/mixers/${m.id}/share"><button type="submit" class="quiet">Share on the gallery`));
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}/share`, bob, {})).status, 403, 'only the owner');
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}/share`, alex, {})).status, 303);
        assert.deepStrictEqual(shared.map((s) => [s.token, s.mixer.name, s.mixer.remix_of]), [[tokenOf.get(alex), 'Gentle', null]], 'the owner\'s own token');
        html = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(html, /href="https:\/\/openvibe\.design\/gallery\/del_shared1"[^>]*>On the gallery</);
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}/share`, alex, {})).status, 303);
        assert.strictEqual(shared.length, 1, 'shared once per version');
        // New code: off the gallery link until it is replayed and shared again.
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${m.id}`, alex, { name: 'Gentle', source: 'function mix() { return { axes: { throttle: 0.1 } }; }' })).status, 303);
        assert.strictEqual((await t.domain.crowdMixers.get(robot.id, m.id)).gallery_listing_id, null);
    });

    await check('Use on your robot: the listing, the person\'s crowd robots, and a copy that names where it came from', async () => {
        const signedOut = await get(`/mixers/from-design/${LISTED.id}`);
        assert.strictEqual(signedOut.status, 401);
        const html = await (await get(`/mixers/from-design/${LISTED.id}`, alex)).text();
        assert.match(html, /Majority vote/);
        assert.match(html, /by maticus/);
        assert.match(html, new RegExp(`<option value="${robot.id}">Crowd rover</option>`));
        assert.doesNotMatch(html, new RegExp(plain.id), 'a robot not steered by its crowd is not offered');
        assert.doesNotMatch(html, new RegExp(bobs.id), 'nor someone else\'s');
        assert.match(html, /inputs\.length \? 0\.4 : 0/, 'the code to read');
        assert.strictEqual((await get('/mixers/from-design/del_nothing', alex)).status, 404);
        assert.strictEqual((await post(`/mixers/from-design/${LISTED.id}`, alex, { robot: bobs.id })).status, 403, 'not onto someone else\'s robot');
        assert.strictEqual((await post(`/mixers/from-design/${LISTED.id}`, alex, { robot: plain.id })).status, 409);
        const made = await post(`/mixers/from-design/${LISTED.id}`, alex, { robot: robot.id });
        assert.strictEqual(made.status, 303);
        const copy = (await t.domain.crowdMixers.list(robot.id)).find((x) => x.name === 'Majority vote');
        assert.ok(copy, 'the copy is on the robot');
        assert.strictEqual(made.headers.get('location'), `/panel/${robot.id}#mixer-${copy.id}`);
        assert.deepStrictEqual([copy.remix_of, copy.source, copy.replay], [LISTED.id, LISTED.document.source, null], 'not replayed: it cannot drive yet');
        const page = await (await get(`/panel/${robot.id}`, alex)).text();
        assert.match(page, new RegExp(`href="https://openvibe.design/gallery/${LISTED.id}"[^>]*>from the gallery</a>`));
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${copy.id}/replay`, alex, {})).status, 303);
        assert.strictEqual((await post(`/robots/${robot.id}/mixers/${copy.id}/share`, alex, {})).status, 303);
        assert.strictEqual(shared.at(-1).mixer.remix_of, LISTED.id, 'shared back as a remix of the original');
    });

    await t.close();
    done();
})();
