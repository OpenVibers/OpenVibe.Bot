'use strict';
/**
 * A stream's stage (profile stream.stage) that its owner lists: its card under "Drive one now" on the front page never
 * says Offline and is not sorted last, because no device can ever connect to it, so there is nothing of its to be
 * offline (12-31). A real robot with no device connected still says Offline, and an online one still comes first.
 *
 *   node test/home-stage-no-offline.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ openre: false });
    const alex = t.network.newUser('alex');
    const get = (p) => fetch(t.base + p, { redirect: 'manual' });   // an anon: nobody signed in
    /** The cards under "Drive one now", in the order the page draws them. */
    const cardsOf = (html) => {
        const now = (/<section class="sc-sec hm-sec" id="now"[\s\S]*?<\/section>/.exec(html) || [''])[0];
        return [...now.matchAll(/<article class="ovk-card[\s\S]*?<\/article>/g)].map((m) => m[0]);
    };
    const cardOf = (cards, id, name) => {
        const card = cards.find((c) => c.includes(`href="/r/${id}"`));
        assert.ok(card, `the card for ${name} is under "Drive one now"`);
        return card;
    };
    const badgeOf = (card) => { const m = /<span class="ovk-card-badge">([^<]*)<\/span>/.exec(card); return m ? m[1] : null; };

    try {
        // Listed oldest first, so that on a page that sorts by online alone (both are offline here) the stage would be
        // the last card: what this test is about.
        const { robot: stage } = await t.robot(alex, { name: 'Fish tank stage', profile_id: 'stream.stage' });
        await t.domain.robots.setListed(stage.id, true);
        t.clock.offset += 1000;
        const { robot: rover } = await t.robot(alex, { name: 'Garage rover', profile_id: 'adeept.adr036' });
        await t.domain.robots.setListed(rover.id, true);

        await check('a listed stage never says Offline on its card under "Drive one now"', async () => {
            const cards = cardsOf(await (await get('/')).text());
            const card = cardOf(cards, stage.id, stage.name);
            assert.strictEqual(badgeOf(card), null, `no online or offline badge on a card with no robot: ${card}`);
            assert.doesNotMatch(card, /Online|Offline/i, 'the words are not there either');
            assert.ok(card.includes('A stream (no robot) · @alex'), 'the card still says what it is and whose it is');
        });

        await check('sorting by online does not put a stage last', async () => {
            const cards = cardsOf(await (await get('/')).text());
            const at = (id, name) => cards.indexOf(cardOf(cards, id, name));
            assert.ok(at(stage.id, stage.name) < at(rover.id, rover.name), 'the stage comes before a robot that is offline');
            assert.strictEqual(badgeOf(cardOf(cards, rover.id, rover.name)), 'Offline', 'a real robot with no device still says Offline');
        });

        await check('a stage is not counted as a robot online', async () => {
            const html = await (await get('/')).text();
            assert.ok(!/listed robots? online/.test(html), 'no online count while nothing listed is online');
        });

        await check('an online robot still comes first, and the stage after it', async () => {
            const { robot: live } = await t.robot(alex, { name: 'Arena rover', profile_id: 'sim.rover' });
            await t.domain.robots.setListed(live.id, true);
            await t.app.locals.sim.attach(live.id);
            const cards = cardsOf(await (await get('/')).text());
            const order = [live, stage, rover].map((r) => cards.indexOf(cardOf(cards, r.id, r.name)));
            assert.deepStrictEqual(order.slice().sort((a, b) => a - b), order, `online, then the stage, then offline: ${order}`);
            assert.strictEqual(badgeOf(cardOf(cards, live.id, live.name)), 'Online', 'a robot with a device says Online');
            assert.strictEqual(badgeOf(cardOf(cards, stage.id, stage.name)), null, 'and the stage still says nothing of online or offline');
            const html = await (await get('/')).text();
            assert.match(html, /<dt><a href="#now">listed robot online<\/a><\/dt><dd>1<\/dd>/, 'only the robot with a device is counted');
        });
    } finally {
        await t.close();
        done();
    }
})();
