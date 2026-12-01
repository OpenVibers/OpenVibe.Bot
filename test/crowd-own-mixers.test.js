'use strict';
// People's own crowd mixers (plan §H2 stage 3; the owner: "the most modular configurable customizable system with code
// editing and AI features … for users to vibe code it however they want"). The robot's owner saves a small mix()
// function; it is checked on a sample crowd, replayed against the recorded crowd (or the sample) and only then may be
// used. Live, it proposes the crowd's part: the owner's input still beats it, the viewer cap and the robot's ranges
// still hold it, and code that loops, throws or reaches for anything is stopped while Mixed drives instead.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const BACKWARD = `function mix(inputs, config, state) {
  state.ticks = (state.ticks || 0) + 1;
  // whatever the crowd presses, back up slowly and remember how often we were asked
  return { axes: { throttle: -1, steer: 0 }, why: 'always back ' + state.ticks };
}`;

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const api = (method, path, body, user = alex) => t.call(method, `/api/v1/robots${path}`, { user, body });
    const isCrowd = (x) => x.type === 'command' && /^crowd-/.test(String(x.ref));

    const { robot, pairing } = await t.robot(alex, { access_policy: 'crowd', limits: { crowd: { style: 'mixed', cap: 0.5 } } });

    await check('saving checks the code on a sample crowd: a loop, a missing mix() and a wrong answer are refused in words', async () => {
        const loop = await api('POST', `/${robot.id}/crowd-mixers`, { name: 'Spin', source: 'function mix() { for (;;) {} }' });
        assert.strictEqual(loop.status, 422);
        assert.strictEqual(loop.json.code, 'bot.mixer_failed', JSON.stringify(loop.json));
        assert.match(JSON.stringify(loop.json), /took longer than 15 ms/, JSON.stringify(loop.json));
        const none = await api('POST', `/${robot.id}/crowd-mixers`, { name: 'Nothing', source: 'const x = 1;' });
        assert.match(JSON.stringify(none.json), /must define mix/);
        const escape = await api('POST', `/${robot.id}/crowd-mixers`, { name: 'Peek', source: 'function mix() { return { axes: { throttle: typeof require + typeof process } }; }' });
        assert.match(JSON.stringify(escape.json), /must be a number/, 'nothing of the server is reachable from the code');
        const notMine = await api('POST', `/${robot.id}/crowd-mixers`, { name: 'Mine', source: BACKWARD }, bob);
        assert.strictEqual(notMine.status, 403, 'only the owner writes the robot\'s mixers');
    });

    let mixer;
    await check('a saved mixer is used only after its current code passed a replay', async () => {
        const made = await api('POST', `/${robot.id}/crowd-mixers`, { name: 'Always back', description: 'a test', source: BACKWARD });
        assert.strictEqual(made.status, 201, JSON.stringify(made.json));
        mixer = made.json.mixer;
        assert.strictEqual(mixer.replay_ok, false);
        const early = await api('POST', `/${robot.id}/crowd-mixers/${mixer.id}/use`);
        assert.strictEqual(early.status, 409);
        const rep = await api('POST', `/${robot.id}/crowd-mixers/${mixer.id}/replay`);
        assert.strictEqual(rep.status, 200, JSON.stringify(rep.json));
        assert.strictEqual(rep.json.replay.ok, true);
        assert.strictEqual(rep.json.replay.sample, true, 'nothing recorded yet: the sample crowd');
        assert.ok(rep.json.replay.trace.length > 10 && rep.json.replay.trace.every((s) => s.why === 'custom' || /always back/.test(s.why)));
        assert.ok(rep.json.replay.trace.every((s) => s.axes.throttle === -0.5), 'held to the 0.5 viewer cap in the replay too');
        assert.ok(rep.json.replay.styles.mixed && rep.json.replay.styles.tug, 'the built-in styles beside it');
        assert.strictEqual(rep.json.mixer.replay_ok, true);
        const use = await api('POST', `/${robot.id}/crowd-mixers/${mixer.id}/use`);
        assert.strictEqual(use.status, 200);
        const list = await api('GET', `/${robot.id}/crowd-mixers`);
        assert.deepStrictEqual([list.json.in_use, list.json.style, list.json.mixers.length], [mixer.id, 'custom', 1]);
        assert.ok(!JSON.stringify(list.json).includes(alex.subject), 'no subject in the answer');
    });

    await check('live: the crowd pushes forward, the owner\'s mixer backs up, held to the viewer cap; the input is recorded', async () => {
        const p = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const dev = await t.ws('/device', { headers: { Authorization: `Bearer ${p.json.credential}` } });
        await dev.waitFor((m) => m.type === 'hello');
        const beat = setInterval(() => { try { dev.send({ type: 'heartbeat', t: Date.now() }); } catch { /* closing */ } }, 100);
        const ack = setInterval(() => { for (const x of dev.messages) if (isCrowd(x) && !x.acked) { x.acked = true; dev.send({ type: 'ack', id: x.id }); } }, 20);
        try {
            const b = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            b.send({ type: 'join', robot_id: robot.id });
            assert.strictEqual((await b.waitFor((m) => m.type === 'joined')).role, 'crowd');
            b.send({ type: 'command', id: 'f1', kind: 'drive', value: { throttle: 1, steer: 0 } });
            const m = await dev.waitFor((x) => isCrowd(x) && x.value && x.value.throttle < 0, 3000);
            assert.ok(Math.abs(m.value.throttle + 0.5) < 1e-9, `the mixer's -1, held to the 0.5 cap: ${JSON.stringify(m.value)}`);
            const tick = await b.waitFor((x) => x.type === 'crowd_tick' && x.style === 'custom', 3000);
            assert.strictEqual(tick.people, 1);
            // The recorder kept the input for the next replay.
            assert.ok(t.app.locals.hub.crowdRecording(robot.id).some((i) => i.axes.throttle === 1));
            b.close();
        } finally { clearInterval(beat); clearInterval(ack); dev.close(); }
    });

    await check('saving new code takes it off the road until it is replayed again (Mixed drives meanwhile)', async () => {
        const up = await api('PUT', `/${robot.id}/crowd-mixers/${mixer.id}`, { source: BACKWARD.replace('-1', '-0.5') });
        assert.strictEqual(up.status, 200);
        assert.strictEqual(up.json.mixer.replay_ok, false);
        const rep = await api('POST', `/${robot.id}/crowd-mixers/${mixer.id}/replay`);
        assert.strictEqual(rep.json.replay.sample, false, 'the recorded crowd this time');
        assert.strictEqual(rep.json.mixer.replay_ok, true);
        const tried = await api('POST', `/${robot.id}/crowd-mixers/try`, { source: 'function mix(i, c, s) { throw new TypeError("nope"); }' });
        assert.strictEqual(tried.status, 422, 'a draft that throws on the sample is refused before any replay');
        const off = await api('DELETE', `/${robot.id}/crowd-mixers/in-use`);
        assert.deepStrictEqual([off.status, off.json.style], [200, 'mixed']);
        const gone = await api('DELETE', `/${robot.id}/crowd-mixers/${mixer.id}`);
        assert.strictEqual(gone.status, 204);
    });

    await t.close();
    done();
})();
