'use strict';
/**
 * A game played from chat (12-10, Maticus's write-up: "chat commands as inputs"). OpenVibe.Live relays a viewer's !word
 * to POST /api/v1/robots/:id/stage/chat as that viewer; the game's own words now play it: !play joins, one of its keys
 * takes one step (down, then up), one of its buttons presses it (a toggle flips), a move from someone not playing joins
 * them first, !leave leaves, and a word the game does not take is not the stage's (handled false, so Live tries the
 * robot's own button). A game that says input.chat: false takes none.
 *
 *   node test/stage-chat-play.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const GAME = (chat) => `module.exports = {
  meta: { name: 'Tank', input: { tap: false, keys: ['left', 'right'], buttons: [{ key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot' }]${chat === false ? ', chat: false' : ''} } },
  init(world) { world.p = {}; world.log = []; },
  join(world, player) { world.p[player.id] = { shield: false, x: 5 }; world.log.push('join'); },
  leave(world, player) { delete world.p[player.id]; world.log.push('leave'); },
  input(world, player, input) {
    const p = world.p[player.id]; if (!p) return;
    if (input.type === 'key') { world.log.push(input.key + (input.down ? ':down' : ':up')); if (input.down) p.x += input.key === 'left' ? -1 : 1; }
    if (input.type === 'button') { world.log.push(input.key + (input.down ? ':down' : ':up') + ('on' in input ? ':' + input.on : '')); if (input.key === 'shield') p.shield = input.on; }
  },
  tick() {},
  view(world) {
    const ids = Object.keys(world.p);
    return {
      sprites: ids.map((id) => ({ id, player: id, x: 0.5, y: 0.5 })),
      hud: { log: world.log.slice(-3).join(' ') },
      players: Object.fromEntries(ids.map((id) => [id, { hud: { x: world.p[id].x } }])),
    };
  },
};`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const live = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read', 'bot.robot.control'] });
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', code: GAME() } });
        assert.strictEqual(made.status, 201, made.text);
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const say = async (who, word) => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, headers: { 'X-OV-Subject': who.subject }, body: { word, name: who.name || 'bob' } });
            assert.strictEqual(r.status, 200, r.text);
            return r.json;
        };
        // What the game saw, from its shared HUD (the log of inputs), through a watcher's socket.
        const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
        ws.send({ type: 'join', robot_id: robot.id });
        await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
        const logHas = (re) => ws.waitFor((m) => m.type === 'stage_view' && m.view && m.view.hud && re.test(String(m.view.hud.log || '')), 6000);

        await check('!play joins and names the game\'s words', async () => {
            const r = await say(bob, 'play');
            assert.strictEqual(r.handled, true);
            assert.strictEqual(r.ok, true);
            assert.match(r.message, /^You joined Tank\. Play with !left, !right, !shield, !shoot\.$/);
            await logHas(/join/);
            const again = await say(bob, '!play');
            assert.match(again.message, /^You are playing Tank\./);
        });

        await check('!left takes one step: down, then up', async () => {
            const r = await say(bob, 'left');
            assert.deepStrictEqual(r, { handled: true, ok: true }, 'quiet when played');
            await logHas(/left:down left:up/);
        });

        await check('!shield flips the toggle on, then off; !shoot taps', async () => {
            await say(bob, 'shield');
            await logHas(/shield:down:true/);
            await wait(250);
            await say(bob, 'shield');
            await logHas(/shield:down:false/);
            await wait(250);
            await say(bob, 'shoot');
            await logHas(/shoot:down shoot:up/);
        });

        await check('a move from someone not playing joins them first', async () => {
            const carol = t.network.newUser('carol');
            const r = await say(carol, 'right');
            assert.deepStrictEqual(r, { handled: true, ok: true });
            await logHas(/join right:down right:up/);
        });

        await check('a word the game does not take is not the stage\'s', async () => {
            assert.deepStrictEqual(await say(bob, 'jump'), { handled: false });
            assert.deepStrictEqual(await say(bob, 'up'), { handled: false }, 'a key the game did not declare');
        });

        await check('!leave leaves', async () => {
            const r = await say(bob, 'leave');
            assert.strictEqual(r.message, 'You left Tank.');
            await logHas(/leave/);
            assert.strictEqual((await say(bob, 'leave')).message, 'You are not playing Tank.');
        });

        const relay = async (word, name = 'Shrimp_Fan') => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word, relay: { platform: 'kick', name } } });
            assert.strictEqual(r.status, 200, r.text);
            return r.json;
        };
        await check('a Kick viewer through the relay plays as a guest, the game\'s words only', async () => {
            assert.deepStrictEqual(await relay('left'), { handled: true, ok: true });
            await logHas(/join left:down left:up/);
            assert.deepStrictEqual(await relay('jump'), { handled: false }, 'a word the game does not take');
            const bad = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word: 'left', relay: { platform: 'k1ck!', name: '!!' } } });
            assert.strictEqual(bad.status, 422);
        });

        await check('where the owner keeps the game for signed-in people, a relay viewer is told so', async () => {
            const off = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${made.json.element.id}`, { user: alex, body: { props: { ...made.json.element.props, settings: { guests: false } } } });
            assert.strictEqual(off.status, 200, off.text);
            const end = Date.now() + 6000;
            let r;
            do { r = await relay('right', 'Other_Fan'); if (r.ok === false) break; await wait(150); } while (Date.now() < end);
            assert.strictEqual(r.handled, true);
            assert.strictEqual(r.ok, false);
            assert.match(r.message, /^Sign in to play/);
        });

        await check('a game that says input.chat: false takes no chat words', async () => {
            const put = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${made.json.element.id}`, { user: alex, body: { code: GAME(false) } });
            assert.ok(put.status === 200, put.text);
            const end = Date.now() + 6000;
            let r;
            do { r = await say(bob, 'left'); if (!r.handled) break; await wait(150); } while (Date.now() < end);
            assert.deepStrictEqual(r, { handled: false });
        });
        try { ws.close(); } catch { /* closed */ }
    } finally {
        await t.close();
        done();
    }
})();
