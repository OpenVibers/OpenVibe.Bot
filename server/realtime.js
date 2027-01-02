'use strict';

/**
 * The two WebSockets (ADR-043 decisions 4, 5 and 8), one hub for both.
 *
 *   wss://…/device    one outbound connection per device. Auth by `Authorization: Bearer <credential>`
 *                     on the upgrade, never a query string; an unauthenticated socket may only send
 *                     `pair`. A Network-paired machine presents its Link token instead (bound on first
 *                     use) and renews it with `reauth` before the 330 s deadline, else close 4002. Heartbeats every 1 s; offline after 2 missed + 3 s grace. Commands are
 *                     never queued for an offline device and never replayed after a reconnect. Jobs
 *                     (platform.job-frame@1, server/jobs/dispatch.js) are the exception: an unacked `job`
 *                     is resent on every reconnect, and the Link never runs one id twice.
 *   wss://…/control   a signed-in person (Network session cookie or Bearer) or a service token holding
 *                     `bot.robot.control` acting for `X-OV-Subject`. Joins a robot, sends commands; the
 *                     gate lives in the domain and every decision is audited.
 *   wss://…/watch     anyone, no credential (plan T15 R9): joins a robot whose owner turned on embed_public and
 *                     receives its public state only (robotState → publicState). Read-only: any frame but
 *                     join/leave answers bot.read_only and never reaches a device or the audit. Capped per client
 *                     address and per robot (config.watch); over a cap the socket closes 4003.
 *
 * Every frame carries v, seq, ts. A command's `id` is an idempotency key: a repeated id answers with the
 * first result instead of reaching the device again.
 */
const smooth = require('openvibe-shared/live-value');   // readings that do not jump: spike filter, glide, latency median/p95
const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');
const { createControlTickets, ticketFromProtocols, PROTOCOL: TICKET_PROTOCOL } = require('./control-tickets');
const { createCrowd } = require('./crowd/session');
const { createCustomMixers } = require('./crowd/custom');
const { capabilities, ids, validate, schema } = require('openvibe-contracts');
const { json, iso, prefixedId } = require('./util');
const crypto = require('crypto');
const { userPrincipal, verifyService, verifyLink, isLinkToken, PRINCIPAL_SUB, decodePayload } = require('./api/auth');
const { getProfile } = require('./profiles');
const { createVoice } = require('./voice');
const { computerCaps, offersSpeech } = require('./machine-ai');
const { sanitize: sanitizeFleet } = require('./fleet');

const OPEN = 1;
const MAX_BACKLOG = 64;   // frames a device may send before its authentication completes
const ACCESS_COOKIE = 'ov_token';
const DEVICE_KINDS = new Set(['onboard', 'bridge', 'server']);
const MAX_AGENT_VERSION = 40;
// How often a machine's unchanged fleet reading is stored again (Codes C9c): its Link re-reads its agents' logins
// every minute, so a minute is as fresh as the reading can be, and a beat every second would be a write a second.
const FLEET_REFRESH_MS = 60_000;
const WATCH_MAX_PAYLOAD = 4 * 1024;   // a watcher only ever sends join/leave
// A machine's answer to a computer command (exec output, a file, a screen) is at most 512 KB of JSON in its ack
// (OpenVibe Link protocol.MaxAckData), so a device frame may be that large; ws closes a socket on a larger frame.
const DEVICE_MAX_PAYLOAD = 640 * 1024;
// Machine-to-machine relay (Contracts 0.409.0, link.access-grant-token@1): Bot forwards an opaque body between two
// paired machines only while Network's signed grant names both and the target, and only for the scopes it carries.
// The target's Link verifies the same token itself and caps everything at its own local level.
const RELAY_SCOPES = new Set(['agent', 'send', 'screen', 'desk', 'computer', 'worker']);
const COMPUTER_LEVELS = Object.freeze({ observe: 0, ask: 1, trusted: 2, full: 3 });
const RELAY_MAX_BODY = 256 * 1024;
// The audit verb Network stores for a scope's first use in a relay: both owners read one line per use.
const RELAY_SCOPE_ACTION = Object.freeze({ agent: 'message', send: 'send', screen: 'watch', desk: 'use', computer: 'control', worker: 'run' });
// An agent task delivered to a machine (Network's POST /api/v1/agents/:id/tasks → Bot) and its answer.
const AGENT_TASK_RE = /^tsk_[A-Za-z0-9_-]{8,80}$/;
const AGENT_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled']);
const MAX_AGENT_PARTS = 20;
const MAX_AGENT_TEXT = 8000;
// The Link's computer plugin (plan T14/T17): the kinds a person's machine takes, the capability each needs in its
// status, and the reply window (the owner's approval on the machine plus the program's own run). `desk` (contracts
// 0.214.0, Link v0.15.0) starts, stops or reports the machine's private desk; screen, input and browser (and the live
// screen) act there with `desk: private`, never on the owner's own screen.
const COMPUTER_CAP = { exec: 'terminal', fs: 'files', screen: 'screen', probe: 'probe', input: 'input', browser: 'browser', desk: 'desk', ai: 'ai' };
const { parseOrigins } = require('./browser-origins');
const { boundPage } = require('./browser-content');
const NO_DESK = 'this machine has no private desk: it needs OpenVibe Link v0.15.0 or newer on Linux, with Xvfb and allow_desk on';
const NO_NAMED_DESKS = 'this machine runs one desk only (private): several named desks need OpenVibe Link v0.19.0 or newer';
const NO_DESK_PROGRAMS = 'running a program on a desk needs OpenVibe Link v0.26.0 or newer (an older one would run it on the person\'s own screen)';
const NO_BROWSER_DESKS = 'this machine runs no browser desks: they need OpenVibe Link v0.23.0 or newer, with Chromium, Chrome, Edge or Brave';
const NO_WHOLE_DESKS = 'this machine runs browser desks only (a whole desk needs Linux with Xvfb): start it with kind browser';
/** The kinds of desk a machine runs (Link v0.23.0: desk.kinds); an older Link's desks are all whole desks. */
const deskKinds = (offered) => (offered && offered.desk ? (Array.isArray(offered.desk.kinds) ? offered.desk.kinds : ['desktop']) : []);
/** The desk a command names: main (the person's own screen, the default), private or desk-<name> (contracts 0.215.0). */
const deskOf = (value) => (typeof value.desk === 'string' && value.desk ? value.desk : 'main');
// The screen and the mouse and keyboard of a desk are the desk's own (Link's desk.screen, desk.input): a desk host with
// no screen of its own (no one signed in, Link v0.20.0 --desk-host) offers them on its desks only.
const onDeskOnly = (kind, value) => (kind === 'screen' || kind === 'input') && deskOf(value) !== 'main';
// A browser command on a desk drives that desk's own browser: any machine with desks takes it, whether or not it offers a
// browser of its own (a desk host for other people offers none, Link v0.32.0; its core routes it to the desks, v0.32.1).
const onDeskBrowser = (kind, value, offered) => kind === 'browser' && deskOf(value) !== 'main' && !!(offered && offered.desk);
/** A command that acts on a screen (the mouse and keyboard, or the browser doing more than reading it). */
const actsOnScreen = (kind, value) => kind === 'input' || (kind === 'browser' && !['read', 'close'].includes(value.action));
const COMPUTER_KINDS = Object.keys(COMPUTER_CAP);
// The live screen (contracts 0.182.0): a device kind only Bot sends (machineScreen), with the machine's own private
// stream filled in. It is not one of bot.command@1's kinds, so no operator, agent or service can send it.
const SCREEN_KIND = 'screen_stream';
const COMPUTER_DEFAULT_MS = 60000;
const COMPUTER_MAX_MS = 600000;
/** What an audit row keeps of a computer command: never a file's content, stdin or arguments (they may hold secrets). */
function computerSummary(kind, value) {
    const where = deskOf(value) !== 'main' ? { desk: deskOf(value) } : {};
    if (kind === 'desk') return { action: value.action, ...(typeof value.desk === 'string' ? { desk: value.desk } : {}), ...(typeof value.kind === 'string' ? { kind: value.kind } : {}), ...(typeof value.profile === 'string' ? { profile: value.profile } : {}), ...(Number.isInteger(value.width) && Number.isInteger(value.height) ? { width: value.width, height: value.height } : {}) };
    if (kind === 'exec') return { program: String(value.argv[0]).slice(0, 120), args: value.argv.length - 1, ...where, ...(value.detach === true ? { detach: true } : {}) };
    // A model's prompt is the person's own words: the audit keeps the model, how many messages and how long, never the text.
    // With tools (contracts 0.277.0): how many were offered, never their names' arguments or the results sent back.
    // Read-aloud has one string and no messages. Keep neither the words nor the selected voice.
    if (kind === 'ai' && typeof value.input === 'string') return { model: String(value.model).slice(0, 120), speech: true, chars: Array.from(value.input).length };
    // An embedding (contracts 0.448.0: { model, input }; 11-18, it crashed here reading messages): how many texts and how
    // long, never the texts.
    if (kind === 'ai' && Array.isArray(value.input)) return { model: String(value.model).slice(0, 120), embed: true, inputs: value.input.length, chars: value.input.reduce((n, x) => n + String(x || '').length, 0) };
    if (kind === 'ai') return { model: String(value.model).slice(0, 120), messages: value.messages.length, chars: value.messages.reduce((n, m) => n + String(m.content || '').length, 0), ...(Array.isArray(value.tools) ? { tools: value.tools.length } : {}) };
    if (kind === 'fs') return { op: value.op, path: String(value.path).slice(0, 300), ...(typeof value.content_b64 === 'string' ? { bytes: Math.floor((value.content_b64.length * 3) / 4) } : {}) };
    if (kind === 'probe') { try { const u = new URL(value.target); return { scheme: u.protocol.replace(':', ''), host: u.host }; } catch { return { scheme: null }; } }
    // Typed text can be anything (a password the person asked for): the audit keeps its length, never the text.
    if (kind === 'input') return { action: value.action, ...(value.x != null ? { x: value.x, y: value.y } : {}), ...(typeof value.text === 'string' ? { chars: value.text.length } : {}), ...(value.keys ? { keys: value.keys } : {}), ...(value.dy ? { dy: value.dy } : {}), ...where };
    // The browser: where it went (the host only, never a path or query), what it clicked, how much was typed.
    if (kind === 'browser') {
        let host = null;
        if (typeof value.url === 'string') { try { host = new URL(value.url).host; } catch { host = null; } }
        return { action: value.action, ...(host ? { host } : {}), ...(typeof value.selector === 'string' ? { selector: value.selector.slice(0, 120) } : {}),
            ...(value.action === 'fill' && typeof value.text === 'string' ? { chars: value.text.length } : {}), ...(value.key ? { key: value.key } : {}), ...where };
    }
    return { max_width: value.max_width || null, ...where };
}

/**
 * What metering keeps of an `ai` command before its answer: the requested model (without the router's community/
 * prefix), whether this was a community request, and the caller's task when it named one. The server that runs it
 * (Ollama, LM Studio, llama.cpp) is only known from the answer, so it is filled in when the ack arrives.
 */
function aiMeterMeta(value) {
    const wanted = typeof value.model === 'string' ? value.model : '';
    const community = wanted.startsWith('community/');
    return {
        model: (community ? wanted.slice('community/'.length) : wanted) || 'unknown',
        community,
        operation: typeof value.input === 'string' ? 'speech' : Array.isArray(value.input) ? 'embedding' : 'chat',
        ...(typeof value.task === 'string' && value.task ? { task: value.task.slice(0, 200) } : {}),
    };
}

// The pinned bot.command@1 carries read-aloud as $defs.ai_speech, but its `ai` value takes only chat and
// embeddings, so validate() refuses a string input for missing messages. The projections above are ready
// for speech, so a string-input value is checked against that declared shape (model, input, voice, and an
// optional speed) until a pin moves it into the ai value, where validate() accepts it on its own.
/** Why a speech value breaks $defs.ai_speech, or null when it follows it. Every limit comes from the contract. */
function speechShapeError(value) {
    const commandSchema = schema('bot.command@1');
    const def = commandSchema.$defs && commandSchema.$defs.ai_speech;
    if (!def || !value || typeof value !== 'object' || Array.isArray(value)) return 'speech is not in the pinned contract';
    for (const key of def.required || []) if (!Object.hasOwn(value, key)) return `must have required property '${key}'`;
    if (def.additionalProperties === false) {
        for (const key of Object.keys(value)) if (!Object.hasOwn(def.properties, key)) return `must NOT have additional property '${key}'`;
    }
    for (const [key, spec] of Object.entries(def.properties)) {
        if (!Object.hasOwn(value, key)) continue;
        const v = value[key];
        if (spec.type === 'string') {
            if (typeof v !== 'string') return `${key} must be a string`;
            const chars = Array.from(v).length;
            if (spec.minLength != null && chars < spec.minLength) return `${key} is too short`;
            if (spec.maxLength != null && chars > spec.maxLength) return `${key} is too long`;
            if (spec.pattern && !new RegExp(spec.pattern).test(v)) return `${key} must match ${spec.pattern}`;
        } else if (spec.type === 'number') {
            if (typeof v !== 'number' || !Number.isFinite(v)) return `${key} must be a number`;
            if (spec.minimum != null && v < spec.minimum) return `${key} is too small`;
            if (spec.maximum != null && v > spec.maximum) return `${key} is too big`;
        } else return `${key} has a shape Bot cannot check`;
    }
    return null;
}

/** Whether a bot.command@1 validate() error is about the command's value: at /value, or the kind's if/then wrapper at the root. */
function onValue(error) {
    const path = String((error && error.path) || '/');
    return path === '/value' || path.startsWith('/value/') || (path === '/' && /"then"/.test(String(error.message || '')));
}

function parseCookies(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
}
const bearer = (req) => { const h = String(req.headers.authorization || ''); return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };
const isSubject = (v) => typeof v === 'string' && ids.isSubjectId('user', v);
const DEVICE_PROTOCOL = 'ov.device';
const CREDENTIAL_RE = /^[A-Za-z0-9_-]{43}$/;   // a device credential (32 random bytes, base64url); never a Link token
/** A browser device's credential, offered as `ov.device.<credential>` beside `ov.device`; anything else → null. */
function deviceCredentialFromProtocols(header) {
    const offered = String(header || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!offered.includes(DEVICE_PROTOCOL)) return null;
    const named = offered.find((p) => p.startsWith(`${DEVICE_PROTOCOL}.`));
    const value = named ? named.slice(DEVICE_PROTOCOL.length + 1) : '';
    return CREDENTIAL_RE.test(value) ? value : null;
}
// The keys the Link's drivers report a sensor capability under (the Adeept and Cozmo plugins: distance_cm, line; phone
// signal strength under rssi for a profile's sensor.signal widget).
const SENSOR_KEYS = { ultrasonic: ['distance_cm'], line: ['line'], cliff: ['cliff', 'picked_up'], pickup: ['picked_up', 'pickup'], signal: ['rssi'] };

/**
 * The telemetry keys a profile's readout widgets show (`telemetry` widgets, `sensor.<key>` capabilities): the
 * capability's name, and the keys the Link's drivers report it under (public/panel.js SENSOR_KEYS). Shared by
 * publicState's filter, stage games' ctx.robot and the Stage editor's Robot data picker (catalog robotPaths).
 */
function readoutKeys(profile) {
    const keys = new Set();
    for (const w of (profile && profile.widgets) || []) {
        if (!w || w.type !== 'telemetry' || typeof w.capability !== 'string' || !w.capability) continue;
        const name = w.capability.replace(/^sensor\./, '');
        for (const k of [name, ...(SENSOR_KEYS[name] || [])]) keys.add(k);
    }
    return [...keys];
}

/**
 * The owner's caps as the robot holds them (Maticus, LOOI app 0.2.20, 11-23: its status says role_caps_applied, outside
 * manifest 1.1.0): what Bot last sent in config.role_caps, and whether the robot says it holds them. The robot may say
 * `true` / `false`, or the caps it applied in config.role_caps's shape; then each capped setting Bot sent must match.
 *   { turn: { <setting>: <option> } | null, guest: … | null, applied: true | false | null (the robot does not say) }
 * Null when Bot sent no caps.
 */
function capsReport(merged, conn) {
    const sent = conn && conn.roleCaps;
    if (!sent || typeof sent !== 'object') return null;
    const settingsOf = (role) => (sent[role] && sent[role].settings && Object.keys(sent[role].settings).length ? sent[role].settings : null);
    if (!settingsOf('turn') && !settingsOf('guest')) return null;
    let said = merged.role_caps_applied;
    if (said === undefined && conn.status) said = conn.status.role_caps_applied;
    let applied = null;
    if (typeof said === 'boolean') applied = said;
    else if (said && typeof said === 'object') {
        applied = ['turn', 'guest'].every((role) => Object.entries(settingsOf(role) || {}).every(([name, opt]) => {
            const r = said[role];
            const v = r && typeof r === 'object' ? (r.settings && typeof r.settings === 'object' ? r.settings[name] : r[name]) : undefined;
            return v != null && String(v).toLowerCase() === String(opt).toLowerCase();
        }));
    }
    return { turn: settingsOf('turn'), guest: settingsOf('guest'), applied };
}

/**
 * The robot's own report of what is in effect, in Bot's words (Maticus's 11-23 spec: the LOOI app sends
 * status.capabilities.looi_bridge { operators_allowed, mode, speed_stage, armed }; a fuller object may ride in
 * telemetry.sensors.looi_bridge). Read from the paths its profile names (mapping.state), later paths winning:
 *   { reported, why, armed, stop, remote, link, settings: { <name>: <its declared option> }, yaw_from_center,
 *     yaw_center_set, orientation, caps (capsReport) }
 * `why` is null when a remote driver's command can move the robot, else offline | stop | link_down | not_armed |
 * remote_off. Null for a profile that names no state. Display and the queue's hold only: the robot still decides.
 */
function robotReport(conn, profile) {
    const m = profile && profile.mapping;
    if (!m || !Array.isArray(m.state)) return null;
    const none = { reported: false, why: null, armed: null, stop: null, remote: null, link: null, settings: {}, yaw_from_center: null, yaw_center_set: null, orientation: null, caps: null };
    if (!conn || !conn.online) return { ...none, why: 'offline' };
    const merged = {};
    let reported = false;
    for (const path of m.state) {
        const [root, ...rest] = path.split('.');
        let v = root === 'status' ? conn.status : root === 'telemetry' ? conn.telemetry : null;
        for (const k of rest) v = v && typeof v === 'object' ? v[k] : undefined;
        if (v && typeof v === 'object' && !Array.isArray(v)) { Object.assign(merged, v); reported = true; }
    }
    const bool = (...keys) => { for (const k of keys) if (typeof merged[k] === 'boolean') return merged[k]; return null; };
    let stop = bool('stop_latched', 'estop_latched', 'local_stop', 'stop');
    if (stop == null && conn.status && typeof conn.status.estop_latched === 'boolean') stop = conn.status.estop_latched;
    if (!reported && stop == null) return none;
    const armed = bool('armed');
    const remote = bool('operators_allowed', 'remote_allowed');
    const rawLink = merged.ble != null ? merged.ble : merged.link;
    const link = rawLink == null ? null : (rawLink === true || /^(ready|connected|ok|up)$/i.test(String(rawLink))) ? 'up'
        : (rawLink === false || /^(down|disconnected|lost|off)$/i.test(String(rawLink))) ? 'down' : 'connecting';
    // A setting's value as one of its declared options: "DRIVE_AND_HEAD" is drive_and_head, "24" is 24.
    const canon = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
    const settings = {};
    for (const [name, s] of Object.entries(m.settings || {})) {
        if (!Array.isArray(s.options) || merged[name] == null || typeof merged[name] === 'object') continue;
        const hit = s.options.find((o) => canon(o) === canon(merged[name]));
        if (hit !== undefined) settings[name] = hit;
    }
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
    const why = stop === true ? 'stop' : link === 'down' ? 'link_down' : armed === false ? 'not_armed' : remote === false ? 'remote_off' : null;
    return {
        reported: true, why, armed, stop, remote, link, settings,
        yaw_from_center: num(merged.yaw_from_center),
        yaw_center_set: typeof merged.yaw_center_set === 'boolean' ? merged.yaw_center_set : null,
        orientation: /^(portrait|landscape)$/i.test(String(merged.orientation || '')) ? String(merged.orientation).toLowerCase() : null,
        caps: capsReport(merged, conn),
    };
}

/**
 * How this robot's driver names a role (the profile's mapping.wire_roles): LOOI's app knows no `queue`, so a turn holder
 * goes to it as an operator with `turn: true` and `via: "queue"` (Maticus, 11-23: 50 of a viewer's drives came back
 * role_refused). Bot's own audit and gate keep the role it decided.
 */
// A clip of speech reaches the robot within this (it is queued there and played in order, so the ack is at once).
const SPEECH_DEADLINE_MS = 10000;
/**
 * The speaker a device declares, from its capabilities per driver: { audio: [mime …] } of the first driver whose say
 * plays clips (OpenVibe Link's adeept_adr036 0.5.0), or null.
 */
