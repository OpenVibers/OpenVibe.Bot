'use strict';
// A stopped machine is not listening, even though its voice switch is still on (the machines dot):
// the owner turns voice on in Bot (a database switch), the machine is listening while its Link is
// connected, and `openvibe-link stop` closes the mic and the socket. The machines view must then
// report the switch still on but not listening, so nothing suggests it hears when it is closed.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0' } });
    const alex = t.network.newUser('alex');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };

    const principal = t.network.addNode({ owner: alex.subject, ref: `worker:${alex.subject}`, name: 'desk-pc' });
    const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
    const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
    const firstConfig = await c.waitFor((m) => m.type === 'config');
    c.send(frame('status', { capabilities: { voice: { engine: 'vosk', call_word: true } }, drivers: [], faults: [] }));
    const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(firstConfig.heartbeat_ms / 2)));
    c.ws.on('close', () => clearInterval(beat));

    const machine = async () => {
        const listed = await t.call('GET', '/api/v1/machines', { user: alex });
        assert.strictEqual(listed.status, 200, listed.text);
        return listed.json.machines.find((m) => m.id === deviceId);
    };

    try {
        await check('voice on and the machine connected: it is listening', async () => {
            const r = await t.call('POST', `/api/v1/machines/${deviceId}/voice`, { user: alex, body: { on: true } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.machine.voice.on, r.json.machine.voice.listening], [true, true]);
            assert.deepStrictEqual([(await machine()).voice.on, (await machine()).voice.listening], [true, true]);
        });

        await check('the Link stops (openvibe-link stop): the switch stays on but it is not listening', async () => {
            c.close();
            const stopped = await poll(async () => { const m = await machine(); return m && !m.online ? m : null; });
            assert.ok(stopped, 'the machine goes offline when its Link stops');
            assert.deepStrictEqual([stopped.voice.on, stopped.voice.listening], [true, false]);
        });

        await check('voice turned off while stopped: neither on nor listening', async () => {
            const r = await t.call('POST', `/api/v1/machines/${deviceId}/voice`, { user: alex, body: { on: false } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.machine.voice.on, r.json.machine.voice.listening], [false, false]);
        });
    } finally {
        c.close();
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
