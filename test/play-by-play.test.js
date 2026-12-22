'use strict';
// The play-by-play and its time-outs (12-02, Maticus: "a little running play by play of robot actions at the top that
// the operator can see or the owner can see … moderation on that too, so you can moderate if somebody's acting up and
// you can tell that it's them because of the commands. Then you can easily time them out").
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { describeAction } = require('../server/realtime');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    let robot, dev, owner, op, beat;
    try {
        await check('the words for an action', () => {
            assert.strictEqual(describeAction('drive', { x: 0.6 }), 'forward');
            assert.strictEqual(describeAction('drive', { x: -0.6, rotation: 1 }), 'back + turns left');
            assert.strictEqual(describeAction('drive', { throttle: 0, steer: 0.8 }), 'turns right');
            assert.strictEqual(describeAction('drive', { y: -0.5 }), 'slides right');
            assert.strictEqual(describeAction('drive', {}), 'stops');
            assert.strictEqual(describeAction('actuator', { name: 'pan', value: -0.7 }), 'looks left');
            assert.strictEqual(describeAction('actuator', { name: 'tilt', value: 0.4 }), 'looks up');
            assert.strictEqual(describeAction('actuator', { name: 'lights', value: null }), 'lights off');
            assert.strictEqual(describeAction('actuator', { name: 'buzzer', value: { hz: 440 } }), 'honks');
            assert.strictEqual(describeAction('headlight', { on: true }), 'headlight on');
            assert.strictEqual(describeAction('button', { name: 'ir_light' }), 'presses ir_light');
            assert.strictEqual(describeAction('say', { text: 'hello there' }), 'speaks');
            assert.strictEqual(describeAction('say', { text: '!airhorn' }), 'plays !airhorn', "a channel's sound");
        });

        const created = await t.robot(alex, { profile_id: 'adeept.adr036.mecanum' });
        robot = created.robot;
        await t.domain.members.add(robot.id, bob.subject, 'operator', alex.subject);
        const paired = await t.call('POST', '/api/v1/pair', { token: null, body: {
            robot: robot.id, code: created.pairing.code, agent_version: '0.88.0', device_kind: 'onboard', drivers: ['adeept_adr036'], capabilities: {}, name: 'adeept',
        } });
        dev = await t.ws('/device', { headers: { Authorization: `Bearer ${paired.json.credential}` } });
        await dev.waitFor((m) => m.type === 'config');
        dev.send({ type: 'status', firmware: 'link', agent_version: '0.88.0', device_kind: 'onboard', drivers: [], faults: [], capabilities: {} });
        // A Link beats; without it the device goes offline under a slow test host. The test boot
        // sets the heartbeat to 200 ms (offline after 2 missed beats + 0 ms grace), so beat well inside
        // that window: a 400 ms beat was exactly on the offline edge and flaked when CI was loaded.
        beat = setInterval(() => { try { dev.send({ type: 'heartbeat', t: Date.now() }); } catch { /* closed */ } }, 100);
        owner = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
        owner.send({ type: 'join', robot_id: robot.id });
        await owner.waitFor((m) => m.type === 'joined');
        op = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
        op.send({ type: 'join', robot_id: robot.id });
        assert.strictEqual((await op.waitFor((m) => m.type === 'joined')).role, 'operator');

        await check('an operator drives: the owner reads who and what, and a held stick is one line with a count', async () => {
            op.send({ type: 'command', id: 'd1', kind: 'drive', value: { x: 0.6 } });
            await dev.waitFor((m) => m.type === 'command' && m.ref === 'd1');
            op.send({ type: 'command', id: 'd2', kind: 'drive', value: { x: 0.7 } });
            await dev.waitFor((m) => m.type === 'command' && m.ref === 'd2');
            const frame = await owner.waitFor((m) => m.type === 'play_by_play' && m.entries.some((e) => e.subject === bob.subject && e.count >= 2));
            const line = frame.entries.find((e) => e.subject === bob.subject);
            assert.strictEqual(line.what, 'forward');
            assert.strictEqual(line.role, 'operator');
            assert.ok(line.name, 'a name to read');
            assert.ok(op.messages.some((m) => m.type === 'play_by_play'), 'an operator sees it too');
        });

        await check('a person driving from a Live stream (a Drive ticket, no name in it) is named, not "Someone"', async () => {
            // 12-03, Maticus: "live activity shows my name when i drive from the .bot panel but not on stream controls".
            const minted = await t.call('POST', `/api/v1/robots/${robot.id}/control-ticket`, { cap: ['bot.robot.control'], headers: { 'X-OV-Subject': bob.subject } });
            assert.strictEqual(minted.status, 200, minted.text);
            const framed = await t.ws('/control', { protocols: ['ov.ticket', `ov.ticket.${minted.json.ticket}`] });
            framed.send({ type: 'join', robot_id: robot.id });
            assert.strictEqual((await framed.waitFor((m) => m.type === 'joined')).role, 'operator');
            framed.send({ type: 'command', id: 'f1', kind: 'drive', value: { x: -0.6 } });
            await dev.waitFor((m) => m.type === 'command' && m.ref === 'f1');
            const frame = await owner.waitFor((m) => m.type === 'play_by_play' && m.entries.some((e) => e.subject === bob.subject && e.what === 'back' && e.name));
            const line = frame.entries.find((e) => e.subject === bob.subject && e.what === 'back');
            assert.strictEqual(line.name, bob.display_name || bob.username, JSON.stringify(line));
            framed.close();
        });

        await check('an operator may not time out the owner', async () => {
            op.send({ type: 'moderate', id: 'm0', subject: alex.subject, minutes: 10 });
            const r = await op.waitFor((m) => m.type === 'moderate_result' && m.id === 'm0');
            assert.strictEqual(r.ok, false);
        });

        await check('the owner times the operator out: their commands are refused in words, and the line says so', async () => {
            owner.send({ type: 'moderate', id: 'm1', subject: bob.subject, minutes: 10 });
            const r = await owner.waitFor((m) => m.type === 'moderate_result' && m.id === 'm1');
            assert.strictEqual(r.ok, true, JSON.stringify(r));
            assert.ok(r.until);
            op.send({ type: 'command', id: 'd3', kind: 'drive', value: { x: 0.6 } });
            const refused = await op.waitFor((m) => m.type === 'command_result' && m.id === 'd3');
            assert.deepStrictEqual([refused.result, refused.code], ['refused', 'bot.timed_out']);
            assert.match(refused.reason, /timed out on this robot for 10 more minute/);
            const frame = await owner.waitFor((m) => m.type === 'play_by_play' && m.timeouts && m.timeouts[bob.subject]);
            assert.match(frame.entries[0].what, /^timed out .* for 10 min$/);
            const audit = await t.call('GET', `/api/v1/robots/${robot.id}/operators/audit`, { user: alex });
            if (audit.status === 200) assert.ok(JSON.stringify(audit.json).includes('operator.timeout'), 'audited');
        });

        await check('ending the time-out lets them drive again', async () => {
            owner.send({ type: 'moderate', id: 'm2', subject: bob.subject, minutes: 0 });
            assert.strictEqual((await owner.waitFor((m) => m.type === 'moderate_result' && m.id === 'm2')).ok, true);
            op.send({ type: 'command', id: 'd4', kind: 'drive', value: { x: 0.6 } });
            const sent = await Promise.race([
                dev.waitFor((m) => m.type === 'command' && m.ref === 'd4').then(() => 'sent'),
                op.waitFor((m) => m.type === 'command_result' && m.id === 'd4' && m.result === 'refused').then((m) => `refused ${m.code} ${m.reason}`),
            ]);
            assert.strictEqual(sent, 'sent');
        });
    } finally {
        clearInterval(beat);
        await t.close();
    }
    done();
})();
