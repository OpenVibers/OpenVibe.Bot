'use strict';
// A read-aloud to the owner's own machine is accepted: POST /machines/:id/commands kind ai with a string
// `input` and a `voice` (bot.command@1's speech shape, contracts $defs.ai_speech) reaches the Link, is
// audited as speech without the words or the voice, and is metered as speech — for the owner and for
// svc:ai. A speech value that breaks that shape is still refused bot.invalid_input before it leaves Bot.
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/app');

/** OpenVibe.AI's meter stand-in: records every POST /api/v1/usage/calls and answers 202. */
async function startAi() {
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (d) => chunks.push(d));
        req.on('end', () => {
            let body = null;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not json */ }
            requests.push({ url: req.url, method: req.method, body });
            res.writeHead(202, { 'content-type': 'application/json' });
            res.end('{}');
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

(async () => {
    const ai = await startAi();
    let t = null;
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const seen = [];

    /** A Network-paired machine whose Link ai plugin answers a speech command with a clip like the plugin would. */
    async function machine(owner) {
        const principal = t.network.addNode({ owner: owner.subject, ref: `worker:${owner.subject}`, name: 'speech-pc' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        const config = await c.waitFor((m) => m.type === 'config');
        c.send(frame('status', { capabilities: { ai: { ai: { models: ['kokoro-82m'], ready: true, speech: true, voices: ['af_bella', 'af.bella'], max_tokens: 2048 } } }, drivers: [], faults: [] }));
        c.send(frame('telemetry', { sensors: {} }));
        c.ws.on('message', (raw) => {
            let m; try { m = JSON.parse(raw.toString()); } catch { return; }
            if (m.type !== 'command') return;
            seen.push(m);
            if (m.kind === 'ai' && typeof m.value.input === 'string') {
                c.send(frame('ack', { id: m.id, data: { model: m.value.model, voice: m.value.voice, mime_type: 'audio/mpeg', audio: 'SUQzAA==' } }));
            } else {
                c.send(frame('nack', { id: m.id, fault_code: 'unsupported', message: 'not this plugin' }));
            }
        });
        const beat = setInterval(() => { try { c.send(frame('heartbeat', { t: Date.now() })); } catch { /* closed */ } }, Math.max(100, Math.floor(config.heartbeat_ms / 2)));
        c.ws.on('close', () => clearInterval(beat));
        await poll(() => t.hub.computerOf(deviceId) !== null);
        return { c, deviceId };
    }

    let setupError = null;
    try {
        t = await boot({ env: { OV_AI_INTERNAL_URL: ai.url } });
        const alex = t.network.newUser('alex');
        const gpu = await machine(alex);
        const words = 'A finished answer, read aloud.';
        const speech = { model: 'kokoro-82m', input: words, voice: 'af_bella', speed: 1.25 };
        const asOwner = (id, value) => t.call('POST', `/api/v1/machines/${gpu.deviceId}/commands`, { user: alex, body: { id, kind: 'ai', value } });

        await check("the owner's read-aloud reaches the machine's Link, is audited as speech and metered as speech", async () => {
            const r = await asOwner('speech_owner_1', speech);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.result, 'ack', r.text);
            assert.deepStrictEqual([r.json.data.mime_type, r.json.data.audio], ['audio/mpeg', 'SUQzAA=='], 'the clip comes back to the caller');
            assert.deepStrictEqual(seen.at(-1).value, speech, 'the Link receives the words and the voice as asked');
            const rows = await t.db.many("SELECT * FROM command_audit WHERE robot_id = $1 AND kind = 'ai' AND result = 'ack' ORDER BY id", [gpu.deviceId]);
            assert.deepStrictEqual(rows.at(-1).value, { model: 'kokoro-82m', speech: true, chars: Array.from(words).length },
                'the audit keeps the model and the length only');
            assert.ok(!JSON.stringify(rows.at(-1).value).includes('finished answer') && !JSON.stringify(rows.at(-1).value).includes('af_bella'),
                'never the words or the selected voice');
            await t.app.locals.meter.flush();
            const call = ai.requests.at(-1).body.calls[0];
            assert.deepStrictEqual([call.run_id, call.operation, call.model, call.outcome], ['speech_owner_1', 'speech', 'kokoro-82m', 'succeeded'],
                'metered as speech, not as a chat');
        });

        await check('svc:ai may read aloud on the owner\'s machine once the owner let AI use its models', async () => {
            const on = await t.call('POST', `/api/v1/machines/${gpu.deviceId}/ai-models`, { user: alex, body: { on: true } });
            assert.strictEqual(on.status, 200, on.text);
            const asAi = { token: t.network.signService({ sub: 'svc:ai', cap: ['bot.machine.ai'] }), headers: { 'X-OV-Subject': alex.subject } };
            const sentBefore = seen.length;
            const r = await t.call('POST', `/api/v1/machines/${gpu.deviceId}/commands`,
                { ...asAi, body: { id: 'speech_ai_1', kind: 'ai', value: speech } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.result, 'ack', r.text);
            assert.strictEqual(seen.length, sentBefore + 1, 'the Link was asked once');
            assert.deepStrictEqual(seen.at(-1).value, speech);
        });

        await check('a read-aloud with an id of "" is refused like any command, every time, and never replays an ack', async () => {
            for (const attempt of [1, 2]) {
                const sentBefore = seen.length;
                const r = await asOwner('', speech);
                assert.deepStrictEqual([r.status, r.json.code], [422, 'bot.invalid_input'], `attempt ${attempt}: ${r.text}`);
                assert.match(r.json.detail || '', /\/id/, 'the reason names the id');
                assert.strictEqual(seen.length, sentBefore, 'nothing reached the Link');
            }
            // An exec with the same id of "" is refused too, never answered from a saved read-aloud ack.
            const sentBefore = seen.length;
            const r = await t.call('POST', `/api/v1/machines/${gpu.deviceId}/commands`, { user: alex, body: { id: '', kind: 'exec', value: { argv: ['true'] } } });
            assert.deepStrictEqual([r.status, r.json.code, r.json.cached], [422, 'bot.invalid_input', undefined], r.text);
            assert.strictEqual(seen.length, sentBefore, 'nothing reached the Link');
        });

        await check('a read-aloud with no id gets one made up, and a one-character id is kept; both are acked with their clip', async () => {
            const sentBefore = seen.length;
            const none = await t.call('POST', `/api/v1/machines/${gpu.deviceId}/commands`, { user: alex, body: { kind: 'ai', value: speech } });
            assert.strictEqual(none.status, 200, none.text);
            assert.deepStrictEqual([none.json.result, none.json.data && none.json.data.audio], ['ack', 'SUQzAA=='], none.text);
            assert.ok(typeof none.json.id === 'string' && none.json.id.length > 0, 'a made-up id');
            const one = await asOwner('s', speech);
            assert.strictEqual(one.status, 200, one.text);
            assert.deepStrictEqual([one.json.id, one.json.result, one.json.data && one.json.data.audio], ['s', 'ack', 'SUQzAA=='], one.text);
            assert.strictEqual(seen.length, sentBefore + 2, 'each reached the Link once');
        });

        await check('a voice with a dot is one the contract takes', async () => {
            const r = await asOwner('speech_dot_1', { ...speech, voice: 'af.bella' });
            assert.deepStrictEqual([r.status, r.json.result], [200, 'ack'], r.text);
            assert.strictEqual(seen.at(-1).value.voice, 'af.bella');
        });

        await check('a speech value that breaks the shape is refused before it reaches the machine', async () => {
            const bad = [
                { model: 'kokoro-82m', input: words },                                                        // no voice
                { model: 'kokoro-82m', input: words, voice: 'af bella' },                                     // a voice with a space
                { model: 'kokoro-82m', input: 'x'.repeat(1001), voice: 'af_bella' },                          // over the read-aloud limit
                { model: 'kokoro-82m', input: words, voice: 'af_bella', speed: 3 },                           // speed out of range
                { model: 'kokoro-82m', input: words, voice: 'af_bella', prompt: 'say it louder' },            // an extra key
                { model: '', input: words, voice: 'af_bella' },                                              // no model
            ];
            for (const [i, value] of bad.entries()) {
                const sentBefore = seen.length;
                const r = await asOwner(`speech_bad_${i}`, value);
                assert.deepStrictEqual([r.status, r.json.code], [422, 'bot.invalid_input'], `${JSON.stringify(value).slice(0, 80)}: ${r.text}`);
                assert.strictEqual(seen.length, sentBefore, 'nothing reached the Link');
            }
        });

        gpu.c.close();
    } catch (e) {
        setupError = e;
    } finally {
        if (t) await t.close().catch(() => {});
        await ai.close();
    }
    if (setupError) { console.error(setupError); process.exit(1); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
