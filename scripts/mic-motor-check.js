'use strict';
// The robot's microphone while its motors run, against idle (plan 137; server/mic-motor-check.js says what it measures).
//   node scripts/mic-motor-check.js --audio stream.wav --start 2026-12-03T18:20:00.000Z --audit audit.json
//        [--speech speech.json] [--plain plain.wav] [--hold-ms 300] [--json]
// --audio   the robot's own stream audio (owned or synthetic), WAV: ffmpeg -i <vod> -vn -ac 1 -c:a pcm_s16le stream.wav
// --start   the wall-clock time of the recording's first sample
// --audit   the owner's GET /api/v1/robots/:id/audit answer: one page, or an array of pages (?before=<next_before>)
//           down to the empty one; without it nothing before the oldest row given counts as idle
// --hold-ms the robot's effective_limits.max_command_ms (GET /api/v1/robots/:id): how long one drive may run (300)
// --speech  [{ "start_ms": 1200, "end_ms": 2600 }, …]: where known speech is, in ms from the first sample
// --plain   the same stream through the plain chain (no denoiser), to see what the denoiser changed
// Exits 2 when the recording cannot answer (no drive inside it, too few idle or motor frames).
const fs = require('fs');
const { readWav, driveWindows, measure, compare, describe, HOLD_MS } = require('../server/mic-motor-check');

function args(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') out.json = true;
        else if (a.startsWith('--') && i + 1 < argv.length) out[a.slice(2)] = argv[++i];
        else throw new Error(`unknown argument ${a}`);
    }
    return out;
}

function main(argv) {
    const o = args(argv);
    if (!o.audio || !o.audit || !o.start) throw new Error('--audio, --audit and --start are required');
    const startMs = Date.parse(o.start);
    if (!Number.isFinite(startMs)) throw new Error('--start must be a date and time (ISO 8601)');
    const holdMs = o['hold-ms'] != null ? Number(o['hold-ms']) : HOLD_MS;
    if (!Number.isFinite(holdMs) || holdMs <= 0 || holdMs > 10000) throw new Error('--hold-ms must be 1 to 10000');
    const drives = driveWindows(JSON.parse(fs.readFileSync(o.audit, 'utf8')), { startMs, holdMs });
    const speech = o.speech ? JSON.parse(fs.readFileSync(o.speech, 'utf8')) : [];
    const span = (s) => s && Number.isFinite(s.start_ms) && Number.isFinite(s.end_ms) && s.end_ms > s.start_ms;
    if (!Array.isArray(speech) || (o.speech && (!speech.length || !speech.every(span)))) {
        throw new Error('--speech must be a list of { "start_ms", "end_ms" }, each ending after it starts');
    }
    const report = measure(readWav(fs.readFileSync(o.audio)), drives, { speech });
    const plain = o.plain ? measure(readWav(fs.readFileSync(o.plain)), drives, { speech }) : null;
    const change = plain && plain.enough && report.enough ? compare(report, plain) : null;
    if (o.json) process.stdout.write(`${JSON.stringify({ report, plain, change }, null, 2)}\n`);
    else process.stdout.write(`${describe(report, change).join('\n')}\n`);
    return report.enough && (!plain || plain.enough) ? 0 : 2;
}

if (require.main === module) {
    try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`mic-motor-check: ${e.message}\n`); process.exitCode = 1; }
}

module.exports = { main };
