'use strict';
// Speech on a robot's speaker (12-02, the owner: "i also plugged in a usb speaker. make it so tts gets read outloud off
// that … the speech should come from openvibe.live site since users equip their voices"). OpenVibe.Live sends its
// channel's chat TTS clip to the robot the channel is bound to (POST /robots/:id/speech, for the channel's owner); Bot
// sends it to a device that declares a speaker (OpenVibe Link's adeept_adr036 0.5.0) as a `say` with the audio.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const CLIP = Buffer.from('ID3\u0004\u0000a fake mp3 clip').toString('base64');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const poll = async (fn, ms = 3000) => {
        const end = Date.now() + ms;
        for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await t.wait(25); }
    };
    const asLive = (subject) => ({ cap: ['bot.robot.control'], sub: 'svc:live', headers: { 'X-OV-Subject': subject } });

    let robot, dev;
    try {
        const created = await t.robot(alex, { profile_id: 'adeept.adr036.mecanum' });
        robot = created.robot;
        const paired = await t.call('POST', '/api/v1/pair', { token: null, body: {
            robot: robot.id, code: created.pairing.code, agent_version: '0.88.0', device_kind: 'onboard',
            drivers: ['adeept_adr036'], capabilities: { adeept_adr036: { drive: { type: 'mecanum' } } }, name: 'adeept',
        } });
        assert.strictEqual(paired.status, 201, paired.text);
        dev = await t.ws('/device', { headers: { Authorization: `Bearer ${paired.json.credential}` } });
        await dev.waitFor((m) => m.type === 'hello');
        const first = await dev.waitFor((m) => m.type === 'config');
        assert.ok(!first.allowed_commands.includes('say'), 'no speaker declared yet');

        await check('a device that reports a speaker is told it takes say (the profile has no Say button)', async () => {
            dev.send({ type: 'status', firmware: 'openvibe-link-0.88.0', agent_version: '0.88.0', device_kind: 'onboard', drivers: [], faults: [],
                capabilities: { adeept_adr036: { drive: { type: 'mecanum' }, say: { audio: ['audio/mpeg', 'audio/wav'], max_chars: 1000 } } } });
            const again = await dev.waitFor((m) => m.type === 'config' && m.allowed_commands.includes('say'));
            assert.ok(again.allowed_commands.includes('drive') && again.allowed_commands.includes('halt'));
        });

        await check('the owner\'s channel speaks: the clip reaches the robot as a system say, and is audited by size', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(alex.subject),
                body: { id: 'tts-1', text: 'hello robot', audio_b64: CLIP, mime: 'audio/mpeg', from: 'maticus' } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.result, 'sent');
            const cmd = await dev.waitFor((m) => m.type === 'command' && m.kind === 'say');
            assert.deepStrictEqual(cmd.value, { text: 'hello robot', audio_b64: CLIP, mime: 'audio/mpeg' });
            assert.deepStrictEqual(cmd.operator, { subject: null, role: 'system' });
            assert.strictEqual(cmd.ref, 'tts-1');
            assert.ok(cmd.deadline_ms > Date.now(), 'a future deadline');
            dev.send({ type: 'ack', id: cmd.id });
            const row = await poll(async () => {
                const a = await t.call('GET', `/api/v1/robots/${robot.id}/audit`, { user: alex });
                return (a.json.items || a.json.audit || []).find((x) => x.kind === 'say' && x.result === 'ack');
            });
            assert.ok(row, 'the say is audited');
            assert.strictEqual(row.value.speech, true);
            assert.strictEqual(row.value.from, 'maticus');
            assert.ok(!JSON.stringify(row).includes(CLIP), 'never the clip itself');
        });

        await check('a Mod\'s skip in the channel\'s chat stops the clip on the robot', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(alex.subject), body: { skip: true } });
            assert.strictEqual(r.status, 200, r.text);
            const cmd = await dev.waitFor((m) => m.type === 'command' && m.kind === 'say' && m.value.skip === true);
            assert.deepStrictEqual(cmd.value, { text: 'skip', skip: true });
            dev.send({ type: 'ack', id: cmd.id });
            assert.strictEqual((await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(bob.subject), body: { skip: true } })).status, 403, 'not another channel');
        });

        await check('only a service, for the robot\'s owner or a Mod', async () => {
            const body = { text: 'x', audio_b64: CLIP, mime: 'audio/mpeg' };
            assert.strictEqual((await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { user: alex, body })).status, 403, 'a person\'s own token');
            assert.strictEqual((await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(bob.subject), body })).status, 403, 'another channel');
            assert.strictEqual((await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(alex.subject), cap: ['bot.robot.read'], body })).status, 403, 'no control grant');
            assert.strictEqual((await t.call('POST', '/api/v1/robots/rob_00000000000000000000000000/speech', { ...asLive(alex.subject), body })).status, 404);
        });

        await check('a clip that is not base64 audio, or a type the robot does not play, is refused', async () => {
            const say = (body) => t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(alex.subject), body });
            assert.strictEqual((await say({ text: 'x', audio_b64: 'not base64!', mime: 'audio/mpeg' })).status, 422);
            assert.strictEqual((await say({ text: 'x', audio_b64: CLIP, mime: 'text/html' })).status, 422);
            const ogg = await say({ text: 'x', audio_b64: CLIP, mime: 'audio/ogg' });
            assert.strictEqual(ogg.status, 422, 'the robot said it plays mpeg and wav');
            assert.match(ogg.json.detail || ogg.text, /audio\/mpeg/);
        });

        await check('an operator\'s say still goes through the profile: no Say button, no say', async () => {
            const r = await t.call('POST', `/api/v1/robots/${robot.id}/commands`, { user: alex, body: { id: 'op-say', kind: 'say', value: { text: 'hi' } } });
            assert.strictEqual(r.status, 422, r.text);
        });

        await check('a robot with no speaker, or offline, says so', async () => {
            dev.send({ type: 'status', firmware: 'openvibe-link-0.88.0', agent_version: '0.88.0', device_kind: 'onboard', drivers: [], faults: [],
                capabilities: { adeept_adr036: { drive: { type: 'mecanum' } } } });
            const body = { text: 'x', audio_b64: CLIP, mime: 'audio/mpeg' };
            const quiet = await poll(async () => {
                const r = await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(alex.subject), body });
                return r.status === 409 ? r : null;
            });
            assert.ok(quiet, 'refused once the speaker is gone');
            assert.strictEqual(quiet.json.code, 'bot.no_speaker');
            dev.ws.close();
            const gone = await poll(async () => {
                const r = await t.call('POST', `/api/v1/robots/${robot.id}/speech`, { ...asLive(alex.subject), body });
                return r.json && r.json.code === 'bot.device_offline' ? r : null;
            });
            assert.ok(gone, 'offline');
        });
    } finally {
        await t.close();
    }
    done();
})();
