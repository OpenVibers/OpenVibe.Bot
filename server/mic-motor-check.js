'use strict';
/**
 * The robot's microphone while its motors run, measured (plan 137). OpenVibe Link 0.90.0 (Link #217) brings a speech
 * denoiser in only while the drive motors run (about 60 ms in, a 350 ms tail, 200 ms out) and leaves the room as it is
 * the rest of the time. This lines up a recording of the robot's own stream audio (owned or synthetic, 16-bit or float
 * WAV) with the robot's command audit (GET /api/v1/robots/:id/audit, the owner's) and answers, in dB:
 *   - how loud the room is when the motors are idle, and how loud the motors are when they run;
 *   - how far known speech stands over each (speech windows the person who made the file names);
 *   - the change at each start: the peak in the first 200 ms over the motor level, and how long it takes to settle;
 *   - with the same stream recorded through the plain chain, how much idle, motors and speech each changed.
 * It reads only the audit's kind, value, result, latency and time: never who drove or from which device.
 * An `expired` drive may have run (its ack was lost), so its time counts as neither idle nor motor.
 */

const FRAME_MS = 20;
const TRANSITION_MS = 200;      // a window's first 200 ms: the denoiser's way in, measured apart
const GUARD_MS = 1000;          // around a window: the tail (350 ms), the fade (200 ms) and the wheels spinning down
const SETTLE_DB = 3;            // settled: within 3 dB of the motor level

/** Mono samples (-1..1) and the rate of a PCM 16-bit or float 32-bit WAV; throws on anything else. */
function readWav(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('not a WAV file');
    }
    let fmt = null;
    for (let at = 12; at + 8 <= buf.length;) {
        const id = buf.toString('ascii', at, at + 4);
        const body = at + 8;
        // ffmpeg writing to a pipe leaves the size at its largest: the data runs to the end of the file.
        const size = Math.min(buf.readUInt32LE(at + 4), buf.length - body);
        if (id === 'fmt ' && size >= 16) {
            let format = buf.readUInt16LE(body);
            if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24);   // WAVE_FORMAT_EXTENSIBLE
            fmt = { format, channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
        } else if (id === 'data') {
            if (!fmt) throw new Error('WAV data before its format');
            const pcm16 = fmt.format === 1 && fmt.bits === 16;
            const float32 = fmt.format === 3 && fmt.bits === 32;
            if (!(pcm16 || float32) || !fmt.channels || !fmt.rate) {
                throw new Error('the WAV must be 16-bit PCM or 32-bit float (ffmpeg -i in -c:a pcm_s16le out.wav)');
            }
            const step = (fmt.bits / 8) * fmt.channels;
            const n = Math.floor(size / step);
            if (!n) throw new Error('the WAV has no samples');
            const samples = new Float32Array(n);
            for (let i = 0; i < n; i++) {
                let sum = 0;
                for (let c = 0; c < fmt.channels; c++) {
                    const o = body + i * step + c * (fmt.bits / 8);
                    sum += pcm16 ? buf.readInt16LE(o) / 32768 : buf.readFloatLE(o);
                }
                samples[i] = sum / fmt.channels;
            }
            return { samples, rate: fmt.rate };
        }
        at = body + size + (size % 2);
    }
    throw new Error('the WAV has no data');
}

// true for a drive that moves, false for a stop, null when its value says neither (unsure, never a stop).
const moving = (value) => {
    const axes = value && typeof value === 'object' ? Object.values(value).filter((v) => typeof v === 'number' && Number.isFinite(v)) : [];
    return axes.length ? axes.some((v) => v !== 0) : null;
};
// A drive's deadline_ms is at most the robot's max_command_ms after Bot sent it, and the device must stop the motors
// there (docs/protocol.md): 300 ms unless the robot's own profile or its owner says less (config BOT_MAX_COMMAND_MS).
const HOLD_MS = 300;
// The crowd's drive goes out every 125 ms but its audit keeps one row a second (server/realtime.js recordAudit): rows
// a second apart are one run, but after a run's last row only its own deadline is known (a zero mix that stopped the
// motors in the next second leaves no row), so the rest of that second is unsure.
const CROWD_HOLD_MS = 1250;

