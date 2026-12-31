'use strict';
/**
 * A stream's stage (profile stream.stage) that its owner lists: the card on /robots and the public page /r/:id never
 * say Offline, because no device can ever connect to it, so there is nothing to be offline. They say there is no robot.
 * A real robot with no device connected still says Offline on both.
 *
 *   node test/directory-stage-no-offline.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

const STAGE_STATE = '<span class="dir-state" data-state="stage">No robot</span>';
const OFFLINE_STATE = '<span class="dir-state" data-state="offline"><span class="dir-dot"></span>Offline</span>';

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const cookie = { Cookie: 'ov_token=' + t.network.signUser(alex) };
    const get = (p) => fetch(t.base + p, { redirect: 'manual' });   // an anon: nobody signed in
    const list = (id) => fetch(t.base + '/robots/' + id + '/listing', {
        method: 'POST', redirect: 'manual', body: 'listed=on',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...cookie },
    });
    /** The listed robot's own card on /robots. */
    const cardOf = (html, id) => {
        const at = html.indexOf('href="/r/' + id + '"');
        assert.ok(at > 0, 'the card for ' + id + ' is in the directory');
        return html.slice(at, html.indexOf('</li>', at));
    };
    const statesOf = (html) => [...html.matchAll(/<span class="dir-state" data-state="([a-z]+)"/g)].map((m) => m[1]);

    try {
        const { robot: stage } = await t.robot(alex, { name: 'Fish tank stage', profile_id: 'stream.stage' });
        const { robot: rover } = await t.robot(alex, { name: 'Garage rover', profile_id: 'adeept.adr036' });
        for (const r of [stage, rover]) assert.strictEqual((await list(r.id)).status, 303, 'listing ' + r.name);

        await check('a listed stage never says Offline on its directory card', async () => {
            const card = cardOf(await (await get('/robots')).text(), stage.id);
            assert.ok(card.includes(STAGE_STATE), card);
            assert.deepStrictEqual(statesOf(card), ['stage'], 'no online or offline state for a robot that is not there');
            assert.doesNotMatch(card, /Online|Offline/i, 'the words are not there either');
        });

        await check('a listed stage never says Offline on its public page', async () => {
            const res = await get('/r/' + stage.id);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            assert.ok(html.includes(STAGE_STATE), 'the page says there is no robot');
            assert.deepStrictEqual(statesOf(html), ['stage']);
            assert.doesNotMatch(html, /Online|Offline/i, 'the page says nothing of online or offline');
            assert.ok(html.includes('<iframe src="/panel/' + stage.id + '/embed"'), 'it still watches through its stage');
        });

        await check('a real robot with no device connected still says Offline on both', async () => {
            const card = cardOf(await (await get('/robots')).text(), rover.id);
            assert.ok(card.includes(OFFLINE_STATE), card);
            const html = await (await get('/r/' + rover.id)).text();
            assert.ok(html.includes(OFFLINE_STATE), 'its page still says Offline');
        });

        await check('the stage guide says so too', () => {
            const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage.md'), 'utf8');
            assert.match(doc, /Its card in the directory\s+\(\/robots\) and its public page \(\/r\/:id\) say there is no robot/);
        });
    } finally {
        await t.close();
        done();
    }
})();
