'use strict';
// A stage's rules (12-03, the owner: "way more over-engineered … super customizable"): what the stage does by itself,
// every few minutes, each day at a time in the owner's zone, or the moment a live value crosses a line: a game's owner
// tool, a poll closed / opened / reset, an element shown or hidden. Run as the owner while the stage is open; never sent
// to viewers; "Run it now" answers what each action did.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { cleanElement } = require('../server/stage/catalog');
const { due } = require('../server/stage/rules');

(async () => {
    await check('a rule is kept to what Bot can do: its time, its zone, its actions; always the owner\'s', () => {
        const r = cleanElement({ kind: 'rule', props: { trigger: { type: 'every', minutes: 9999 }, actions: [{ do: 'tool', name: 'food', args: { count: 6 } }] }, visible: 'everyone' });
        assert.deepStrictEqual([r.visible, r.props.trigger], ['owner', { type: 'every', minutes: 1440 }]);
        assert.throws(() => cleanElement({ kind: 'rule', props: { trigger: { type: 'daily', at: '25:00' }, actions: [{ do: 'tool', name: 'food' }] } }), /HH:MM/);
        assert.throws(() => cleanElement({ kind: 'rule', props: { trigger: { type: 'daily', at: '10:00', tz: 'Mars/Base' }, actions: [{ do: 'tool', name: 'food' }] } }), /time zone/);
        assert.throws(() => cleanElement({ kind: 'rule', props: { trigger: { type: 'every' }, actions: [{ do: 'exec', name: 'rm' }] } }), /tool, poll, show or hide/);
        assert.throws(() => cleanElement({ kind: 'rule', props: { trigger: { type: 'when', value: 'process.env' }, actions: [{ do: 'tool', name: 'food' }] } }), /must name a value/);
        assert.throws(() => cleanElement({ kind: 'rule', props: { trigger: { type: 'every' }, actions: [] } }), /at least one/);
    });

    await check('when it is due: every N minutes, once a day at its time in its zone, on a crossing with a cooldown', () => {
        const t0 = Date.parse('2026-12-04T04:29:00Z');
        assert.deepStrictEqual([due({ type: 'every', minutes: 30 }, { last: t0 - 29 * 60000 }, t0), due({ type: 'every', minutes: 30 }, { last: t0 - 30 * 60000 }, t0)], [false, true]);
        const daily = { type: 'daily', at: '20:30', tz: 'America/Los_Angeles' };   // 04:30 UTC the next day
        assert.deepStrictEqual([due(daily, {}, Date.parse('2026-12-04T04:29:00Z')), due(daily, {}, Date.parse('2026-12-04T04:31:00Z')),
            due(daily, { day: '2026-12-03' }, Date.parse('2026-12-04T04:31:00Z')), due(daily, {}, Date.parse('2026-12-04T04:40:00Z'))], [false, true, false, false]);
        const w = { type: 'when', op: '>=', than: 10, cooldown_s: 60 }; const s = { held: true };
        assert.deepStrictEqual([due(w, s, t0, 12), due(w, s, t0, 3), due(w, s, t0 + 1000, 11), due(w, s, t0 + 2000, 9)], [false, false, true, false], 'already holding when first seen: not a crossing');
        assert.strictEqual(due(w, { held: false, last: t0 }, t0 + 30000, 10), false, 'within its cooldown');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    const open = async (user) => { const s = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(user)}` } }); socks.push(s); return s; };
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const base = `/api/v1/robots/${robot.id}/stage`;
        const add = async (body) => { const r = await t.call('POST', `${base}/elements`, { user: alex, body }); assert.strictEqual(r.status, 201, r.text); return r.json.element; };
        await add({ kind: 'game', props: { template: 'shrimp-quest' } });
        const banner = await add({ kind: 'text', name: 'Banner', props: { text: 'Feeding time!' }, enabled: false });
        const poll = await add({ kind: 'poll', props: { question: 'Next?', choices: ['Pellets', 'Algae'] } });
        const rule = await add({ kind: 'rule', name: 'First player', props: { trigger: { type: 'when', value: 'game.players', op: '>=', than: 1, cooldown_s: 10 },
            actions: [{ do: 'show', element: banner.id }, { do: 'poll', element: poll.id, op: 'close' }] } });

        await check('a rule fires on its crossing, as the owner: the banner shows and the poll closes', async () => {
            const owner = await open(alex); owner.send({ type: 'join', robot_id: robot.id });
            const first = await owner.waitFor((m) => m.type === 'stage' && m.game);
            assert.ok(first.elements.some((e) => e.id === rule.id), 'the owner sees their rule');
            const bobWs = await open(bob); bobWs.send({ type: 'join', robot_id: robot.id });
            const theirs = await bobWs.waitFor((m) => m.type === 'stage' && m.game);
            assert.ok(!theirs.elements.some((e) => e.kind === 'rule'), 'a viewer never gets a rule');
            assert.ok(!theirs.elements.some((e) => e.id === banner.id), 'the banner is hidden');
            await t.wait(1300);   // the rule sees no players first (not a crossing)
            bobWs.send({ type: 'stage_input', id: 'j', input: { type: 'join', style: 'gold' } });
            await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'j');
            await bobWs.waitFor((m) => m.type === 'stage' && m.elements.some((e) => e.id === banner.id), 6000);
            await bobWs.waitFor((m) => m.type === 'stage_poll' && m.element === poll.id && m.closed, 4000);   // its second action
            const st = await t.call('GET', base, { user: alex });
            const h = st.json.rules[rule.id];
            assert.ok(h.last && h.history[0].why === 'when' && h.history[0].results.every((r) => r.ok), JSON.stringify(h));
        });

        await check('Run it now: its actions at once, each one\'s answer back, kept in its history', async () => {
            const feed = await add({ kind: 'rule', name: 'Feed', props: { trigger: { type: 'every', minutes: 60 }, actions: [{ do: 'tool', name: 'food', args: { count: 4 } }, { do: 'hide', element: banner.id }] } });
            const r = await t.call('POST', `${base}/elements/${feed.id}/run`, { user: alex });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.results.map((x) => [x.do, x.ok]), [['tool', true], ['hide', true]]);
            // The run is kept in its history. An "every" rule may also fire on its own as it is made, so the two can land in
            // either order (test-pg, 12-09): the manual run is looked for, not assumed first.
            assert.ok(r.json.history.some((h) => h.why === 'now'), JSON.stringify(r.json.history.map((h) => h.why)));
            const els = (await t.call('GET', base, { user: alex })).json.elements;
            assert.strictEqual(els.find((e) => e.id === banner.id).enabled, false, 'hidden again');
            assert.strictEqual((await t.call('POST', `${base}/elements/${feed.id}/run`, { user: bob })).status, 403, 'only the owner runs it');
            assert.strictEqual((await t.call('POST', `${base}/elements/${banner.id}/run`, { user: alex })).status, 404, 'only a rule runs');
        });

        await check('a rule that names what is gone says so, and the others still run', async () => {
            const odd = await add({ kind: 'rule', props: { trigger: { type: 'every', minutes: 60 }, actions: [{ do: 'show', element: 'stg_gone000000' }, { do: 'poll', element: poll.id, op: 'open' }] } });
            const r = await t.call('POST', `${base}/elements/${odd.id}/run`, { user: alex });
            assert.deepStrictEqual(r.json.results.map((x) => x.ok), [false, true]);
            assert.match(r.json.results[0].error, /not on the stage/);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