function speechOf(capabilities) {
    if (!capabilities || typeof capabilities !== 'object') return null;
    for (const c of Object.values(capabilities)) {
        const say = c && typeof c === 'object' ? c.say : null;
        if (say && Array.isArray(say.audio) && say.audio.length) return { audio: say.audio.filter((m) => typeof m === 'string').slice(0, 20) };
    }
    return null;
}

/**
 * One robot action in a few words for the play-by-play (12-02, Maticus: "a little running play by play of robot actions
 * at the top that the operator can see or the owner can see"): "forward", "turns left", "looks up", "lights off" …
 */
function describeAction(kind, value) {
    const v = value && typeof value === 'object' ? value : {};
    const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const dz = 0.15;
    if (kind === 'drive') {
        const fwd = n(v.throttle) || n(v.x);
        const turn = n(v.steer) || -n(v.rotation);
        const slide = n(v.y);
        const parts = [];
        if (fwd > dz) parts.push('forward'); else if (fwd < -dz) parts.push('back');
        if (turn > dz) parts.push('turns right'); else if (turn < -dz) parts.push('turns left');
        if (slide > dz) parts.push('slides left'); else if (slide < -dz) parts.push('slides right');
        return parts.length ? parts.join(' + ') : 'stops';
    }
    if (kind === 'actuator' || kind === 'ptz') {
        const name = String(v.name || '');
        const val = v.value;
        if (kind === 'ptz' || name === 'pan' || name === 'tilt' || name === 'head') {
            const pan = kind === 'ptz' ? n(v.pan) : name === 'pan' ? n(val) : 0;
            const tilt = kind === 'ptz' ? n(v.tilt) : name === 'tilt' || name === 'head' ? n(val) : 0;
            if (Math.abs(pan) >= Math.abs(tilt)) return Math.abs(pan) < 0.05 ? 'looks ahead' : pan > 0 ? 'looks right' : 'looks left';
            return tilt > 0 ? 'looks up' : 'looks down';
        }
        if (name === 'lights' || name === 'lift') return name === 'lights' ? (val ? 'lights on' : 'lights off') : (n(val) > 0 ? 'lift up' : 'lift down');
        if (name === 'buzzer' || name === 'horn' || name === 'chime') return 'honks';
        return name ? `moves ${name.slice(0, 24)}` : 'moves a part';
    }
    if (kind === 'headlight') return v.on ? 'headlight on' : 'headlight off';
    // A channel's !sound on the robot's speaker (12-03) is "plays !airhorn", not speech.
    if (kind === 'say') return v.skip ? 'skips the speech' : /^![\w-]{1,40}$/.test(String(v.text || '')) ? `plays ${v.text}` : 'speaks';
    if (kind === 'button') return `presses ${String(v.name || 'a button').slice(0, 24)}${v.state === 'up' ? ' (up)' : ''}`;
    if (kind === 'setting') return `sets ${String(v.name || 'a setting').slice(0, 24)}`;
    if (kind === 'display') return 'shows on the screen';
    if (kind === 'point') return 'taps the picture';
    if (kind === 'halt') return 'stops everything';
    return String(kind || 'acts').slice(0, 24);
}

function wireOperator(profile, subject, role) {
    const map = profile && profile.mapping && profile.mapping.wire_roles;
    const to = map && Object.prototype.hasOwnProperty.call(map, role) ? map[role] : null;
    if (!to || to === role) return { subject, role };
    return { subject, role: to, via: role, ...(role === 'queue' ? { turn: true } : {}) };
}
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const rgbOrNull = (c) => (c && typeof c === 'object' ? { r: finite(c.r), g: finite(c.g), b: finite(c.b) } : null);
/** A simulated rover's view for a watcher: its pose, drive, lights and horn as numbers, nothing else. */
function simView(sim) {
    const drive = {};
    for (const [k, v] of Object.entries(sim.drive && typeof sim.drive === 'object' ? sim.drive : {}).slice(0, 5)) drive[String(k).slice(0, 16)] = finite(v);
    return {
        pose: { x: finite(sim.pose.x), y: finite(sim.pose.y), heading: finite(sim.pose.heading) },
        drive, headlights: rgbOrNull(sim.headlights),
        horn: sim.horn && typeof sim.horn === 'object' ? { hz: finite(sim.horn.hz) } : null, bumped: !!sim.bumped,
    };
}

/** How long a restart waits for every client's close in reply to its 1012 before it drops the rest (11-12). */
const CLOSE_HANDSHAKE_MS = 600;

/**
 * A canonical display drive from a profile's command axes: x right positive, y forward, left/right tracks.
 * A profile's drive command carries its own axes (throttle/steer or x/y/rotation); this folds them to the one shape
 * stages and elements see, in -1..1, with no person or subject in it.
 */
function displayDrive(value, profile) {
    const v = value && typeof value === 'object' ? value : {};
    const axes = (profile && profile.commands && profile.commands.drive && profile.commands.drive.axes) || {};
    const unit = (axis) => {
        const r = axes[axis];
        const n = Number(v[axis]);
        if (!Array.isArray(r) || !Number.isFinite(n)) return 0;
        const hi = Number(r[1]) > 0 ? Number(r[1]) : 1;
        const lo = Number(r[0]) < 0 ? -Number(r[0]) : 1;
        return Math.max(-1, Math.min(1, n >= 0 ? n / hi : n / lo));
    };
    const has = (axis) => Array.isArray(axes[axis]);
    const fwd = has('throttle') ? unit('throttle') : has('x') ? unit('x') : 0;
    const right = has('steer') ? unit('steer') : has('rotation') ? -unit('rotation') : has('y') ? -unit('y') : 0;
    const m = Math.max(1, Math.abs(fwd + right), Math.abs(fwd - right));
    const round = (n) => Math.round(n * 1000) / 1000;
    return { x: round(right), y: round(fwd), left: round((fwd + right) / m), right: round((fwd - right) / m) };
}
const zeroDrive = () => ({ x: 0, y: 0, left: 0, right: 0, at: null });
const zeroHead = () => ({ value: 0, at: null });
const batteryPercentOf = (battery) => (typeof battery === 'number' && Number.isFinite(battery)
    ? Math.round(Math.max(0, Math.min(1, battery)) * 100) : null);

