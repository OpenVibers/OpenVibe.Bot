'use strict';
/**
 * The stage for OBS (12-10, Maticus: Shrimp Quest was missing from his Kick restream, "draw the game into the restream
 * or give an OBS overlay link with a transparent background"). /stage/overlay/<robot> is a transparent page that draws a
 * public stage's game live from the watch socket, with nothing to press, never framed; a stage not on a stream is 404;
 * the owner's Stage page gives the link (with Copy) once the stage is on the stream.
 *
 *   node test/stage-obs-overlay.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const socks = [];
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
        assert.strictEqual(made.status, 201, made.text);

        await check('a stage not on its stream has no overlay, and its owner\'s page offers no link', async () => {
            const r = await t.call('GET', `/stage/overlay/${robot.id}`);
            assert.strictEqual(r.status, 404);
            assert.match(r.text, /Show on your stream/);
            assert.strictEqual((await t.call('GET', '/stage/overlay/rob_nope')).status, 404);
            const editor = await (await fetch(`${t.base}/panel/${robot.id}/stage`, { headers: cookie(alex) })).text();
            assert.ok(!editor.includes('data-se-obs'), 'no link to a stage nobody may watch');
        });

        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        await check('on the stream: a transparent page with the game only, never framed, never indexed', async () => {
            const r = await t.call('GET', `/stage/overlay/${robot.id}`);
            assert.strictEqual(r.status, 200, r.text);
            assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
            assert.match(r.text, new RegExp(`<main id="panel" class="stage-tape-host stage-obs-host" data-robot-id="${robot.id}"><div data-bot-overlay hidden></div></main>`));
            assert.match(r.text, /class="[^"]*stage-replay-body is-tape is-obs/, 'the replay body: no chips, no pad, no sheet, a clear background');
            assert.match(r.text, /<html[^>]*class="[^"]*is-tape/);
            assert.match(r.text, /noindex/);
            const scripts = [...r.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1].replace(/\?.*$/, ''));
            for (const s of ['/panel/stage-art.js', '/panel/stage-view.js', '/panel/stage-overlay.js']) assert.ok(scripts.includes(s), `${s} in ${scripts.join(' ')}`);
            const js = await t.call('GET', '/panel/stage-overlay.js');
            assert.strictEqual(js.status, 200);
            assert.match(js.text, /\/watch`/, 'the watch socket');
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
            assert.match(css, /\.stage-replay-body \.stage-chrome, \.stage-replay-body \.stage-you, \.stage-replay-body \.stage-pad \{ display: none !important; \}/);
            assert.match(css, /html\.is-tape \{ color-scheme: light; background: transparent; \}/);
        });

        await check('what the overlay reads: an anonymous watcher of the public stage gets the game, live', async () => {
            const ws = await t.ws('/watch');
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            const stage = await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            assert.strictEqual(stage.game.name, 'Shrimp Quest');
            await ws.waitFor((m) => m.type === 'stage_view', 6000);
        });

        await check('the owner\'s Stage page gives the link, with Copy', async () => {
            const editor = await (await fetch(`${t.base}/panel/${robot.id}/stage`, { headers: cookie(alex) })).text();
            assert.match(editor, new RegExp(`<input id="se-obs-url" class="se-obs-url" type="text" readonly value="[^"]*/stage/overlay/${robot.id}\\?fill=1" data-se-obs><button class="se-btn" type="button" data-se-obs-copy>Copy</button>`));
            assert.match(editor, /add a Browser source with this link over your camera/);
            assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8'), /closest\('\[data-se-obs-copy\]'\)/);
            // 12-12 (Maticus's cockpit for OBS): the link fills the source; another shape is one word away.
            assert.match(editor, /end the link with \?aspect=16:9, \?aspect=9:16 for a phone stream/);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
