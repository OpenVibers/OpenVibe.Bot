'use strict';
// The microphone while the motors run, against idle (plan 137, server/mic-motor-check.js): the same synthetic stream
// through the plain chain and through a denoiser that comes in only while the motors run (Link 0.90.0's shape), lined
// up with drive rows from Bot's own audit.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { boot, check, done } = require('./helpers/app');
const { readWav, driveWindows, measure, compare } = require('../server/mic-motor-check');

const RATE = 16000;
const START = Date.parse('2026-12-03T18:20:00.000Z');
const at = (ms) => new Date(START + ms).toISOString();

// A drive every 200 ms from `from` to `to` (each acked 30 ms after it went out), then a stop.
function drives(from, to) {
    const rows = [];
    for (let t = from; t < to; t += 200) rows.push({ kind: 'drive', value: { throttle: 0.6, steer: 0 }, result: 'ack', latency_ms: 30, at: at(t + 30), operator_subject: 'usr_alex', device_id: 'dev_secret' });
    rows.push({ kind: 'drive', value: { throttle: 0, steer: 0 }, result: 'ack', latency_ms: 30, at: at(to + 30), operator_subject: 'usr_alex' });
    return rows;
}
const AUDIT = { audit: [...drives(2000, 4000), ...drives(7000, 9000)].reverse(), next_before: null };
const SPEECH = [{ start_ms: 3000, end_ms: 3600 }, { start_ms: 5200, end_ms: 5800 }];
const WINDOWS = [[2000, 4000], [7000, 9000]];

// 12 s: a quiet room, broadband motor noise while driving, a voice (harmonics of 180 Hz) in SPEECH. `denoise` takes the
// motors 25 dB down and speech 8 dB, only inside a drive, reaching full in 60 ms (the room outside is left as it is).
function stream({ denoise }) {
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 1073741824 - 1; };
    const out = new Float32Array(RATE * 12);
    for (let i = 0; i < out.length; i++) {
        const ms = (i / RATE) * 1000;
        const room = 0.003 * rnd();
        const motorNoise = 0.2 * rnd();
        const w = WINDOWS.find(([a, b]) => ms >= a && ms < b);
        const talking = SPEECH.some((s) => ms >= s.start_ms && ms < s.end_ms);
        const voice = talking ? 0.05 * (Math.sin(2 * Math.PI * 180 * i / RATE) + Math.sin(2 * Math.PI * 360 * i / RATE)) : 0;
        const k = w && denoise ? Math.min(1, (ms - w[0]) / 60) : 0;
        const g = (down) => 1 - k * (1 - down);
        out[i] = room + (w ? motorNoise * g(0.056) + voice * g(0.4) : voice);
    }
    return out;
}
function wav(samples, channels = 1) {
    const buf = Buffer.alloc(44 + samples.length * 2 * channels);
    buf.write('RIFF', 0); buf.writeUInt32LE(buf.length - 8, 4); buf.write('WAVE', 8);
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2 * channels, 28); buf.writeUInt16LE(2 * channels, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(samples.length * 2 * channels, 40);
    samples.forEach((s, i) => { for (let c = 0; c < channels; c++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), 44 + (i * channels + c) * 2); });
    return buf;
}