function createRealtime({ config, keys, userAuth, log = console, now = () => Date.now(), networkSend = null, meter = null, notifier = null, identity = null }) {
    let domain = null;
    const tickets = createControlTickets({ now });   // the embedded panel's Drive (server/control-tickets.js)
    const deviceConns = new Map();     // device_id → conn
    const relays = new Map();          // relay id → one open grant relay between two machines (relay.open)
    const agentTasks = new Map();      // task id → { deviceId, at } an agent.task delivered to a machine
    const subsByRobot = new Map();     // robot_id → Set<conn>
    const pendingCmds = new Map();     // device-facing command id (server-minted) → pending
    const results = new Map();         // operator key (who + their id) → { result, reason, at }
    const inflight = new Map();        // operator key → device-facing id, while the command is pending
    const lastRobotCommandAt = new Map();
    const movementLeaseUntil = new Map();
    // Display-only live inputs for the stage (Maticus's cockpit): the latest drive command the robot accepted
    // (zeroed after 500 ms without input) and the latest head command (held until moved again). No identity is kept,
    // and updates reach the stage at most 20 times a second.
    const DRIVE_ZERO_MS = 500;
    const STAGE_UPDATE_GAP_MS = 60;    // at most ~16/sec drive/head broadcasts, under 20 even with telemetry
    const driveInputs = new Map();      // robotId → { x, y, left, right, at, until, timer }
    const headInputs = new Map();       // robotId → { value, at }
    const stageUpdateAt = new Map();    // robotId → { last, timer }
    const broadcastSeq = new Map();     // robotId → latest broadcast sequence (an older async read never lands last)
    const stageReadSeq = new Map();     // robotId → latest robot-state read that may write ctx.robot to the stage
    // The person always wins a screen (machines): `${device}|${main|private}` → until when a person's input holds it.
    const personTurns = new Map();
    // Crowd control (plan §H2, server/crowd/): on a robot whose access_policy is `crowd`, a member's drive is an input;
    // each tick the mixer's one command goes through the same gate and send as an operator's (sendOperatorCommand), as
    // the `crowd` role under the owner's authority. Its results go to no socket; the audit keeps each one.
    const crowdConns = new Map();   // robotId → the crowd's own sender (no socket)
    // The crowd's command goes out four times a second; its audit keeps one row a second per robot and result.
    const crowdAuditAt = new Map();
    function recordAudit(row) {
        if (row.role === 'crowd') {
            const k = `${row.robotId}|${row.result}`;
            const t = now();
            if (t - (crowdAuditAt.get(k) || 0) < 1000) return Promise.resolve();
            crowdAuditAt.set(k, t);
        }
        return domain.audit.record(row);
    }
    let crowdSeq = 0;
    // bot.crowd-tick@1 to every panel and watcher of the robot, at most twice a second (the Operators card, the overlay).
    const crowdTickAt = new Map();
    function crowdTick(robotId, tick) {
        const t = now();
        if (t - (crowdTickAt.get(robotId) || 0) < 500) return;
        crowdTickAt.set(robotId, t);
        const subs = subsByRobot.get(robotId);
        if (!subs || !subs.size) return;
        const pull = {};
        for (const [axis, v] of Object.entries(tick.pull || {}).slice(0, 8)) if (Number.isFinite(v)) pull[axis] = Math.max(-1, Math.min(1, Math.round(v * 1000) / 1000));
        const frame = { robot_id: robotId, people: tick.people, pull, style: tick.style, override: tick.override, paused: !!tick.paused };
        for (const sub of subs) sendFrame(sub, 'crowd_tick', frame);
    }
    // People's own mixers (plan §H2 stage 3): their code runs in QuickJS on one worker thread (server/crowd/custom.js).
    const crowdCustom = createCustomMixers({ log });
    const crowdLoaded = new Map();   // `${robotId}:${mixerId}` → the keys (one per saved version) the runner has seen
    const crowdKeys = (robotId, mixerId) => { const k = `${robotId}:${mixerId}`; const s = crowdLoaded.get(k); crowdLoaded.delete(k); return s ? [...s] : []; };
    const crowd = createCrowd({
        now, log, onTick: crowdTick, custom: crowdCustom,
        configFor: async (robotId) => {
            const robot = domain && await domain.robots.get(robotId);
            if (!robot || robot.access_policy !== 'crowd') return { axes: {} };   // no axes: idle, nothing is sent
            const row = await getProfile(domain.db, robot.profile_id, robot.profile_version);
            const cfg = domain.control.crowdConfig(robot, row ? row.profile : null);
            if (cfg.style !== 'custom') return cfg;
            // Only a mixer whose code, as saved now, passed a replay drives; otherwise Mixed does.
            const m = cfg.mixerId && domain.crowdMixers ? await domain.crowdMixers.get(robotId, cfg.mixerId) : null;
            if (!m || !m.replayed_at || !(m.replay && m.replay.ok)) return { ...cfg, style: 'mixed' };
            const key = `${robotId}:${m.id}:${new Date(m.updated_at).getTime()}`;
            const seen = crowdLoaded.get(`${robotId}:${m.id}`) || new Set();
            if (!seen.has(key)) { for (const old of seen) crowdCustom.forget(old); seen.clear(); seen.add(key); crowdLoaded.set(`${robotId}:${m.id}`, seen); }
            return { ...cfg, mixer: { id: m.id, key, code: m.source } };
        },
        send: async (robotId, axes) => {
            const robot = domain && await domain.robots.get(robotId);
            if (!robot || robot.access_policy !== 'crowd') return;
            const conn = crowdConnFor(robot);
            const id = `crowd-${++crowdSeq}`;
            const key = `crowd|${robotId}|${id}`;
            inflight.set(key, null);
            try { await sendOperatorCommand(conn, { kind: 'drive', value: axes, ms: 300 }, id, key); }
            finally { if (inflight.get(key) === null) inflight.delete(key); }
        },
    });
    /** The crowd's own sender for a crowd robot (no socket): its one mixed drive, and the crowd's looks. */
    function crowdConnFor(robot) {
        let conn = crowdConns.get(robot.id);
        if (!conn || conn.subject !== robot.owner_subject) {
            conn = { ws: { readyState: -1 }, seq: 0, robotId: robot.id, role: 'crowd', subject: robot.owner_subject, principal: { kind: 'crowd', subject: robot.owner_subject } };
            crowdConns.set(robot.id, conn);
        }
        return conn;
    }
    // A crowd's look (12-01, the owner: "its still not letting me pan the camera around when not logged in"): someone in
    // the crowd, or a guest on an Everyone-at-once robot, points the head. A look is a position, not a speed, so it is not
    // mixed: it goes straight through the same gate as the crowd's drive (the crowd principal), the newest winning, at
    // most one per actuator every LOOK_GAP_MS for the whole robot. Only the head's actuators: pan, tilt or head.
    const LOOK_NAMES = new Set(['pan', 'tilt', 'head']);
    const LOOK_GAP_MS = 60;
    // Where each robot's head points (the owner, 12-01: "this pan tilt doesnt sync properly for users so like one user
    // sees different than others and can make the motor move extremely fast too"): the last pan, tilt or head value its
    // device acknowledged. Every panel hears it when it joins and whenever it changes (a `look` frame, at most ten a
    // second), so each look pad starts from where the camera is, not from the centre. A device that reports where its
    // head points (telemetry sensors.look, Link's Adeept driver 0.3) puts it right within half a second, after a Bot
    // restart too; an acknowledged command is newer than the telemetry of the second after it.
    const lookAt = new Map();          // robotId → { pan, tilt, head }
    const lookAckAt = new Map();       // robotId → when an acknowledged command last moved it
    const lookSendTimers = new Map();  // robotId → the pending `look` frame
    function lookOf(robotId) { return lookAt.get(robotId) || {}; }
    function noteLook(robotId, kind, value) {
        if (!robotId || !value || typeof value !== 'object') return;
        const pairs = kind === 'ptz' ? Object.entries(value) : kind === 'actuator' ? [[value.name, value.value]] : [];
        const next = { ...lookOf(robotId) };
        let changed = false;
        for (const [name, v] of pairs) {
            if (!LOOK_NAMES.has(String(name)) || typeof v !== 'number' || !Number.isFinite(v)) continue;
            if (next[name] !== v) { next[name] = v; changed = true; }
        }
        if (!changed) return;
        lookAt.set(robotId, next);
        tellLook(robotId);
    }
    function lookFromTelemetry(conn, look) {
        if (!conn.device || !look || typeof look !== 'object' || Array.isArray(look)) return;
        for (const robotId of deviceRobotIds(conn.device)) {
            if (now() - (lookAckAt.get(robotId) || 0) < 1000) continue;
            noteLook(robotId, 'ptz', look);
        }
    }
    function tellLook(robotId) {
        if (lookSendTimers.has(robotId)) return;
        lookSendTimers.set(robotId, setTimeout(() => {
            lookSendTimers.delete(robotId);
            const subs = subsByRobot.get(robotId);
            if (subs) for (const sub of [...subs]) sendFrame(sub, 'look', { robot_id: robotId, look: lookOf(robotId) });
        }, 100));
    }
    const lookLast = new Map();   // `${robotId}|${name}` → when the crowd last sent it (ms)
    async function crowdLook(robotId, msg) {
        const cid = (msg.id != null ? String(msg.id) : prefixedId('op', now())).slice(0, 64);
        const v = msg.value && typeof msg.value === 'object' ? msg.value : {};
        const name = String(v.name || '');
        if (!LOOK_NAMES.has(name) || typeof v.value !== 'number' || !Number.isFinite(v.value)) {
            return { id: cid, result: 'refused', code: 'bot.crowd_drive_only', reason: 'in a crowd you steer and look around; the owner, Mods and Operators do the rest' };
        }
        const robot = domain && await domain.robots.get(robotId);
        if (!robot || robot.access_policy !== 'crowd') return { id: cid, result: 'refused', code: 'bot.not_crowd', reason: 'this robot is not driven by its crowd' };
        const k = `${robotId}|${name}`;
        const at = now();
        if (at - (lookLast.get(k) || 0) < LOOK_GAP_MS) return { id: cid, result: 'refused', code: 'bot.cooldown', reason: 'the head is already moving' };
        lookLast.set(k, at);
        if (lookLast.size > 2000) lookLast.delete(lookLast.keys().next().value);
        const conn = crowdConnFor(robot);
        const id = `crowd-look-${++crowdSeq}`;
        const key = `crowd|${robotId}|${id}`;
        inflight.set(key, null);
        try { await sendOperatorCommand(conn, { kind: 'actuator', value: { name, value: v.value } }, id, key); }
        finally { if (inflight.get(key) === null) inflight.delete(key); }
        return { id: cid, result: 'sent' };
    }
    const personLast = new Map();   // the same key → when a person last used that screen (ms), for desk turns
    const timers = [];
    let closed = false;

    // A browser device (a phone, public/phone-device.js) cannot set the upgrade's Authorization header: it offers its
    // credential as a subprotocol (`ov.device`, `ov.device.<credential>`) and gets `ov.device` back.
    const deviceWss = new WebSocketServer({ noServer: true, maxPayload: DEVICE_MAX_PAYLOAD, perMessageDeflate: false,
        handleProtocols: (protocols) => (protocols.has(DEVICE_PROTOCOL) ? DEVICE_PROTOCOL : false) });
    // A socket that offers a control ticket gets the ticket protocol back (a browser drops a socket whose offered
    // subprotocol is not answered); a plain one, none.
    const controlWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false,
        handleProtocols: (protocols) => (protocols.has(TICKET_PROTOCOL) ? TICKET_PROTOCOL : false) });
    const watchWss = new WebSocketServer({ noServer: true, maxPayload: WATCH_MAX_PAYLOAD, perMessageDeflate: false });
    const watchConns = new Set();      // every /watch socket, joined or not
    // Crowd control (plan §H2): a crowd robot whose owner or a Mod let guests steer. In memory, and off again whenever the
    // robot's device connects, so it never outlives the session it was opened for.
    const crowdGuests = new Set();
    const watchersByAddr = new Map();  // client address → open /watch sockets
    const offlineAfterMs = config.device.heartbeatMs * config.device.offlineMisses + config.device.offlineGraceMs;
    let jobs = null;                   // the jobs service (server/jobs/index.js), bound by server/app.js
    const voice = createVoice({ config, now });   // Vibe by voice on a machine (server/voice.js)

    const nextSeq = (conn) => ++conn.seq;
    function send(ws, obj) { if (ws.readyState === OPEN) { ws.send(JSON.stringify(obj)); return true; } return false; }
    function sendFrame(conn, type, fields) { return send(conn.ws, { v: 1, seq: nextSeq(conn), ts: now(), type, ...fields }); }
    function sendError(conn, code, detail) { return sendFrame(conn, 'error', { code, detail: detail || null }); }
    const deviceRobotIds = (device) => json(device.robot_ids, []);
    /** The job frames' view of one device socket (server/jobs/dispatch.js). */
    const jobLink = (conn) => ({ deviceId: conn.device.id, send: (type, fields) => sendFrame(conn, type, fields), error: (code, detail) => sendError(conn, code, detail) });
    /** A socket's job frames are handled one at a time in arrival order: second n is queued before n+1, job_exit last. */
    function jobFrame(conn, msg) {
        const run = (conn.jobFrames || Promise.resolve()).then(() => jobs.frames.onFrame(jobLink(conn), msg));
        conn.jobFrames = run.catch(() => {});
        return run;
    }

    // ── Upgrade routing ───────────────────────────────────────────────────────────────────────────
    function handleUpgrade(req, socket, head) {
        if (closed) return socket.destroy();
        let path;
        try { path = new URL(req.url, 'http://localhost').pathname; } catch { return socket.destroy(); }
        if (path === '/device') return deviceWss.handleUpgrade(req, socket, head, (ws) => onDeviceSocket(ws, req));
        // Authorized before the upgrade is accepted: the socket's handlers exist from its first frame on.
        if (path === '/control') {
            return authorizeControl(req).then(
                (principal) => controlWss.handleUpgrade(req, socket, head, (ws) => onControlSocket(ws, req, principal)),
                (e) => { log.warn(`[Bot] control upgrade: ${e.message}`); socket.destroy(); });
        }
        if (path === '/watch') return watchWss.handleUpgrade(req, socket, head, (ws) => onWatchSocket(ws, req));
        socket.destroy();
    }

    /**
     * An in-process device (server/sim): no socket and no credential, so it is attached here and never through
     * /device. `device` is the device as the hub sees it ({ id, robot_ids, kind }); `onFrame(frame)` gets what Bot
     * sends it, on a later tick as a real socket would; its frames come back through `deliver`, the same path a
     * socket's frames take. A real device online for the same robot is preferred over a simulated one.
     */
    function attachSim(device, { onFrame, onClose = () => {} }) {
        if (closed) return null;
        const ws = {
            readyState: OPEN,
            send(data) { setImmediate(() => { if (ws.readyState === OPEN) onFrame(JSON.parse(data)); }); },
            close() { if (ws.readyState !== OPEN) return; ws.readyState = 3; onClose(); },
        };
        const conn = { ws, sim: true, seq: 0, pending: false, device: null, online: false, rttMs: null, telemetry: null, status: null, backlog: null, lastHeartbeat: now(), lastTelemetry: 0, sessionId: prefixedId('sess', now()) };
        attachDevice(conn, device);
        sendHello(conn);
        const ready = sendConfig(conn).then(() => bringOnline(conn)).catch((e) => log.warn(`[Bot] simulator ${device.id}: ${e.message}`));
        return { deliver: (frame) => (ws.readyState === OPEN ? onDeviceFrame(conn, JSON.stringify(frame)) : undefined), ready };
    }
    function detachSim(deviceId) {
        const c = deviceConns.get(deviceId);
        if (!c || !c.sim) return;
        c.ws.close();
        dropDevice(c);
    }

    // ── Device side ───────────────────────────────────────────────────────────────────────────────
    async function onDeviceSocket(ws, req) {
        // backlog: while authentication (credential or pair) is in progress, frames wait here and are handled
        // in order once it resolves, so a device's first status/stop report is never lost or answered not_paired.
        const conn = { ws, seq: 0, pending: true, device: null, online: false, rttMs: null, telemetry: null, status: null, backlog: null, lastHeartbeat: now(), lastTelemetry: 0, sessionId: prefixedId('sess', now()) };
        ws.conn = conn;
        ws.on('message', (raw) => onDeviceFrame(conn, raw));
        ws.on('close', () => { conn.backlog = null; dropDevice(conn); });
        ws.on('error', () => { /* the close event does the work */ });
        const cred = bearer(req) || deviceCredentialFromProtocols(req.headers['sec-websocket-protocol']);   // the query string is never read
        if (cred) {
            conn.backlog = [];
            try {
                if (isLinkToken(cred)) await authenticateNode(conn, cred);
                else await authenticateDevice(conn, cred);
                sendHello(conn);
                await sendConfig(conn);
                await bringOnline(conn);
            } catch (e) { log.warn(`[Bot] device auth: ${e.message}`); conn.backlog = null; ws.close(4002, 'invalid credential'); return; }
            await jobs.frames.onConnect(jobLink(conn)).catch((e) => log.warn(`[Bot] job resend to ${conn.device.id}: ${e.message}`));
            await drainBacklog(conn);
        }
    }

    function deviceFailed(conn, e) {
        log.warn(`[Bot] device ${conn.device ? conn.device.id : '?'}: ${e.message}`);
        sendError(conn, e.code || 'bot.internal', e.detail || e.message);
    }
    function onDeviceFrame(conn, raw) {
        // A machine the heartbeat check marked offline on a still-open socket: its next frame brings it back
        // (comeBack), which waits on its config and online write. The frames after it wait behind it in the same
        // backlog, in arrival order, so a Stop sent while an earlier Resume is still coming back is not overtaken.
        if (!conn.backlog && conn.device && !conn.pending && !conn.online) {
            conn.backlog = [raw];
            return drainBacklog(conn);
        }
        if (!conn.backlog) return handleDeviceMessage(conn, raw).catch((e) => deviceFailed(conn, e));
        if (conn.backlog.length < MAX_BACKLOG) return conn.backlog.push(raw);
        return sendError(conn, 'bot.not_ready', 'too many frames before the connection was ready');
    }
    /** Handles the frames that arrived during authentication or a return, in arrival order (later ones join the queue). */
    async function drainBacklog(conn) {
        while (conn.backlog && conn.backlog.length) {
            const raw = conn.backlog.shift();
            await handleDeviceMessage(conn, raw).catch((e) => deviceFailed(conn, e));
        }
        conn.backlog = null;
    }

    /** What the openvibe-sdk/auth checks in api/auth.js take: Network's keys, issuer and Bot's audience. */
    const tokenOpts = () => ({ keyOptions: keys.verifyOptions, issuer: config.network.issuer, audience: config.audience });

    async function authenticateDevice(conn, credential) {
        const device = await domain.devices.byCredential(credential);
        if (!device) throw new Error('unknown or revoked credential');
        attachDevice(conn, device);
    }

    /** A Link token: verified offline, then bound to its device (created on first use from Network's record). */
    async function authenticateNode(conn, nodeToken) {
        const r = await verifyLink(nodeToken, tokenOpts());
        if (!r.ok) throw new Error(`Link token refused: ${r.code}`);
        const device = await domain.devices.bindNode(r.principal);
        conn.node = { principal: r.principal, reauthBy: now() + config.device.nodeReauthMs };
        attachDevice(conn, device);
    }
    /** `reauth`: a fresh Link token for the same principal moves the deadline; anything else leaves it. */
    async function onReauth(conn, msg) {
        const r = await verifyLink(typeof msg.token === 'string' ? msg.token : '', tokenOpts());
        if (!r.ok) return sendError(conn, 'bot.reauth_refused', r.reason);
        if (r.principal !== conn.node.principal) return sendError(conn, 'bot.reauth_refused', 'the token is for another machine');
        conn.node.reauthBy = now() + config.device.nodeReauthMs;
        return undefined;
    }

    /**
     * `status` of a Network-paired device: device_kind, drivers, capabilities and agent_version are persisted
     * when they differ from the row. Any invalid one → bot.bad_frame and the row unchanged.
     */
    async function persistDeclared(conn, frame) {
        const d = conn.device;
        // OpenVibe Link's status lists its drivers as objects ({ name, driver, state, … }, internal/protocol Status)
        // where its pairing request lists their names: the row keeps the names either way.
        const driverName = (x) => (typeof x === 'string' ? x : (x && typeof x === 'object' && typeof (x.driver || x.name) === 'string' ? x.driver || x.name : null));
        const msg = Array.isArray(frame.drivers) ? { ...frame, drivers: frame.drivers.map(driverName) } : frame;
        const has = (k) => msg[k] !== undefined;
        if ((has('device_kind') && !DEVICE_KINDS.has(msg.device_kind))
            || (has('drivers') && !(Array.isArray(msg.drivers) && msg.drivers.every((x) => typeof x === 'string')))
            || (has('capabilities') && !(msg.capabilities && typeof msg.capabilities === 'object' && !Array.isArray(msg.capabilities)))
            || (has('agent_version') && !(typeof msg.agent_version === 'string' && msg.agent_version.length <= MAX_AGENT_VERSION))) {
            return sendError(conn, 'bot.bad_frame', `device_kind must be one of ${[...DEVICE_KINDS].join('|')}, drivers an array of names or { name } objects, capabilities an object, agent_version a string of at most ${MAX_AGENT_VERSION}`);
        }
        // jsonb reorders an object's keys: compare with sorted keys, or every status rewrote the row (and republished
        // the offers) though nothing changed.
        const same = require('./machine-specs').same;
        const change = {};
        if (has('device_kind') && msg.device_kind !== d.kind) change.kind = msg.device_kind;
        if (has('drivers') && !same(msg.drivers, json(d.drivers, []))) change.drivers = msg.drivers;
        if (has('capabilities') && !same(msg.capabilities, json(d.capabilities, {}))) change.capabilities = msg.capabilities;
        if (has('agent_version') && msg.agent_version !== (d.agent_version ?? null)) change.agent_version = msg.agent_version;
        // What the machine is (Link v0.66, server/machine-specs.js): kept bounded, written only when it changed.
        if (has('machine')) {
            const ms = require('./machine-specs');
            const specs = ms.clean(msg.machine);
            if (specs && !ms.same(specs, json(d.specs, null))) {
                const saved = await domain.devices.setSpecs(d.id, specs);
                if (saved) conn.device = saved;
            }
        }
        if (!Object.keys(change).length) return undefined;
        const updated = await domain.devices.updateDeclared(d.id, change);
        if (updated) conn.device = updated;
        return undefined;
    }

    function attachDevice(conn, device) {
        const existing = deviceConns.get(device.id);
        if (existing && existing.ws !== conn.ws) { try { existing.ws.close(4000, 'replaced by a newer connection'); } catch { /* gone */ } dropDevice(existing, { silent: true }); }
        conn.pending = false; conn.device = device; conn.online = true; conn.lastHeartbeat = now(); conn.attachedAt = now();
        deviceConns.set(device.id, conn);
        for (const robotId of deviceRobotIds(device)) setCrowdGuests(robotId, false);
        noteReadyAll(conn, true);   // back online: an offline hold lifts until the robot's report says otherwise
    }

    function sendHello(conn) {
        sendFrame(conn, 'hello', {
            session_id: conn.sessionId, device_id: conn.device.id, robot_ids: deviceRobotIds(conn.device),
            server_time: iso(now()),
        });
    }
    /** `config`: the effective limits (the owner's clamped by the profile's) and the kinds the profile takes. */
    async function sendConfig(conn) {
        const robotId = deviceRobotIds(conn.device)[0];
        const robot = robotId ? await domain.robots.get(robotId) : null;
        const profileRow = robot ? await getProfile(domain.db, robot.profile_id, robot.profile_version) : null;
        const profile = profileRow ? profileRow.profile : null;
        const limits = robot ? domain.control.deviceLimits(robot, profile) : { max_command_ms: config.control.maxCommandMs, heartbeat_ms: config.device.heartbeatMs };
        // The computer kinds, for a machine that serves no robot or a device whose computer plugin is on: they reach it
        // only through POST /machines/:id/commands (its owner, or their agent where they allowed it), never a robot's
        // operators, and the machine's computer plugin applies its owner's level.
        const declared = (conn.status && conn.status.capabilities) || json(conn.device.capabilities, {}) || {};
        conn.computerAllowed = !robot || !!declared.computer;
        const base = robot ? domain.control.allowedFor(robot, 'owner', profile) : ['halt'];
        // A robot whose device declares a speaker takes `say` for its channel's speech (speak() below) even when its
        // profile has no Say button; Bot's gate still refuses an operator's say there.
        conn.speechAllowed = !!(robot && speechOf(declared));
        const spoken = conn.speechAllowed && !base.includes('say') ? [...base, 'say'] : base;
        const allowed = conn.computerAllowed ? [...new Set([...spoken, ...COMPUTER_KINDS, SCREEN_KIND])] : spoken;
        const caps = robot ? domain.control.roleCaps(robot, profile) : null;
        conn.roleCaps = caps;   // what the robot was last told, beside what it says it holds (robot_state.ready.caps)
        sendFrame(conn, 'config', {
            heartbeat_ms: config.device.heartbeatMs, limits, allowed_commands: allowed,
            // The owner's caps for turns and guests (contracts 0.454.0; Maticus: "the turn-taker stage cap can wait for
            // role_caps"): the phone clamps a turn's (and a guest's) speed stage to it.
            ...(caps ? { role_caps: caps } : {}),
            estop_latched: false,   // the field stays for older devices; Bot has no remote stop latch
            // Vibe by voice: the machine listens for its call word only while its owner has voice on.
            ...(conn.device.voice_on ? { voice: true, call_word: voice.callWordOf(conn.device) } : {}),
            // What the machine does for the network (plan L34): the roles the owner gave it on the hub. The Link
            // turns them on at its next check-in (and at once when they change while it is connected).
            roles: json(conn.device.roles, []),
        });
    }
    /** Re-send `config` to the robot's connected devices (the owner changed its limits or allowlist). */
    async function refreshConfig(robotId) {
        for (const conn of [...deviceConns.values()]) {
            if (conn.online && deviceRobotIds(conn.device).includes(robotId)) await sendConfig(conn);
        }
    }
    /** The online/offline event and last_seen are a real machine's: a simulator (no devices row) reports neither. */
    function reportOnline(conn, online) {
        if (conn.sim) return Promise.resolve();
        return domain.devices.setOnline(conn.device, online)
            .then(() => domain.machines.reportStatus(conn.device, online))
            .catch((e) => log.warn(`[Bot] ${online ? 'online' : 'offline'} event: ${e.message}`));
    }
    async function bringOnline(conn) {
        await reportOnline(conn, true);
        for (const robotId of deviceRobotIds(conn.device)) broadcast(robotId);
    }

    // Profiles by robot, a minute at a time (a broadcast reads the robot's at most twice a second).
    const profiles = new Map();
    const profileReadSeq = new Map();   // key → token of the newest profile read; an older read never writes the cache
    let profileSeq = 0;
    async function profileFor(robot) {
        const key = `${robot.profile_id}@${robot.profile_version}`;
        const hit = profiles.get(key);
        if (hit && now() - hit.at < 60000) return hit.profile;
        const token = ++profileSeq;
        profileReadSeq.delete(key);
        profileReadSeq.set(key, token);
        if (profileReadSeq.size > 512) profileReadSeq.delete(profileReadSeq.keys().next().value);
        const row = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const profile = row ? row.profile : null;
        if (profileReadSeq.get(key) === token) {
            profiles.delete(key);
            profiles.set(key, { at: now(), profile });
            if (profiles.size > 512) profiles.delete(profiles.keys().next().value);
        }
        return profile;
    }
    // A queue robot that cannot move holds its line (domain.queue.hold): the turn in progress keeps its time and no new
    // one starts until the robot says it is ready (armed, no STOP, remote driving on, its link up) or comes back online.
    const readyNotedAt = new Map();
    async function noteReady(robotId, { force = false } = {}) {
        if (!force && now() - (readyNotedAt.get(robotId) || 0) < 1000) return;
        readyNotedAt.set(robotId, now());
        if (readyNotedAt.size > 10000) readyNotedAt.delete(readyNotedAt.keys().next().value);
        const robot = await domain.robots.get(robotId);
        if (!robot || robot.access_policy !== 'queue') return;
        const report = robotReport(deviceForRobot(robotId), await profileFor(robot));
        if (!report) return;
        if (await domain.queue.hold(robotId, report.why)) broadcast(robotId);
    }
    const noteReadyAll = (conn, force) => { for (const r of deviceRobotIds(conn.device)) noteReady(r, { force }).catch((e) => log.warn(`[Bot] queue hold: ${e.message}`)); };

    function dropDevice(conn, { silent = false } = {}) {
        if (!conn || !conn.device) return;
        const current = deviceConns.get(conn.device.id);
        if (current === conn) deviceConns.delete(conn.device.id);
        // A relay has two live sockets; when either goes, both ends hear it is closed instead of writing into a gap.
        for (const session of [...relays.values()]) if (session.from === conn || session.to === conn) closeRelay(session, 'offline');
        if (!conn.online) return;
        conn.online = false;
        if (silent) return;
        reportOnline(conn, false);
        for (const robotId of deviceRobotIds(conn.device)) broadcast(robotId);
        noteReadyAll(conn, true);
    }

    // ── Machine-to-machine relay (stage 1: Network's grant, Bot's pipe) ───────────────────────────────
    /**
     * The one open socket of a machine principal (`lnk_…`), online. A relay names both machines by Network's id, not
     * Bot's device id, because the grant token does.
     */
    function linkConn(principal) {
        for (const c of deviceConns.values()) if (c.online && c.node && c.node.principal === principal) return c;
        return null;
    }
    /** The level a machine's own computer plugin runs at (its owner's setting), or null when it has not said. */
    function linkComputerLevel(conn) {
        const status = conn && conn.status;
        const sensors = status && status.telemetry && status.telemetry.sensors;
        const offered = status && status.capabilities && status.capabilities.computer;
        if (!offered && !(sensors && typeof sensors.computer_level === 'string')) return null;
        if (sensors && typeof sensors.computer_level === 'string') return sensors.computer_level;
        const pick = offered && typeof offered === 'object' ? (offered.files || offered.terminal || offered.screen || {}) : {};
        return typeof pick.level === 'string' ? pick.level : null;
    }
    /**
     * Verify a grant token minted by Network (`link.access-grant-token@1`): RS256 with Network's published key,
     * issuer Network, audience the target machine. Returns the claims or null. The target's Link checks the same token
     * again with the same public key: Bot is a relay, never the authority.
     */
    async function verifyGrantToken(token, audience) {
        if (typeof token !== 'string' || token.length < 32 || token.length > 4096) return null;
        let kid = null;
        try { kid = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')).kid || null; } catch { return null; }
        const candidates = await keys.keysFor(kid);
        for (const k of candidates) {
            let claims;
            try { claims = jwt.verify(token, k.key, { algorithms: ['RS256'], issuer: config.network.issuer, audience }); } catch { continue; }
            const v = validate('link.access-grant-token@1', claims);
            if (!v.valid) return null;
            return claims;
        }
        return null;
    }
    function closeRelay(session, reason) {
        if (!session || !relays.has(session.id)) return false;
        relays.delete(session.id);
        for (const conn of [session.from, session.to]) sendFrame(conn, 'relay.closed', { relay: session.id, reason });
        return true;
    }
    /**
     * Tell Network one scope was used under a grant, for the audit line both owners read
     * (`GET /api/v1/me/nodes/access-audit`). Never awaited and never fatal: a relay must not stop because the
     * ledger is briefly down, and the token's short expiry still bounds it.
     */
    function auditRelayUse(session, scope) {
        if (!networkSend) return;
        const body = { from_principal: session.fromPrincipal, to_principal: session.toPrincipal,
            scope, action: RELAY_SCOPE_ACTION[scope] || scope };
        Promise.resolve().then(() => networkSend(`/internal/link-access/grants/${encodeURIComponent(session.grantId)}/use`, body))
            .then((res) => { if (res && !res.ok) log.warn(`[Bot] relay audit ${session.grantId} ${scope}: ${res.status}`); })
            .catch((e) => log.warn(`[Bot] relay audit ${session.grantId} ${scope}: ${e.message}`));
    }
    /**
     * relay.open: { to: 'lnk_B', grant_token }. The asking machine is the socket's own Link principal; the token must
     * name it as `sub` and the target as `aud`, in date. The target is told the relay id and the same token so its
     * own Link verifies it too.
     */
    async function onRelayOpen(conn, msg) {
        if (!conn.node) return sendError(conn, 'bot.relay_link_only', 'only a paired machine may open a relay');
        const to = String(msg.to || '');
        if (!/^lnk_[0-9A-HJKMNP-TV-Z]{26}$/.test(to)) return sendError(conn, 'bot.relay_target', 'to must be a machine principal (lnk_…)');
        if (to === conn.node.principal) return sendError(conn, 'bot.relay_self', 'a machine cannot relay to itself');
        const target = linkConn(to);
        if (!target) return sendError(conn, 'bot.relay_target_offline', 'the receiving machine is not connected');
        const claims = await verifyGrantToken(msg.grant_token, to);
        if (!claims || claims.sub !== conn.node.principal) {
            return sendError(conn, 'bot.relay_grant_denied', 'no live Network grant lets this machine relay to that one');
        }
        const relayId = prefixedId('rly', now());
        const session = { id: relayId, grantId: claims.grant_id, scopes: new Set(claims.scopes), usedScopes: new Set(),
            from: conn, fromPrincipal: conn.node.principal, to: target, toPrincipal: to, expiresAt: claims.exp * 1000, openedAt: now() };
        relays.set(relayId, session);
        const opened = { relay: relayId, to, grant_token: msg.grant_token, scopes: claims.scopes,
            expires_at: iso(session.expiresAt), from: session.fromPrincipal };
        sendFrame(conn, 'relay.opened', opened);
        sendFrame(target, 'relay.opened', opened);
        return undefined;
    }
    /**
     * relay.frame: { relay, scope, body }. Checked on every frame in both directions: the relay is open, the sender is
     * one of its two machines, the scope is in the grant and the grant is still in date. For `computer` the asking
     * frame names the level it wants and Bot refuses one above the target's own; the target's Link caps it again.
     */
    function onRelayFrame(conn, msg) {
        const session = relays.get(String(msg.relay || ''));
        if (!session) return sendError(conn, 'bot.relay_unknown', 'the relay is closed');
        const outbound = conn === session.from;
        if (!outbound && conn !== session.to) return sendError(conn, 'bot.relay_forbidden', 'this machine is not part of the relay');
        if (now() >= session.expiresAt) { closeRelay(session, 'expired'); return sendError(conn, 'bot.relay_expired', 'the grant token expired'); }
        const scope = String(msg.scope || '');
        if (!RELAY_SCOPES.has(scope) || !session.scopes.has(scope)) {
            return sendError(conn, 'bot.relay_scope_denied', `the grant does not include ${scope || 'that scope'}`);
        }
        let body;
        try { body = msg.body; } catch { body = undefined; }
        let size = 0;
        try { size = Buffer.byteLength(JSON.stringify(body === undefined ? null : body), 'utf8'); } catch { size = RELAY_MAX_BODY + 1; }
        if (body === undefined || size > RELAY_MAX_BODY) {
            return sendError(conn, 'bot.relay_body', `a relayed body is required and at most ${RELAY_MAX_BODY} bytes`);
        }
        if (outbound && scope === 'computer') {
            const offered = session.to.status && session.to.status.capabilities && session.to.status.capabilities.computer;
            if (session.to.computerAllowed === false || !offered) {
                return sendError(conn, 'bot.relay_computer_off', 'the receiving machine does not offer its computer');
            }
            const have = linkComputerLevel(session.to);
            const asked = body && typeof body.level === 'string' ? body.level : 'ask';
            if (!(asked in COMPUTER_LEVELS)) return sendError(conn, 'bot.relay_computer_level', 'level must be observe, ask, trusted or full');
            const own = COMPUTER_LEVELS[have] === undefined ? COMPUTER_LEVELS.ask : COMPUTER_LEVELS[have];
            if (COMPUTER_LEVELS[asked] > own) {
                return sendError(conn, 'bot.relay_computer_level', `the receiving machine allows up to ${have || 'ask'}; ${asked} is above it`);
            }
        }
        sendFrame(outbound ? session.to : session.from, 'relay.frame', {
            relay: session.id, from: outbound ? session.fromPrincipal : session.toPrincipal, scope, body,
        });
        if (outbound || !session.usedScopes.has(scope)) {
            // One audit line per scope per relay, however many frames cross it; both directions use the same grant.
            if (!session.usedScopes.has(scope)) { session.usedScopes.add(scope); auditRelayUse(session, scope); }
        }
        return undefined;
    }
    function onRelayClose(conn, msg) {
        const session = relays.get(String(msg.relay || ''));
        if (!session) return sendError(conn, 'bot.relay_unknown', 'the relay is already closed');
        if (conn !== session.from && conn !== session.to) return sendError(conn, 'bot.relay_forbidden', 'this machine is not part of the relay');
        closeRelay(session, 'closed');
        return undefined;
    }
    /** Network's network.link.access.revoked@1: every relay under that grant closes now, both ends told why. */
    function revokeGrant(grantId) {
        const key = String(grantId || '');
        let closed = 0;
        for (const session of [...relays.values()]) if (session.grantId === key) { closeRelay(session, 'revoked'); closed++; }
        return closed;
    }
    /** Network's POST /api/v1/machines/:id/relay → an `agent.task` frame on the machine. Never queued for an offline one. */
    function deliverAgentTask(deviceId, task) {
        const conn = deviceConns.get(String(deviceId || ''));
        if (!conn || !conn.online || !conn.node) return false;
        if (!task || typeof task !== 'object' || !AGENT_TASK_RE.test(String(task.id || ''))) return false;
        agentTasks.set(task.id, { deviceId: conn.device.id, at: now() });
        return sendFrame(conn, 'agent.task', { task });
    }
    /**
     * agent.task_result: { task_id, status, result }. Only the machine the task was delivered to may answer, and only
     * Network records the answer (the task's row and its event); Bot holds no task state of its own.
     */
    async function onAgentTaskResult(conn, msg) {
        const taskId = String(msg.task_id || '');
        const delivered = agentTasks.get(taskId);
        if (!AGENT_TASK_RE.test(taskId) || !delivered || delivered.deviceId !== conn.device.id) {
            return sendError(conn, 'bot.agent_task_unknown', 'no agent task was delivered to this machine under that id');
        }
        const status = String(msg.status || '');
        if (!AGENT_STATUSES.has(status)) return sendError(conn, 'bot.bad_frame', 'status must be running, completed, failed or cancelled');
        let result = msg.result;
        if (result != null) {
            const parts = result && result.parts;
            if (!Array.isArray(parts) || parts.length < 1 || parts.length > MAX_AGENT_PARTS
                || parts.some((p) => !p || p.type !== 'text' || typeof p.text !== 'string' || p.text.length > MAX_AGENT_TEXT)) {
                return sendError(conn, 'bot.bad_frame', 'result must be text parts of at most 8000 characters');
            }
            result = { parts: parts.map((p) => ({ type: 'text', text: p.text })) };
        }
        if (!networkSend) return sendError(conn, 'bot.network_unavailable', 'the network cannot record the answer now');
        let res;
        try { res = await networkSend(`/api/v1/agents/tasks/${encodeURIComponent(taskId)}/result`, { status, ...(result ? { result } : {}) }); }
        catch (e) { return sendError(conn, 'bot.network_unavailable', `the answer was not recorded: ${e.message}`); }
        if (!res || !res.ok) return sendError(conn, 'bot.agent_result_refused', 'the network did not accept the answer');
        if (status !== 'running') agentTasks.delete(taskId);
        return sendFrame(conn, 'agent.task_result_ack', { task_id: taskId, status });
    }

    /**
     * Keep what the machine's coding agents have left (Codes C9c), from the heartbeat's `fleet`. The reading is
     * stored when it changed or is a minute old, so a machine that keeps beating keeps `fleet_at` current without a
     * write per heartbeat, and one that stops beating keeps its last reading with an age that says so. Never awaited:
     * the ack is the heartbeat's answer, and a machine neither waits on nor hears about a store that failed.
     */
    function noteFleet(conn, raw) {
        if (conn.sim || !conn.device) return;
        const fleet = sanitizeFleet(raw);
        if (fleet === null) return;
        const key = JSON.stringify(fleet);
        if (conn.fleetKey === key && now() - conn.fleetAt < FLEET_REFRESH_MS) return;
        conn.fleetKey = key;
        conn.fleetAt = now();
        domain.devices.setFleet(conn.device.id, fleet).catch((e) => log.warn(`[Bot] machine ${conn.device.id} fleet: ${e.message}`));
    }

    /**
     * A machine the heartbeat check marked offline whose socket stayed open is back on its next frame (docs/protocol.md
     * "Liveness"), before that frame is handled, so the frame's answer (a heartbeat's ack) comes after it is online.
     * Only the current connection, and never one whose node token lapsed: that one is closed at the next check.
     * It is told its config again, since a change while it was offline (voice, limits) was not sent to it.
     */
    async function comeBack(conn) {
        if (conn.online || !conn.device || deviceConns.get(conn.device.id) !== conn) return;
        if (conn.node && now() > conn.node.reauthBy) return;
        conn.online = true;
        noteReadyAll(conn, true);
        await sendConfig(conn).catch((e) => log.warn(`[Bot] device ${conn.device.id} config on return: ${e.message}`));
        // Dropped or replaced while its config was read: that drop already wrote it offline; never write it back.
        if (!conn.online || deviceConns.get(conn.device.id) !== conn) return;
        await bringOnline(conn);
    }

    async function handleDeviceMessage(conn, raw) {
        let msg; try { msg = JSON.parse(String(raw)); } catch { return sendError(conn, 'bot.bad_json', 'frames must be JSON'); }
        if (!msg || typeof msg !== 'object') return sendError(conn, 'bot.bad_frame', 'a frame must be an object');
        if (conn.pending) {
            if (msg.type === 'pair') return handlePair(conn, msg);
            return sendError(conn, 'bot.not_paired', 'send pair first');
        }
        conn.lastHeartbeat = now();
        if (!conn.online) await comeBack(conn);
        switch (msg.type) {
            case 'heartbeat': {
                if (Number.isFinite(msg.rtt_ms)) {
                    // The rolling median, not the last sample (12-05): one slow packet is not "the latency".
                    if (!conn.rttFilter) conn.rttFilter = smooth.createLatency({ window: 15 });
                    const rtt = conn.rttFilter.push(msg.rtt_ms);
                    conn.rttMs = rtt.median;
                    conn.rttP95 = rtt.p95;
                }
                // What the machine's coding agents have left (Codes C9c), stored for Codes' Agents page and router.
                if (msg.fleet !== undefined) noteFleet(conn, msg.fleet);
                // `echo` carries the device's `t` back for its RTT; the envelope `seq` stays Bot's own counter.
                const ack = { echo: msg.t !== undefined ? msg.t : null, server_time: iso(now()) };
                // OpenVibe Link reads `heartbeat_ack.t` (its RTT is now - t), so echo it as `t` as well.
                if (Number.isFinite(msg.t)) ack.t = msg.t;
                return sendFrame(conn, 'heartbeat_ack', ack);
            }
            case 'telemetry': return onTelemetry(conn, msg);
            case 'status':
                conn.status = msg;
                // The Link's status carries its latch too (`estop_latched`), beside the estop_state report.
                if (typeof msg.estop_latched === 'boolean') conn.stopped = msg.estop_latched;
                noteReadyAll(conn, true);
                // A robot's machine that turns its computer plugin on is told it takes the computer kinds, and one
                // that reports a speaker is told it takes speech.
                if ((!conn.computerAllowed && msg.capabilities && msg.capabilities.computer) || (!conn.speechAllowed && speechOf(msg.capabilities))) await sendConfig(conn);
                for (const r of deviceRobotIds(conn.device)) broadcast(r);
                return conn.device.node_principal ? persistDeclared(conn, msg) : undefined;
            case 'reauth': if (conn.node) return onReauth(conn, msg); return sendError(conn, 'bot.unknown_message', `unknown type ${msg.type}`);
            case 'ack': case 'nack': return onAck(conn, msg);
            case 'estop_state': return onStopReport(conn, msg);
            case 'voice_ask': return onVoiceAsk(conn, msg);
            // Machine-to-machine relay (Contracts 0.409.0) and Network's agent tasks to a machine.
            case 'relay.open': return onRelayOpen(conn, msg);
            case 'relay.frame': return onRelayFrame(conn, msg);
            case 'relay.close': return onRelayClose(conn, msg);
            case 'agent.task_result': return onAgentTaskResult(conn, msg);
            // Jobs (platform.job-frame@1). Out: job, job_cancel, job_exit_ack (server/jobs/dispatch.js); in:
            case 'job_started': case 'job_stdout': case 'job_usage': case 'job_exit': return jobFrame(conn, msg);
            default: return sendError(conn, 'bot.unknown_message', `unknown type ${msg.type}`);
        }
    }

    /**
     * voice_ask (contracts 0.214.0): what the machine's owner said after its call word, transcribed on the machine. Only
     * with voice on for the machine (read fresh, not from the socket's start); `working` at once, then Vibe's answer as
     * the owner (server/voice.js), both voice_answer frames with the device's id. The text is never stored here.
     */
    async function onVoiceAsk(conn, msg) {
        const id = typeof msg.id === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(msg.id) ? msg.id : null;
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!id || !text || text.length > 2000) return sendError(conn, 'bot.bad_frame', 'voice_ask needs id and text (1 to 2000 characters)');
        const lang = typeof msg.lang === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(msg.lang) ? msg.lang : null;
        const answer = (state, fields = {}) => sendFrame(conn, 'voice_answer', { id, state, ...fields });
        const device = conn.sim ? null : await domain.devices.get(conn.device.id);
        const owner = device && !device.revoked_at ? await domain.devices.ownerOf(device) : null;
        if (!device || !owner || !device.voice_on) return answer('refused', { text: `Voice is off for this machine. Its owner turns it on at ${config.baseUrl}/machines.` });
        if (!voice.allow(device.id)) return answer('refused', { text: 'That is a lot of questions this hour. Ask again in a few minutes.' });
        answer('working', { text: 'On it.' });
        const r = await voice.ask({ device, owner, id, text, lang });
        return answer(r.state, { ...(r.text ? { text: r.text } : {}), ...(r.url ? { url: r.url } : {}) });
    }

    /** The owner changed a machine's settings (voice): its socket gets the fresh row and a new config. */
    async function machineChanged(row) {
        const conn = row && deviceConns.get(row.id);
        if (!conn || conn.sim) return;
        conn.device = { ...conn.device, ...row };
        if (conn.online) await sendConfig(conn);
    }

    async function handlePair(conn, msg) {
        conn.backlog = [];
        try {
            const r = await domain.pairing.redeem({
                robot: msg.robot || null, code: msg.code, agent_version: msg.agent_version || null,
                device_kind: msg.device_kind || 'onboard', drivers: Array.isArray(msg.drivers) ? msg.drivers : [],
                capabilities: msg.capabilities && typeof msg.capabilities === 'object' ? msg.capabilities : {}, name: msg.name || null,
            });
            attachDevice(conn, r.device);
            sendFrame(conn, 'paired', {
                device_id: r.device.id, credential: r.credential, ...domain.present.video(r),
                robot_ids: deviceRobotIds(r.device), profile_id: r.profile ? r.profile.id : null, profile: r.profile,
            });
            sendHello(conn);
            await sendConfig(conn);
            await bringOnline(conn);
        } catch (e) { deviceFailed(conn, e); }
        await drainBacklog(conn);   // after a failed pair the socket is still unpaired and the queue is answered as such
    }

    async function onTelemetry(conn, msg) {
        // Sensor samples ≤ 2 Hz. A frame carrying events (a fault, a bump, a low battery) is never dropped and
        // does not use up the samples' window, so the next sample is judged against the last sample only.
        const urgent = Array.isArray(msg.events) && msg.events.length > 0;
        if (!urgent) {
            if (now() - conn.lastTelemetry < Math.floor(1000 / config.control.telemetryHz)) return;
            conn.lastTelemetry = now();
        }
        // The battery through a spike filter and a glide (12-05, the owner: a motor's voltage sag showed as "20%"):
        // the frame keeps the device's raw reading as battery_raw, and battery is the smoothed fraction.
        // The frame stays as the device sent it; the state's battery is the smoothed one. A frame that says what the
        // battery did (battery_full, battery_poll, battery_low …) is believed at once: the filter starts again from it.
        const rawBattery = batteryFraction(msg);
        if (rawBattery != null) {
            if (!conn.batteryFilter) conn.batteryFilter = smooth.batterySmoother();
            if (urgent && msg.events.some((e) => e && /^battery/.test(String(e.kind || '')))) conn.batteryFilter.reset();
            conn.batterySmoothed = Math.round(conn.batteryFilter.push(rawBattery, now()) * 1000) / 1000;
        } else {
            // No battery in this frame: unknown again (a dash), never the last smoothed number.
            conn.batterySmoothed = null;
            if (conn.batteryFilter) conn.batteryFilter.reset();
        }
        conn.telemetry = msg;
        conn.telemetryAt = now();   // when it was stored: an old reading never shows as what the machine does now
        if (msg.sensors && typeof msg.sensors === 'object') lookFromTelemetry(conn, msg.sensors.look);
        if (urgent && !conn.sim) {
            // The guided first run's steps ride these events (OpenVibe Link's docs/install.md#first-run): store the
            // step times for the machines page and the admin funnel. Not awaited: the sensor broadcast below must
            // keep its frame order (two telemetry frames are handled concurrently), and a storage failure must never
            // break a robot's telemetry. The domain ignores an event that is not a known step.
            domain.devices.recordFirstRun(conn.device.id, msg.events).catch((e) => log.warn(`[Bot] first-run steps: ${e.message}`));
        }
        // The robot's own commander view: only a roster member the card knows, and only a strictly valid frame.
        const commander = robotCommander(msg.sensors);
        if (commander) {
            for (const robotId of deviceRobotIds(conn.device)) {
                const members = operatorMembers.get(robotId);
                if (!members || !members.has(commander.subject)) continue;
                stampOperatorActivity(robotId, commander.subject, commander.channel, commander.atMs, 'robot', commander.kind);
                queueOperatorsState(robotId);
            }
        }
        for (const robotId of deviceRobotIds(conn.device)) broadcast(robotId);
        noteReadyAll(conn, false);
    }

    /**
     * One ai command's answer is one call that did not go through OpenVibe.AI: a local model on the person's machine.
     * It goes to AI's meter after the answer is in hand (never awaited, never fatal), with the plugin's usage, model
     * and server. A nack is the call failing with its fault as the error class.
     */
    function meterAiCommand(p, result, msg) {
        if (!meter || !meter.enabled || !p.ai) return;
        // OpenVibe.AI sends most ai commands (a person's own machine as their model, the community offers): those are
        // AI's runs, and AI records each one itself. Only a call nobody else records (a person's own, an agent's) is Bot's.
        const caller = p.conn && p.conn.principal;
        if (caller && caller.kind === 'service' && caller.sub === 'svc:ai') return;
        try {
            const data = result === 'ack' && msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? msg.data : {};
            const usage = data.usage && typeof data.usage === 'object' ? data.usage : null;
            const server = typeof data.server === 'string' && data.server.trim() ? data.server.trim().slice(0, 120) : null;
            // Ollama's native usage already names its server; an ack that carries neither is a local model with none.
            const provider = server || (usage && usage.eval_count != null ? 'ollama' : 'local');
            const started = p.at;
            let first = true;
            const call = meter.startCall({
                system: 'node', run_id: p.opId, provider, model: String(data.model || p.ai.model || 'unknown').slice(0, 200),
                operation: p.ai.operation || 'chat', place: p.ai.community ? 'community' : 'machine',
                ...(p.ai.task ? { task: p.ai.task } : {}),
                // startCall's clock begins when the command left Bot, so latency is the machine's whole answer.
                now: () => { if (first) { first = false; return started; } return now(); },
            });
            meter.record(call.end({
                usage,
                outcome: result === 'ack' ? 'succeeded' : 'failed',
                ...(result === 'nack' && msg.fault_code ? { error_class: String(msg.fault_code) } : {}),
            }));
        } catch (e) {
            log.warn(`[Bot] ai meter: ${e.message}`);
        }
    }

    async function onAck(conn, msg) {
        const id = String(msg.id || '');
        if (id.startsWith('job_')) return jobs.frames.onAck(jobLink(conn), msg);   // a job's ack/nack, never a command's
        const p = pendingCmds.get(id);
        if (!p || p.deviceId !== conn.device.id) return; // unknown, already answered, or another device's command
        pendingCmds.delete(id);
        inflight.delete(p.key);
        if (p.timer) clearTimeout(p.timer);
        const result = msg.type === 'ack' ? 'ack' : 'nack';
        const latency = now() - p.at;
        // A headlight's ack data is the driver's stage/admitted answer (accepted is not confirmed); only those two
        // fields are passed on, so a driver can never put arbitrary data on a panel.
        const rawData = result === 'ack' && msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) && (p.computer || p.kind === 'headlight') ? msg.data : null;
        const data = p.kind === 'headlight' ? headlightData(rawData) : rawData && p.kind === 'browser' ? boundPage(rawData) : rawData;
        // A computer command's answer goes to its caller once; the cache keeps the result only (a repeated id gets
        // no data back), so 4096 cached results never hold 4096 screens. A headlight's tiny answer is kept so a
        // repeated id still says accepted/refused.
        // Keep the typed computer refusal separate from the caller-facing reason. The cache retains only
        // the status/code, never the message or a computer answer's data.
        const fault = p.computer && result === 'nack' && typeof msg.fault_code === 'string' && msg.fault_code
            ? { fault_code: msg.fault_code } : {};
        cacheResult(p.key, { result, reason: msg.fault_code || null, ...fault, ...(p.kind === 'headlight' && data ? { data } : {}) });
        if (result === 'ack' && (p.kind === 'actuator' || p.kind === 'ptz')) { lookAckAt.set(p.robotId, now()); noteLook(p.robotId, p.kind, p.value); }
        await recordAudit({ robotId: p.robotId, deviceId: p.deviceId, subject: p.subject, operatorKind: p.operatorKind, role: p.role, kind: p.kind, value: p.value, result, reason: msg.fault_code || null, latencyMs: latency });
        const message = (p.computer || p.kind === 'headlight' || p.kind === 'setting') && result === 'nack' && typeof msg.message === 'string' ? msg.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300) : null;
        meterAiCommand(p, result, msg);
        sendFrame(p.conn, 'command_result', { id: p.opId, result, reason: message || msg.fault_code || null, ...fault, latency_ms: latency, ...(data ? { data } : {}) });
    }

    // A device may report a Stop held on the machine itself (the tray's own button or a driver's local stop).
    // That stays local: Bot does not latch it, gate on it, clear it or audit it. The field keeps its old name
    // because devices already send it; the tray itself decides when the robot moves again.
    // Bot only remembers the last report on this connection (`conn.stopped`, display only, gone with the socket):
    // `openvibe-link stop` keeps the Link connected with its mic closed, so the machines view must not say it listens.
    async function onStopReport(conn, msg) {
        const attached = deviceRobotIds(conn.device);
        if (msg.robot_id != null && !attached.includes(msg.robot_id)) {
            return sendError(conn, 'bot.forbidden', 'this device is not attached to that robot');
        }
        if (typeof msg.latched === 'boolean') conn.stopped = msg.latched;
        return undefined;
    }

    // ── Operator side ─────────────────────────────────────────────────────────────────────────────
    async function authorizeControl(req) {
        const cookie = parseCookies(req.headers.cookie)[ACCESS_COOKIE];
        if (cookie) { const claims = await userAuth.verify(cookie); const p = userPrincipal(claims); if (p) return p; }
        const token = bearer(req);
        if (!token) {
            // The embedded panel's Drive: a one-time ticket, redeemed here and bound to one robot (checked at the join).
            const offered = ticketFromProtocols(req.headers['sec-websocket-protocol']);
            const redeemed = offered ? tickets.redeem(offered) : null;
            return redeemed ? { ...redeemed.principal, ticketRobot: redeemed.robotId } : null;
        }
        const payload = decodePayload(token);
        if (payload && typeof payload.sub === 'string' && PRINCIPAL_SUB.test(payload.sub)) {
            const r = await verifyService(token, tokenOpts());
            if (!r.ok || !capabilities.grants(r.claims.cap || [], 'bot.robot.control')) return null;
            const subject = String(req.headers['x-ov-subject'] || '');
            if (!isSubject(subject)) return null;
            return { kind: 'service', sub: r.claims.sub, cap: r.claims.cap || [], subject };
        }
        const claims = await userAuth.verify(token);
        return userPrincipal(claims);
    }

    function onControlSocket(ws, req, principal) {
        if (!principal) return ws.close(4002, 'sign in required');
        const conn = { ws, seq: 0, principal, subject: principal.subject, robotId: null, role: null, ticketRobot: principal.ticketRobot || null };
        ws.conn = conn;
        ws.on('message', (raw) => handleControlMessage(conn, raw).catch((e) => { log.warn(`[Bot] control: ${e.message}`); sendError(conn, e.code || 'bot.internal', e.detail || e.message); }));
        ws.on('close', () => unsubscribe(conn));
        ws.on('error', () => { /* the close event does the work */ });
    }

    async function handleControlMessage(conn, raw) {
        let msg; try { msg = JSON.parse(String(raw)); } catch { return sendError(conn, 'bot.bad_json', 'frames must be JSON'); }
        if (!msg || typeof msg !== 'object') return sendError(conn, 'bot.bad_frame', 'a frame must be an object');
        switch (msg.type) {
            case 'join': return onJoin(conn, msg);
            case 'leave': unsubscribe(conn); conn.robotId = null; return undefined;
            case 'command': return onOperatorCommand(conn, msg);
            case 'operators': return onOperatorsAction(conn, msg);
            case 'give_back': return onGiveBack(conn);
            case 'moderate': return onModerate(conn, msg);
            case 'stage_input': case 'stage_owner': case 'stage_vote': case 'stage_poll': return onStageMessage(conn, msg);
            default: return sendError(conn, 'bot.unknown_message', `unknown type ${msg.type}`);
        }
    }

    function subscribe(conn) { let set = subsByRobot.get(conn.robotId); if (!set) { set = new Set(); subsByRobot.set(conn.robotId, set); } set.add(conn); }
    function unsubscribe(conn) {
        const set = subsByRobot.get(conn.robotId);
        if (set) { set.delete(conn); if (!set.size) subsByRobot.delete(conn.robotId); }
        if (stage && conn.robotId) { const v = stageViewer(conn); if (v) stage.left(v); }
    }

    async function onJoin(conn, msg) {
        const robotId = String(msg.robot_id || '');
        if (conn.ticketRobot && robotId !== conn.ticketRobot) return sendError(conn, 'bot.forbidden', 'this ticket is for another robot');
        const robot = await domain.robots.get(robotId);
        if (!robot) return sendError(conn, 'bot.robot_not_found', 'no such robot');
        let role = await domain.members.roleOf(robotId, conn.subject);
        if (!role && robot.access_policy === 'queue' && conn.subject) { await domain.queue.join(robotId, conn.subject); role = 'queue'; }
        // A crowd robot: every signed-in person who is not the owner, a Mod or an Operator steers with the crowd.
        if (robot.access_policy === 'crowd' && conn.subject && (!role || role === 'viewer')) role = 'crowd';
        // A public robot with something on its stage (a game, a scoreboard): anyone signed in watches and plays it, as a
        // viewer, who has no robot commands (DEFAULT_ALLOW has none for viewers).
        if (!role && conn.subject && robot.embed_public && stage && await stage.open(robotId)) role = 'viewer';
        if (!role) return sendError(conn, 'bot.not_an_operator', 'you have no access to this robot');
        if (conn.robotId && conn.robotId !== robotId) unsubscribe(conn);
        conn.robotId = robotId; conn.role = role;
        subscribe(conn);
        if (!nameOf(conn)) learnName(conn.subject);   // named before their first line, most of the time
        const profileRow = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const profile = profileRow ? profileRow.profile : null;
        // A socket opened with a ticket gets the next one, for its reconnect (the one it used is spent).
        const next = conn.ticketRobot ? tickets.issue(conn.principal, robotId) : null;
        sendFrame(conn, 'joined', {
            robot: domain.present.robot(robot), role, profile,
            allowed_commands: domain.control.allowedFor(robot, role, profile),
            state: await robotState(robotId, conn.subject),
            operators: await operatorsState(robotId),
            look: lookOf(robotId),
            ...(next ? { ticket: next.ticket } : {}),
        });
        if (PBP_ROLES.has(role)) sendFrame(conn, 'play_by_play', playByPlayFrame(robotId));
        sendStage(conn);
    }

    async function onOperatorCommand(conn, msg) {
        if (!conn.robotId) return sendError(conn, 'bot.not_joined', 'join a robot first');
        // In a crowd, a drive is an input for the mixer and never a command of its own; the rest is the owner's, a
        // Mod's or an Operator's.
        if (conn.role === 'crowd') {
            const cid = (msg.id != null ? String(msg.id) : prefixedId('op', now())).slice(0, 64);
            if (msg.kind === 'actuator') return sendFrame(conn, 'command_result', await crowdLook(conn.robotId, { ...msg, id: cid }));
            if (msg.kind !== 'drive') return sendFrame(conn, 'command_result', { id: cid, result: 'refused', code: 'bot.crowd_drive_only', reason: 'in a crowd you steer and look around; the owner, Mods and Operators do the rest' });
            const r = crowd.input(conn.robotId, { who: conn.subject, axes: msg.value });
            if (r.accepted) noteAction(conn.robotId, { subject: conn.subject, name: nameOf(conn), role: 'crowd', kind: 'drive', value: msg.value });
            return sendFrame(conn, 'command_result', r.accepted ? { id: cid, result: 'mixed', steering: r.steering } : { id: cid, result: 'refused', code: r.code, reason: r.reason });
        }
        // The owner, a Mod or an Operator driving a crowd robot directly: the crowd waits a second (no-op elsewhere).
        if (conn.role === 'owner' || conn.role === 'mod' || conn.role === 'operator') crowd.pause(conn.robotId, undefined, conn.role);
        // The operator's id is an idempotency key for THAT operator only (another person's id never reads or blocks
        // theirs); the device always gets a server-minted id, so an operator can never choose what a robot sees.
        const id = (msg.id != null ? String(msg.id) : prefixedId('op', now())).slice(0, 64);
        const key = `${conn.subject || `${conn.principal.kind}:${conn.principal.id || ''}`}|${id}`;
        const cached = results.get(key);
        if (cached) return sendFrame(conn, 'command_result', { id, result: cached.result, reason: cached.reason, cached: true });
        // The same id is still awaiting its ack/nack: never a second device command, and never a silent wait.
        // A refusal code (not `result: pending`) so the HTTP route answers 409 bot.command_pending like the
        // other refusals; the first request still gets its own result.
        if (inflight.has(key)) return sendFrame(conn, 'command_result', { id, result: 'refused', code: 'bot.command_pending', reason: 'the same command id is still in flight' });
        // Reserved before the first await: two frames with one id are handled concurrently, and only the first may
        // reach the robot. Every path below either hands the reservation to a pending command or releases it.
        inflight.set(key, null);
        try {
            return await sendOperatorCommand(conn, msg, id, key);
        } finally {
            if (inflight.get(key) === null) inflight.delete(key);
        }
    }

    async function sendOperatorCommand(conn, msg, id, key) {
        const robotId = conn.robotId;
        const device = deviceForRobot(robotId);
        const decision = await domain.control.prepare({ robotId, principal: conn.principal, kind: msg.kind, value: msg.value, online: !!(device && device.online), requestedMs: msg.ms });
        if (!decision.ok) {
            await recordAudit({ robotId, deviceId: device ? device.device.id : null, subject: conn.subject, operatorKind: conn.principal.kind, role: decision.role || conn.role, kind: msg.kind, value: msg.value || {}, result: 'refused', reason: decision.code });
            return sendFrame(conn, 'command_result', { id, result: 'refused', code: decision.code, reason: decision.reason });
        }
        // A queue turn that ended while the gate was deciding (domain epochs): its halt is already out, so this command
        // would follow it into the next turn. Checked here, with no await before the send.
        if (decision.role === 'queue' && domain.queue.epoch(robotId) !== decision.epoch) {
            await recordAudit({ robotId, deviceId: device ? device.device.id : null, subject: conn.subject, operatorKind: conn.principal.kind, role: decision.role, kind: decision.kind, value: decision.value, result: 'refused', reason: 'bot.turn_ended' });
            return sendFrame(conn, 'command_result', { id, result: 'refused', code: 'bot.not_your_turn', reason: 'your turn ended before this command could be sent' });
        }
        const deviceCmdId = prefixedId('cmd', now());
        // turn_epoch (contracts 0.213.0): the robot's epoch now, which a queue command's check above proved is the one it
        // was decided under; an owner's command that just took a turn over carries the epoch its own halt moved to.
        const epoch = domain.queue.epoch(robotId);
        // This turn began with a handoff halt this link never received: it gets the halt first, in the same epoch.
        if (epoch && handoffEpoch.get(robotId) === epoch && device.haltedEpoch !== epoch) {
            haltForTurn(robotId, { from: null, reason: 'the robot was reconnecting when the last turn ended' });
        }
        // A headlight carries Bot's own provenance: the hello session, this frame's seq and ts, and Bot's original
        // expiry 300 ms out (the gate's 250 ms deadline is the frame's deadline_ms). Nothing here comes from a browser.
        const issuedAt = decision.issuedAtMs != null ? decision.issuedAtMs : now();
        const seq = nextSeq(device);
        const provenance = decision.expiresAtMs != null ? {
            session: device.sessionId, seq, issued_at_ms: issuedAt, expires_at_ms: decision.expiresAtMs,
            clock_uncertainty_ms: Number.isFinite(device.rttMs) ? Math.max(0, Math.ceil(device.rttMs)) : 0,
        } : null;
        const frame = { v: 1, type: 'command', seq, ts: issuedAt, id: deviceCmdId, ref: id, kind: decision.kind, value: decision.value, deadline_ms: decision.deadlineMs, operator: wireOperator(decision.profile, conn.subject, decision.role), robot_id: robotId, ...(provenance ? { provenance } : {}), ...(epoch ? { turn_epoch: epoch } : {}) };
        if (!send(device.ws, frame)) {
            await recordAudit({ robotId, deviceId: device.device.id, subject: conn.subject, operatorKind: conn.principal.kind, role: decision.role, kind: decision.kind, value: decision.value, result: 'refused', reason: 'bot.device_offline' });
            return sendFrame(conn, 'command_result', { id, result: 'refused', code: 'bot.device_offline', reason: 'the device is offline' });
        }
        lastRobotCommandAt.set(robotId, now());
        // Display-only live state for stages: the accepted drive/head command, with no identity attached.
        if (decision.kind === 'drive') noteDrive(robotId, decision.value, decision.profile);
        else if (decision.kind === 'halt') clearDrive(robotId);
        else if (decision.kind === 'actuator' && decision.value && decision.value.name === 'head'
            && typeof decision.value.value === 'number' && Number.isFinite(decision.value.value)) noteHead(robotId, decision.value.value);
        // The Operators card's activity is Bot's own stamp: the subject, the channel and when. A lights command is
        // non-motion and is shown as such. This is display truth; the gate above is what admitted the command.
        noteOperatorActivity(robotId, conn.subject, decision.kind);
        noteAction(robotId, { subject: conn.subject, name: nameOf(conn), role: decision.role, kind: decision.kind, value: decision.value });
        queueOperatorsState(robotId);
        // A headlight is not motion: its short deadline must not renew a drive/head movement lease.
        if (decision.deadlineMs != null && decision.kind !== 'headlight') movementLeaseUntil.set(robotId, Math.max(movementLeaseUntil.get(robotId) || 0, decision.deadlineMs));
        // The command left Bot at the frame's ts, not after the bookkeeping above: its ack's latency counts from there,
        // so the audit's ack time less its latency is when it went out (server/mic-motor-check.js reads it so).
        const p = { id: deviceCmdId, opId: id, key, deviceId: device.device.id, conn, robotId, subject: conn.subject, operatorKind: conn.principal.kind, role: decision.role, kind: decision.kind, value: decision.value, at: issuedAt, timer: null };
        pendingCmds.set(deviceCmdId, p);
        inflight.set(key, deviceCmdId);
        const waitMs = (decision.deadlineMs ? Math.max(0, decision.deadlineMs - now()) : 1000) + 1500;
        p.timer = setTimeout(() => expireCommand(deviceCmdId), waitMs);
        if (p.timer.unref) p.timer.unref();
    }

    async function expireCommand(id) {
        const p = pendingCmds.get(id);
        if (!p) return;
        pendingCmds.delete(id);
        inflight.delete(p.key);
        cacheResult(p.key, { result: 'expired', reason: 'no acknowledgement before the deadline' });
        await recordAudit({ robotId: p.robotId, deviceId: p.deviceId, subject: p.subject, operatorKind: p.operatorKind, role: p.role, kind: p.kind, value: p.value, result: 'expired', reason: 'deadline' }).catch(() => {});
        sendFrame(p.conn, 'command_result', { id: p.opId, result: 'expired', reason: 'no acknowledgement before the deadline' });
    }

    // Bot's own halt when a queue turn ends or its holder leaves (domain.queue.onHandoff), sent before the next person's
    // first command can pass the gate: a hold button, a drive still inside its deadline or firmware that keeps going
    // on its own never runs into the next turn. Its operator is { subject: null, role: 'system' }; its ack or expiry is
    // audited as operator_kind `system`, value { reason, turn_of }, like any command, and goes to no one.
    const SYSTEM_CONN = { ws: { readyState: 3, send() {} }, seq: 0 };
    // The epoch each robot's last handoff halt moved to. A device link that did not receive it (the robot was
    // reconnecting when the turn ended, so the halt went to the old link or to none) gets it before the next
    // person's first command (2026-11-19: on a busy machine the old link won that race and the next person drove a
    // robot that had never been told to stop).
    const handoffEpoch = new Map();
    function haltForTurn(robotId, { from, reason }) {
        // The halt carries the epoch the change moved to: a device refuses anything older after it (turn_epoch).
        const epoch = domain.queue.epoch(robotId);
        if (epoch) handoffEpoch.set(robotId, epoch);
        const device = deviceForRobot(robotId);
        if (!device) return;
        const id = prefixedId('cmd', now());
        if (!send(device.ws, { v: 1, type: 'command', seq: nextSeq(device), ts: now(), id, kind: 'halt', value: {}, operator: { subject: null, role: 'system' }, robot_id: robotId, ...(epoch ? { turn_epoch: epoch } : {}) })) return;
        device.haltedEpoch = epoch;
        clearDrive(robotId);
        const p = { id, opId: id, key: `system|${id}`, deviceId: device.device.id, conn: SYSTEM_CONN, robotId, subject: null, operatorKind: 'system', role: null, kind: 'halt', value: { reason, turn_of: from || null }, at: now(), timer: null };
        pendingCmds.set(id, p);
        p.timer = setTimeout(() => expireCommand(id), 2500);
        if (p.timer.unref) p.timer.unref();
    }

    /**
     * Speech on a robot's speaker (12-02, the owner: "make it so tts gets read outloud off that … the speech should come
     * from openvibe.live site since users equip their voices"): the clip OpenVibe Chat made for the channel's chat TTS,
     * sent by Live (api/v1.js POST /robots/:id/speech has checked the caller and that the channel is the robot's
     * owner's). It goes to the driving device as a `say` with the audio, only when that device declares a speaker
     * (OpenVibe Link's adeept_adr036 0.5.0: say.audio, the clip types it plays); the robot plays the clips in order.
     * Not motion and no one's turn: it is the channel's, like the handoff halt, and is audited with its size only.
     * `skip` (a Mod's /skiptts or /cleartts in the channel's chat) stops the clip playing there and drops the rest.
     * → { result: 'sent' } or { result: 'refused', code, reason }
     */
    function speak(robotId, subject, { id, text, audio_b64: audio, mime, from, skip = false }) {
        const device = deviceForRobot(robotId);
        if (!device || !device.online) return { result: 'refused', code: 'bot.device_offline', reason: 'the robot is offline' };
        const say = speechOf(device.status && device.status.capabilities);
        if (!say) return { result: 'refused', code: 'bot.no_speaker', reason: 'the robot has no speaker' };
        if (!skip && !say.audio.includes(mime)) return { result: 'refused', code: 'bot.invalid_input', reason: `the robot plays ${say.audio.join(', ')}` };
        const cmdId = prefixedId('cmd', now());
        const value = skip ? { text: 'skip', skip: true } : { text, audio_b64: audio, mime };
        const sound = !skip && /^![\w-]{1,40}$/.test(String(text || ''));
        noteAction(robotId, { subject: null, name: skip ? 'Chat' : from ? `${from} (${sound ? 'chat' : 'chat TTS'})` : sound ? 'Chat' : 'Chat TTS', role: 'chat', kind: 'say', value });
        if (!send(device.ws, { v: 1, type: 'command', seq: nextSeq(device), ts: now(), id: cmdId, ref: id, kind: 'say', value, deadline_ms: now() + SPEECH_DEADLINE_MS, operator: { subject: null, role: 'system' }, robot_id: robotId })) {
            return { result: 'refused', code: 'bot.device_offline', reason: 'the robot is offline' };
        }
        const p = { id: cmdId, opId: cmdId, key: `system|${cmdId}`, deviceId: device.device.id, conn: SYSTEM_CONN, robotId, subject, operatorKind: 'system', role: null, kind: 'say', value: skip ? { speech: true, skip: true } : { speech: true, kb: Math.ceil(audio.length * 3 / 4 / 1024), ...(from ? { from } : {}) }, at: now(), timer: null };
        pendingCmds.set(cmdId, p);
        p.timer = setTimeout(() => expireCommand(cmdId), SPEECH_DEADLINE_MS + 1500);
        if (p.timer.unref) p.timer.unref();
        return { result: 'sent' };
    }

    /** The only fields of a driver's headlight ack data that reach a panel: stage and admitted. */
    function headlightData(raw) {
        if (!raw) return null;
        const out = {};
        if (raw.stage === 'headlight_pending' || raw.stage === 'headlight_refused') out.stage = raw.stage;
        if (typeof raw.admitted === 'boolean') out.admitted = raw.admitted;
        return Object.keys(out).length ? out : null;
    }
    function cacheResult(key, r) { results.set(key, { ...r, at: now() }); if (results.size > 4096) results.delete(results.keys().next().value); }

    /**
     * One operator command off the REST route POST /robots/:id/commands (api/v1.js): the same gate, audit
     * and per-operator idempotency as the /control socket, but the command_result is returned instead of
     * written to a socket. `principal` is the caller ({ kind, sub, cap } for a service), `subject` who it
     * acts for. Resolves with { id, result, code?, reason?, latency_ms?, cached? }.
     */
    function operatorCommand(robotId, principal, subject, msg) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
            // Every path through onOperatorCommand answers with a command_result: a cache hit or a gate
            // refusal at once, and a device command on its ack/nack or on expireCommand (which is always
            // scheduled). So the HTTP request is answered without a timeout of its own.
            const conn = {
                ws: {
                    readyState: OPEN,
                    send(raw) {
                        let frame; try { frame = JSON.parse(String(raw)); } catch { return; }
                        if (frame.type !== 'command_result') return;
                        const r = { id: frame.id != null ? String(frame.id) : null, result: frame.result };
                        if (frame.code != null) r.code = frame.code;
                        if (frame.reason != null) r.reason = frame.reason;
                        if (frame.latency_ms != null) r.latency_ms = frame.latency_ms;
                        if (frame.cached) r.cached = true;
                        finish(r);
                    },
                },
                seq: 0, principal, subject, robotId, role: null,
            };
            onOperatorCommand(conn, msg).catch((e) => { if (!settled) { settled = true; reject(e); } });
        });
    }

    /**
     * What a machine's computer plugin offers, from its last status: { terminal?, files?, screen?, … }, with its own
     * models (ai) from the ai plugin (server/machine-ai.js), or null.
     */
    function computerOf(deviceId) {
        const c = deviceConns.get(deviceId);
        return computerCaps(c && c.status && c.status.capabilities);
    }

    /**
     * One computer command (exec, fs, screen) to a person's machine, off POST /machines/:id/commands (api/v1.js has
     * already checked the caller: the machine's owner, or their agent where the owner allowed it). Idempotent per
     * subject and id like a robot command; audited under the machine's device id with a summary only. The machine's
     * computer plugin applies its owner's level, and its answer comes back in `data`.
     * → { id, result, code?, reason?, latency_ms?, data?, cached? }
     */
    function machineCommand(deviceId, principal, subject, msg) {
        return machineSend(deviceId, principal, subject, { id: msg.id, kind: msg.kind, value: msg.value, ms: msg.ms })
            .then(require('./command-delivery').withDelivery);
    }
    /**
     * The live screen to the machine (api/v1.js and the web routes, the owner only): `value` is screen_stream's,
     * with the stream's WHIP URL and key on a start. Audited with the action, seconds and fps only, never the URL
     * or the key. → as machineCommand
     */
    function machineScreen(deviceId, principal, subject, value) {
        return machineSend(deviceId, principal, subject, { kind: SCREEN_KIND, value, ms: 20000, screen: true });
    }
    function machineSend(deviceId, principal, subject, msg) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (r) => { if (!settled) { settled = true; resolve(r); } };
            const conn = {
                ws: {
                    readyState: OPEN,
                    send(raw) {
                        let frame; try { frame = JSON.parse(String(raw)); } catch { return; }
                        if (frame.type !== 'command_result') return;
                        const r = { id: frame.id != null ? String(frame.id) : null, result: frame.result };
                        for (const k of ['code', 'reason', 'fault_code', 'latency_ms', 'data']) if (frame[k] != null) r[k] = frame[k];
                        if (frame.cached) r.cached = true;
                        finish(r);
                    },
                },
                seq: 0, principal, subject, robotId: null, role: 'owner',
            };
            sendMachineCommand(conn, deviceId, msg).catch((e) => { if (!settled) { settled = true; reject(e); } });
        });
    }

    async function sendMachineCommand(conn, deviceId, msg) {
        const subject = conn.subject;
        const id = (msg.id != null ? String(msg.id) : prefixedId('op', now())).slice(0, 64);
        const key = `${subject}|machine|${id}`;
        const cached = results.get(key);
        if (cached) return sendFrame(conn, 'command_result', { id, result: cached.result, reason: cached.reason, ...(cached.fault_code ? { fault_code: cached.fault_code } : {}), cached: true });
        if (inflight.has(key)) return sendFrame(conn, 'command_result', { id, result: 'refused', code: 'bot.command_pending', reason: 'the same command id is still in flight' });
        inflight.set(key, null);
        try {
            const kind = String(msg.kind || '');
            const value = msg.value && typeof msg.value === 'object' && !Array.isArray(msg.value) ? msg.value : {};
            const refuse = async (code, reason, summary = null) => {
                await domain.audit.record({ robotId: deviceId, deviceId, subject, operatorKind: conn.principal.kind, role: 'owner', kind: COMPUTER_CAP[kind] || kind === SCREEN_KIND ? kind : 'unknown', value: summary || {}, result: 'refused', reason: code });
                return sendFrame(conn, 'command_result', { id, result: 'refused', code, reason });
            };
            const screen = msg.screen === true && kind === SCREEN_KIND;
            if (!screen && !COMPUTER_CAP[kind]) return refuse('bot.invalid_input', `kind is ${COMPUTER_KINDS.join(', ')}`);
            if (kind === 'browser' && Object.hasOwn(value, 'origins')) {
                try { parseOrigins(value.origins); } catch (e) { return refuse('bot.invalid_input', e.message); }
            }
            const profileAction = kind === 'browser' && ['profile_export', 'profile_import', 'profile_sign_out'].includes(value.action);
            if (profileAction) {
                const lease = /^desk-[a-z0-9][a-z0-9-]{0,23}$/.test(value.desk || '') ? await domain.deskLeases.get(deviceId, value.desk) : null;
                if (conn.principal.kind !== 'service' || conn.principal.sub !== 'svc:run' || !lease || lease.owner !== `user:${subject}` || !capabilities.grants(conn.principal.cap, 'bot.desk.session')) return refuse('bot.forbidden', 'Saved sign-ins belong to Run and its leased desk.');
                const keys = value.action === 'profile_import' ? ['action', 'desk', 'profile', 'origins'] : value.action === 'profile_sign_out' ? ['action', 'desk', 'site', 'origins'] : ['action', 'desk', 'origins'];
                if (Object.keys(value).some(k => !keys.includes(k)) || JSON.stringify(value).length > 48000 || (value.action === 'profile_import' && (!value.profile || !Array.isArray(value.profile.cookies) || !Array.isArray(value.profile.origins))) || (value.action === 'profile_sign_out' && !/^[a-z0-9.-]{1,253}$/.test(value.site || ''))) return refuse('bot.invalid_input', 'Invalid saved sign-ins.');
            }
            if (!screen && !profileAction) {
                let checkedValue = value;
                if (kind === 'browser' && Object.hasOwn(value, 'origins')) {
                    const { origins: _boundary, ...rest } = value;
                    checkedValue = rest; // the released contract predates the additive task boundary
                }
                const check = validate('bot.command@1', { v: 1, seq: 0, ts: 0, type: 'command', id, kind, value: checkedValue });
                if (!check.valid) {
                    // Read-aloud (above): the pinned contract refuses its value, so its own $defs.ai_speech decides the
                    // value, and only the value: an error anywhere else (an id of "") still refuses it, as for any command.
                    const errors = check.errors || [];
                    const isSpeech = kind === 'ai' && typeof checkedValue.input === 'string';
                    const envelopeError = isSpeech ? errors.find((e) => !onValue(e)) : null;
                    const speechError = isSpeech && !envelopeError ? speechShapeError(checkedValue) : null;
                    if (!isSpeech || envelopeError || speechError) {
                        const why = speechError || (envelopeError && `${envelopeError.path} ${envelopeError.message}`)
                            || (errors[0] && (errors[0].message || JSON.stringify(errors[0]))) || 'bad value';
                        return refuse('bot.invalid_input', `invalid ${kind}: ${why}`.slice(0, 300));
                    }
                }
            }
            const summary = screen
                ? { action: String(value.action), ...(Number.isInteger(value.seconds) ? { seconds: value.seconds } : {}), ...(Number.isInteger(value.fps) ? { fps: value.fps } : {}), ...(deskOf(value) !== 'main' ? { desk: deskOf(value) } : {}) }
                : computerSummary(kind, value);
            const device = deviceConns.get(deviceId);
            if (!device || !device.online) return refuse('bot.device_offline', 'the machine is offline', summary);
            const offered = computerOf(deviceId);
            if (screen) {
                // A desk's live view is the desk's own screen (desk.screen, checked below), not the person's.
                if (value.action === 'start' && deskOf(value) === 'main' && !(offered && offered.screen && offered.screen.stream === true)) {
                    return refuse('bot.computer_off', 'this machine does not show its screen live: it needs OpenVibe Link v0.12.0 or newer, with the computer plugin running in your graphical session', summary);
                }
            } else if (!offered || !(onDeskBrowser(kind, value, offered) || (onDeskOnly(kind, value) ? (offered.desk && offered.desk[kind] === true) : offered[COMPUTER_CAP[kind]]))) {
                return refuse('bot.computer_off', kind === 'desk' ? NO_DESK : kind === 'ai' ? 'this machine offers no models: it needs OpenVibe Link v0.27.0 or newer with the ai plugin (install.sh --ai) and a model server (Ollama, LM Studio or llama.cpp)' : `this machine does not offer ${COMPUTER_CAP[kind]}: its computer plugin is off (openvibe-link, --computer)`, summary);
            }
            // A read-aloud (bot.command@1 $defs.ai_speech) is a private voice of the owner's machine: only a model and a voice
            // its Link lists right now (ai.speech, ai.models, ai.voices), never a community/ model. After the shape check
            // above, so a malformed value is still bot.invalid_input; the owner and own-use checks ran before this.
            if (kind === 'ai' && typeof value.input === 'string' && !offersSpeech(offered.ai, value)) {
                return refuse('bot.forbidden', 'this machine does not offer that private read-aloud model and voice', summary);
            }
            // A desk other than the person's own screen needs a machine that has desks; one other than private (a named desk,
            // one per agent task) needs a machine that runs several (Link v0.19.0: desk.named). Kind desk names its desk in
            // value.desk too, private by default.
            const desk = kind === 'desk' ? (typeof value.desk === 'string' ? value.desk : 'private') : deskOf(value);
            if (desk !== 'main' && !(offered && offered.desk)) return refuse('bot.computer_off', NO_DESK, summary);
            if (desk !== 'main' && desk !== 'private' && !(offered.desk && offered.desk.named === true)) return refuse('bot.computer_off', NO_NAMED_DESKS, summary);
            // A program on a desk (Link v0.26.0: terminal.desks): an older Link would run it in the person's own session.
            if (kind === 'exec' && desk !== 'main' && !(offered.terminal && offered.terminal.desks === true)) return refuse('bot.computer_off', NO_DESK_PROGRAMS, summary);
            // A desk starts as a kind the machine runs (Desks plan D2): an older Link would quietly start a whole desk
            // for a browser desk, and a Mac runs browser desks only.
            if (kind === 'desk' && value.action === 'start') {
                const wanted = typeof value.kind === 'string' ? value.kind : 'desktop';
                if (!deskKinds(offered).includes(wanted)) return refuse('bot.computer_off', wanted === 'browser' ? NO_BROWSER_DESKS : NO_WHOLE_DESKS, summary);
            }
            // Two hands, one screen: a person's input (the owner, or a share link's holder) holds the screen for a few
            // seconds, and an agent's acting command there is refused meanwhile, so it never fights them for the mouse.
            if (!screen && actsOnScreen(kind, value)) {
                const turnKey = `${deviceId}|${deskOf(value)}`;   // each desk is its own screen: a person on one never holds another
                const person = conn.principal.kind === 'user' || conn.principal.kind === 'share';
                if (person) {
                    if (personTurns.size > 5000) { personTurns.clear(); personLast.clear(); }
                    personTurns.set(turnKey, now() + config.device.personTurnMs);
                    personLast.set(turnKey, now());
                } else if ((personTurns.get(turnKey) || 0) > now()) {
                    const left = Math.ceil((personTurns.get(turnKey) - now()) / 1000);
                    return refuse('bot.person_driving', `a person is using this screen right now: try again in ${left} s, after they stop`, summary);
                }
            }
            const requested = Number(msg.ms);
            const windowMs = Number.isInteger(requested) && requested > 0 ? Math.min(Math.max(requested, 1000), COMPUTER_MAX_MS) : COMPUTER_DEFAULT_MS;
            const deviceCmdId = prefixedId('cmd', now());
            const deadlineMs = now() + windowMs;
            const frame = { v: 1, type: 'command', seq: nextSeq(device), ts: now(), id: deviceCmdId, ref: id, kind, value, deadline_ms: deadlineMs, operator: { subject, role: 'owner' } };
            if (!send(device.ws, frame)) return refuse('bot.device_offline', 'the machine is offline', summary);
            const ai = kind === 'ai' ? aiMeterMeta(value) : null;
            const p = { id: deviceCmdId, opId: id, key, deviceId, conn, robotId: deviceId, subject, operatorKind: conn.principal.kind, role: 'owner', kind, value: summary, at: now(), timer: null, computer: true, ...(ai ? { ai } : {}) };
            pendingCmds.set(deviceCmdId, p);
            inflight.set(key, deviceCmdId);
            p.timer = setTimeout(() => expireCommand(deviceCmdId), windowMs + 1500);
            if (p.timer.unref) p.timer.unref();
            return undefined;
        } finally {
            if (inflight.get(key) === null) inflight.delete(key);
        }
    }

    /**
     * One Operators card action (/control `operators`): toggle an operator, grant/clear sole control, promote or
     * demote a Mod. The domain re-reads the actor's role and enforces the limits; the session is only a transport.
     * Every path answers with an `operators_result` (never a silent drop), and an accepted change is broadcast at once.
     */
    async function onOperatorsAction(conn, msg) {
        if (!conn.robotId) return sendError(conn, 'bot.not_joined', 'join a robot first');
        const action = String(msg.action || '');
        const reply = (ok, fields = {}) => sendFrame(conn, 'operators_result', { id: msg.id != null ? String(msg.id) : null, action, ok, ...fields });
        try {
            const result = await domain.operators.act({
                robotId: conn.robotId, actorSubject: conn.subject, action,
                subject: msg.subject != null ? String(msg.subject).slice(0, 64) : null,
                enabled: msg.on === true ? true : msg.on === false ? false : null,
                role: msg.role != null ? String(msg.role) : null,
            });
            await queueOperatorsState(conn.robotId, true);
            return reply(true, result);
        } catch (e) {
            return reply(false, { code: e.code || 'bot.forbidden', reason: e.detail || e.message });
        }
    }

    /** `give_back`: an owner, Mod or operator who took over a queue turn hands it back now (it resumes with its time). */
    async function onGiveBack(conn) {
        if (!conn.robotId) return sendError(conn, 'bot.not_joined', 'join a robot first');
        const role = await domain.members.roleOf(conn.robotId, conn.subject);
        if (!['owner', 'mod', 'operator'].includes(role)) return sendError(conn, 'bot.forbidden', 'only the owner, a Mod or an operator takes over and gives back');
        await domain.queue.giveBack(conn.robotId);
        broadcast(conn.robotId);
        return undefined;
    }

    // ── Watcher side (read-only, anonymous) ───────────────────────────────────────────────────────────
    /** The caller's address as Express decides it with the same trust proxy hop count (config.trustProxy). */
    function clientAddress(req) {
        const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).reverse();
        const chain = [req.socket.remoteAddress || '', ...forwarded];
        const hops = Number.isInteger(config.trustProxy) && config.trustProxy > 0 ? config.trustProxy : 0;
        return chain[Math.min(hops, chain.length - 1)];
    }

    function onWatchSocket(ws, req) {
        const addr = clientAddress(req);
        const conn = { ws, seq: 0, watcher: true, subject: null, robotId: null, role: 'watcher', readouts: [], addr };
        ws.conn = conn;
        watchConns.add(conn);
        watchersByAddr.set(addr, (watchersByAddr.get(addr) || 0) + 1);
        ws.on('close', () => {
            if (conn.guestTurn) guestGone(conn);
            unsubscribe(conn);
            watchConns.delete(conn);
            const n = (watchersByAddr.get(addr) || 1) - 1;
            if (n > 0) watchersByAddr.set(addr, n); else watchersByAddr.delete(addr);
        });
        ws.on('error', () => { /* the close event does the work */ });
        if (watchersByAddr.get(addr) > config.watch.maxPerIp) return ws.close(4003, 'too many watchers from this address');
        ws.on('message', (raw) => handleWatchMessage(conn, raw).catch((e) => { log.warn(`[Bot] watch: ${e.message}`); sendError(conn, 'bot.internal', null); }));
        return undefined;
    }

    async function handleWatchMessage(conn, raw) {
        let msg; try { msg = JSON.parse(String(raw)); } catch { return sendError(conn, 'bot.bad_json', 'frames must be JSON'); }
        if (!msg || typeof msg !== 'object') return sendError(conn, 'bot.bad_frame', 'a frame must be an object');
        if (msg.type === 'join') return onWatchJoin(conn, msg);
        if (msg.type === 'leave') { if (conn.guestTurn) await onGuestLeave(conn); unsubscribe(conn); conn.robotId = null; return undefined; }
        if (msg.type === 'take_turn') return onGuestTake(conn, msg);
        if (msg.type === 'stage_input' || msg.type === 'stage_vote') return onStageMessage(conn, msg);
        if (msg.type === 'leave_turn') return onGuestLeave(conn, true);
        // A guest holding a place drives through the same gate as anyone (prepare: a queue robot whose owner lets guests
        // take turns, and only the turn's holder).
        if (msg.type === 'command' && conn.guestTurn) return onOperatorCommand(conn, msg);
        // A guest on an Everyone-at-once robot looks around too (12-01).
        if (msg.type === 'command' && msg.kind === 'actuator' && conn.robotId && conn.crowdGuest) return sendFrame(conn, 'command_result', await crowdLook(conn.robotId, msg));
        if (msg.type === 'command' && msg.kind === 'drive' && conn.robotId && conn.crowdGuest) {
            const cid = (msg.id != null ? String(msg.id) : prefixedId('op', now())).slice(0, 64);
            // A guest is a random id for this socket's life, never an address or anything that names them.
            if (!conn.guestId) conn.guestId = `guest:${prefixedId('g', now()).slice(-12)}`;
            const r = crowd.input(conn.robotId, { who: conn.guestId, axes: msg.value });
            if (r.accepted) noteAction(conn.robotId, { subject: conn.guestId, name: guestName(conn.robotId, conn.guestId), role: 'crowd', kind: 'drive', value: msg.value });
            return sendFrame(conn, 'command_result', r.accepted ? { id: cid, result: 'mixed', steering: r.steering } : { id: cid, result: 'refused', code: r.code, reason: r.reason });
        }
        return sendError(conn, 'bot.read_only', 'this socket only watches; sign in on openvibe.bot to control');
    }

    async function onWatchJoin(conn, msg) {
        const robotId = String(msg.robot_id || '').slice(0, 64);
        const robot = robotId ? await domain.robots.get(robotId) : null;
        // An unknown robot and a robot that is not public answer alike: an anonymous caller learns nothing.
        if (!robot || !robot.embed_public) return sendError(conn, 'bot.not_an_operator', 'this robot is not public');
        if (conn.robotId !== robotId) {
            const set = subsByRobot.get(robotId);
            let watching = 0;
            if (set) for (const c of set) if (c.watcher) watching++;
            if (watching >= config.watch.maxPerRobot) return conn.ws.close(4003, 'too many watchers on this robot');
            if (conn.robotId) unsubscribe(conn);
        }
        const profileRow = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const profile = profileRow ? profileRow.profile : null;
        conn.robotId = robotId;
        conn.readouts = readoutKeys(profile);
        subscribe(conn);
        const guests = crowdGuestsOn(robot);
        conn.crowdGuest = guests;
        // guest_turns: this robot's line takes signed-out viewers (the panel offers "Take a turn").
        sendFrame(conn, 'joined', { role: 'watcher', profile, allowed_commands: guests ? ['drive', 'actuator'] : [], guest_turns: guestTurnsOn(robot), state: publicState(await robotState(robotId), conn.readouts), look: lookOf(robotId) });
        return sendStage(conn);
    }

    // ── "Your turn" (11-23): someone signed in whose turn starts hears it through Network's notifications (Bot pushes as
    // app bot), so a person who switched tabs does not miss it. Not when they joined moments ago (the panel says so),
    // never a guest (nobody to tell), never blocking the line.
    function yourTurn(robotId, { subject, joinedAt, endsAt, robot }) {
        if (!notifier || !/^usr_/.test(String(subject || ''))) return;
        if (Number.isFinite(joinedAt) && now() - joinedAt < 5000) return;
        const seconds = Math.max(1, Math.round((endsAt - now()) / 1000));
        const name = String((robot && robot.name) || 'the robot').slice(0, 60);
        notifier.push({
            subject, type: 'ROBOT_TURN', category: 'service', priority: 'high', service: 'bot', icon: '🤖',
            title: `Your turn on ${name}`, message: `You have ${seconds} s to drive. Open it to take the controls.`,
            url: `${String(config.baseUrl || 'https://openvibe.bot').replace(/\/$/, '')}/panel/${robotId}`,
        }).catch((e) => log.warn(`[Bot] your-turn notification: ${e.message}`));
    }

    // ── Guest turns (11-23; Maticus's spec, question 1: can a signed-out viewer hold a turn?) ───────────────────────
    // On a queue robot whose owner lets guests take turns (limits.guest_turns, off by default), a watcher of its public
    // panel takes a place in line. A guest is a random id for the socket's life (`gst_…`), never an address or anything
    // that names them; one place per address and robot; closing the page leaves the line. To the robot a guest's turn is
    // like anyone's: { role: "operator", via: "queue", turn: true } on LOOI, with the guest's id as the subject.
    const guestPlaces = new Map();   // `${robotId}|${addr}` → the guest id holding a place
    // A guest's place survives a reload (11-23, round 2): take_turn answers a token for it (the guest id, signed for this
    // robot with a secret of this process), the page keeps it for the tab, and a socket that comes back with it within
    // GUEST_GRACE_MS takes the place again. A closed page that does not come back leaves the line.
    const GUEST_GRACE_MS = config.watch && Number.isFinite(config.watch.guestGraceMs) ? config.watch.guestGraceMs : 30000;
    const guestSecret = crypto.randomBytes(32);
    const guestLeaving = new Map();  // guest id → { timer, robotId }
    const guestToken = (robotId, guestId) => `${guestId}.${crypto.createHmac('sha256', guestSecret).update(`${robotId}|${guestId}`).digest('base64url')}`;
    function guestFromToken(robotId, token) {
        const [guestId, mac] = String(token || '').split('.');
        if (!/^gst_[A-Za-z0-9_-]{8,40}$/.test(guestId || '') || !mac) return null;
        const want = guestToken(robotId, guestId).split('.')[1];
        const a = Buffer.from(mac), b = Buffer.from(want);
        return a.length === b.length && crypto.timingSafeEqual(a, b) ? guestId : null;
    }
    const guestTurnsOn = (robot) => !!robot && robot.access_policy === 'queue' && json(robot.limits, {}).guest_turns === true;
    // Guests steer a crowd robot: the panel's switch (until the robot reconnects), or the owner's kept choice
    // "Everyone at once" (limits.crowd_guests, 11-30: "anyone can drive it … even anonymous users").
    const crowdGuestsOn = (robot) => !!robot && robot.access_policy === 'crowd' && (crowdGuests.has(robot.id) || json(robot.limits, {}).crowd_guests === true);
    async function onGuestTake(conn, msg = {}) {
        if (!conn.robotId) return sendError(conn, 'bot.not_joined', 'join a robot first');
        const robot = await domain.robots.get(conn.robotId);
        if (!guestTurnsOn(robot) || !robot.embed_public) return sendError(conn, 'bot.sign_in', 'Sign in to take a turn driving this robot.');
        // Back after a reload: the same place, if it is still in line and no other socket holds it.
        const back = !conn.guestTurn && msg.token ? guestFromToken(robot.id, msg.token) : null;
        if (back) {
            const live = [...watchConns].some((c) => c !== conn && c.guestTurn && c.guestId === back);
            const row = live ? null : await domain.queue.state(robot.id, back);
            if (row && (row.active || row.position > 0)) {
                const leaving = guestLeaving.get(back);
                if (leaving) { clearTimeout(leaving.timer); guestLeaving.delete(back); }
                conn.guestId = back;
                conn.guestTurn = true;
                conn.subject = back;
                conn.principal = { kind: 'guest', subject: back };
                conn.role = 'queue';
                guestPlaces.set(`${robot.id}|${conn.addr}`, back);
            }
        }
        if (!conn.guestTurn && msg.token) return sendError(conn, 'bot.place_gone', 'That place in line is gone. Take a turn again.');
        if (!conn.guestTurn) {
            const key = `${robot.id}|${conn.addr}`;
            const holder = guestPlaces.get(key);
            if (holder) return sendError(conn, 'bot.one_place', 'Someone on this network already has a place in line here.');
            conn.guestId = `gst_${crypto.randomBytes(15).toString('base64url')}`;
            guestPlaces.set(key, conn.guestId);
            if (guestPlaces.size > 20000) guestPlaces.delete(guestPlaces.keys().next().value);
            conn.guestTurn = true;
            conn.subject = conn.guestId;
            conn.principal = { kind: 'guest', subject: conn.guestId };
            conn.role = 'queue';
            await domain.queue.join(robot.id, conn.guestId);
        }
        const profile = await profileFor(robot);
        const state = await robotState(robot.id, conn.guestId);
        sendFrame(conn, 'joined', { role: 'queue', guest: true, guest_turns: true, guest_token: guestToken(robot.id, conn.guestId), profile, look: lookOf(robot.id),
            allowed_commands: domain.control.allowedFor(robot, 'queue', profile),
            state: { ...publicState(state, conn.readouts), queue: state.queue } });
        broadcast(robot.id);
        return undefined;
    }
    /** The guest's page closed: their place waits GUEST_GRACE_MS for the page to come back (a reload), then goes. */
    function guestGone(conn) {
        if (!conn.guestTurn) return;
        const robotId = conn.robotId;
        const guestId = conn.guestId;
        conn.guestTurn = false;
        for (const [k, v] of guestPlaces) if (v === guestId) guestPlaces.delete(k);
        const was = guestLeaving.get(guestId);
        if (was) clearTimeout(was.timer);
        const timer = setTimeout(() => {
            guestLeaving.delete(guestId);
            if ([...watchConns].some((c) => c.guestTurn && c.guestId === guestId)) return;
            domain.queue.leave(robotId, guestId).then(() => broadcast(robotId)).catch((e) => log.warn(`[Bot] guest leaves the line: ${e.message}`));
        }, GUEST_GRACE_MS);
        if (timer.unref) timer.unref();
        guestLeaving.set(guestId, { timer, robotId });
        if (guestLeaving.size > 20000) { const [k, v] = guestLeaving.entries().next().value; clearTimeout(v.timer); guestLeaving.delete(k); }
    }
    async function onGuestLeave(conn, answer = false) {
        if (!conn.guestTurn) return undefined;
        const robotId = conn.robotId;
        const guestId = conn.guestId;
        conn.guestTurn = false;
        conn.subject = null;
        conn.principal = null;
        conn.role = 'watcher';
        for (const [k, v] of guestPlaces) if (v === guestId) guestPlaces.delete(k);
        if (robotId) {
            await domain.queue.leave(robotId, guestId).catch((e) => log.warn(`[Bot] guest leaves the line: ${e.message}`));
            broadcast(robotId);
            if (answer && conn.ws.readyState === 1) await onWatchJoin(conn, { robot_id: robotId });
        }
        return undefined;
    }

    /** Guests may (or may no longer) steer a crowd robot: every watcher of it joins again and hears what it may send. */
    function setCrowdGuests(robotId, on) {
        const had = crowdGuests.has(robotId);
        if (on) crowdGuests.add(robotId); else crowdGuests.delete(robotId);
        if (had === !!on) return;
        const set = subsByRobot.get(robotId);
        if (set) for (const c of [...set]) if (c.watcher) onWatchJoin(c, { robot_id: robotId }).catch(() => { /* it rejoins on its own */ });
    }

    /** The owner turned embed_public off: every watcher of the robot is dropped at once. */
    function closeWatchers(robotId, reason = 'this robot is no longer public') {
        const set = subsByRobot.get(robotId);
        if (!set) return;
        for (const c of [...set]) if (c.watcher) { unsubscribe(c); try { c.ws.close(4003, reason); } catch { /* gone */ } }
    }

    /**
     * A signed-in person's access to the robot changed (removed, or their role moved): close every
     * non-watcher socket of theirs on this robot with 4003, so the client reconnects and its join
     * re-derives the role. A watcher is anonymous and is never that subject.
     */
    function dropSubject(robotId, subject, reason = 'your access to this robot changed') {
        const set = subsByRobot.get(robotId);
        if (!set || !subject) return;
        for (const c of [...set]) {
            if (c.watcher || c.subject !== subject) continue;
            unsubscribe(c);
            c.robotId = null;
            try { c.ws.close(4003, reason); } catch { /* gone */ }
        }
    }

    // ── State and helpers ─────────────────────────────────────────────────────────────────────────
    // The device that drives a robot: of those online for it, the newest to connect (11-23: a forgotten old computer
    // still paired must never fight the phone that took over); a simulator only when no real device is online.
    function deviceForRobot(robotId) {
        let sim = null;
        let best = null;
        for (const conn of deviceConns.values()) {
            if (!conn.online || !deviceRobotIds(conn.device).includes(robotId)) continue;
            if (conn.sim) { sim = sim || conn; continue; }
            if (!best || (conn.attachedAt || 0) > (best.attachedAt || 0)) best = conn;
        }
        return best || sim;
    }
    const drivingDeviceOf = (robotId) => { const c = deviceForRobot(robotId); return c && c.device ? c.device.id : null; };
    function isOnline(deviceId) { const c = deviceConns.get(deviceId); return !!(c && c.online); }
    function sendToDevice(deviceId, fields) { const c = deviceConns.get(deviceId); return c ? sendFrame(c, fields.type, fields) : false; }
    function sendToRobotDevices(robotId, fields) {
        let any = false;
        for (const conn of deviceConns.values()) if (conn.online && deviceRobotIds(conn.device).includes(robotId)) any = sendFrame(conn, fields.type, fields) || any;
        return any;
    }
    function closeDevice(deviceId, reason = 'revoked') { const c = deviceConns.get(deviceId); if (c) { try { c.ws.close(4003, reason); } catch { /* gone */ } dropDevice(c); } }
    function deviceState(deviceId) { const c = deviceConns.get(deviceId); return c ? { online: c.online, stopped: c.stopped === true, rtt_ms: c.rttMs, telemetry: c.telemetry, telemetry_at: c.telemetryAt ?? null, status: c.status } : { online: false, stopped: false, rtt_ms: null, telemetry: null, telemetry_at: null, status: null }; }

    // A device may report battery the legacy way (a 0..1 fraction) or the Node's top-level percent (0..100), or as
    // OpenVibe Link does ({volts, percent}). The LOOI tray's p7_battery.pct is a last resort; its `at` and
    // `unverified` fields tell the panel how fresh that reading is ("read at connect" when unverified).
    // A missing reading is null, never 0: the panel shows a dash and "unknown" rather than a made-up empty battery.
    const clampPct = (v) => Math.min(100, Math.max(0, Number(v)));
    function batteryFraction(telemetry) {
        const b = telemetry ? telemetry.battery : null;
        if (Number.isFinite(b)) return b >= 0 && b <= 1 ? b : clampPct(b) / 100;
        if (b && typeof b === 'object' && Number.isFinite(b.percent)) return clampPct(b.percent) / 100;
        const p7 = telemetry && telemetry.sensors && telemetry.sensors.p7_battery;
        if (p7 && typeof p7 === 'object' && Number.isFinite(p7.pct)) return clampPct(p7.pct) / 100;
        return null;
    }

    // ── The Operators card (Maticus's 2026-11-12 LOOI spec) ─────────────────────────────────────────
    // Bot stamps each admitted command itself, so the card's activity is Bot's own truth. The tray's
    // sensors.p7_commander is the robot's own view of the same person: it is recorded with source "robot",
    // and when both exist for one channel the newer `at` wins. In memory: a restart loses "1s ago", never an
    // authority or an audit row.
    const operatorActivity = new Map();   // robot_id → Map(subject → { last, drive_at, head_at, lights_at })
    const operatorMembers = new Map();    // robot_id → Set(subject) the last roster the card knew
    const operatorsSentAt = new Map();    // robot_id → when the last operators_state went out (ms)
    const operatorsTimer = new Map();     // robot_id → a pending throttled broadcast
    const channelOf = (kind) => (kind === 'drive' ? 'drive' : kind === 'actuator' ? 'head' : kind === 'headlight' ? 'lights' : kind === 'setting' ? 'settings'
        : kind === 'button' ? 'button' : kind === 'say' ? 'say' : kind === 'display' ? 'display' : kind === 'ptz' ? 'ptz' : 'other');
    const ROBOT_CHANNELS = { drive: 'drive', head: 'head', headlight: 'lights' };
    const ROBOT_ROLES = new Set(['owner', 'mod', 'operator']);
    const CHANNEL_FIELD = { drive: 'drive_at', head: 'head_at', lights: 'lights_at' };
    /** Record one activity stamp; an older `at` for the same channel never replaces a newer one. */
    function stampOperatorActivity(robotId, subject, channel, atMs, source, kind) {
        let bySubject = operatorActivity.get(robotId);
        if (!bySubject) { bySubject = new Map(); operatorActivity.set(robotId, bySubject); }
        const rec = bySubject.get(subject) || { last: null, drive_at: null, head_at: null, lights_at: null };
        const at = iso(atMs);
        const field = CHANNEL_FIELD[channel];
        const channelAt = field ? Date.parse(rec[field]) : NaN;
        if (field && (!Number.isFinite(channelAt) || atMs > channelAt)) rec[field] = at;
        const lastAt = rec.last ? Date.parse(rec.last.at) : NaN;
        if (!Number.isFinite(lastAt) || atMs > lastAt) rec.last = { kind, channel, at, source };
        bySubject.set(subject, rec);
        if (bySubject.size > 256) bySubject.delete(bySubject.keys().next().value);
    }
    function noteOperatorActivity(robotId, subject, kind) {
        if (!subject) return;
        stampOperatorActivity(robotId, subject, channelOf(kind), now(), 'bot', kind);
    }
    /** A tray's p7_commander, strictly checked; anything invalid is ignored and never an error. */
    function robotCommander(sensors) {
        const c = sensors && sensors.p7_commander;
        if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
        if (typeof c.subject !== 'string' || !c.subject || c.subject.length > 200) return null;
        if (!ROBOT_ROLES.has(c.role)) return null;
        const channel = ROBOT_CHANNELS[c.channel];
        if (!channel) return null;
        const atMs = typeof c.at === 'number' ? c.at : typeof c.at === 'string' ? Date.parse(c.at) : NaN;
        if (!Number.isFinite(atMs) || atMs > now() + 5000) return null;
        return { subject: c.subject, channel, atMs, kind: c.channel };
    }
    function operatorActivityOf(robotId) {
        const out = {};
        for (const [subject, rec] of operatorActivity.get(robotId) || []) out[subject] = rec;
        return out;
    }
    async function operatorsState(robotId) {
        const [members, policy] = await Promise.all([domain.operators.list(robotId), domain.operators.policy(robotId)]);
        operatorMembers.set(robotId, new Set(members.map((m) => m.subject)));
        return {
            sole: policy.sole_subject ? { subject: policy.sole_subject, by: policy.sole_by, at: policy.sole_at } : null,
            members: members.map((m) => ({ subject: m.subject, role: m.role, enabled: m.enabled !== false })),
            viewers: members.filter((m) => m.role === 'viewer').length,
            activity: operatorActivityOf(robotId),
            now: iso(now()),
        };
    }
    function sendOperatorsState(robotId) {
        operatorsTimer.delete(robotId);
        operatorsSentAt.set(robotId, now());
        const subs = subsByRobot.get(robotId);
        if (!subs || !subs.size) return;
        operatorsState(robotId).then((state) => {
            for (const sub of [...subs]) if (!sub.watcher) sendFrame(sub, 'operators_state', { operators: state });
        }).catch((e) => log.warn(`[Bot] operators for ${robotId}: ${e.message}`));
    }
    // ── The play-by-play (12-02, Maticus): who did what on the robot, newest first, for the owner, Mods and
    // Operators at the top of the panel. A repeat of the same thing by the same person within 2.5 s is one line with a
    // count (a held stick sends eight a second). In memory, the last 30 a robot; the audit keeps the record.
    const PBP_MAX = 30;
    const playByPlay = new Map();   // robot_id → [{ id, at, subject, name, role, what, count }]
    const pbpTimer = new Map();
    let pbpSeq = 0;
    const PBP_ROLES = new Set(['owner', 'mod', 'operator']);
    function nameOf(conn) {
        const p = conn && conn.principal;
        if (p && (p.name || p.username)) return String(p.name || p.username).slice(0, 40);
        if (p && p.kind === 'guest') return guestName(conn.robotId, p.subject || conn.guestId);
        if (conn && conn.guestId) return guestName(conn.robotId, conn.guestId);
        const known = knownName(conn && conn.subject);
        return known || null;
    }
    // A sign-in without a name (12-03, Maticus: the stream controls' lines read "Someone" while the .bot panel's named
    // him): a Live stream's Drive ticket and a service acting for a person carry only the subject. Network names them
    // (identity.names, cached there five minutes); the lines already written for them are filled in and sent again.
    const NAME_TTL_MS = 10 * 60 * 1000;
    const NAME_RETRY_MS = 60 * 1000;
    const names = new Map();       // subject → { name, at } (name null: Network did not answer; asked again after a minute)
    const naming = new Set();
    // Guests have no name, but each is told apart on a robot: "Guest 1", "Guest 2" in the order they first act (the owner
    // times out the one acting up, not "A guest" among five). The number lasts as long as the guest's id (the socket's
    // life, or a held place's token); it is never an address or anything that names them.
    const guestNumbers = new Map();   // robot_id → { seq, ids: Map(guest id → n) }
    function guestName(robotId, id) {
        if (!id) return 'A guest';
        let book = guestNumbers.get(robotId || '');
        if (!book) { book = { seq: 0, ids: new Map() }; guestNumbers.set(robotId || '', book); }
        let n = book.ids.get(id);
        if (!n) {
            if (book.ids.size >= 500) book.ids.delete(book.ids.keys().next().value);
            n = ++book.seq;
            book.ids.set(id, n);
        }
        return `Guest ${n}`;
    }
    function knownName(subject) {
        const hit = subject ? names.get(subject) : null;
        return hit && hit.name && now() - hit.at < NAME_TTL_MS ? hit.name : null;
    }
    function learnName(subject) {
        if (!identity || typeof subject !== 'string' || !/^usr_/.test(subject) || naming.has(subject)) return;
        const hit = names.get(subject);
        if (hit && now() - hit.at < (hit.name ? NAME_TTL_MS : NAME_RETRY_MS)) return;
        naming.add(subject);
        Promise.resolve().then(() => identity.names([subject])).then((found) => {
            const p = found && found.get(subject);
            const name = p ? String(p.display_name || p.username || '').slice(0, 40) || null : null;
            if (names.size >= 2000 && !names.has(subject)) names.delete(names.keys().next().value);
            names.set(subject, { name, at: now() });
            if (!name) return;
            for (const [robotId, list] of playByPlay) {
                let filled = false;
                for (const e of list) if (e.subject === subject && !e.name) { e.name = name; filled = true; }
                if (filled) queuePlayByPlay(robotId);
            }
        }).catch((e) => {
            names.set(subject, { name: null, at: now() });
            log.warn(`[Bot] play-by-play: no name for a person: ${e.message}`);
        }).finally(() => naming.delete(subject));
    }
    // ── The stage (server/stage; design ~/openvibe/research-2026-12-03/stage.md): its elements and its game ─────────
    let stage = null;
    /** Who a socket is to the stage's game: a signed-in person by their subject, a guest by this socket's own id. */
    function stageViewer(conn) {
        if (!conn || !conn.robotId) return null;
        const timeouts = domain && domain.moderation ? domain.moderation.list(conn.robotId) : {};
        if (conn.watcher) {
            if (!conn.guestId) conn.guestId = `guest:${prefixedId('g', now()).slice(-12)}`;
            const id = conn.guestId;
            return { conn, robotId: conn.robotId, playerId: id, get name() { return guestName(conn.robotId, id); }, guest: true, role: 'watcher', signedIn: false, timedOut: !!(timeouts && timeouts[id]) };
        }
        return { conn, robotId: conn.robotId, playerId: conn.subject || null, get name() { return nameOf(conn) || 'Someone'; }, guest: false, role: conn.role, signedIn: !!conn.subject, timedOut: !!(timeouts && timeouts[conn.subject]) };
    }
    function stageReadToken(robotId) {
        const seq = (stageReadSeq.get(robotId) || 0) + 1;
        stageReadSeq.delete(robotId);
        stageReadSeq.set(robotId, seq);
        if (stageReadSeq.size > 5000) stageReadSeq.delete(stageReadSeq.keys().next().value);
        return seq;
    }
    const stageReadCurrent = (robotId, token) => stageReadSeq.get(robotId) === token;
    function sendStage(conn) {
        if (!stage || !conn.robotId) return undefined;
        const v = stageViewer(conn);
        const robotId = conn.robotId;
        return stage.attach(robotId).then(async () => {
            // Give the game the current robot state as soon as a viewer opens the stage (the next broadcast refreshes it).
            if (stage && typeof stage.robotChanged === 'function') {
                const token = stageReadToken(robotId);
                const ctx = await robotStateContext(robotId).catch(() => null);
                if (ctx && stageReadCurrent(robotId, token) && stage && typeof stage.robotChanged === 'function') stage.robotChanged(robotId, publicRobotView(ctx.state, ctx.profile));
            }
            const f = await stage.frameFor(robotId, v);
            if (f && (f.elements.length || f.game)) sendFrame(conn, 'stage', f);
        }).catch((e) => log.warn(`[Bot] stage: ${e.message}`));
    }
    function onStageMessage(conn, msg) {
        if (!stage || !conn.robotId) return sendError(conn, 'bot.not_joined', 'join a robot first');
        const viewer = stageViewer(conn);
        const id = msg.id != null ? String(msg.id).slice(0, 64) : null;
        const reply = (r) => sendFrame(conn, 'stage_result', { id, ok: r.ok !== false, ...(r.error ? { error: r.error } : {}) });
        // A poll: a vote from anyone who sees it; close, open or reset from the owner and Mods.
        if (msg.type === 'stage_vote' || msg.type === 'stage_poll') {
            const tool = msg.type === 'stage_poll';
            return Promise.resolve(tool ? stage.pollTool(viewer, msg) : stage.vote(viewer, msg)).then((r) => {
                if (r.quiet) return;
                reply(r);
                if (r.ok && tool) noteAction(conn.robotId, { subject: viewer.playerId, name: viewer.name, role: conn.role, what: `${String(msg.action).slice(0, 8) === 'reset' ? 'resets' : `${String(msg.action).slice(0, 8)}s`} a poll` });
            }).catch((e) => { log.warn(`[Bot] stage poll: ${e.message}`); reply({ ok: false, error: 'That did not work: try again.' }); });
        }
        const owner = msg.type === 'stage_owner';
        const r = owner ? stage.owner(viewer, msg, reply) : stage.input(viewer, msg, reply);
        if (!r.ok) return r.quiet ? undefined : reply(r);
        // The play-by-play: who joined, and the owner's tools (a tap is not a line; a time-out still stops it).
        const type = String((msg.input && msg.input.type) || '');
        if (owner) noteAction(conn.robotId, { subject: viewer.playerId, name: viewer.name, role: conn.role, what: `uses the game's ${String(msg.action).slice(0, 24)}` });
        else if (type === 'join') noteAction(conn.robotId, { subject: viewer.playerId, name: viewer.name, role: viewer.guest ? 'crowd' : conn.role, what: 'joins the game' });
        return undefined;
    }

    function noteAction(robotId, { subject, name, role, kind, value, what }) {
        if (!robotId) return;
        if (!name) name = knownName(subject);
        if (!name) learnName(subject);
        const words = what || describeAction(kind, value);
        let list = playByPlay.get(robotId);
        if (!list) { list = []; playByPlay.set(robotId, list); }
        const t = now();
        const last = list[0];
        if (last && last.subject === subject && last.what === words && t - Date.parse(last.at) < 2500) {
            last.at = iso(t); last.count += 1;
        } else {
            list.unshift({ id: ++pbpSeq, at: iso(t), subject: subject || null, name: name || null, role: role || null, what: words, count: 1 });
            if (list.length > PBP_MAX) list.length = PBP_MAX;
        }
        queuePlayByPlay(robotId);
    }
    function playByPlayFrame(robotId) {
        return { entries: playByPlay.get(robotId) || [], timeouts: domain.moderation ? domain.moderation.list(robotId) : {}, now: iso(now()) };
    }
    function sendPlayByPlay(robotId) {
        pbpTimer.delete(robotId);
        const subs = subsByRobot.get(robotId);
        if (!subs || !subs.size) return;
        const frame = playByPlayFrame(robotId);
        for (const sub of [...subs]) if (!sub.watcher && PBP_ROLES.has(sub.role)) sendFrame(sub, 'play_by_play', frame);
    }
    /** At most four a second. */
    function queuePlayByPlay(robotId) {
        if (pbpTimer.has(robotId)) return;
        const t = setTimeout(() => sendPlayByPlay(robotId), 250);
        if (t.unref) t.unref();
        pbpTimer.set(robotId, t);
    }
    /** `moderate`: the owner or a Mod times a person out (minutes 1, 10 or 60; 0 ends it) from the play-by-play. */
    async function onModerate(conn, msg) {
        if (!conn.robotId) return sendError(conn, 'bot.not_joined', 'join a robot first');
        const reply = (ok, fields = {}) => sendFrame(conn, 'moderate_result', { id: msg.id != null ? String(msg.id).slice(0, 64) : null, ok, ...fields });
        try {
            const r = await domain.moderation.timeOut({ robotId: conn.robotId, actorSubject: conn.subject, subject: msg.subject, minutes: msg.minutes });
            if (r.until && r.crowd) crowd.kick(conn.robotId, r.subject, r.minutes * 60000);
            const target = [...(playByPlay.get(conn.robotId) || [])].find((e) => e.subject === r.subject);
            noteAction(conn.robotId, { subject: conn.subject, name: nameOf(conn), role: conn.role, what: r.until ? `timed out ${target && target.name ? target.name : 'someone'} for ${r.minutes} min` : `ended the time-out of ${target && target.name ? target.name : 'someone'}` });
            broadcast(conn.robotId);
            return reply(true, r);
        } catch (e) {
            return reply(false, { code: e.code || 'bot.forbidden', reason: e.detail || e.message });
        }
    }

    /** Activity is broadcast at most twice a second; a real authority change forces one at once. */
    function queueOperatorsState(robotId, force = false) {
        if (force) {
            const pending = operatorsTimer.get(robotId);
            if (pending) { clearTimeout(pending); operatorsTimer.delete(robotId); }
            return sendOperatorsState(robotId);
        }
        const since = now() - (operatorsSentAt.get(robotId) || 0);
        if (since >= 500) return sendOperatorsState(robotId);
        if (!operatorsTimer.has(robotId)) {
            const t = setTimeout(() => sendOperatorsState(robotId), Math.max(0, 500 - since));
            if (t.unref) t.unref();
            operatorsTimer.set(robotId, t);
        }
        return undefined;
    }

    // ── Display-only drive/head input and stage updates ──────────────────────────────────────────────
    // Kept in memory per robot: the latest accepted drive command (zeroed 500 ms after the last input) and the
    // latest head tilt (held until moved again). Neither holds a person, subject or device id.
    function driveOf(robotId) {
        const s = driveInputs.get(robotId);
        if (!s || now() >= s.until) return zeroDrive();
        return { x: s.x, y: s.y, left: s.left, right: s.right, at: s.at };
    }
    function headOf(robotId) {
        const h = headInputs.get(robotId);
        return h ? { value: h.value, at: h.at } : zeroHead();
    }
    function noteDrive(robotId, value, profile) {
        if (!robotId) return;
        const t = now();
        const d = displayDrive(value, profile);
        const prev = driveInputs.get(robotId);
        if (prev && prev.timer) clearTimeout(prev.timer);
        const entry = { ...d, at: t, until: t + DRIVE_ZERO_MS, timer: null };
        entry.timer = setTimeout(() => {
            if (driveInputs.get(robotId) !== entry) return;
            driveInputs.delete(robotId);
            queueStageUpdate(robotId);
        }, DRIVE_ZERO_MS);
        if (entry.timer.unref) entry.timer.unref();
        driveInputs.set(robotId, entry);
        queueStageUpdate(robotId);
    }
    function clearDrive(robotId) {
        const cur = driveInputs.get(robotId);
        if (!cur) return;
        if (cur.timer) clearTimeout(cur.timer);
        driveInputs.delete(robotId);
        queueStageUpdate(robotId);
    }
    function noteHead(robotId, value) {
        if (!robotId) return;
        headInputs.set(robotId, { value, at: now() });
        queueStageUpdate(robotId);
    }
    /** Broadcast a drive/head change to the robot's subscribers (the stage and every panel), at most 20 a second. */
    function queueStageUpdate(robotId) {
        if (!robotId) return;
        let q = stageUpdateAt.get(robotId);
        if (!q) { q = { last: 0, timer: null }; stageUpdateAt.set(robotId, q); }
        if (q.timer) return;
        const since = now() - q.last;
        if (since >= STAGE_UPDATE_GAP_MS) {
            q.last = now();
            broadcast(robotId);
            return;
        }
        q.timer = setTimeout(() => {
            q.timer = null;
            q.last = now();
            broadcast(robotId);
        }, STAGE_UPDATE_GAP_MS - since);
        if (q.timer.unref) q.timer.unref();
    }
    /** The public robot object a stage game gets as ctx.robot: exactly publicState(), no queue/subject/profile. */
    function publicRobotView(state, profile) {
        const pub = publicState(state, readoutKeys(profile));
        const sensors = pub.telemetry && pub.telemetry.sensors && typeof pub.telemetry.sensors === 'object' ? pub.telemetry.sensors : {};
        return {
            online: !!pub.online, latency_ms: pub.latency_ms ?? null, battery: pub.battery ?? null,
            battery_percent: pub.battery_percent ?? null, ready: pub.ready ?? null, sensors, drive: pub.drive, head: pub.head,
        };
    }
    async function robotStateContext(robotId, subjectForQueue = null) {
        // The device's state is read before the first await, so each broadcast carries the frame that caused it
        // (two telemetry frames with events back to back are both delivered, not the second one twice).
        const conn = deviceForRobot(robotId);
        const online = !!(conn && conn.online);
        const telemetry = online && conn.telemetry ? conn.telemetry : null;
        const battery = online && conn.batterySmoothed != null ? conn.batterySmoothed : batteryFraction(telemetry);
        const live = {
            latency_ms: online ? (conn.rttMs != null ? conn.rttMs : null) : null,
            battery,
            battery_percent: batteryPercentOf(battery),
            telemetry,
            status: online && conn.status ? conn.status : null,
        };
        const robot = await domain.robots.get(robotId);
        const profile = robot ? await profileFor(robot) : null;
        const state = {
            robot_id: robotId, online,
            ...live,
            ready: robotReport(conn, profile),
            drive: driveOf(robotId),
            head: headOf(robotId),
            queue: null,
        };
        if (robot && robot.access_policy === 'queue') state.queue = await domain.queue.state(robotId, subjectForQueue);
        return { state, profile };
    }
    async function robotState(robotId, subjectForQueue = null) {
        return (await robotStateContext(robotId, subjectForQueue)).state;
    }
    /**
     * What a watcher may see: online, latency, battery, readiness, the readouts' sensor values and the display-only
     * drive/head input. Never the queue, a subject, the device's ids, its status or the rest of its telemetry.
     */
    function publicState(state, readouts) {
        const t = state.telemetry;
        const sensors = t && t.sensors && typeof t.sensors === 'object' ? t.sensors : {};
        const picked = {};
        for (const k of readouts) if (Object.prototype.hasOwnProperty.call(sensors, k)) picked[k] = sensors[k];
        // The tray's battery reading (and its `at`/`unverified` freshness) rides along so the panel can say
        // "read at connect" or "updated 12s ago" to a watcher too. It is a reading, never a command.
        if (sensors.p7_battery !== undefined) picked.p7_battery = sensors.p7_battery;
        // A simulated rover's pose and lights draw its camera (public/sim-view.js); a real device has no `sim`.
        const sim = t && t.sim && typeof t.sim === 'object' && t.sim.pose ? simView(t.sim) : null;
        const d = state.drive && typeof state.drive === 'object' ? state.drive : {};
        const h = state.head && typeof state.head === 'object' ? state.head : {};
        const battery = state.battery != null ? state.battery : null;
        return {
            robot_id: state.robot_id, online: state.online,
            latency_ms: state.latency_ms, battery,
            battery_percent: state.battery_percent != null ? state.battery_percent : batteryPercentOf(battery),
            // Whether it can move now and the settings in effect (no person's name or id): a viewer sees why it waits.
            ready: state.ready || null,
            drive: { x: d.x || 0, y: d.y || 0, left: d.left || 0, right: d.right || 0, at: d.at != null ? d.at : null },
            head: { value: h.value || 0, at: h.at != null ? h.at : null },
            telemetry: t ? { sensors: picked, ...(sim ? { sim } : {}) } : null,
        };
    }
    function broadcast(robotId) {
        const subs = subsByRobot.get(robotId);
        if (!subs || !subs.size) return;
        // Each broadcast is a newer snapshot for this robot. A frame's async read can finish out of order (PostgreSQL
        // profile reads especially); if a newer broadcast has started meanwhile, this older one must not send or hand
        // the stage an older ctx.robot after it.
        const seq = (broadcastSeq.get(robotId) || 0) + 1;
        broadcastSeq.delete(robotId);
        broadcastSeq.set(robotId, seq);
        if (broadcastSeq.size > 5000) broadcastSeq.delete(broadcastSeq.keys().next().value);
        const current = () => broadcastSeq.get(robotId) === seq;
        let watched = null;   // one state for every watcher and the stage (no subject, no queue view)
        const watchedState = () => (watched ||= robotStateContext(robotId));
        if (stage && typeof stage.robotChanged === 'function') {
            const stageToken = stageReadToken(robotId);
            watchedState().then(({ state, profile }) => {
                if (!current() || !stageReadCurrent(robotId, stageToken)) return;
                if (stage && typeof stage.robotChanged === 'function') stage.robotChanged(robotId, publicRobotView(state, profile));
            }).catch(() => {});
        }
        for (const sub of [...subs]) {
            // A guest in line sees the public state and their own place in it (never anyone else's).
            if (sub.watcher && sub.guestTurn) {
                robotState(robotId, sub.guestId).then((state) => {
                    if (!current()) return;
                    sendFrame(sub, 'robot_state', { state: { ...publicState(state, sub.readouts), queue: state.queue } });
                }).catch(() => {});
                continue;
            }
            if (sub.watcher) {
                watchedState().then(({ state }) => {
                    if (!current()) return;
                    sendFrame(sub, 'robot_state', { state: publicState(state, sub.readouts) });
                }).catch(() => {});
                continue;
            }
            robotState(robotId, sub.subject).then((state) => {
                if (!current()) return;
                sendFrame(sub, 'robot_state', { state });
            }).catch(() => {});
        }
    }

    function checkHeartbeats() {
        // A relay never outlives its grant token; an agent task nobody answered is forgotten after an hour.
        const at = now();
        for (const session of [...relays.values()]) if (at >= session.expiresAt) closeRelay(session, 'expired');
        for (const [taskId, task] of agentTasks) if (at - task.at > 3_600_000) agentTasks.delete(taskId);
        for (const conn of [...deviceConns.values()]) {
            if (conn.node && now() > conn.node.reauthBy) {
                // The Link token lapsed with no valid reauth: the machine must authenticate again.
                try { conn.ws.close(4002, 'reauth required'); } catch { /* gone */ }
                dropDevice(conn);
                continue;
            }
            if (conn.online && now() - conn.lastHeartbeat > offlineAfterMs) {
                conn.online = false;
                reportOnline(conn, false);
                for (const robotId of deviceRobotIds(conn.device)) broadcast(robotId);
            }
        }
    }

    timers.push(setInterval(() => { try { checkHeartbeats(); } catch (e) { log.warn(`[Bot] heartbeat: ${e.message}`); } }, Math.max(200, Math.floor(config.device.heartbeatMs / 2))));
    for (const t of timers) if (t.unref) t.unref();

    return {
        bindDomain(d) {
            domain = d;
            d.queue.onHandoff(haltForTurn);
            if (d.queue.dropGuests) d.queue.dropGuests().then((n) => { if (n) log.log(`[Bot] ${n} guest places from before this start left the line`); }).catch((e) => log.warn(`[Bot] guest places: ${e.message}`));
            if (d.queue.onTurnStart) d.queue.onTurnStart(yourTurn);
            // A turn that ends, is left or pauses for an owner takeover, and one that resumes, repaints every panel now
            // (after the halt has gone), not at the next sweep.
            d.queue.onHandoff((robotId) => setImmediate(() => broadcast(robotId)));
            if (d.queue.onResume) d.queue.onResume((robotId) => setImmediate(() => broadcast(robotId)));
        },
        bindJobs(j) { jobs = j; },
        /** The stage's games (server/stage/games.js) and what they need from the hub. */
        bindStage(s) { stage = s; },
        stageHub() {
            return {
                send: (conn, type, fields) => sendFrame(conn, type, fields),
                subscribers: (robotId) => [...(subsByRobot.get(robotId) || [])],
                viewerOf: (conn) => stageViewer(conn),
            };
        },
        async stageOpen(robotId) { return !!(stage && await stage.open(robotId)); },
        /** The Stage editor's Robot data picker: the same public state a stage view gets and the profile's readout keys. */
        async stageRobot(robotId) {
            const { state, profile } = await robotStateContext(robotId);
            const sensors = readoutKeys(profile);
            return { state: publicState(state, sensors), sensors };
        },
        handleUpgrade, attachSim, detachSim,
        /**
         * Who has a screen right now (Desks plan D4): whether a person is using it (their input holds agents off it for
         * BOT_PERSON_TURN_MS after each action) and when they last did. An agent that handed a desk to its person waits
         * for them to take it, then to stop, before it goes on.
         */
        deskTurn(deviceId, desk) {
            const key = `${deviceId}|${desk}`;
            const last = personLast.get(key) || null;
            return { person_driving: (personTurns.get(key) || 0) > now(), last_person_at: last ? new Date(last).toISOString() : null };
        },
        /** A one-time ticket for the embedded panel's Drive (POST /panel/:id/ticket), or null. */
        issueControlTicket(principal, robotId) { return tickets.issue(principal, robotId); },
        /** A guest's name on a robot ("Guest 2"), the same one the play-by-play shows. */
        guestName(robotId, id) { return guestName(robotId, id); },
        /** Crowd control: the last tick's telemetry for a robot (people steering, the pull, the style), or null. */
        crowdTelemetry(robotId) { return crowd.telemetry(robotId); },
        /** Crowd control, for the owner and Mods: who holds a recent drive, newest first ([{ who, at, inputs }]). */
        crowdPeople(robotId) { return crowd.people(robotId); },
        /** Crowd control: whether guests (watchers, signed out) may steer this crowd robot; off when it connects. */
        crowdGuests(robotId, on) { if (on !== undefined) setCrowdGuests(robotId, !!on); return crowdGuests.has(robotId); },
        /** Crowd control: take someone out of the crowd for `minutes` (their drive goes now). → true when kicked */
        crowdKick(robotId, subject, minutes) { return crowd.kick(robotId, subject, Math.round(minutes * 60000)); },
        /** People's own mixers (stage 3): the QuickJS runner (check, replay) and the robot's recorded crowd inputs. */
        crowdCustom: crowdCustom,
        crowdRecording(robotId) { return crowd.recording(robotId); },
        /** A robot's mixer was saved, removed or is no longer used: drop its loaded code and state. */
        crowdForgetMixer(robotId, mixerId) { for (const k of crowdKeys(robotId, mixerId)) crowdCustom.forget(k); },
        isOnline, deviceState, sendToDevice, drivingDeviceOf, sendToRobotDevices, broadcast, closeDevice, robotState, refreshConfig, closeWatchers, dropSubject, operatorCommand,
        speak,
        operatorActivity: operatorActivityOf,
        machineCommand, machineScreen, computerOf, machineChanged,
        // Network's grant relay and agent tasks (Contracts 0.409.0): close every relay under a revoked grant, and
        // hand an agent.task to the machine it names.
        revokeGrant, deliverAgentTask, relayCount: () => relays.size,
        // Real devices only: a simulator is not a machine anyone runs.
        onlineCount() { let n = 0; for (const c of deviceConns.values()) if (c.online && !c.sim) n++; return n; },
        protectedSessions() {
            const at = now();
            const protectedRobots = new Set();
            for (const [robotId, set] of subsByRobot) {
                const hasOperator = [...set].some((c) => !c.watcher && c.robotId === robotId && c.ws.readyState === OPEN);
                if ((hasOperator && at - (lastRobotCommandAt.get(robotId) || 0) < 120_000) || (movementLeaseUntil.get(robotId) || 0) > at) protectedRobots.add(robotId);
            }
            for (const [robotId, until] of movementLeaseUntil) if (until > at) protectedRobots.add(robotId);
            return protectedRobots.size;
        },
        devices() { return [...deviceConns.values()].filter((c) => !c.sim).map((c) => ({ device_id: c.device.id, online: c.online })); },
        async close() {
            closed = true;
            for (const t of timers) clearInterval(t);
            await crowdCustom.close().catch(() => {});
            if (stage) await stage.close().catch(() => {});
            // A command the device never acked settles as `expired` before the hub forgets it, so every HTTP
            // request waiting on operatorCommand gets exactly one answer instead of hanging until the process dies.
            for (const p of pendingCmds.values()) {
                if (p.timer) clearTimeout(p.timer);
                inflight.delete(p.key);
                cacheResult(p.key, { result: 'expired', reason: 'the server closed before the device acknowledged' });
                sendFrame(p.conn, 'command_result', { id: p.opId, result: 'expired', reason: 'the server closed before the device acknowledged' });
            }
            pendingCmds.clear();
            inflight.clear();
            // 1012 Service Restart (RFC 6455's registry), not 1001 Going Away: Bot stops only to start again (a deploy takes
            // about a second), so every client should reconnect at once and then back off. LOOI's node read the old 1001
            // as link_lost and stayed down after a deploy on 2026-11-10 at 12:24:05 UTC.
            // Then wait (at most CLOSE_HANDSHAKE_MS) for each client's close in reply before the process goes on to exit:
            // a process that exits with the client's frames unread resets the connection, and a reset can lose the
            // close frame on the way, so the device saw "no close frame" instead of 1012 (Maticus, 11-12). A client that
            // does not answer in time is dropped as before.
            const sockets = [...new Set([
                ...[...deviceConns.values()].map((c) => c.ws),
                ...[...subsByRobot.values()].flatMap((set) => [...set].map((c) => c.ws)),
                ...[...watchConns].map((c) => c.ws),
            ])].filter(Boolean);
            const answered = sockets.map((ws) => new Promise((resolve) => {
                if (ws.readyState === 3 || typeof ws.once !== 'function') resolve();
                else ws.once('close', () => resolve());
                try { ws.close(1012, 'restarting: reconnect now'); } catch { resolve(); }
            }));
            deviceConns.clear(); subsByRobot.clear(); watchConns.clear(); watchersByAddr.clear();
            if (answered.length) {
                let timer = null;
                await Promise.race([Promise.all(answered), new Promise((r) => { timer = setTimeout(r, CLOSE_HANDSHAKE_MS); })]);
                clearTimeout(timer);
                for (const ws of sockets) { if (ws.readyState !== 3 && typeof ws.terminate === 'function') { try { ws.terminate(); } catch { /* gone */ } } }
            }
            await Promise.all([
                new Promise((r) => deviceWss.close(r)), new Promise((r) => controlWss.close(r)), new Promise((r) => watchWss.close(r)),
            ]).catch(() => {});
        },
    };
}

module.exports = { createRealtime, ACCESS_COOKIE, describeAction, readoutKeys, SENSOR_KEYS, computerSummary, aiMeterMeta };
