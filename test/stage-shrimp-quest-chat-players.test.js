'use strict';
/**
 * Two players on one Shrimp Quest from chat (plan card 84, GAMES-01): a signed-in chatter (OpenVibe.Live forwards their
 * !word as them) and a Kick viewer through Live's chat relay (a guest, no account) each spawn their own shrimp, swim it
 * with !up, !down, !left and !right, and wait their own time between moves: one player's wait never holds the other.
 * Nobody drives the robot: neither is an operator and no command reaches the gate.
 *
 *   node test/stage-shrimp-quest-chat-players.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const live = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read', 'bot.robot.control'] });
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        // tap_ms 10000: a key waits 2 s between presses (a fifth of it), so the test sees the wait without racing it.
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest', settings: { tap_ms: 10000 } } } });
        assert.strictEqual(made.status, 201, made.text);
        const chatter = async (word) => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, headers: { 'X-OV-Subject': bob.subject }, body: { word, name: 'bob' } });
            assert.strictEqual(r.status, 200, r.text);
            return r.json;
        };
        const guest = async (word) => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word, relay: { platform: 'kick', name: 'Shrimp_Fan' } } });
            assert.strictEqual(r.status, 200, r.text);
            return r.json;
        };
        const GUEST = 'rly_kick_shrimp_fan';
        const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
        ws.send({ type: 'join', robot_id: robot.id });
        await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
        const g = t.app.locals.stageGames._games.get(robot.id);
        const spriteOf = (m, id) => ((m.view && m.view.sprites) || []).find((s) => s.player === id);
        const both = (test) => ws.waitFor((m) => m.type === 'stage_view' && spriteOf(m, bob.subject) && spriteOf(m, GUEST) && test(spriteOf(m, bob.subject), spriteOf(m, GUEST)), 8000);

        let start;
        await check('the chatter and the relay guest each spawn their own shrimp, told the chat words', async () => {
            const a = await chatter('play');
            assert.deepStrictEqual([a.handled, a.ok], [true, true]);
            assert.strictEqual(a.message, 'You joined Shrimp Quest. Play with !up, !down, !left, !right.');
            const b = await guest('!play');
            assert.deepStrictEqual([b.handled, b.ok, b.message], [true, true, a.message]);
            const seen = await both(() => true);
            const [mine, theirs] = [spriteOf(seen, bob.subject), spriteOf(seen, GUEST)];
            assert.notStrictEqual(mine.id, theirs.id, 'two shrimp, not one');
            assert.deepStrictEqual([mine.label, theirs.label], ['bob', 'Shrimp_Fan']);
            start = { bob: mine.x, guest: theirs.x };
            assert.ok(g.players0[bob.subject] && g.players0[GUEST], 'each has their own line (size, pellets, upgrades)');
        });

        await check('each waits their own time: the chatter\'s wait never holds the guest, and a wait ends', async () => {
            assert.deepStrictEqual(await chatter('left'), { handled: true, ok: true });
            const bobAt = g.keyAt.get(`${bob.subject}:left`);
            assert.ok(bobAt, 'the chatter\'s press counted');
            assert.deepStrictEqual(await guest('left'), { handled: true, ok: true });
            const guestAt = g.keyAt.get(`${GUEST}:left`);
            assert.ok(guestAt, 'the guest\'s press counted while the chatter waits');
            assert.deepStrictEqual(await chatter('left'), { handled: true, ok: true }, 'a press too soon is quiet in chat');
            assert.strictEqual(g.keyAt.get(`${bob.subject}:left`), bobAt, 'and does not count');
            assert.deepStrictEqual(await guest('left'), { handled: true, ok: true });
            assert.strictEqual(g.keyAt.get(`${GUEST}:left`), guestAt, 'the guest waits too');
            t.clock.offset += 2100;
            await chatter('left');
            assert.ok(g.keyAt.get(`${bob.subject}:left`) > bobAt, 'after the wait the chatter moves again');
            assert.strictEqual(g.keyAt.get(`${GUEST}:left`), guestAt, 'which starts no wait for the guest');
        });

        await check('each move swims only that player\'s shrimp', async () => {
            await both((mine, theirs) => mine.x < start.bob - 0.05 && theirs.x < start.guest - 0.05);
        });

        await check('nobody drives the robot: neither is an operator, and no command reached the gate', async () => {
            assert.strictEqual(await t.domain.members.roleOf(robot.id, bob.subject), null);
            const row = await t.db.maybe('SELECT count(*)::int AS n FROM command_audit WHERE robot_id = $1', [robot.id]);
            assert.strictEqual(row.n, 0);
        });

        await check('the chatter leaving leaves the guest playing', async () => {
            await chatter('left');   // its key-up follows 300 ms later (CHAT_STEP_MS), after the leave
            const pressed = Date.now();
            assert.strictEqual((await chatter('leave')).message, 'You left Shrimp Quest.');
            const left = await both((mine, theirs) => mine.dim === true && !theirs.dim);
            // The guest swims on (0.12 of the tank at 0.16 a second) while the chatter's key-up comes and goes: a view
            // drawn well after it still has the chatter's shrimp faded, and the key-up brought nobody back.
            const from = ws.messages.length;
            assert.deepStrictEqual(await guest('right'), { handled: true, ok: true });
            const later = await ws.waitFor((m) => m.type === 'stage_view' && ws.messages.indexOf(m) >= from && Date.now() > pressed + 600
                && spriteOf(m, bob.subject) && spriteOf(m, GUEST) && spriteOf(m, GUEST).x > spriteOf(left, GUEST).x, 8000);
            assert.strictEqual(spriteOf(later, bob.subject).dim, true, 'the late key-up did not put the chatter back in');
            assert.ok(!g.players.has(bob.subject), 'the chatter is no longer playing');
        });
        try { ws.close(); } catch { /* closed */ }
    } finally {
        await t.close();
        done();
    }
})();
