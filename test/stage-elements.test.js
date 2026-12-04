'use strict';
// The stage, stage 5 (the owner, 12-03: "way more over-engineered … super customizable"): a style on every element, its
// own place on phones, show-when conditions, and timers, goals, tickers, shapes and polls; a poll's votes counted live,
// one a person, kept between restarts, closed, opened and reset by the owner.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { cleanElement, KINDS } = require('../server/stage/catalog');

(async () => {
    await check('a style is kept to what the renderer draws: unknown fields dropped, numbers held to their range', () => {
        const e = cleanElement({ kind: 'stat', props: { label: 'Players', value: 'game.players', style: { font: 'rounded', size: 9, weight: 700, color: '#ff0000', bg: 'red', radius: 99, animation: 'spin', shadow: true, evil: '<script>' } } });
        assert.deepStrictEqual(e.props.style, { font: 'rounded', size: 4, color: '#ff0000', radius: 40, shadow: true });
        const game = cleanElement({ kind: 'game', props: { template: 'shrimp-quest', style: { font: 'serif' } } });
        assert.strictEqual(game.props.style, undefined, 'a game draws itself');
    });

    await check('its own place on phones and a show-when condition; a condition names a real value', () => {
        const e = cleanElement({ kind: 'text', props: { text: 'Feed me' }, place: { overlay: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 }, phone: { x: 0.9, y: 0.9, w: 0.5, h: 0.2 }, when: { value: 'game.hud.food', op: 'empty', than: 3 } } });
        assert.deepStrictEqual(e.place.phone, { x: 0.5, y: 0.8, w: 0.5, h: 0.2, z: 1 }, 'held inside the video');
        assert.deepStrictEqual(e.place.when, { value: 'game.hud.food', op: 'empty' });
        assert.throws(() => cleanElement({ kind: 'text', props: { text: 'x' }, place: { when: { value: 'process.env', op: 'set' } } }), /must name a value/);
        const poll = cleanElement({ kind: 'goal', props: { label: 'Votes', value: 'poll.stg_abc.total', target: 50 } });
        assert.strictEqual(poll.props.value, 'poll.stg_abc.total');
    });

    await check('timers, goals, tickers, shapes and polls are kinds, each refusing what it cannot draw', () => {
        for (const k of ['timer', 'goal', 'ticker', 'shape', 'poll', 'leaderboard']) assert.ok(KINDS[k], k);
        assert.strictEqual(cleanElement({ kind: 'timer', props: { mode: 'countdown', to: '2026-12-04T03:00:00Z' } }).props.to, '2026-12-04T03:00:00.000Z');
        assert.throws(() => cleanElement({ kind: 'timer', props: { mode: 'countdown', to: 'tomorrow-ish' } }), /date and time/);
        assert.deepStrictEqual(cleanElement({ kind: 'timer', props: { mode: 'clock', to: '2026-12-04T03:00:00Z' } }).props.to, '', 'a clock counts to nothing');
        assert.throws(() => cleanElement({ kind: 'ticker', props: { text: 'hi {process.env.SECRET}' } }), /must name a value/);
        assert.throws(() => cleanElement({ kind: 'poll', props: { question: 'One?', choices: ['Only'] } }), /two choices/);
        const p = cleanElement({ kind: 'poll', props: { question: 'Food?', choices: ['A', 'B', '', 'C', 'D', 'E', 'F', 'G'], who: 'nobody', results: 'never' } });
        assert.deepStrictEqual([p.props.choices, p.props.who, p.props.results], [['A', 'B', 'C', 'D', 'E', 'F'], 'everyone', 'live']);
        assert.deepStrictEqual(cleanElement({ kind: 'shape', props: { fill: 'javascript:1', opacity: 7 } }).props, { fill: '#000000', fill_to: '', opacity: 1 });
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cara = t.network.newUser('cara');
    const socks = [];
    const open = async (path, user) => { const s = await t.ws(path, user ? { headers: { Authorization: `Bearer ${t.network.signUser(user)}` } } : {}); socks.push(s); return s; };
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const base = `/api/v1/robots/${robot.id}/stage`;

        await check('the Stage page and agents are told the new kinds', async () => {
            const r = await t.call('GET', base, { user: alex });
            for (const k of ['timer', 'goal', 'ticker', 'shape', 'poll']) assert.ok(r.json.catalog.some((c) => c.kind === k), k);
        });

        const made = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'poll', name: 'Food poll', props: { question: 'What next?', choices: ['Pellets', 'Algae', 'Spinach'], style: { animation: 'pop' } } } });
        assert.strictEqual(made.status, 201, made.text);
        const poll = made.json.element;
        let owner; let bobWs; let caraWs;

        await check('a vote is counted live for everyone who sees the poll; a changed vote moves, never doubles', async () => {
            owner = await open('/control', alex); owner.send({ type: 'join', robot_id: robot.id });
            const first = await owner.waitFor((m) => m.type === 'stage' && m.polls);
            assert.deepStrictEqual(first.polls[poll.id], { counts: [0, 0, 0], total: 0, closed: false, mine: null, can_vote: true });
            assert.strictEqual(typeof first.now, 'number', 'Bot\'s clock, for timers');
            bobWs = await open('/control', bob); bobWs.send({ type: 'join', robot_id: robot.id });
            await bobWs.waitFor((m) => m.type === 'stage');
            caraWs = await open('/control', cara); caraWs.send({ type: 'join', robot_id: robot.id });
            await caraWs.waitFor((m) => m.type === 'stage');
            bobWs.send({ type: 'stage_vote', id: 'v1', element: poll.id, choice: 1 });
            assert.strictEqual((await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'v1')).ok, true);
            const seen = await caraWs.waitFor((m) => m.type === 'stage_poll' && m.total === 1);
            assert.deepStrictEqual([seen.counts, seen.mine], [[0, 1, 0], null]);
            const mine = await bobWs.waitFor((m) => m.type === 'stage_poll' && m.total === 1);
            assert.strictEqual(mine.mine, 1);
            await t.wait(450);
            bobWs.send({ type: 'stage_vote', id: 'v2', element: poll.id, choice: 2 });
            await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'v2');
            const moved = await caraWs.waitFor((m) => m.type === 'stage_poll' && m.counts && m.counts[2] === 1);
            assert.deepStrictEqual([moved.counts, moved.total], [[0, 0, 1], 1]);
            caraWs.send({ type: 'stage_vote', id: 'v3', element: poll.id, choice: 7 });
            assert.match((await caraWs.waitFor((m) => m.type === 'stage_result' && m.id === 'v3')).error, /Pick one/);
        });

        await check('a guest votes on an everyone poll; not once it is for signed-in people', async () => {
            const guest = await open('/watch');
            guest.send({ type: 'join', robot_id: robot.id });
            await guest.waitFor((m) => m.type === 'stage' && m.polls && m.polls[poll.id]);
            guest.send({ type: 'stage_vote', id: 'g1', element: poll.id, choice: 0 });
            assert.strictEqual((await guest.waitFor((m) => m.type === 'stage_result' && m.id === 'g1')).ok, true);
            await owner.waitFor((m) => m.type === 'stage_poll' && m.total === 2);
            const p2 = await t.call('PATCH', `${base}/elements/${poll.id}`, { user: alex, body: { props: { question: 'What next?', choices: ['Pellets', 'Algae', 'Spinach'], who: 'signed_in', results: 'after' } } });
            assert.strictEqual(p2.status, 200, p2.text);
            await guest.waitFor((m) => m.type === 'stage' && m.polls && m.polls[poll.id] && m.polls[poll.id].can_vote === false);
            await t.wait(450);
            guest.send({ type: 'stage_vote', id: 'g2', element: poll.id, choice: 1 });
            assert.match((await guest.waitFor((m) => m.type === 'stage_result' && m.id === 'g2')).error, /Sign in to vote/);
        });

        await check('results kept back until it closes, but the owner sees them; closed, nobody votes; reset clears it', async () => {
            const n = caraWs.messages.length;
            const kept = await caraWs.waitFor((m) => caraWs.messages.indexOf(m) >= n - 5 && m.type === 'stage' && m.polls && m.polls[poll.id]);
            assert.deepStrictEqual([kept.polls[poll.id].counts, kept.polls[poll.id].total], [null, 2]);
            const own = await owner.waitFor((m) => m.type === 'stage' && m.polls && m.polls[poll.id] && m.polls[poll.id].total === 2);
            assert.deepStrictEqual(own.polls[poll.id].counts, [1, 0, 1]);
            bobWs.send({ type: 'stage_poll', id: 'x', element: poll.id, action: 'close' });
            assert.match((await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'x')).error, /owner and Mods/);
            owner.send({ type: 'stage_poll', id: 'c', element: poll.id, action: 'close' });
            assert.strictEqual((await owner.waitFor((m) => m.type === 'stage_result' && m.id === 'c')).ok, true);
            const closed = await caraWs.waitFor((m) => m.type === 'stage_poll' && m.closed);
            assert.deepStrictEqual(closed.counts, [1, 0, 1], 'closed: everyone sees the count');
            caraWs.send({ type: 'stage_vote', id: 'v4', element: poll.id, choice: 0 });
            assert.match((await caraWs.waitFor((m) => m.type === 'stage_result' && m.id === 'v4')).error, /closed/);
            // Kept: the votes are written within 2 s and come back after a restart of the stage.
            await t.wait(2300);
            const saved = await t.db.query('SELECT state FROM stage_element_state WHERE element_id = $1', [poll.id]);
            assert.deepStrictEqual([Object.keys(saved.rows[0].state.votes).length, saved.rows[0].state.closed], [2, true]);
            t.app.locals.stageGames._polls._loads.clear();
            const back = await t.app.locals.stageGames._polls.frame({ ...poll, props: { ...poll.props, results: 'after', who: 'signed_in' } }, { role: 'owner', playerId: alex.subject, signedIn: true });
            assert.deepStrictEqual([back.counts, back.closed], [[1, 0, 1], true]);
            owner.send({ type: 'stage_poll', id: 'r', element: poll.id, action: 'reset' });
            await owner.waitFor((m) => m.type === 'stage_result' && m.id === 'r');
            const fresh = await caraWs.waitFor((m) => m.type === 'stage_poll' && !m.closed && m.total === 0);
            assert.strictEqual(fresh.can_vote, true);
        });

        await check('a poll removed takes its votes with it', async () => {
            const r = await t.call('DELETE', `${base}/elements/${poll.id}`, { user: alex });
            assert.ok([200, 204].includes(r.status), r.text);
            const left = await t.db.query('SELECT count(*)::int AS n FROM stage_element_state WHERE element_id = $1', [poll.id]);
            assert.strictEqual(left.rows[0].n, 0);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
