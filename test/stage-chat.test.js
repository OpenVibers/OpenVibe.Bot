'use strict';
// The stage from a bound channel's chat (12-03): OpenVibe.Live forwards a viewer's !word as them (bot.robot.control +
// X-OV-Subject). !1 .. !6 or an answer's own word votes in the open poll; a button's chat word presses it, an owner tool
// only for the owner and Mods; a word that is not the stage's is said so (Live then presses the robot's own button).
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { cleanElement } = require('../server/stage/catalog');

(async () => {
    await check('a button\'s chat word is one word, kept without its !, and never a poll\'s number', () => {
        const b = cleanElement({ kind: 'button', props: { label: 'Feed', action: 'game.owner', name: 'food', chat: '!Feed' } });
        assert.strictEqual(b.props.chat, 'feed');
        assert.throws(() => cleanElement({ kind: 'button', props: { label: 'x', action: 'game.owner', name: 'food', chat: 'two words' } }), /one word/);
        assert.throws(() => cleanElement({ kind: 'button', props: { label: 'x', action: 'game.owner', name: 'food', chat: '!2' } }), /poll/);
        assert.strictEqual(cleanElement({ kind: 'poll', props: { question: 'q', choices: ['a', 'b'] } }).props.chat, true, 'chat votes on unless turned off');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cara = t.network.newUser('cara');
    const svc = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.control'], aud: ['openvibe.bot'] });
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const base = `/api/v1/robots/${robot.id}/stage`;
        const say = (user, word, token = svc) => t.call('POST', `${base}/chat`, { token, headers: { 'X-OV-Subject': user.subject }, body: { word } });
        const poll = (await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'poll', props: { question: 'What next?', choices: ['Pellets', 'Algae wafer', 'Blanched spinach'] } } })).json.element;

        await check('!2 votes the second answer; the answer\'s own word, or its first word, votes it too', async () => {
            let r = await say(bob, '2');
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.handled, r.json.ok, r.json.message], [true, true, 'You voted Algae wafer.']);
            r = await say(cara, 'blanchedspinach');
            assert.strictEqual(r.json.message, 'You voted Blanched spinach.');
            await t.wait(450);
            r = await say(cara, 'pellets');
            assert.strictEqual(r.json.message, 'You voted Pellets.', 'a changed vote');
            const f = await t.app.locals.stageGames._polls.frame(poll, { role: 'owner', playerId: alex.subject, signedIn: true });
            assert.deepStrictEqual([f.counts, f.total], [[1, 1, 0], 2]);
        });

        await check('a word that is not the stage\'s is handed back, and !7 is no answer', async () => {
            assert.deepStrictEqual((await say(bob, 'forward')).json, { handled: false });
            assert.deepStrictEqual((await say(bob, '7')).json, { handled: false });
        });

        await check('a closed poll says so; turned off for chat, its words are not the stage\'s', async () => {
            await t.app.locals.stageGames.pollTool({ robotId: robot.id, role: 'owner', playerId: alex.subject, signedIn: true }, { element: poll.id, action: 'close' });
            assert.match((await say(bob, 'algae')).json.message, /closed/);
            await t.call('PATCH', `${base}/elements/${poll.id}`, { user: alex, body: { props: { question: 'What next?', choices: ['Pellets', 'Algae wafer', 'Blanched spinach'], chat: false } } });
            assert.deepStrictEqual((await say(bob, 'algae')).json, { handled: false });
        });

        await check('a button\'s chat word: the owner\'s tool for the owner, refused in words to anyone else', async () => {
            await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest' } } });
            await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'button', props: { label: 'Drop food', action: 'game.owner', name: 'food', chat: 'feed' } } });
            // The game runs while someone watches.
            const w = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            w.send({ type: 'join', robot_id: robot.id });
            await w.waitFor((m) => m.type === 'stage' && m.game && m.game.running);
            const mine = await say(alex, 'feed');
            assert.deepStrictEqual([mine.json.handled, mine.json.ok, mine.json.message], [true, true, 'Drop food: done.']);
            await w.waitFor((m) => m.type === 'stage_view' && m.view.dots.length > 0);
            const theirs = await say(bob, 'feed');
            assert.deepStrictEqual([theirs.json.handled, theirs.json.ok], [true, false]);
            assert.match(theirs.json.message, /owner and Mods/);
            w.close();
        });

        await check('only a service with robot control, for a signed-in person, and a word that is a word', async () => {
            const noCap = t.network.signService({ sub: 'svc:live', cap: ['bot.robot.read'], aud: ['openvibe.bot'] });
            assert.strictEqual((await say(bob, '1', noCap)).status, 403);
            const r = await t.call('POST', `${base}/chat`, { token: svc, headers: { 'X-OV-Subject': bob.subject }, body: { word: 'two words' } });
            assert.strictEqual(r.status, 422);
        });
    } finally {
        await t.close();
    }
    done();
})();
