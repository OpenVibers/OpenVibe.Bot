'use strict';
// The stage (design ~/openvibe/research-2026-12-03/stage.md). The owner, 12-03: "anyone can add elements … images,
// buttons, UI, numbers, stats … through openvibe.bot, compatible with openvibe.live"; Maticus's Shrimp Quest: "spawn,
// click to swim, owner food drops, and size growth, with multiple viewers at once".
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const { cleanElement, cleanView } = require('../server/stage/catalog');
const { sniffImage } = require('../server/stage/store');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cara = t.network.newUser('cara');
    const socks = [];
    const open = async (path, opts) => { const s = await t.ws(path, opts); socks.push(s); return s; };
    try {
        await check('the catalog: kinds, bindings and button actions are checked; a game\'s view is clamped', () => {
            assert.throws(() => cleanElement({ kind: 'iframe' }), /kind must be one of/);
            assert.throws(() => cleanElement({ kind: 'text', props: { text: 'hi {process.env}' } }), /must name a value/);
            assert.strictEqual(cleanElement({ kind: 'text', props: { text: '{game.hud.shrimp} shrimp' } }).props.text, '{game.hud.shrimp} shrimp');
            assert.throws(() => cleanElement({ kind: 'button', props: { label: 'Go', action: 'robot.delete', name: 'x' } }), /game.owner/);
            assert.strictEqual(cleanElement({ kind: 'button', props: { label: 'Feed', action: 'game.owner', name: 'food', who: 'everyone' } }).props.who, 'owner', 'an owner tool is the owner\'s whatever it says');
            const game = cleanElement({ kind: 'game', props: { template: 'shrimp-quest' }, place: { overlay: { x: 0.5, w: 0.1 } } });
            assert.deepStrictEqual([game.place.overlay.x, game.place.overlay.w, game.place.overlay.z], [0.5, 0.2, 0], 'a play area: at least a fifth of the video, under every element');
            const whole = cleanElement({ kind: 'game', props: { template: 'shrimp-quest' } });
            assert.deepStrictEqual([whole.place.overlay.x, whole.place.overlay.w, whole.place.overlay.h], [0, 1, 1], 'no area given: the whole video');
            const v = cleanView({ sprites: [{ id: 'a', x: 9, y: 0.5, label: 'x'.repeat(99), style: '<b>' }, { id: 'b', x: 'no' }], dots: [{ x: 0.5, y: 0.5, color: 'red' }], hud: { 'bad key': 1, food: 3 }, events: [{ type: 'eat', x: 2 }] });
            assert.deepStrictEqual([v.sprites.length, v.sprites[0].x, v.sprites[0].label.length, v.sprites[0].style], [1, 1.2, 32, '']);
            assert.deepStrictEqual([v.dots[0].color, v.hud, v.events[0].x], ['#d9a066', { food: 3 }, 1]);
        });

        await check('pictures are what their bytes say: PNG, GIF and WebP, nothing else', () => {
            assert.deepStrictEqual(sniffImage(PNG), { mime: 'image/png', width: 1, height: 1 });
            const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([4, 0, 3, 0]), Buffer.alloc(30)]);
            assert.deepStrictEqual(sniffImage(gif), { mime: 'image/gif', width: 4, height: 3 });
            assert.strictEqual(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
        });

        const created = await t.robot(alex, { profile_id: 'sim.rover' });
        const robot = created.robot;
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const base = `/api/v1/robots/${robot.id}/stage`;
        let game;

        await check('the owner adds Shrimp Quest from its template; nobody else can; a stage plays one game', async () => {
            const made = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'game', name: 'Shrimp Quest', props: { template: 'shrimp-quest' } } });
            assert.strictEqual(made.status, 201, made.text);
            game = made.json.element;
            assert.deepStrictEqual([game.kind, game.props.settings.max_players, game.props.settings.guests], ['game', 40, true]);
            assert.strictEqual((await t.call('POST', `${base}/elements`, { user: bob, body: { kind: 'text', props: { text: 'hi' } } })).status, 403);
            const again = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
            assert.deepStrictEqual([again.status, again.json.code], [409, 'bot.one_game']);
            const score = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'text', name: 'Count', props: { text: '{game.hud.shrimp} shrimp in the tank' }, place: { overlay: { x: 0.7, y: 0.03, w: 0.28, h: 0.08 } } } });
            assert.strictEqual(score.status, 201, score.text);
            const all = await t.call('GET', base, { user: alex });
            assert.strictEqual(all.status, 200, all.text);
            assert.deepStrictEqual(all.json.elements.map((e) => e.kind), ['game', 'text']);
            assert.ok(all.json.templates.some((x) => x.id === 'shrimp-quest') && all.json.catalog.some((k) => k.kind === 'meter'));
        });

        await check('a game is tried in the sandbox before it is saved: no view, an endless loop and a crash are refused', async () => {
            const noView = await t.call('POST', `${base}/check`, { user: alex, body: { code: 'module.exports = { tick() {} };' } });
            assert.deepStrictEqual([noView.json.ok, /view/.test(noView.json.error)], [false, true], noView.text);
            const forever = await t.call('POST', `${base}/check`, { user: alex, body: { code: 'module.exports = { view() { for (;;) {} } };' } });
            assert.strictEqual(forever.json.ok, false, forever.text);
            const bad = await t.call('PATCH', `${base}/elements/${game.id}`, { user: alex, body: { code: 'module.exports = { view() { return null.x; } };' } });
            assert.deepStrictEqual([bad.status, bad.json.code], [422, 'bot.game_failed'], bad.text);
            const tpl = await t.call('GET', `${base}/templates/shrimp-quest`, { user: alex });
            const good = await t.call('POST', `${base}/check`, { user: alex, body: { code: tpl.json.code } });
            assert.strictEqual(good.json.ok, true, good.text);
            assert.strictEqual(good.json.meta.name, 'Shrimp Quest');
            assert.strictEqual(good.json.view.sprites.length, 1, 'the check\'s tester spawned');
        });

        let owner; let bobWs;
        await check('the owner\'s socket gets the stage: the game, its styles and the tools', async () => {
            owner = await open('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            owner.send({ type: 'join', robot_id: robot.id });
            const st = await owner.waitFor((m) => m.type === 'stage' && m.game);
            assert.deepStrictEqual([st.game.name, st.game.styles.map((x) => x.key), st.tools, st.owner, st.game.running], ['Shrimp Quest', ['red', 'blue', 'gold'], true, true, true]);
            assert.deepStrictEqual(st.game.styles[0], { key: 'red', label: 'Red', color: '#e0533f' }, 'its characters, from its options');
            assert.strictEqual(st.elements.length, 2);
            assert.strictEqual(st.elements.find((e) => e.kind === 'game').code, undefined, 'a viewer never gets the code');
        });

        await check('someone signed in who is not a member plays a public stage, as a viewer: join, then tap to swim', async () => {
            const ticket = await t.call('POST', `/api/v1/robots/${robot.id}/control-ticket`, { cap: ['bot.robot.control'], headers: { 'X-OV-Subject': cara.subject } });
            assert.deepStrictEqual([ticket.status, ticket.json.role], [200, 'viewer'], `Live's ticket for anyone signed in: ${ticket.text}`);
            bobWs = await open('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            bobWs.send({ type: 'join', robot_id: robot.id });
            const joined = await bobWs.waitFor((m) => m.type === 'joined' || m.type === 'error');
            assert.deepStrictEqual([joined.type, joined.role, joined.allowed_commands], ['joined', 'viewer', []], JSON.stringify(joined));
            await bobWs.waitFor((m) => m.type === 'stage' && m.game && m.tools === false);
            bobWs.send({ type: 'stage_input', id: 'j1', input: { type: 'join', style: 'blue' } });
            assert.strictEqual((await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'j1')).ok, true);
            const first = await bobWs.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject));
            const me = first.view.sprites.find((s) => s.id === bob.subject);
            assert.deepStrictEqual([me.style, me.label, me.size], ['blue', 'Bob', 1]);
            bobWs.send({ type: 'stage_input', id: 't1', input: { type: 'tap', x: 0.9, y: 0.5 } });
            const moved = await bobWs.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject && s.x > me.x + 0.02 && s.anim === 'swim'));
            assert.ok(moved, 'it swims toward the tap');
            assert.ok(owner.messages.some((m) => m.type === 'play_by_play' && m.entries.some((e) => e.subject === bob.subject && e.what === 'joins the game')), 'the owner reads who joined');
        });

        await check('a viewer cannot use the owner\'s tools; the owner drops food and every viewer sees it', async () => {
            bobWs.send({ type: 'stage_owner', id: 'o1', action: 'food', args: {} });
            const no = await bobWs.waitFor((m) => m.type === 'stage_result' && m.id === 'o1');
            assert.deepStrictEqual([no.ok, /owner/.test(no.error)], [false, true]);
            owner.send({ type: 'stage_owner', id: 'o2', action: 'food', args: { x: 0.5, y: 0.3, count: 5 } });
            assert.strictEqual((await owner.waitFor((m) => m.type === 'stage_result' && m.id === 'o2')).ok, true);
            const fed = await bobWs.waitFor((m) => m.type === 'stage_view' && m.view.dots.length >= 5);
            assert.ok(fed.view.events.some((e) => e.type === 'food') || fed.view.dots.length >= 5);
        });

        await check('a guest plays while the owner lets guests in, as "Guest N"; not once the owner says no', async () => {
            const guest = await open('/watch');
            guest.send({ type: 'join', robot_id: robot.id });
            await guest.waitFor((m) => m.type === 'stage' && m.game && m.game.can_play === true);
            guest.send({ type: 'stage_input', id: 'g1', input: { type: 'join', style: 'gold' } });
            assert.strictEqual((await guest.waitFor((m) => m.type === 'stage_result' && m.id === 'g1')).ok, true);
            const seen = await guest.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => /^guest:/.test(s.id)));
            assert.match(seen.view.sprites.find((s) => /^guest:/.test(s.id)).label, /^Guest \d+$/);
            owner.send({ type: 'stage_owner', id: 's1', action: 'settings', args: { guests: false, max_players: 10 } });
            assert.strictEqual((await owner.waitFor((m) => m.type === 'stage_result' && m.id === 's1')).ok, true);
            await guest.waitFor((m) => m.type === 'stage' && m.game && m.game.can_play === false);
            const late = await open('/watch');
            late.send({ type: 'join', robot_id: robot.id });
            await late.waitFor((m) => m.type === 'stage');
            late.send({ type: 'stage_input', id: 'g2', input: { type: 'join' } });
            const refused = await late.waitFor((m) => m.type === 'stage_result' && m.id === 'g2');
            assert.deepStrictEqual([refused.ok, /Sign in/.test(refused.error)], [false, true], JSON.stringify(refused));
            const row = await t.db.maybe('SELECT props FROM stage_elements WHERE id = $1', [game.id]);
            assert.deepStrictEqual([row.props.settings.guests, row.props.settings.max_players], [false, 10], 'the owner\'s rules are kept');
        });

        await check('a signed-in player\'s progress is kept; a guest\'s is not', async () => {
            t.clock.offset += 6000;
            let saved = null;
            for (let i = 0; i < 60 && !saved; i++) { saved = await t.db.maybe('SELECT data FROM stage_saves WHERE element_id = $1 AND subject = $2', [game.id, bob.subject]); if (!saved) await t.wait(100); }
            assert.ok(saved && saved.data.size >= 1, 'bob\'s shrimp is kept');
            assert.strictEqual(Number(await t.db.value("SELECT count(*) FROM stage_saves WHERE subject LIKE 'guest:%'")), 0);
        });

        await check('pictures: a PNG is kept by its sha256 and served for a year, the same bytes; anything else is refused', async () => {
            const up = (body, type) => fetch(`${t.base}${base}/assets?name=shrimp.png`, { method: 'POST', body, headers: { 'Content-Type': type, Authorization: `Bearer ${t.network.signUser(alex)}`, 'Idempotency-Key': crypto.randomUUID() } });
            const r = await up(PNG, 'image/png');
            const j = await r.json();
            assert.strictEqual(r.status, 201, JSON.stringify(j));
            assert.strictEqual(j.asset.id, crypto.createHash('sha256').update(PNG).digest('hex'));
            const got = await fetch(`${t.base}${j.asset.url}`);
            assert.deepStrictEqual([got.status, got.headers.get('content-type'), got.headers.get('cache-control')], [200, 'image/png', 'public, max-age=31536000, immutable']);
            assert.match(got.headers.get('content-security-policy'), /sandbox/);
            assert.ok(Buffer.from(await got.arrayBuffer()).equals(PNG));
            assert.strictEqual((await up(Buffer.from('<svg/>'.repeat(10)), 'image/png')).status, 415, 'bytes that are not a picture');
            assert.strictEqual((await up(Buffer.from('hello'), 'text/plain')).status, 415);
            const styled = await t.call('PATCH', `${base}/elements/${game.id}`, { user: alex, body: { props: { template: 'shrimp-quest', settings: { guests: false, max_players: 10 }, styles: { red: { asset: j.asset.id, frame_w: 1, frame_h: 1, anims: { idle: { row: 0, frames: 1, fps: 0 } } } } } } });
            assert.strictEqual(styled.status, 200, styled.text);
            assert.strictEqual(styled.json.element.props.styles.red.asset, j.asset.id);
        });

        await check('removing the game tells every viewer at once', async () => {
            const n = owner.messages.length;
            assert.strictEqual((await t.call('DELETE', `${base}/elements/${game.id}`, { user: alex })).status, 204);
            await owner.waitFor((m) => owner.messages.indexOf(m) >= n && m.type === 'stage' && m.game === null);
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM stage_saves WHERE element_id = $1', [game.id])), 0, 'its saves go with it');
        });

        await check('the renderer is served beside the panel', async () => {
            const r = await fetch(`${t.base}/panel/stage-view.js`);
            assert.strictEqual(r.status, 200);
            assert.match(await r.text(), /window\.OVStage|win\.OVStage/);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
