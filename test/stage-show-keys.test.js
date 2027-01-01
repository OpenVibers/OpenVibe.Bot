'use strict';
/**
 * Keys for a show that runs elsewhere (12-31): a creator's own program runs the show and needs the viewers' presses.
 * The creator adds the Show keys template with one press, its program downloads the reader from /docs/stage/keys.js,
 * and the reader, as downloaded, plays against this Bot's public /watch socket: a viewer's held arrow is one press and
 * is counted held, then let go; a chat word from another site is a press; a dropped socket connects again by itself and
 * plays the presses it missed once, never an old one again. The guide names every step it relies on.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const creator = t.network.newUser('creator');
    const viewer = t.network.newUser('viewer');
    const live = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read', 'bot.robot.control'] });
    let feed = null;
    try {
        const { robot } = await t.robot(creator, { name: 'My show', profile_id: 'stream.stage' });

        await check('Show keys is among the stage game templates, and one press adds it', async () => {
            const st = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: creator });
            const tpl = st.json.templates.find((x) => x.id === 'show-keys');
            assert.ok(tpl && tpl.name === 'Show keys' && /public feed/.test(tpl.words), JSON.stringify(st.json.templates));
            // What the editor's card sends (public/stage-editor.js renderAdd): the template, no code.
            const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: creator, body: { kind: 'game', name: tpl.name, props: { template: tpl.id } } });
            assert.strictEqual(made.status, 201, made.text);
            const again = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: creator });
            assert.strictEqual(again.json.game_meta.picker, 'none', 'Play joins at once: no character to choose');
            assert.deepStrictEqual(again.json.game_meta.input.keys, ['up', 'down', 'left', 'right', 'a', 'b']);
        });
        // The creator's "Show on your stream" (POST /robots/:id/on-stream) turns this on.
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-keys-'));
        await check('the reader downloads as plain text, the same file as docs/stage/keys.js', async () => {
            const r = await fetch(`${t.base}/docs/stage/keys.js`);
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            const text = await r.text();
            assert.strictEqual(text, fs.readFileSync(path.join(__dirname, '..', 'docs', 'stage', 'keys.js'), 'utf8'));
            assert.ok(text.includes("'wss://openvibe.bot/watch'"), 'it connects to the public watch socket by default');
            fs.writeFileSync(path.join(dir, 'keys.js'), text);
        });

        const { listen } = require(path.join(dir, 'keys.js'));
        const presses = [], helds = [], states = [];
        const wsUrl = `${t.base.replace(/^http/, 'ws')}/watch`;
        feed = listen(robot.id, { press: (p) => presses.push(p), held: (h) => helds.push(h), state: (s) => states.push(s) }, { url: wsUrl });
        const until = async (ok, what, ms = 8000) => {
            const end = Date.now() + ms;
            while (!ok()) {
                if (Date.now() > end) throw new Error(`waited for ${what}: ${JSON.stringify({ presses, helds: helds.slice(-3), states })}`);
                await new Promise((r) => setTimeout(r, 25));
            }
        };
        await until(() => helds.length > 0, 'the first frame');

        const v = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(viewer)}` } });
        await check('a viewer holds an arrow: one press, counted held, then let go', async () => {
            v.send({ type: 'join', robot_id: robot.id });
            await v.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            v.send({ type: 'stage_input', input: { type: 'join' } });
            await v.waitFor((m) => m.type === 'stage_result', 6000);
            v.send({ type: 'stage_input', input: { type: 'key', key: 'up', down: true } });
            await until(() => helds.some((h) => h.up === 1), 'up held');
            v.send({ type: 'stage_input', input: { type: 'key', key: 'up', down: false } });
            await until(() => helds.at(-1).up === 0 && helds.some((h) => h.up === 1), 'up let go');
            assert.deepStrictEqual(presses.map((p) => [p.n, p.key]), [[1, 'up']]);
            assert.strictEqual(typeof presses[0].name, 'string');
        });

        await check('a word from another site\'s chat is a press, a button\'s word too', async () => {
            for (const word of ['left', 'map']) {
                const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word, relay: { platform: 'rs', name: 'viewer-two' } } });
                assert.deepStrictEqual([r.status, r.json.handled, r.json.ok], [200, true, true], r.text);
                await until(() => presses.some((p) => p.key === word), `${word} played`);
            }
            assert.deepStrictEqual(presses.map((p) => [p.n, p.key]), [[1, 'up'], [2, 'left'], [3, 'map']]);
        });

        await check('a dropped socket connects again by itself: the press it missed plays once, old ones never again', async () => {
            const before = states.length;
            t.hub.closeWatchers(robot.id, 'test: the line dropped');
            await until(() => states.slice(before).includes('closed'), 'closed');
            // While the reader is away (it waits 0.5 s before it connects again).
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word: 'right', relay: { platform: 'rs', name: 'viewer-two' } } });
            assert.strictEqual(r.json.ok, true, r.text);
            await until(() => states.slice(before).includes('connected'), 'connected again');
            await until(() => presses.some((p) => p.key === 'right'), 'right played');
            // A frame after the reconnect still carries the old presses in p1 to p12: none of them plays again.
            v.send({ type: 'stage_input', input: { type: 'key', key: 'b', down: true } });
            await until(() => presses.some((p) => p.key === 'b'), 'b played');
            assert.deepStrictEqual(presses.map((p) => [p.n, p.key]), [[1, 'up'], [2, 'left'], [3, 'map'], [4, 'right'], [5, 'b']]);
        });

        await check('a name with a line break still plays its press, on one line', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word: 'a', relay: { platform: 'rs', name: 'Two\nlines\u2028here' } } });
            assert.deepStrictEqual([r.status, r.json.ok], [200, true], r.text);
            await until(() => presses.some((p) => p.key === 'a'), 'a played');
            assert.deepStrictEqual(presses.at(-1), { n: 6, key: 'a', name: 'Two lines here' });
        });

        await check('reset-after-window: the owner resets while the reader is away, after more presses than it keeps: the press after it plays once', async () => {
            // Eight different words: chat lets go of a key a moment later, and the same key again before that is still held.
            for (const [i, word] of ['up', 'down', 'left', 'right', 'a', 'map', 'inventory', 'exit'].entries()) {
                const before = presses.length;
                const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word, relay: { platform: 'rs', name: 'viewer-two' } } });
                assert.strictEqual(r.json.ok, true, r.text);
                await until(() => presses.length > before, `press ${7 + i} played`);
            }
            assert.strictEqual(presses.at(-1).n, 14, 'the slots it keeps now hold 3 to 14');
            const count = presses.length, before = states.length;
            t.hub.closeWatchers(robot.id, 'test: the line dropped');
            await until(() => states.slice(before).includes('closed'), 'closed');
            const reset = await t.call('POST', `/api/v1/robots/${robot.id}/stage/actions`, { user: creator, body: { action: 'reset' } });
            assert.strictEqual(reset.status, 200, reset.text);
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/stage/chat`, { token: live, body: { word: 'b', relay: { platform: 'rs', name: 'viewer-two' } } });
            assert.strictEqual(r.json.ok, true, r.text);
            await until(() => states.slice(before).includes('connected'), 'connected again');
            await until(() => presses.length > count, 'the press after the reset played');
            assert.deepStrictEqual(presses.slice(count).map((p) => [p.n, p.key]), [[1, 'b']]);
        });

        await check('the guide gives every step in order, one command each, with no key or token in it', async () => {
            const md = await (await fetch(`${t.base}/docs/stage.md`)).text();
            const part = md.slice(md.indexOf('## Keys for a show that runs elsewhere'), md.indexOf('## API'));
            assert.ok(part.length > 1000, 'the part is there, before the API');
            const steps = ['/robots/new', 'A stream (no robot)', 'Add robot', 'Show keys', 'Show on your stream', 'node --version',
                '/docs/stage/keys.js', 'node keys.js rob_…', 'wss://openvibe.bot/watch', '"type":"join"'];
            let at = -1;
            for (const s of steps) { const i = part.indexOf(s, at + 1); assert.ok(i > at, `"${s}" comes next`); at = i; }
            for (const field of ['`n`', '`p1` to `p12`', '`h_up`', '`h_b`', 'reconnect', 'silent', '4003']) assert.ok(part.includes(field), field);
            assert.doesNotMatch(part, /eyJ[A-Za-z0-9_-]{10,}|Bearer [A-Za-z0-9]|rob_[A-Za-z0-9]/, 'no token and no real id');
            // The words it names on the pages are the pages' own.
            assert.ok((await (await fetch(`${t.base}/robots/new`, { headers: { Cookie: `ov_token=${t.network.signUser(creator)}` } })).text()).includes('A stream (no robot)'));
            assert.ok(fs.readFileSync(path.join(__dirname, '..', 'server', 'stage', 'page.js'), 'utf8').includes('>Show on your stream</button>'));
        });

        // The reader against the template's own views, as Bot's view cleaner sends them (no socket, no clock).
        const { reader } = require(path.join(dir, 'keys.js'));
        const { loadTemplate } = require('../server/stage/local-game');
        const { cleanView } = require('../server/stage/catalog');
        const game = loadTemplate('show-keys');
        const hudOf = (w) => cleanView(game.view(w)).hud;
        const tap = (w, name, key) => {
            const p = { id: `usr_${name}`, name };
            game.join(w, p);
            game.input(w, p, { type: 'key', key, down: true });
            game.input(w, p, { type: 'key', key, down: false });
        };
        await check('a game that keeps a line break in a name (code copied before this) still has its press read', async () => {
            const got = [];
            const take = reader({ press: (p) => got.push(p) });
            take({ n: 0 });
            take({ n: 1, p1: '1|up|Two\nlines' });
            assert.deepStrictEqual(got, [{ n: 1, key: 'up', name: 'Two\nlines' }]);
        });
        await check('presses after a reset or a restart from an older copy, while the reader was away, all play once', async () => {
            const w = {};
            game.init(w);
            const got = [];
            const take = reader({ press: (p) => got.push(`${p.n}:${p.key}:${p.name}`) });
            take(hudOf(w));
            for (let i = 0; i < 5; i++) { tap(w, `p${i}`, 'up'); take(hudOf(w)); }
            const copy = JSON.parse(JSON.stringify(w));   // Bot's world snapshot, after the third press
            copy.n = 3; copy.log = copy.log.slice(0, 3);
            // Bot stopped without its last snapshot and started from the copy; two viewers pressed before the reader came back.
            tap(copy, 'q0', 'left'); tap(copy, 'q1', 'left');
            take(hudOf(copy));
            take(hudOf(copy));   // the same frame again plays nothing
            // The owner's Reset, then three presses (fewer than the number kept) before the reader looks again.
            game.owner(copy, 'reset', {});
            for (let i = 0; i < 3; i++) tap(copy, `r${i}`, 'b');
            take(hudOf(copy));
            // A reset and more presses than the number kept.
            game.owner(copy, 'reset', {});
            for (let i = 0; i < 4; i++) tap(copy, `s${i}`, 'a');
            take(hudOf(copy));
            assert.deepStrictEqual(got, ['1:up:p0', '2:up:p1', '3:up:p2', '4:up:p3', '5:up:p4', '4:left:q0', '5:left:q1',
                '1:b:r0', '2:b:r1', '3:b:r2', '1:a:s0', '2:a:s1', '3:a:s2', '4:a:s3']);
        });
        await check('reset-after-window: 11, 12 or 13 presses, a reset while away, one B: that B plays once, its frame again plays nothing', async () => {
            for (const before of [11, 12, 13]) {
                const w = {};
                game.init(w);
                const got = [];
                const take = reader({ press: (p) => got.push(`${p.n}:${p.key}`) });
                take(hudOf(w));
                for (let i = 0; i < before; i++) { tap(w, `p${i}`, 'up'); take(hudOf(w)); }
                got.length = 0;
                game.owner(w, 'reset', {}, { now: 5000, random: Math.random });
                tap(w, 'r0', 'b');
                take(hudOf(w));
                take(hudOf(w));
                assert.deepStrictEqual(got, ['1:b'], `after ${before} presses`);
            }
        });
        await check('a restart from a copy taken before the reset: the copy\'s old presses stay played, a new one plays', async () => {
            const w = {};
            game.init(w);
            const got = [];
            const take = reader({ press: (p) => got.push(`${p.n}:${p.key}`) });
            take(hudOf(w));
            for (let i = 0; i < 13; i++) { tap(w, `p${i}`, 'up'); take(hudOf(w)); }
            const copy = JSON.parse(JSON.stringify(w));
            game.owner(w, 'reset', {}, { now: 6000, random: Math.random });
            tap(w, 'r0', 'b');
            take(hudOf(w));
            tap(copy, 'q0', 'left');   // Bot came back from the copy, and a viewer pressed before the reader looked
            take(hudOf(copy));
            take(hudOf(copy));
            assert.deepStrictEqual(got.slice(13), ['1:b', '14:left']);
        });
        await check('a restart from a copy of the same run, taken after press 1: a press before the reader looks again plays once', async () => {
            // Bot crashed (a graceful stop keeps its last world) and kept the world of the same revision: the same g.
            const w = {};
            game.init(w, { now: 7000, random: Math.random });
            const got = [];
            const take = reader({ press: (p) => got.push(`${p.n}:${p.key}:${p.name}`) });
            take(hudOf(w));
            tap(w, 'p0', 'up'); take(hudOf(w));
            const copy = JSON.parse(JSON.stringify(w));   // Bot's world snapshot, after press 1
            for (let i = 1; i < 14; i++) { tap(w, `p${i}`, 'up'); take(hudOf(w)); }
            assert.strictEqual(hudOf(w).p1.split(/[.|]/)[0], '3', 'the slots hold 3 to 14');
            got.length = 0;
            tap(copy, 'q0', 'b');   // a viewer presses B before the reader's first frame after the restart
            assert.strictEqual(hudOf(copy).g, hudOf(w).g, 'the same run');
            take(hudOf(copy));
            take(hudOf(copy));      // the same frame again plays nothing
            tap(copy, 'q1', 'a'); take(hudOf(copy));
            assert.deepStrictEqual(got, ['2:b:q0', '3:a:q1'], 'press 1 stays played, B and the press after it play once');
        });
        await check('same-press-after-restore: a restart from a copy after press 1, then the same viewer presses the same key as press 2: it plays once', async () => {
            // Bot kept the world of the same revision (the same g) from after press 1; the reader had read through 14.
            const w = {};
            game.init(w, { now: 8000, random: Math.random });
            const got = [], quiet = [];
            const take = reader({ press: (p) => got.push(`${p.n}:${p.key}:${p.name}`) });
            const other = reader({ press: (p) => quiet.push(`${p.n}:${p.key}:${p.name}`) });   // reads the same, for the unchanged copy
            const both = (hud) => { take(hud); other(hud); };
            both(hudOf(w));
            tap(w, 'p0', 'up'); both(hudOf(w));
            const copy = JSON.parse(JSON.stringify(w));   // Bot's world snapshot, after press 1
            let old2 = '';
            for (let i = 1; i < 14; i++) { tap(w, `p${i}`, 'up'); both(hudOf(w)); if (i === 1) old2 = hudOf(w).p2; }
            got.length = 0; quiet.length = 0;
            // The snapshot as it was, twice: nothing in it plays again.
            other(hudOf(copy)); other(hudOf(copy));
            assert.deepStrictEqual(quiet, [], 'the unchanged snapshot replays nothing');
            // A fresh press, the same viewer and key as the old press 2, before the reader's first frame after the restart.
            tap(copy, 'p1', 'up');
            const fresh = hudOf(copy).p2;
            take(hudOf(copy));
            take(hudOf(copy));      // the same frame again plays nothing
            tap(copy, 'q1', 'a'); take(hudOf(copy));
            assert.deepStrictEqual(got, ['2:up:p1', '3:a:q1'], 'the fresh Up and the press after it, once each');
            assert.strictEqual(fresh.replace(/\.[a-z0-9]+\|/, '|'), old2.replace(/\.[a-z0-9]+\|/, '|'), 'the same words as the old press 2');
            assert.notStrictEqual(fresh, old2, 'its own id, not the old press 2\'s');
            // The id is kept in the world, so in Bot's copies of it: a copy taken now and restored replays nothing.
            take(hudOf(JSON.parse(JSON.stringify(copy))));
            assert.deepStrictEqual(got, ['2:up:p1', '3:a:q1']);
        });
        await check('a long key and name still keep the press id whole in the 60-character hud text', async () => {
            const w = {};
            game.init(w, { now: 9000, random: Math.random });
            const p = { id: 'usr_long', name: 'x'.repeat(40) };
            game.join(w, p);
            game.input(w, p, { type: 'button', key: 'k'.repeat(24), down: true });
            const line = hudOf(w).p1;
            assert.match(line, /^1\.[a-z0-9]+\|k{24}\|x+$/);
            assert.ok(line.length <= 60, line);
            const got = [];
            const take = reader({ press: (q) => got.push(q) });
            take({ n: 0, g: hudOf(w).g });
            take(hudOf(w));
            assert.deepStrictEqual(got.map((q) => [q.n, q.key]), [[1, 'k'.repeat(24)]]);
        });
        await check('a game without g (code copied before this) that takes one on: its old presses stay played', async () => {
            const got = [];
            const take = reader({ press: (p) => got.push(`${p.n}:${p.key}`) });
            const slots = (from, to) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`p${i + 1}`, `${from + i}|up|x`]));
            take({ n: 13, ...slots(2, 13) });
            take({ n: 14, g: 'new', ...slots(3, 14) });
            assert.deepStrictEqual(got, ['14:up']);
        });
    } finally {
        if (feed) feed.stop();
        await t.close();
    }
    done();
})();