/** The audit rows of one page, an array of pages or an array of rows, and whether older rows exist that were not given. */
function auditRows(input) {
    const items = Array.isArray(input) ? input : [input];
    const isPage = (x) => !!x && typeof x === 'object' && Array.isArray(x.audit);
    const isRow = (x) => !!x && typeof x === 'object' && !Array.isArray(x) && typeof x.result === 'string';
    if (!items.every((x) => isPage(x) || isRow(x))) {
        throw new Error('not an audit answer (GET /api/v1/robots/:id/audit): a page, a list of pages or a list of rows');
    }
    const pages = items.filter(isPage);
    if (pages.some((p) => !p.audit.every(isRow))) throw new Error('an audit page holds something that is not an audit row');
    const rows = items.flatMap((x) => (isPage(x) ? x.audit : [x]));
    // Bot's pages run newest first and only an empty one says next_before: null; until then older rows may exist.
    return { rows, partial: pages.length > 0 && !pages.some((p) => p.next_before == null) };
}

/**
 * When the motors were told to run, in ms after `startMs` (the recording's first sample): from each acknowledged
 * moving drive's send time (its ack time less its latency) for holdMs (the robot's max_command_ms, its deadline),
 * extended by the next one, cut by a stop (a zero drive or a halt). Crowd rows a second apart join one run; the end of
 * a crowd run past its last row's deadline is `uncertain`, as is an expired drive or an acknowledged one whose value
 * says neither moving nor stopped. When the audit given has older pages not given, `from` is where it starts to know:
 * nothing before it is idle. Throws on anything that is not an audit answer.
 */
function driveWindows(input, { startMs, holdMs = HOLD_MS } = {}) {
    const { rows, partial } = auditRows(input);
    const dated = rows.filter((r) => Number.isFinite(Date.parse(r.at)));
    const from = partial && dated.length ? Math.min(...dated.map((r) => Date.parse(r.at))) - startMs + Math.max(holdMs, CROWD_HOLD_MS) : null;
    const list = dated.filter((r) => r.kind === 'drive' || r.kind === 'halt');
    const sentAt = (r) => Date.parse(r.at) - (Number(r.latency_ms) || 0) - startMs;
    const unsure = list.filter((r) => r.result === 'ack' && r.kind === 'drive' && moving(r.value) === null);
    const events = list.filter((r) => r.result === 'ack' && !unsure.includes(r))
        .map((r) => ({ t: sentAt(r), run: r.kind === 'drive' && moving(r.value), hold: r.role === 'crowd' ? Math.max(holdMs, CROWD_HOLD_MS) : holdMs }))
        .sort((a, b) => a.t - b.t);
    const windows = [];
    for (const e of events) {
        const cur = windows[windows.length - 1];
        if (e.run) {
            if (cur && e.t <= cur.end) { cur.end = Math.max(cur.end, e.t + e.hold); cur.known = Math.max(cur.known, e.t + holdMs); }
            else windows.push({ start: e.t, end: e.t + e.hold, known: e.t + holdMs });
        } else if (cur && e.t < cur.end) {
            cur.end = Math.max(cur.start, e.t);
        }
    }
    // Past the last row's own deadline a crowd run may have stopped already: neither idle nor motor.
    const tails = [];
    for (const w of windows) {
        const known = Math.min(w.known, w.end);
        if (known < w.end) tails.push({ start: known, end: w.end });
        w.end = known;
        delete w.known;
    }
    // The expiry is written about 1.5 s after the deadline: the drive went out holdMs + 1.5 s before it at most.
    const uncertain = list.filter((r) => r.result === 'expired' && r.kind === 'drive')
        .map((r) => { const t = Date.parse(r.at) - startMs; return { start: t - holdMs - 1500, end: t }; })
        .concat(unsure.map((r) => ({ start: sentAt(r), end: sentAt(r) + holdMs })), tails);
    return { windows: windows.filter((w) => w.end > w.start), uncertain, from };
}

const median = (xs) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const inside = (t, list, before = 0, after = 0) => list.some((w) => t >= w.start - before && t < w.end + after);

/** The level of each 20 ms frame in dBFS (silence is -120). */
function frameLevels({ samples, rate }) {
    const n = Math.max(1, Math.round((rate * FRAME_MS) / 1000));
    const out = [];
    for (let i = 0; i + n <= samples.length; i += n) {
        let sum = 0;
        for (let j = i; j < i + n; j++) sum += samples[j] * samples[j];
        out.push(Math.max(-120, 10 * Math.log10(sum / n || 1e-12)));
    }
    return out;
}

