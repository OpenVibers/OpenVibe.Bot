'use strict';
/**
 * A stage game on its own page, stream or not (12-12, Maticus: "confirm the Games page can run Shrimp Quest on its own
 * without a stream. If it can, we just add the tank background and it's playable"). A public stage's game already runs
 * and takes players with no stream; /stage/play/<robot> opens it full-page on the game's backdrop (meta.backdrop, or the
 * owner's pick in the Look tab), at the stream's shape, with the whole play area for taps.
 *
 *   node test/stage-play-page.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { metaOf } = require('../server/stage/games');
const { cleanElement, BACKDROPS } = require('../server/stage/catalog');

(async () => {
    await check('a backdrop is one of a few, from the game or the owner; anything else is none', async () => {
        assert.deepStrictEqual(BACKDROPS, ['tank', 'sky', 'space', 'grass', 'night', 'plain']);
        assert.strictEqual(metaOf({ backdrop: 'tank' }, 'x').backdrop, 'tank');
        assert.ok(!('backdrop' in metaOf({ backdrop: 'url(evil)' }, 'x')));
        assert.strictEqual(cleanElement({ kind: 'game', props: { template: 'shrimp-quest', backdrop: 'space' } }).props.backdrop, 'space');
        assert.ok(!('backdrop' in cleanElement({ kind: 'game', props: { template: 'shrimp-quest', backdrop: 'lava' } }).props));
        assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'stage', 'templates', 'shrimp-quest.js'), 'utf8'), /\n {2}backdrop: 'tank',\n/, 'Shrimp Quest swims in a tank');
        const games = fs.readFileSync(path.join(__dirname, '..', 'server', 'stage', 'games.js'), 'utf8');
        assert.match(games, /'shrimp-quest': \{ name: 'Shrimp Quest', backdrop: 'tank',/, 'and so does a game grown from its code');
        assert.match(games, /return p\.backdrop \|\| \(g\.meta && g\.meta\.backdrop\) \|\| \(\(TEMPLATES\[p\.template\] \|\| \{\}\)\.backdrop\) \|\| null;/);
    });

    await check('the stage draws it only when asked, never over a stream; the whole area takes taps there', async () => {
        const view = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
        assert.match(view, /const backdropOn = askedQ\.get\('backdrop'\) === '1';/);
        assert.match(view, /if \(backdropOn\) layer\.dataset\.backdrop = \(m\.game && m\.game\.backdrop\) \|\| 'plain';/);
        assert.match(view, /overlayMode && !pageAspect && !backdropOn \? Math\.min/, 'no player bar to keep clear');
        assert.match(view, /if \(overlayMode && !backdropOn && !\(playing && narrowNow\)\) bar\.append\(lookChip\(\)\);/, 'no Overlay look with nothing under it');
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'panel.css'), 'utf8');
        for (const b of BACKDROPS.filter((x) => x !== 'plain')) assert.ok(css.includes(`.stage-layer[data-backdrop="${b}"]`), b);
        assert.match(css, /html\[data-ov-motion="off"\] \.stage-layer\[data-backdrop="tank"\]::before \{ animation: none; \}/, 'the bubbles stop with motion off');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const socks = [];
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
        assert.strictEqual(made.status, 201, made.text);

        await check('a stage that is not public has no play page', async () => {
            const r = await t.call('GET', `/stage/play/${robot.id}`);
            assert.strictEqual(r.status, 404);
        });

        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);

        await check('a public one opens full-page on its backdrop, at the stream\'s shape or filling the window', async () => {
            const r = await fetch(`${t.base}/stage/play/${robot.id}`, { redirect: 'manual' });
            assert.strictEqual(r.status, 302);
            assert.strictEqual(r.headers.get('location'), `/panel/${robot.id}/embed?mode=overlay&video=0&backdrop=1&aspect=16:9`);
            const f = await fetch(`${t.base}/stage/play/${robot.id}?fill=1`, { redirect: 'manual' });
            assert.strictEqual(f.headers.get('location'), `/panel/${robot.id}/embed?mode=overlay&video=0&backdrop=1&fill=1`);
            const page = await fetch(`${t.base}${r.headers.get('location')}`);
            assert.strictEqual(page.status, 200, 'signed out, the page opens');
        });

        await check('with no stream, an anonymous watcher gets the game running and its backdrop', async () => {
            const ws = await t.ws('/watch');
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            const stage = await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.running, 6000);
            assert.strictEqual(stage.game.backdrop, 'tank');
        });

        await check('the owner\'s pick wins, and the Stage page gives the play link with its own Copy', async () => {
            const game = made.json.element || made.json;
            assert.ok(game && game.id, JSON.stringify(made.json).slice(0, 200));
            const up = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${game.id}`, { user: alex, body: { props: { ...game.props, backdrop: 'night' } } });
            assert.strictEqual(up.status, 200, up.text);
            const ws = await t.ws('/watch');
            socks.push(ws);
            ws.send({ type: 'join', robot_id: robot.id });
            const stage = await ws.waitFor((m) => m.type === 'stage' && m.game && m.game.backdrop === 'night', 6000);
            assert.ok(stage);
            const editor = await (await fetch(`${t.base}/panel/${robot.id}/stage`, { headers: cookie(alex) })).text();
            assert.match(editor, new RegExp(`id="se-play-url" class="se-obs-url" type="text" readonly value="[^"]*/stage/play/${robot.id}"`));
            assert.match(editor, /embed\?mode=overlay&amp;video=0&amp;backdrop=1"/, 'the preview shows it too');
            const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');
            assert.match(js, /const row = btn\.closest\('\.se-obs-row'\);/, 'each Copy copies its own link');
            assert.match(js, /field\('Background with no stream under it', chips\(BACKDROP_CHOICES/);
        });
    } finally {
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        await t.close();
        done();
    }
})();