(async () => {
    const plainWav = wav(stream({ denoise: false }));
    const denoisedWav = wav(stream({ denoise: true }));

    await check('drive windows: from the send time (ack less latency), joined while driving, cut by the stop', () => {
        const d = driveWindows(AUDIT, { startMs: START, holdMs: 500 });
        assert.deepStrictEqual(d.windows, [{ start: 2000, end: 4000 }, { start: 7000, end: 9000 }]);
        assert.deepStrictEqual(d.uncertain, []);
    });

    await check('a refused or nacked drive never ran; an expired one may have, so it is neither idle nor motor', () => {
        const rows = [
            { kind: 'drive', value: { throttle: 1 }, result: 'refused', at: at(500) },
            { kind: 'drive', value: { throttle: 1 }, result: 'nack', latency_ms: 10, at: at(600) },
            { kind: 'drive', value: { throttle: 1 }, result: 'expired', at: at(6000) },
            { kind: 'halt', value: {}, result: 'ack', latency_ms: 10, at: at(2500) },
            { kind: 'drive', value: { throttle: 1 }, result: 'ack', latency_ms: 0, at: at(2000) },
        ];
        const d = driveWindows(rows, { startMs: START, holdMs: 1000 });
        assert.deepStrictEqual(d.windows, [{ start: 2000, end: 2490 }], 'the halt went out at 2490 and stopped it');
        assert.deepStrictEqual(d.uncertain, [{ start: 3500, end: 6000 }]);
        const audio = readWav(plainWav);
        const all = measure(audio, driveWindows(AUDIT, { startMs: START }), { speech: SPEECH });
        const withExpired = measure(audio, driveWindows({ audit: [...AUDIT.audit, { kind: 'drive', value: { throttle: 1 }, result: 'expired', at: at(11000) }] }, { startMs: START }), { speech: SPEECH });
        assert.ok(withExpired.frames.idle < all.frames.idle, 'the expired drive took idle frames out');
        assert.strictEqual(withExpired.drive.uncertain, 1);
    });

    await check('the crowd (one audit row a second) drives on without a gap; a drive with no readable value is unsure', () => {
        const crowd = [0, 1000, 2000].map((t) => ({ kind: 'drive', role: 'crowd', value: { throttle: 0.4 }, result: 'ack', latency_ms: 0, at: at(t) }));
        const d = driveWindows(crowd, { startMs: START, holdMs: 500 });
        assert.deepStrictEqual(d.windows, [{ start: 0, end: 2500 }], 'one run, not three starts');
        assert.deepStrictEqual(d.uncertain, [{ start: 2500, end: 3250 }], 'past the last row a zero mix leaves no row: unsure');
        const odd = driveWindows([
            { kind: 'drive', value: { throttle: 1 }, result: 'ack', latency_ms: 0, at: at(0) },
            { kind: 'drive', value: {}, result: 'ack', latency_ms: 0, at: at(200) },
        ], { startMs: START, holdMs: 500 });
        assert.deepStrictEqual(odd.windows, [{ start: 0, end: 500 }], 'an unreadable drive does not stop the run');
        assert.deepStrictEqual(odd.uncertain, [{ start: 200, end: 700 }]);
    });

    await check('a drive runs at most max_command_ms (300 ms by default): a lone one with no stop is not motor for 500 ms', () => {
        const tap = [{ kind: 'drive', value: { throttle: 1, steer: 0 }, result: 'ack', latency_ms: 0, at: at(1000) }];
        assert.deepStrictEqual(driveWindows(tap, { startMs: START }).windows, [{ start: 1000, end: 1300 }]);
        assert.deepStrictEqual(driveWindows(tap, { startMs: START, holdMs: 200 }).windows, [{ start: 1000, end: 1200 }], 'a robot whose owner lowered it');
    });

    await check('a lone crowd row is motor until its own deadline; the rest of that second is unsure, not motor', () => {
        const d = driveWindows([{ kind: 'drive', role: 'crowd', value: { throttle: 1 }, result: 'ack', latency_ms: 0, at: at(1000) }], { startMs: START });
        assert.deepStrictEqual(d.windows, [{ start: 1000, end: 1300 }]);
        assert.deepStrictEqual(d.uncertain, [{ start: 1300, end: 2250 }]);
    });

    await check('an answer that is not an audit (an error body) is an error, not "no drive"', () => {
        assert.throws(() => driveWindows({ error: { code: 'bot.forbidden', message: 'not your robot' } }, { startMs: START }), /not an audit answer/);
        assert.throws(() => driveWindows([{ audit: [{ error: 'x' }], next_before: null }], { startMs: START }), /not an audit row/);
        assert.throws(() => driveWindows(null, { startMs: START }), /not an audit answer/);
    });

    await check('a page that does not reach back to the recording leaves the time before it unknown, never idle', () => {
        const newest = { audit: drives(7000, 9000).reverse(), next_before: 42 };
        const d = driveWindows(newest, { startMs: START });
        assert.strictEqual(d.from, 7030 + 1250, 'from the oldest row given, past any drive acked before it');
        const r = measure(readWav(plainWav), d, { speech: SPEECH });
        assert.strictEqual(r.enough, false, 'the motors at 2-4 s are missing from this page: no idle level from them');
        assert.match(r.reason, /older pages/);
        const whole = driveWindows([AUDIT, { audit: [], next_before: null }], { startMs: START });
        assert.strictEqual(whole.from, null, 'down to the empty page: the audit is whole');
    });

    await check('the denoiser shows: motors down, speech up over them, idle room unchanged, a short start', () => {
        const d = driveWindows(AUDIT, { startMs: START });
        const plain = measure(readWav(plainWav), d, { speech: SPEECH });
        const den = measure(readWav(denoisedWav), d, { speech: SPEECH });
        assert.ok(plain.enough && den.enough, `${plain.reason} ${den.reason}`);
        assert.ok(plain.motor_over_idle_db > 30, `the motors are loud on the plain chain: ${plain.motor_over_idle_db}`);
        assert.ok(plain.speech_over_motor_db < 3, `speech is lost in them: ${plain.speech_over_motor_db}`);
        assert.ok(den.speech_over_motor_db > 8, `speech stands over them denoised: ${den.speech_over_motor_db}`);
        assert.ok(den.speech_over_idle_db > 20 && Math.abs(den.speech_over_idle_db - plain.speech_over_idle_db) < 0.5, 'speech in the quiet room is as it was');
        const change = compare(den, plain);
        assert.ok(Math.abs(change.idle_db) < 0.5, `idle room sound unprocessed: ${change.idle_db}`);
        assert.ok(change.motor_db < -20, `motors down: ${change.motor_db}`);
        assert.ok(change.speech_over_motor_db > 6, `speech over motors gained: ${change.speech_over_motor_db}`);
        assert.strictEqual(den.transition.starts, 2);
        assert.ok(den.transition.settle_ms > 0 && den.transition.settle_ms <= 100, `settles in about 60 ms: ${den.transition.settle_ms}`);
        assert.ok(den.transition.peak_over_motor_db > 15, `the first frames still carry the motors: ${den.transition.peak_over_motor_db}`);
        assert.strictEqual(plain.transition.settle_ms, 0);
    });

    await check('a recording no drive falls into says so instead of reporting zeros', () => {
        const r = measure(readWav(plainWav), driveWindows(AUDIT, { startMs: START + 3600000 }));
        assert.strictEqual(r.enough, false);
        assert.match(r.reason, /no acknowledged drive/);
        assert.strictEqual(r.motor_db, null);
    });

    await check('a stereo 16-bit WAV is read as its mono mix; a non-WAV is refused', () => {
        const a = readWav(wav(Float32Array.from([0.5, -0.25, 0]), 2));
        assert.strictEqual(a.rate, RATE);
        assert.deepStrictEqual(Array.from(a.samples).map((x) => Math.round(x * 1000) / 1000), [0.5, -0.25, 0]);
        assert.throws(() => readWav(Buffer.from('not audio at all')), /not a WAV/);
        assert.throws(() => readWav(wav(new Float32Array(0))), /no samples/, 'an empty recording is an error, not "no drive inside"');
    });

    await check('the script reports both chains and names no person or device', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mic-motor-'));
        const file = (n, b) => { const p = path.join(dir, n); fs.writeFileSync(p, b); return p; };
        const script = path.join(__dirname, '..', 'scripts', 'mic-motor-check.js');
        const base = ['--audio', file('den.wav', denoisedWav), '--start', at(0), '--audit', file('audit.json', JSON.stringify(AUDIT)), '--speech', file('speech.json', JSON.stringify(SPEECH))];
        const run = spawnSync(process.execPath, [script, ...base, '--plain', file('plain.wav', plainWav)], { encoding: 'utf8' });
        assert.strictEqual(run.status, 0, run.stderr);
        assert.match(run.stdout, /Against the plain chain: idle [+-]?0(\.\d)? dB, motors -\d/);
        assert.ok(!/usr_|dev_/.test(run.stdout), 'no operator or device');
        const json = spawnSync(process.execPath, [script, ...base, '--json'], { encoding: 'utf8' });
        assert.ok(!/usr_alex|dev_secret/.test(json.stdout), 'no operator or device in JSON either');
        assert.strictEqual(JSON.parse(json.stdout).report.enough, true);
        const late = spawnSync(process.execPath, [script, ...base.slice(0, 3), at(3600000), ...base.slice(4)], { encoding: 'utf8' });
        assert.strictEqual(late.status, 2, 'nothing to compare is not a pass');
        const badSpeech = spawnSync(process.execPath, [script, ...base.slice(0, 6), '--speech', file('bad.json', '[{"start_ms":5}]')], { encoding: 'utf8' });
        assert.strictEqual(badSpeech.status, 1, 'a speech file it cannot read is an error, not "no speech"');
        const refused = spawnSync(process.execPath, [script, ...base.slice(0, 4), '--audit', file('err.json', '{"error":{"code":"bot.forbidden"}}'), ...base.slice(6)], { encoding: 'utf8' });
        assert.strictEqual(refused.status, 1, 'an error body saved as the audit is an error, not "nothing to compare"');
        assert.match(refused.stderr, /not an audit answer/);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    // Bot's own audit, through the real gate and ack: the row's time is the ack's, so the window starts at the send.
    // `slowMs` moves the injected clock on at every read Bot makes while it sends the drive (its own bookkeeping after
    // the frame went out: activity, play-by-play, the operators card), as a busy process does.
    const t = await boot();
    async function driveAcked40msLate(name, { slowMs = 0 } = {}) {
        const alex = t.network.newUser(name);
        const created = await t.robot(alex, { profile_id: 'adeept.adr036' });
        const robot = created.robot;
        const paired = await t.call('POST', '/api/v1/pair', { token: null, body: { robot: robot.id, code: created.pairing.code, agent_version: '0.90.0', device_kind: 'onboard', drivers: ['pca9685', 'ads7830'], capabilities: { pca9685: { pan: true, tilt: true } }, name: 'mic' } });
        assert.strictEqual(paired.status, 201, paired.text);
        const dev = await t.ws('/device', { headers: { Authorization: `Bearer ${paired.json.credential}` } });
        await dev.waitFor((m) => m.type === 'config');
        dev.send({ type: 'status', firmware: 'openvibe-link-0.90.0', capabilities: {}, agent_version: '0.90.0', device_kind: 'onboard', os: 'linux', arch: 'arm64', drivers: [], faults: [] });
        for (let i = 0; i < 100 && !t.hub.isOnline(paired.json.device_id); i++) await t.wait(25);
        const op = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
        op.send({ type: 'join', robot_id: robot.id });
        assert.strictEqual((await op.waitFor((m) => m.type === 'joined')).role, 'owner');
        let offset = t.clock.offset;
        let slow = false;
        let ticks = 0;
        Object.defineProperty(t.clock, 'offset', {
            configurable: true,
            set(v) { offset = v; },
            get() {
                if (!slow || !slowMs) return offset;
                const limit = Error.stackTraceLimit;
                Error.stackTraceLimit = 50;
                const stack = new Error().stack;
                Error.stackTraceLimit = limit;
                if (/\n\s+at sendOperatorCommand /.test(stack)) { offset += slowMs; ticks++; }
                return offset;
            },
        });
        try {
            slow = true;
            op.send({ type: 'command', id: 'k-drive', kind: 'drive', value: { throttle: 0.5, steer: 0 } });
            const sent = await Promise.race([
                dev.waitFor((m) => m.type === 'command' && m.ref === 'k-drive'),
                op.waitFor((m) => m.type === 'command_result' && m.id === 'k-drive').then((r) => assert.fail(`drive ${r.result} ${r.code || ''} ${r.reason || ''}`)),
            ]);
            slow = false;
            t.clock.offset += 40;
            dev.send({ type: 'ack', id: sent.id });
            assert.strictEqual((await op.waitFor((m) => m.type === 'command_result' && m.id === 'k-drive')).result, 'ack');
            const page = await t.call('GET', `/api/v1/robots/${robot.id}/audit`, { user: alex });
            assert.strictEqual(page.status, 200, page.text);
            const d = driveWindows(page.json, { startMs: sent.ts, holdMs: 500 });
            assert.strictEqual(d.windows.length, 1, JSON.stringify(page.json.audit.map((r) => [r.kind, r.result])));
            return { d, ticks };
        } finally {
            slow = false;
            Object.defineProperty(t.clock, 'offset', { value: offset, writable: true, configurable: true, enumerable: true });
        }
    }
    await check("Bot's audit answer lines up: a drive acked 40 ms late starts its window when it went out", async () => {
        const { d } = await driveAcked40msLate('alex');
        assert.ok(Math.abs(d.windows[0].start) <= 5, `the window starts when the drive went out, not at its ack: ${d.windows[0].start}`);
    });
    await check('a busy Bot after the send does not move the window: the latency counts from the frame that went out', async () => {
        const { d, ticks } = await driveAcked40msLate('blair', { slowMs: 5 });
        assert.ok(ticks >= 3, `the clock moved while Bot sent the drive (${ticks} reads)`);
        assert.ok(Math.abs(d.windows[0].start) <= 5, `the window starts when the drive went out, not after Bot's bookkeeping: ${d.windows[0].start}`);
    });
    done();
})();
