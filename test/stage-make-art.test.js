'use strict';
// Make art on the Stage page (plan 368: generated game art needs the owner's switch, an approved model and a budget, and
// a plain "off" when it cannot run). OpenVibe.Design's GET /api/v1/stage-art decides; Bot only asks. The editor shows
// "Make art" on a plain yes and the reason in words otherwise. Design down or a broken answer is a no. Only the robot's
// owner asks, and nothing is made or spent.
//
//   node test/stage-make-art.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { createStageGallery } = require('../server/stage/gallery');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');

(async () => {
    // Design's answer, as a fetch stand-in: what Bot asked for, and what it was told.
    const asked = [];
    let answer = () => ({ status: 200, body: { available: false, code: 'off', reason: 'Generated Stage art is off.' } });
    const fetchImpl = async (url, opts = {}) => {
        asked.push({ url: String(url), method: opts.method, headers: opts.headers || {} });
        const a = answer();
        if (a.throws) throw new Error(a.throws);
        return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json' } });
    };
    const design = createStageGallery({ config: { design: { url: 'https://design.test', publicUrl: 'https://openvibe.design' } }, fetchImpl, log: { warn() {} } });

    await check('it asks Design\'s Stage art gate, with no one\'s token', async () => {
        asked.length = 0;
        await design.art();
        assert.deepStrictEqual(asked.map((a) => [a.method, a.url]), [['GET', 'https://design.test/api/v1/stage-art']]);
        assert.ok(!asked[0].headers.Authorization, 'a public question: no person\'s token');
    });

    await check('a plain yes is available; a no carries Design\'s code and reason', async () => {
        answer = () => ({ status: 200, body: { available: true, model: 'should-not-pass', budget: 5 } });
        assert.deepStrictEqual(await design.art(), { available: true });
        for (const [code, reason] of [['off', 'Generated Stage art is off.'], ['no_model', 'No image model is approved for Stage art.'], ['no_budget', 'Stage art has no budget.'], ['budget_spent', 'Today\u2019s Stage art budget is spent.']]) {
            answer = () => ({ status: 200, body: { available: false, code, reason } });
            assert.deepStrictEqual(await design.art(), { available: false, code, reason });
        }
    });

    await check('Design down, an error, or a broken answer is a no, said plainly', async () => {
        for (const a of [{ throws: 'connect ECONNREFUSED' }, { status: 503, body: { available: true } }, { status: 200, body: 'not json' }, { status: 200, body: { available: 'yes' } }, { status: 200, body: null }]) {
            answer = () => a;
            const out = await design.art();
            assert.strictEqual(out.available, false, JSON.stringify(a));
            assert.strictEqual(out.code, 'unavailable');
            assert.match(out.reason, /OpenVibe\.Design did not answer/);
        }
        answer = () => ({ status: 200, body: { available: false, code: 'NOT A CODE <b>', reason: '' } });
        assert.deepStrictEqual(await design.art(), { available: false, code: 'off', reason: 'Make art is off.' });
        // A code that only looks right once turned into text (["off"], [["no_budget"]]) is not a code: always a string.
        for (const code of [['off'], [['no_budget']], 7]) {
            answer = () => ({ status: 200, body: { available: false, code, reason: 'Generated Stage art is off.' } });
            assert.deepStrictEqual(await design.art(), { available: false, code: 'off', reason: 'Generated Stage art is off.' }, JSON.stringify(code));
        }
    });

    await check('the editor shows Make art only on a plain yes, and the reason otherwise', async () => {
        assert.match(js, /call\('GET', '\/art'\)/);
        assert.match(js, /if \(a && a\.available === true\) \{\s*const b = el\('button', 'se-btn is-primary', \{ type: 'button', text: 'Make art'/);
        assert.match(js, /text: `Make art: \$\{why\}`/);
    });

    const t = await boot({ appOpts: { stageGallery: design } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });

        await check('the owner\'s Stage page has a place for it, and its call says off with Design\'s reason', async () => {
            const page = await fetch(`${t.base}/panel/${robot.id}/stage`, { headers: cookie(alex) });
            assert.strictEqual(page.status, 200);
            assert.ok((await page.text()).includes('data-se-art'));
            answer = () => ({ status: 200, body: { available: false, code: 'no_budget', reason: 'Stage art has no budget.' } });
            const r = await fetch(`${t.base}/panel/${robot.id}/stage/api/art`, { headers: cookie(alex) });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.deepStrictEqual(await r.json(), { available: false, code: 'no_budget', reason: 'Stage art has no budget.' });
        });

        await check('on, it says so through the API too', async () => {
            answer = () => ({ status: 200, body: { available: true } });
            const r = await t.call('GET', `/api/v1/robots/${robot.id}/stage/art`, { user: alex });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json, { available: true });
        });

        await check('only the robot\'s owner asks', async () => {
            asked.length = 0;
            assert.strictEqual((await fetch(`${t.base}/panel/${robot.id}/stage/api/art`, { headers: cookie(bob) })).status, 403);
            assert.ok([401, 403].includes((await fetch(`${t.base}/api/v1/robots/${robot.id}/stage/art`)).status));
            assert.strictEqual(asked.length, 0, 'Design is not asked for anyone else');
        });
    } finally {
        await t.close();
    }
    done();
})();
