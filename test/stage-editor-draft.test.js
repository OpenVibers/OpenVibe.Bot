'use strict';
/**
 * Two notes from Codex's Stage walk (12-10):
 *   #468 Add → Your own game put Star Catch on the stream at once, while the editor said Save puts it on. It is now
 *        added switched off, says so, and its first Save switches it on. On the server: a game added off reaches no
 *        viewer until it is switched on.
 *   #467 On a phone the result of a try and the Try buttons sat under a tall code box. The recording, the result line
 *        and Try now come before the code.
 *
 *   node test/stage-editor-draft.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');

(async () => {
    await check('Your own game is added off and opened as a first save', async () => {
        assert.match(js, /call\('POST', '\/elements', \{ kind: 'game', name: 'My game', props: \{ template: 'star-catch' \}, code: tpl\.code, enabled: false \}\)/);
        assert.match(js, /openSheet\(\{ \.\.\.state\.elements\.find\(\(e\) => e\.id === made\.element\.id\), firstSave: true \}, 'code'\)/);
        assert.match(js, /\.\.\.\(e\.firstSave \? \{ enabled: true \} : \{\}\)/, 'its first Save switches it on');
        assert.match(js, /'Not on your stream yet: Try it, then Save to put it on\.'/);
    });

    await check('the recording, the result and Try come before the code', async () => {
        assert.match(js, /panes\.code\.append\(replay, codeNote, codeActions, code,/);
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        await check('a game added off reaches no viewer until its first Save switches it on', async () => {
            const tpl = await t.call('GET', `/api/v1/robots/${robot.id}/stage/templates/star-catch`, { user: alex });
            assert.strictEqual(tpl.status, 200, tpl.text);
            const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'game', name: 'My game', props: { template: 'star-catch' }, code: tpl.json.code, enabled: false } });
            assert.strictEqual(made.status, 201, made.text);
            assert.strictEqual(made.json.element.enabled, false);
            // A viewer's first word from the robot: with nothing on its stage Bot refuses the join; either way no game.
            const look = async (until) => {
                const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
                ws.send({ type: 'join', robot_id: robot.id });
                try { return await ws.waitFor(until, 6000); } finally { try { ws.close(); } catch { /* closed */ } }
            };
            const before = await look((m) => m.type === 'error' || m.type === 'stage');
            assert.ok(before.type === 'error' || !before.game, `a viewer gets no game while it is off (${JSON.stringify(before).slice(0, 120)})`);
            const on = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${made.json.element.id}`, { user: alex, body: { name: 'My game', enabled: true } });
            assert.strictEqual(on.status, 200, on.text);
            const after = await look((m) => m.type === 'stage' && m.game && m.game.running);
            assert.ok(after.game.running, 'switched on, viewers get it');
        });
    } finally {
        await t.close();
        done();
    }
})();