/** The motor-on against idle report of one recording; `enough` is false, with the reason, when it cannot say. */
function measure(audio, { windows, uncertain = [], from = null }, { speech = [] } = {}) {
    const levels = frameLevels(audio);
    const sp = (Array.isArray(speech) ? speech : []).map((s) => ({ start: Number(s.start_ms), end: Number(s.end_ms) }))
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
    const idle = { room: [], speech: [] };
    const motor = { room: [], speech: [] };
    levels.forEach((db, i) => {
        const t = i * FRAME_MS + FRAME_MS / 2;
        if (from != null && t < from + GUARD_MS) return;
        if (inside(t, uncertain, GUARD_MS, GUARD_MS)) return;
        const into = windows.find((w) => t >= w.start && t < w.end);
        const bucket = into ? (t - into.start >= TRANSITION_MS ? motor : null) : (inside(t, windows, GUARD_MS, GUARD_MS) ? null : idle);
        if (bucket) bucket[inside(t, sp) ? 'speech' : 'room'].push(db);
    });
    const idleDb = median(idle.room);
    const motorDb = median(motor.room);
    const report = {
        enough: idle.room.length >= 10 && motor.room.length >= 10,
        reason: null,
        frames: { idle: idle.room.length + idle.speech.length, motor: motor.room.length + motor.speech.length },
        drive: { windows: windows.length, uncertain: uncertain.length },
        idle_db: round1(idleDb),
        motor_db: round1(motorDb),
        motor_over_idle_db: round1(idleDb != null && motorDb != null ? motorDb - idleDb : null),
        speech_over_idle_db: round1(idleDb != null && idle.speech.length ? median(idle.speech) - idleDb : null),
        speech_over_motor_db: round1(motorDb != null && motor.speech.length ? median(motor.speech) - motorDb : null),
        transition: null,
    };
    if (!report.enough) {
        const lengthMs = levels.length * FRAME_MS;
        report.reason = from != null && from > 0 ? `the audit given starts ${Math.round(from)} ms into the recording and has older pages: add them, down to the empty one`
            : !windows.some((w) => w.end > 0 && w.start < lengthMs) ? 'no acknowledged drive falls inside this recording'
            : `too little to compare: ${idle.room.length} idle and ${motor.room.length} motor frames without speech (10 each at least)`;
        return report;
    }
    // Each start that the recording holds whole, without speech in its first 200 ms.
    const peaks = [];
    const settles = [];
    for (const w of windows) {
        const first = Math.ceil(w.start / FRAME_MS);
        const last = Math.floor(w.end / FRAME_MS);
        if (first < 0 || last > levels.length || inside(w.start, sp, TRANSITION_MS, 0) || (from != null && w.start <= from)) continue;
        const span = levels.slice(first, Math.min(last, first + TRANSITION_MS / FRAME_MS));
        peaks.push(Math.max(...span) - motorDb);
        const k = levels.slice(first, last).findIndex((db) => db <= motorDb + SETTLE_DB);
        if (k >= 0) settles.push(k * FRAME_MS);
    }
    report.transition = {
        starts: peaks.length,
        peak_over_motor_db: round1(median(peaks)),
        worst_peak_over_motor_db: round1(peaks.length ? Math.max(...peaks) : null),
        settle_ms: median(settles),
    };
    return report;
}

/** What the processed recording changed against the same stream through the plain chain (processed less plain). */
function compare(processed, plain) {
    const d = (k) => (processed[k] != null && plain[k] != null ? round1(processed[k] - plain[k]) : null);
    return { idle_db: d('idle_db'), motor_db: d('motor_db'), speech_over_motor_db: d('speech_over_motor_db'), speech_over_idle_db: d('speech_over_idle_db') };
}

/** The report in plain lines. */
function describe(r, change = null) {
    if (!r.enough) return [`Cannot compare: ${r.reason}.`];
    const db = (x) => (x == null ? 'unknown' : `${x > 0 ? '+' : ''}${x} dB`);
    const lines = [
        `Drives: ${r.drive.windows} motor runs (${r.drive.uncertain} unsure, left out); ${r.frames.idle} idle and ${r.frames.motor} motor frames.`,
        `Room when idle: ${r.idle_db} dBFS. Motors running: ${r.motor_db} dBFS (${db(r.motor_over_idle_db)} over idle).`,
        `Speech over the room: ${db(r.speech_over_idle_db)}; over the motors: ${db(r.speech_over_motor_db)}.`,
        r.transition && r.transition.starts
            ? `Starts: ${r.transition.starts}; peak ${db(r.transition.peak_over_motor_db)} over the motors (worst ${db(r.transition.worst_peak_over_motor_db)}), settled in ${r.transition.settle_ms == null ? 'never' : `${r.transition.settle_ms} ms`}.`
            : 'Starts: none whole in the recording.',
    ];
    if (change) {
        lines.push(`Against the plain chain: idle ${db(change.idle_db)}, motors ${db(change.motor_db)}, speech over the motors ${db(change.speech_over_motor_db)}.`);
    }
    return lines;
}

module.exports = { readWav, driveWindows, frameLevels, measure, compare, describe, FRAME_MS, HOLD_MS };
