'use strict';
// A game played by pretend viewers (the stage plan's "draft preview"): games.play runs a game in the sandbox for a few
// seconds with three pretend viewers (they join as different characters, tap, drag, hold keys; the owner's tools are
// used) and records each view. The Stage page's Try it plays the recording back in the stage's own renderer
// (/stage/replay), and an agent's stage_game_check answers what happened, so it knows a game plays, not only loads.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { createStageGames, templateCode } = require('../server/stage/games');

const BROKEN = "module.exports = { meta: { name: 'Oops' }, init(w) { w.n = 0; }, join(w) { w.n += 1; }, input(w, p, i) { if (i.type === 'tap') w.q.x = 1; }, view(w) { return { sprites: [], hud: { n: w.n } }; } };";

(async () => {
    const games = createStageGames({ store: { list: async () => [] }, hub: { subscribers: () => [], send() {}, viewerOf: () => null }, log: { warn() {}, info() {} } });
    try {
        await check('pretend viewers play Star Catch: three join, steer by tap and keys, the owner\'s star tool is used, and stars appear', async () => {
            const r = await games.play(templateCode('star-catch'), { seconds: 10 });
            assert.strictEqual(r.ok, true, r.error);
            assert.strictEqual(r.frames.length, 10 * r.hz);
            assert.deepStrictEqual([r.tally.players, r.tally.keys, r.tally.errors.length], [3, true, 0]);
            assert.ok(r.tally.tools.includes('star'), JSON.stringify(r.tally));
            assert.ok((r.tally.events.star || 0) > 0 && r.tally.sprites === 3, JSON.stringify(r.tally));
            assert.strictEqual(r.game.name, 'Star Catch');
            assert.ok(r.game.art && r.game.input && r.game.effects, 'the recording carries what the renderer needs');
            // The same game and seed play the same way: a recording shows what the code does.
            const again = await games.play(templateCode('star-catch'), { seconds: 10 });
            assert.strictEqual(JSON.stringify(again.frames), JSON.stringify(r.frames));
        });

        await check('the owner\'s first tool once, then only tools placed by a tap: Shrimp Race starts and is never stopped', async () => {
            const race = await games.play(templateCode('shrimp-race'), { seconds: 10 });
            assert.deepStrictEqual(race.tally.tools, ['start']);
            assert.ok(race.tally.events.go >= 1, JSON.stringify(race.tally));
            const quest = await games.play(templateCode('shrimp-quest'), { seconds: 10 });
            assert.deepStrictEqual(quest.tally.tools, ['food', 'food', 'food']);
        });

        await check('a game that breaks when played says where, and the recording stops there', async () => {
            const r = await games.play(BROKEN, { seconds: 10 });
            assert.strictEqual(r.ok, false);
            assert.match(r.error, /^input: .*undefined/);
            assert.ok(r.frames.length < 20, `${r.frames.length} frames`);
            const none = await games.play('module.exports = 5');
            assert.strictEqual(none.ok, false);
        });
    } finally { await games.close(); }

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await check('POST …/stage/play: a draft from the body, or the stage\'s own game with the owner\'s options and looks; the owner only', async () => {
            const empty = await t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: alex, body: {} });
            assert.strictEqual(empty.status, 422, empty.text);
            const draft = await t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: alex, body: { code: templateCode('pixel-board'), seconds: 4 } });
            assert.strictEqual(draft.status, 200, draft.text);
            assert.strictEqual(draft.json.game.name, 'Pixel Board');
            const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'star-catch', options: { names: false }, styles: { blob: { body: 'glyph', glyph: 'B' } } } } });
            assert.strictEqual(made.status, 201, made.text);
            const own = await t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: alex, body: { seconds: 3 } });
            assert.strictEqual(own.status, 200, own.text);
            assert.strictEqual(own.json.game.name, 'Star Catch');
            assert.strictEqual(own.json.styles.blob.glyph, 'B', 'the owner\'s looks travel with the recording');
            const labels = own.json.frames.filter(Boolean).flatMap((f) => f.sprites.map((s) => s.label || ''));
            assert.ok(labels.every((l) => !l), 'the owner\'s option (no names) was used');
            const other = await t.call('POST', `/api/v1/robots/${robot.id}/stage/play`, { user: bob, body: { code: templateCode('star-catch') } });
            assert.ok([403, 404].includes(other.status), String(other.status));
        });

        await check('the playback page is a shell of this site: the stage\'s renderer, no robot\'s data, framed only here', async () => {
            const res = await fetch(`${t.base}/stage/replay`);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            assert.match(html, /data-bot-overlay/);
            const scripts = [...html.matchAll(/<script src="([^"?]+)/g)].map((m) => m[1]);
            assert.deepStrictEqual(scripts, ['/panel/stage-art.js', '/panel/stage-view.js', '/panel/stage-replay.js']);
            assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'self'/);
            const js = await fetch(`${t.base}/panel/stage-replay.js`);
            assert.strictEqual(js.status, 200);
            assert.match(await js.text(), /e\.origin !== location\.origin/, 'it takes a recording from this site only');
        });

        await check('an agent\'s stage_game_check answers what happened when pretend viewers played it', async () => {
            let n = 0;
            const rpc = async (name, args) => {
                const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t.network.signDelegated(alex, { scope: 'read' })}` },
                    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
                return (await res.json()).result;
            };
            const good = await rpc('stage_game_check', { robot: robot.id, code: templateCode('star-catch') });
            const v = good.structuredContent;
            assert.strictEqual(v.ok, true, JSON.stringify(good));
            assert.strictEqual(v.played.players, 3);
            assert.ok(Object.keys(v.played.events).length > 0, JSON.stringify(v.played));
            const bad = await rpc('stage_game_check', { robot: robot.id, code: BROKEN });
            const b = bad.structuredContent || {};
            assert.ok(bad.isError || b.ok === false, JSON.stringify(bad));
        });
    } finally { await t.close(); }
    done();
})();
