'use strict';
// Every viewer's look pad shows where the camera points (the owner, 12-01: "this pan tilt doesnt sync properly for
// users so like one user sees different than others and can make the motor move extremely fast too"). Bot keeps the last
// pan/tilt the device acknowledged: a panel that joins gets it in `joined.look`, every panel hears a `look` frame when it
// changes, and a device that reports where its head points (telemetry sensors.look) puts it right, after a Bot restart
// too; an acknowledged command is newer than the telemetry of the second after it.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const isCrowd = (x) => x.type === 'command' && /^crowd-/.test(String(x.ref));

    await check('one guest looks; the others see it, a newcomer starts there, the robot\'s own report wins after a second', async () => {
        const { robot, pairing } = await t.robot(alex, { profile_id: 'adeept.adr036.mecanum', access_policy: 'crowd', limits: { crowd: { style: 'last', cap: 1 }, crowd_guests: true } });
        await t.domain.robots.setEmbedPublic(robot.id, true);
        const paired = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: pairing.code } });
        const open = async () => {
            const d = await t.ws('/device', { headers: { Authorization: `Bearer ${paired.json.credential}` } });
            await d.waitFor((m) => m.type === 'hello');
            const beat = setInterval(() => { try { d.send({ type: 'heartbeat', t: Date.now() }); } catch { /* closing */ } }, 100);
            const close = d.close.bind(d);
            d.close = () => { clearInterval(beat); close(); };
            return d;
        };
        let dev = await open();
        const watcher = async () => {
            const g = await t.ws('/watch');
            g.send({ type: 'join', robot_id: robot.id });
            return [g, await g.waitFor((m) => m.type === 'joined')];
        };
        const [a, ja] = await watcher();
        const [b, jb] = await watcher();
        try {
            assert.deepStrictEqual([ja.look, jb.look], [{}, {}], 'nobody has looked yet: the centre');
            a.send({ type: 'command', id: 'p1', kind: 'actuator', value: { name: 'pan', value: 0.5 } });
            const c = await dev.waitFor((x) => isCrowd(x) && x.kind === 'actuator' && x.value && x.value.name === 'pan', 3000);
            dev.send({ type: 'ack', id: c.id });
            const seen = await b.waitFor((m) => m.type === 'look' && m.look.pan === 0.5, 3000);
            assert.deepStrictEqual(seen.look, { pan: 0.5 }, 'the other viewer hears where the head went');
            const [n, jn] = await watcher();
            assert.deepStrictEqual(jn.look, { pan: 0.5 }, 'a viewer who joins now starts where the camera points');
            n.close();
            // A command the device refused moves nothing.
            await new Promise((r) => setTimeout(r, 80));
            a.send({ type: 'command', id: 'p2', kind: 'actuator', value: { name: 'tilt', value: -0.4 } });
            const c2 = await dev.waitFor((x) => isCrowd(x) && x.kind === 'actuator' && x.value && x.value.name === 'tilt', 3000);
            dev.send({ type: 'nack', id: c2.id, fault_code: 'bad_value' });
            const [m, jm] = await watcher();
            assert.deepStrictEqual(jm.look, { pan: 0.5 }, 'a refused tilt is not where the head is');
            m.close();
            // The robot's telemetry within a second of that ack is older than it; after that, its report is where the head is
            // (Bot forgets on a restart; the driver does not).
            dev.send({ type: 'telemetry', sensors: { look: { pan: -0.2, tilt: 0.1 } } });
            await new Promise((r) => setTimeout(r, 300));
            const [o, jo] = await watcher();
            assert.deepStrictEqual(jo.look, { pan: 0.5 }, 'telemetry right after an ack does not undo it');
            o.close();
            await new Promise((r) => setTimeout(r, 1100));
            dev.send({ type: 'telemetry', sensors: { look: { pan: -0.2, tilt: 0.1, buzzer: 3 } } });
            const told = await b.waitFor((x) => x.type === 'look' && x.look.pan === -0.2, 3000);
            assert.deepStrictEqual(told.look, { pan: -0.2, tilt: 0.1 }, 'the robot\'s report, look names only');
            // A device that connects again keeps the last place until it says otherwise.
            dev.close();
            dev = await open();
            const [q, jq] = await watcher();
            assert.deepStrictEqual(jq.look, { pan: -0.2, tilt: 0.1 });
            q.close();
        } finally { a.close(); b.close(); dev.close(); }
    });

    await check('the panel takes the camera\'s place from joined and look frames, unless this pad is being moved', async () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'panel.js'), 'utf8');
        assert.match(src, /m\.type === 'look'\) \{\s*for \(const pad of lookPads\) pad\.sync\(m\.look\)/);
        assert.match(src, /for \(const pad of lookPads\) pad\.sync\(m\.look\);\s*if \(m\.operators\)/, 'joined carries it too');
        assert.match(src, /camAt\.x = seen\.x; camAt\.y = seen\.y;\s*if \(pointer != null \|\| sendTimer \|\| performance\.now\(\) < localUntil\) \{ paintCam\(\); return; \}/, 'the camera ring always follows; the dot never under a finger, while a spot waits, or just after this pad sent one (12-05)');
    });

    await t.close();
    done();
})();
