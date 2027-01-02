'use strict';
// A stopped machine is not listening, even though its voice switch is still on (the machines dot).
// The owner turns voice on in Bot (a database switch). `openvibe-link stop` closes the Link's mic but keeps its socket
// open: the Link stops its plugins, sets its latch and reports `estop_state latched:true` on that same socket, and
// `openvibe-link resume` reports `latched:false`. The machines view must then say the switch is on but the machine is
// not listening, and listening again after the resume. A quit, crash or heartbeat timeout takes it offline, which
// is not listening either; a machine that timed out but kept its socket is back online on its next frame
// (docs/protocol.md "Liveness"), and listening again only once it is not stopped.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    // A 5 s grace (offline after 200 ms × 2 + 5000 ms): a slow step never times the machine out by itself; only the
    // checks that move Bot's clock do.
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_OFFLINE_GRACE_MS: '5000' } });
    const alex = t.network.newUser('alex');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });

    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'desk-pc' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
    await c.waitFor((m) => m.type === 'config');
    // Bot handles a socket's frames in arrival order (a returning machine's too: the frames after its first wait behind
    // it), so the ack to a later heartbeat means the report is in.
    let mark = 0;
    const sent = async (type, fields) => {
        c.send(frame(type, fields));
        const t0 = -(++mark);
        c.send(frame('heartbeat', { t: t0 }));
        await c.waitFor((m) => m.type === 'heartbeat_ack' && m.echo === t0);
    };

    const machine = async () => {
        const listed = await t.call('GET', '/api/v1/machines', { user: alex });
        assert.strictEqual(listed.status, 200, listed.text);
        return listed.json.machines.find((m) => m.id === deviceId);
    };
    const voiceOf = (m) => [m.voice.on, m.voice.listening];
    // Bot marks the connection offline before it writes the offline row, so that write means the drop is in.
    const offlineAfter = async (fn) => {
        const setOnline = t.domain.devices.setOnline;
        const offline = new Promise((resolve) => {
            t.domain.devices.setOnline = async (device, online) => {
                const r = await setOnline(device, online);
                if (device.id === deviceId && online === false) resolve();
                return r;
            };
        });
        try {
            fn();
            if (t.hub.isOnline(deviceId)) await offline;
        } finally { t.domain.devices.setOnline = setOnline; }
    };
    // The heartbeat check runs on its own timer; moving Bot's clock past heartbeat_ms × 2 + grace makes its next pass
    // see the silence, with the socket still open.
    const silence = () => offlineAfter(() => { t.clock.offset += 6000; });

    try {
        await check('voice on and the machine connected: it is listening', async () => {
            await sent('status', { capabilities: { voice: { engine: 'vosk', call_word: true } }, drivers: [], faults: [] });
            const r = await t.call('POST', `/api/v1/machines/${deviceId}/voice`, { user: alex, body: { on: true } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(voiceOf(r.json.machine), [true, true]);
            assert.deepStrictEqual(voiceOf(await machine()), [true, true]);
        });

        await check('the Link stops (openvibe-link stop): still connected, the switch stays on, not listening', async () => {
            await sent('estop_state', { latched: true, by: 'device', at: new Date().toISOString(), local_stop: true, reason: 'openvibe-link stop' });
            const m = await machine();
            assert.strictEqual(m.online, true, 'a stop keeps the Link connected');
            assert.deepStrictEqual(voiceOf(m), [true, false]);
            assert.ok(!c.messages.some((x) => x.type === 'error'), JSON.stringify(c.messages.filter((x) => x.type === 'error')));
        });

        await check('the Link resumes (openvibe-link resume): listening again', async () => {
            await sent('estop_state', { latched: false, by: 'device', at: new Date().toISOString(), local_stop: false });
            const m = await machine();
            assert.strictEqual(m.online, true);
            assert.deepStrictEqual(voiceOf(m), [true, true]);
        });

        await check('the Link\'s status says it is stopped (estop_latched), then not: not listening, then listening', async () => {
            await sent('status', { capabilities: { voice: { engine: 'vosk', call_word: true } }, drivers: [], faults: [], estop_latched: true, local_stop: true });
            assert.deepStrictEqual(voiceOf(await machine()), [true, false]);
            await sent('status', { capabilities: { voice: { engine: 'vosk', call_word: true } }, drivers: [], faults: [], estop_latched: false, local_stop: false });
            assert.deepStrictEqual(voiceOf(await machine()), [true, true]);
        });

        await check('voice-stopped::resume-after-timeout: a stopped Link that times out and returns is online, then listening after Resume', async () => {
            await sent('estop_state', { latched: true, by: 'device', at: new Date().toISOString(), local_stop: true, reason: 'openvibe-link stop' });
            assert.deepStrictEqual(voiceOf(await machine()), [true, false]);

            // No returning frame: offline, not listening.
            await silence();
            let m = await machine();
            assert.strictEqual(m.online, false, 'silent past the limit: offline');
            assert.deepStrictEqual(voiceOf(m), [true, false]);

            // It returns while still stopped: online again on that same socket, told its config again, not listening.
            const configs = c.messages.filter((x) => x.type === 'config').length;
            await sent('heartbeat', { t: Date.now() });
            m = await machine();
            assert.strictEqual(m.online, true, 'a frame on the open socket brings it back');
            assert.deepStrictEqual(voiceOf(m), [true, false]);
            assert.strictEqual(c.messages.filter((x) => x.type === 'config').length, configs + 1, 'a returning machine is sent its config');

            // Silent again, then Resume: online and listening.
            await silence();
            assert.strictEqual((await machine()).online, false);
            await sent('estop_state', { latched: false, by: 'device', at: new Date().toISOString(), local_stop: false });
            m = await machine();
            assert.strictEqual(m.online, true);
            assert.deepStrictEqual(voiceOf(m), [true, true]);
            assert.ok(!c.messages.some((x) => x.type === 'error'), JSON.stringify(c.messages.filter((x) => x.type === 'error')));
        });

        // Silent past the limit with `before` as its last report, then `first` returns it and is held at its online
        // write while `second` and a heartbeat arrive behind it; the reads come after both settle.
        const stopReport = () => ({ latched: true, by: 'device', at: new Date().toISOString(), local_stop: true, reason: 'openvibe-link stop' });
        const resumeReport = () => ({ latched: false, by: 'device', at: new Date().toISOString(), local_stop: false });
        const duringReturn = async (before, first, second) => {
            await sent('estop_state', before());
            await silence();
            assert.strictEqual((await machine()).online, false);

            const setOnline = t.domain.devices.setOnline;
            const reportStatus = t.domain.machines.reportStatus;
            let release; const gate = new Promise((r) => { release = r; });
            let held; const reached = new Promise((r) => { held = r; });
            let settled; const returned = new Promise((r) => { settled = r; });
            t.domain.devices.setOnline = async (device, online) => {
                if (device.id === deviceId && online === true) { held(); await gate; }
                return setOnline(device, online);
            };
            t.domain.machines.reportStatus = async (device, online) => {
                const r = await reportStatus(device, online);
                if (device.id === deviceId && online === true) settled();
                return r;
            };
            try {
                c.send(frame('estop_state', first()));
                await reached;
                c.send(frame('estop_state', second()));
                const t0 = -(++mark);
                c.send(frame('heartbeat', { t: t0 }));
                release();
                // Both settle: the first report's return (its online write and event) and the heartbeat after the second.
                await returned;
                await c.waitFor((m) => m.type === 'heartbeat_ack' && m.echo === t0);
            } finally {
                t.domain.devices.setOnline = setOnline;
                t.domain.machines.reportStatus = reportStatus;
            }
            const m = await machine();
            assert.strictEqual(m.online, true);
            assert.ok(!c.messages.some((x) => x.type === 'error'), JSON.stringify(c.messages.filter((x) => x.type === 'error')));
            return voiceOf(m);
        };

        await check('voice-stopped::stop-during-return: a Stop sent while the returning Resume is still coming back wins', async () => {
            assert.deepStrictEqual(await duringReturn(stopReport, resumeReport, stopReport), [true, false], 'the last report was Stop');
        });

        await check('voice-stopped::resume-during-return: a Resume sent while the returning Stop is still coming back wins', async () => {
            assert.deepStrictEqual(await duringReturn(resumeReport, stopReport, resumeReport), [true, true], 'the last report was Resume');
        });

        await check('the Link quits or drops (offline): the switch stays on, not listening', async () => {
            await offlineAfter(() => c.close());
            const m = await machine();
            assert.strictEqual(m.online, false);
            assert.deepStrictEqual(voiceOf(m), [true, false]);
        });

        await check('voice turned off while offline: neither on nor listening', async () => {
            const r = await t.call('POST', `/api/v1/machines/${deviceId}/voice`, { user: alex, body: { on: false } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(voiceOf(r.json.machine), [false, false]);
        });
    } finally {
        c.close();
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
