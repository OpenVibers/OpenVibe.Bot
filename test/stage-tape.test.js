'use strict';
// The stage on tape (Maticus, 12-04: "stage games missing from VODs"): while a game runs, what everyone saw is kept a few
// frames a second in one-minute pieces, and a recording of the stream plays it back: OpenVibe.Video frames
// /stage/tape/<robot> over the video and hands it the video's time.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { createStageTape, HZ } = require('../server/stage/tape');
const { cleanSettings } = require('../server/stage/catalog');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const socks = [];
    try {
        await check('a piece keeps a changed view at most a few times a second, carries what happened, and rolls each minute', async () => {
            let clock = 1_800_000_000_000;
            const tape = createStageTape({ db: t.db, now: () => clock, log: { warn() {} } });
            const head = () => ({ game: { element: 'stg_game1', name: 'Tank' }, styles: {}, elements: [] });
            const view = (x, events = []) => ({ sprites: [{ id: 'a', x, y: 0.5 }], dots: [], shapes: [], hud: { food: 1 }, events });
            tape.frame('rob_tape0001', 'stg_game1', view(0.1), head);
            clock += 100; tape.frame('rob_tape0001', 'stg_game1', view(0.2, [{ type: 'eat', x: 0.2, y: 0.5 }]), head);   // too soon: its event waits
            clock += 200; tape.frame('rob_tape0001', 'stg_game1', view(0.3), head);
            clock += 300; tape.frame('rob_tape0001', 'stg_game1', view(0.3), head);   // no change, nothing happened: not kept
            const open = tape._open.get('rob_tape0001');
            assert.deepStrictEqual(open.frames.map((f) => [f.t, f.v ? f.v.sprites[0].x : null, (f.e || []).map((e) => e.type)]), [[0, 0.1, []], [300, 0.3, ['eat']]]);
            clock += 60_000; tape.frame('rob_tape0001', 'stg_game1', view(0.123456), head);   // a minute on: a new piece
            await tape.close('rob_tape0001');
            const got = await tape.pieces('rob_tape0001', 1_800_000_000_000, clock);
            assert.deepStrictEqual(got.map((p) => [p.t0 - 1_800_000_000_000, p.frames.length, p.hz]), [[0, 2, HZ], [60_600, 1, HZ]]);
            assert.strictEqual(got[1].frames[0].v.sprites[0].x, 0.123, 'three places');
            assert.strictEqual(got[0].head.game.name, 'Tank');
            assert.deepStrictEqual(await tape.pieces('rob_tape0001', clock + 60_000, clock + 120_000), [], 'nothing after');
            await t.db.query("UPDATE stage_tape SET ended_at = now() - interval '31 days' WHERE robot_id = 'rob_tape0001'");
            await tape.prune(30);
            assert.deepStrictEqual(await tape.pieces('rob_tape0001', 1_800_000_000_000, clock), [], 'gone after 30 days');
            assert.strictEqual(cleanSettings({}).tape, true, 'on unless the owner turns it off');

            // A quiet tank: the view does not change, but the game runs on. The piece says how long (end), and the next
            // minute's piece starts with the whole view.
            clock = 1_900_000_000_000;
            tape.frame('rob_tape0002', 'stg_game1', view(0.5), head);
            clock += 20_000; tape.touch('rob_tape0002');
            let r = await tape.recent('rob_tape0002');
            assert.deepStrictEqual([r.piece.end, r.piece.frames.length, r.piece.frames[0].v.sprites[0].x], [20_000, 1, 0.5], 'live: the whole view, still running');
            clock += 45_000; tape.touch('rob_tape0002');   // a minute on: written, and the next starts with the view
            clock += 10_000; tape.touch('rob_tape0002');
            await tape.close('rob_tape0002');
            const quiet = await tape.pieces('rob_tape0002', 1_900_000_000_000, clock);
            assert.deepStrictEqual(quiet.map((p) => [p.t0 - 1_900_000_000_000, p.end, p.frames.length, !!p.frames[0].v]), [[0, 65_000, 1, true], [65_000, 10_000, 1, true]]);
            r = await tape.recent('rob_tape0002');
            assert.deepStrictEqual([r.still, r.piece.frames.length, r.piece.frames[0].v.sprites[0].x], [true, 1, 0.5], 'nothing taping: the last view kept, as a still');
            clock += 11 * 60_000;
            assert.strictEqual((await tape.recent('rob_tape0002')).piece, null, 'ten minutes on, nothing');
            assert.strictEqual(cleanSettings({ tape: false }).tape, false);
        });

        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
        assert.strictEqual(made.status, 201, made.text);
        await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'text', props: { text: 'Food: {game.hud.food}' } } });

        await check('a game played over a socket is on tape, and the tape page and its pieces answer for a stage on its stream', async () => {
            const started = Date.now();
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
            ws.send({ type: 'stage_input', id: 'j', input: { type: 'join', style: 'gold' } });
            assert.strictEqual((await ws.waitFor((m) => m.type === 'stage_result' && m.id === 'j')).ok, true);
            ws.send({ type: 'stage_input', id: 't', input: { type: 'tap', x: 0.8, y: 0.5 } });
            await ws.waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject && s.anim === 'swim'), 6000);
            // A frame is kept at most every quarter second: give it a second of swimming.
            let res = null;
            for (let tries = 0; tries < 20; tries++) {
                res = await t.call('GET', `/stage/tape/${robot.id}/pieces.json?from=${started - 1000}&to=${Date.now() + 1000}`);
                if (res.status !== 200 || (res.json.pieces[0] && res.json.pieces[0].frames.length >= 3)) break;
                await new Promise((r) => setTimeout(r, 250));
            }
            assert.strictEqual(res.status, 200, res.text);
            const p = res.json.pieces[0];
            assert.ok(p && p.frames.length >= 2, JSON.stringify(res.json).slice(0, 300));
            assert.strictEqual(p.head.game.name, 'Shrimp Quest');
            assert.deepStrictEqual(p.head.elements.map((e) => e.kind), ['text'], 'what everyone sees beside the game');
            assert.ok(!JSON.stringify(p).includes('module.exports'), 'never the code');
            assert.ok(p.frames.some((f) => f.v && f.v.sprites.some((s) => s.id === bob.subject && s.style === 'gold')), 'the shrimp, as everyone saw it');
            const page = await t.call('GET', `/stage/tape/${robot.id}`);
            assert.strictEqual(page.status, 200);
            assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/openvibe\.video/);
            assert.match(page.text, /data-tape="rob_[^"]+" data-parent-origins="https:\/\/openvibe\.video https:\/\/openvibe\.live https:\/\/www\.openvibe\.live"/);
            assert.ok(!/data-live/.test(page.text), 'a recording by default');
            const livePage = await t.call('GET', `/stage/tape/${robot.id}?live=1`);
            assert.match(livePage.text, /data-tape="rob_[^"]+" data-live/);
            const now = await t.call('GET', `/stage/tape/${robot.id}/live.json`);
            assert.deepStrictEqual([now.status, now.headers.get('cache-control')], [200, 'public, max-age=2']);
            assert.ok(now.json.piece && now.json.piece.frames[0].v, 'the piece being taped, from a whole view');
            assert.strictEqual(now.json.piece.head.game.name, 'Shrimp Quest');
            assert.match(page.text, /\/panel\/stage-tape\.js/);
        });

        await check('a stage that is not on its stream has no tape to read; a stretch long over is cached', async () => {
            await t.db.query('UPDATE robots SET embed_public = false WHERE id = $1', [robot.id]);
            assert.strictEqual((await t.call('GET', `/stage/tape/${robot.id}/pieces.json?from=0&to=1`)).status, 404);
            assert.strictEqual((await t.call('GET', `/stage/tape/${robot.id}`)).status, 404);
            assert.strictEqual((await t.call('GET', '/stage/tape/rob_nope/pieces.json?from=0&to=1')).status, 404);
            await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
            const old = await t.call('GET', `/stage/tape/${robot.id}/pieces.json?from=1000&to=2000`);
            assert.deepStrictEqual([old.status, old.json.pieces, old.headers.get('cache-control')], [200, [], 'public, max-age=3600']);
            assert.strictEqual((await t.call('GET', `/stage/tape/${robot.id}/pieces.json?from=5&to=1`)).status, 422);
        });

        await check('the owner turns taping off in the game\'s settings', async () => {
            const st = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: alex });
            const game = st.json.elements.find((e) => e.kind === 'game');
            const saved = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${game.id}`, { user: alex, body: { props: { ...game.props, settings: { ...game.props.settings, tape: false } } } });
            assert.strictEqual(saved.status, 200, saved.text);
            const tape = t.app.locals.stageTape;
            await tape.close(robot.id);
            const after = Date.now();
            socks[0].send({ type: 'stage_input', id: 't2', input: { type: 'tap', x: 0.2, y: 0.4 } });
            await socks[0].waitFor((m) => m.type === 'stage_view' && m.view.sprites.some((s) => s.id === bob.subject && s.anim === 'swim'), 6000);
            await tape.close(robot.id);
            const res = await t.call('GET', `/stage/tape/${robot.id}/pieces.json?from=${after}&to=${Date.now() + 1000}`);
            assert.deepStrictEqual(res.json.pieces.filter((p) => p.t0 >= after), [], 'nothing kept after it was turned off');
        });

        await check('the player follows the video\'s time from the page around it only, and draws nothing where there is no tape', () => {
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-tape.js'), 'utf8');
            assert.match(js, /if \(e\.source !== window\.parent \|\| !parents\.includes\(e\.origin\)\) return;/);
            assert.match(js, /if \(d\.type !== 'ov-stage-time'\) return;/);
            assert.match(js, /if \(!p\) \{ if \(headKey\) blank\(\); return; \}/);
            assert.match(js, /const end = Number\.isFinite\(Number\(best\.end\)\) \? Number\(best\.end\) \+ 1500/, 'a still tank shows until the game stopped');
            assert.match(js, /fetch\(`\/stage\/tape\/\$\{encodeURIComponent\(robot\)\}\/live\.json`/);
            // 12-15: with no game on, live.json is asked every 10 s, not every 2 s; never while hidden (one chain of timers).
            assert.match(js, /const LIVE_IDLE = 10000;/);
            assert.match(js, /\.then\(\(\) => \{ asking = false; later\(idle \? LIVE_IDLE : LIVE_POLL\); \}\);/);
            assert.ok(!/setInterval\(poll/.test(js), 'no fixed 2 s interval');
            assert.ok(!/innerHTML/.test(js));
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* */ } }
        await t.close();
    }
    done();
})();
