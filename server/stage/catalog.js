'use strict';
/**
 * The stage's catalog (design ~/openvibe/research-2026-12-03/stage.md): the kinds of element a stream's owner (or their
 * agent) puts on a stage, what each one's props may hold, where it is placed, and the checked shape of a game's view.
 * Nothing here runs code: a binding names a value, a button names an action, and Bot checks both when they are used.
 *
 *   KINDS                          the catalog, for the editor, the API and agents (stage.element@1)
 *   cleanElement(body, partial?)   → { kind, name, props, place, visible, enabled } or throws BotError 422
 *   cleanSettings(s)               → a game's rules: { max_players, tap_ms, guests }
 *   cleanView(view)                → the view every viewer draws (stage.view@1), clamped; never trusted as sent
 *   bindingsOf(text)               → the {names} a text uses
 *   cleanCharacter(s, { art })     → one character's look (a sheet, or drawn: shrimp, shape, glyph or parts)
 *   cleanTools / cleanEffects / cleanInput / cleanArt   → a game's own declarations (meta), checked
 *
 * The stage kit (the owner, 12-03: "anyone can make completely custom stuff using the same system as Shrimp Quest"):
 * nothing here is a shrimp's. A game declares its characters' art (meta.art: drawn bodies and vector parts), its owner
 * tools (meta.tools), what its events look like (meta.effects) and how viewers play (meta.input: taps, aiming, keys);
 * its view draws sprites, dots, shapes and words. Shrimp Quest is one game made of these, like any other.
 */
const { BotError, storable } = require('../util');

const bad = (msg) => new BotError(422, 'bot.invalid_element', msg);

// A value an element can show: the game's own numbers, the stage's counts, the robot's telemetry.
// game.you.* is the viewer's own (each viewer reads their own line of the game's view.players).
const BINDING = /^(game\.(hud\.[A-Za-z0-9_]{1,32}|you\.[A-Za-z0-9_]{1,32}|board\.[A-Za-z0-9_]{1,32}|players)|stage\.(viewers|players)|poll\.[A-Za-z0-9_]{1,40}\.(total|leader|leader_votes)|robot\.[A-Za-z0-9_.]{1,64})$/;
// The robot's public-state paths the Stage editor's Robot data picker lists (and its game-code help as ctx.robot.*):
// core state, readiness, latest drive/head input. Declared sensor readouts (robot.sensors.<key>, from the profile's
// telemetry widgets through server/realtime.js readoutKeys/SENSOR_KEYS) are added per robot by robotPaths(). ready.why
// is null when the robot is ready to move; there is no separate ready.ok in the public state.
const ROBOT_PATHS = Object.freeze([
    Object.freeze({ path: 'robot.online', group: 'Robot', label: 'Online', words: 'the device is connected (true or false)' }),
    Object.freeze({ path: 'robot.latency_ms', group: 'Robot', label: 'Link latency', words: 'the round trip to the device, in ms' }),
    Object.freeze({ path: 'robot.battery', group: 'Robot', label: 'Battery', words: 'the reading, 0 to 1' }),
    Object.freeze({ path: 'robot.battery_percent', group: 'Robot', label: 'Battery %', words: 'the reading, 0 to 100' }),
    Object.freeze({ path: 'robot.ready.why', group: 'Robot', label: 'Ready: why', words: 'null when ready, else offline, stop, link_down, not_armed or remote_off' }),
    Object.freeze({ path: 'robot.ready.armed', group: 'Robot', label: 'Armed', words: 'the robot reports its driver is armed' }),
    Object.freeze({ path: 'robot.ready.stop', group: 'Robot', label: 'Stop latched', words: 'the robot reports its Stop' }),
    Object.freeze({ path: 'robot.ready.remote', group: 'Robot', label: 'Remote driving', words: 'the robot reports remote drivers may move it' }),
    Object.freeze({ path: 'robot.ready.link', group: 'Robot', label: 'Device link', words: 'up, connecting or down' }),
    Object.freeze({ path: 'robot.ready.reported', group: 'Robot', label: 'Reported', words: 'the robot sent its own report' }),
    Object.freeze({ path: 'robot.ready.yaw_from_center', group: 'Robot', label: 'Head yaw', words: 'degrees from centre (LOOI)' }),
    Object.freeze({ path: 'robot.ready.yaw_center_set', group: 'Robot', label: 'Centre set', words: 'whether the head centre is set (LOOI)' }),
    Object.freeze({ path: 'robot.ready.orientation', group: 'Robot', label: 'Orientation', words: 'portrait or landscape (LOOI)' }),
    Object.freeze({ path: 'robot.drive.x', group: 'Drive', label: 'Stick sideways', words: 'latest accepted drive, -1 to 1 (right is +)' }),
    Object.freeze({ path: 'robot.drive.y', group: 'Drive', label: 'Stick forward', words: 'latest accepted drive, -1 to 1 (forward is +)' }),
    Object.freeze({ path: 'robot.drive.left', group: 'Drive', label: 'Left throttle', words: 'latest accepted drive, -1 to 1' }),
    Object.freeze({ path: 'robot.drive.right', group: 'Drive', label: 'Right throttle', words: 'latest accepted drive, -1 to 1' }),
    Object.freeze({ path: 'robot.drive.at', group: 'Drive', label: 'Drive at', words: 'when the latest drive was accepted, or null while zeroed' }),
    Object.freeze({ path: 'robot.head.value', group: 'Head', label: 'Head tilt', words: 'latest accepted head tilt, -1 down to 1 up' }),
    Object.freeze({ path: 'robot.head.at', group: 'Head', label: 'Head at', words: 'when that head command was accepted, or null' }),
]);
/** Every robot.<path> the Robot data picker lists: ROBOT_PATHS plus one robot.sensors.<key> per declared sensor key. */
function robotPaths(sensorKeys = []) {
    const out = [...ROBOT_PATHS];
    const seen = new Set(out.map((p) => p.path));
    for (const raw of Array.isArray(sensorKeys) ? sensorKeys : []) {
        const key = String(raw || '');
        if (!/^[A-Za-z0-9_]{1,32}$/.test(key)) continue;
        const path = `robot.sensors.${key}`;
        if (seen.has(path)) continue;
        seen.add(path);
        out.push(Object.freeze({ path, group: 'Sensors', label: key.replace(/_/g, ' '), words: 'readout this robot\'s profile declares' }));
    }
    return out;
}
// What a button does: a game's own action (owner tools are the owner's and Mods'), or a viewer input to the game.
const ACTION = /^(game\.owner|game\.input)$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const ASSET = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9_-]{1,32}$/;

const KINDS = Object.freeze({
    game: { label: 'Game', words: 'A game played over the whole video: every viewer sees the same world, Bot runs it.', overlay: 'full', props: ['template', 'settings', 'styles', 'options', 'sounds', 'controls'] },
    text: { label: 'Text', words: 'Words over the stream, with live values in {braces}: "{game.hud.shrimp} shrimp in the tank".', props: ['text', 'size', 'color', 'align', 'background'] },
    stat: { label: 'Stat', words: 'A label and one live value, big.', props: ['label', 'value', 'unit', 'color'] },
    meter: { label: 'Meter', words: 'A bar between two numbers, filled by a live value.', props: ['label', 'value', 'min', 'max', 'color'] },
    image: { label: 'Image', words: 'A picture you uploaded (PNG, WebP or GIF).', props: ['asset', 'alt', 'fit'] },
    button: { label: 'Button', words: 'A press: a game action for viewers, or an owner tool (drop food, reset).', props: ['label', 'action', 'name', 'args', 'who', 'color', 'chat'] },
    leaderboard: { label: 'Leaderboard', words: 'A game\'s ranking, live: the biggest shrimp, the top scores.', props: ['board', 'title', 'rows', 'value_label', 'color'] },
    timer: { label: 'Timer', words: 'A countdown to a moment, a stopwatch from one, or the clock.', props: ['mode', 'to', 'since', 'label', 'done'] },
    goal: { label: 'Goal', words: 'Progress toward a number: a bar, the count and the target.', props: ['label', 'value', 'target', 'unit', 'color'] },
    ticker: { label: 'Ticker', words: 'Words that scroll across, with live values in {braces}.', props: ['text', 'speed'] },
    shape: { label: 'Shape', words: 'A box, a frame or a band of colour, to lay things out on.', props: ['fill', 'fill_to', 'opacity'] },
    rule: { label: 'Rule', words: 'Something the stage does by itself: every few minutes, at a time each day, or when a number crosses a line.', overlay: 'none', props: ['trigger', 'actions', 'note'] },
    poll: { label: 'Poll', words: 'A question viewers vote on, counted live on the stream.', props: ['question', 'choices', 'who', 'results', 'chat'] },
    // Your own element (12-04, "a modular, moddable system"): its code is HTML (with <style> and <script>) drawn in a
    // sealed frame (server/stage/mod.js): no network, no cookies, nothing of the page around it; it gets the live values
    // it names and may press only the game actions its owner allows.
    mod: { label: 'Custom', words: 'Your own HTML, CSS and script, drawn in a sealed box over the stream: it gets the live values you name and can press the game actions you allow; it reaches nothing on the network.', props: ['title', 'values', 'presses'] },
    // Live's own Elements (the Viewer Deck: buttons, channel points) over the stream. Live hands the overlay the deck and
    // does every press as the viewer (OpenVibe.Live public/js/bot-embed.js); off Live it shows nothing.
    deck: { label: 'Viewer Deck', words: 'Your OpenVibe.Live channel\'s elements (its Viewer Deck: buttons, channel points), pressed over the stream. On Live only.', props: ['title', 'layout', 'only', 'notes'] },
});
const NO_STYLE = new Set(['game', 'rule']);
const FONTS = ['system', 'rounded', 'serif', 'mono', 'display'];
const ANIMATIONS = ['none', 'fade', 'pop', 'slide', 'pulse', 'float', 'glow'];
const OPS = ['>', '>=', '<', '<=', '=', '!=', 'set', 'empty'];
const CHAT_WORD = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
/** An answer as a chat word: "Algae wafer" → algaewafer (and its first word, algae, when no other answer has it). */
const chatSlug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const VISIBLE = new Set(['everyone', 'signed_in', 'owner']);

const num = (v, lo, hi, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
function str(v, field, max, { required = false } = {}) {
    if (v == null || v === '') { if (required) throw bad(`${field} is needed`); return ''; }
    if (typeof v !== 'string' && typeof v !== 'number') throw bad(`${field} must be text`);
    const s = storable(v).trim();
    if (s.length > max) throw bad(`${field} must be at most ${max} characters`);
    if (required && !s) throw bad(`${field} is needed`);
    return s;
}
function binding(v, field) {
    const s = str(v, field, 80);
    if (s && !BINDING.test(s)) throw bad(`${field} must name a value like game.hud.food, game.players, stage.viewers or robot.battery`);
    return s;
}
/** The {names} a text uses; each one must be a binding. */
function bindingsOf(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/\{([^{}]{1,80})\}/g)) out.push(m[1].trim());
    return out;
}

function box(o, full) {
    const b = full ? { x: 0, y: 0, w: 1, h: 1, z: num(o.z, 0, 9, 0) } : {
        x: num(o.x, 0, 0.98, 0.02), y: num(o.y, 0, 0.98, 0.02), w: num(o.w, 0.04, 1, 0.24), h: num(o.h, 0.03, 1, 0.1), z: num(o.z, 0, 9, 1),
    };
    b.x = Math.min(b.x, 1 - b.w); b.y = Math.min(b.y, 1 - b.h);
    return b;
}
function cleanPlace(p, kind) {
    const full = KINDS[kind] && KINDS[kind].overlay === 'full';
    // A game covers the whole video unless the owner keeps it to a part (one camera of a grid): its play area, at
    // least a fifth of the video each way, under every other element.
    const o = (p && p.overlay) || {};
    const area = kind === 'game' && ((Number(o.w) > 0 && Number(o.w) < 1) || (Number(o.h) > 0 && Number(o.h) < 1));
    const overlay = area ? { ...box({ ...o, w: Math.max(0.2, Number(o.w) || 1), h: Math.max(0.2, Number(o.h) || 1) }, false), z: 0 } : box(o, full);
    const panel = { order: Math.round(num(p && p.panel && p.panel.order, 0, 999, 100)), show: !(p && p.panel && p.panel.show === false) };
    const out = { overlay, panel, on_stream: !(p && p.on_stream === false) };
    // On a phone (a video under 560 px wide) an element may sit elsewhere: its own box.
    if (!full && p && p.phone && typeof p.phone === 'object') out.phone = box(p.phone, false);
    // Shown only while a live value says so: { value: a binding, op, than }.
    if (p && p.when && typeof p.when === 'object' && p.when.value) {
        const value = binding(p.when.value, 'when.value');
        const op = OPS.includes(p.when.op) ? p.when.op : 'set';
        const than = typeof p.when.than === 'number' && Number.isFinite(p.when.than) ? p.when.than : str(p.when.than, 'when.than', 40);
        out.when = { value, op, ...(op === 'set' || op === 'empty' ? {} : { than }) };
    }
    return out;
}

/** Any element's look (not a game's): font, size, weight, colours, backing, border, corners, padding, shadow, opacity,
 *  alignment and how it moves. Every field optional; nothing set is the kind's own look. */
function cleanStyle(s) {
    if (!s || typeof s !== 'object') return {};
    const o = {};
    if (FONTS.includes(s.font)) o.font = s.font;
    if (s.size !== undefined) o.size = num(s.size, 0.5, 4, 1);
    if ([400, 600, 800].includes(Number(s.weight))) o.weight = Number(s.weight);
    for (const k of ['color', 'bg', 'border']) if (COLOR.test(String(s[k] || ''))) o[k] = s[k];
    if (s.bg_opacity !== undefined) o.bg_opacity = num(s.bg_opacity, 0, 1, 0.45);
    if (s.border_width !== undefined) o.border_width = Math.round(num(s.border_width, 0, 6, 0));
    if (s.radius !== undefined) o.radius = Math.round(num(s.radius, 0, 40, 10));
    if (s.padding !== undefined) o.padding = num(s.padding, 0, 2, 0.4);
    if (typeof s.shadow === 'boolean') o.shadow = s.shadow;
    if (s.opacity !== undefined) o.opacity = num(s.opacity, 0.1, 1, 1);
    if (['left', 'center', 'right'].includes(s.align)) o.align = s.align;
    if (ANIMATIONS.includes(s.animation)) o.animation = s.animation;
    return o;
}

function cleanSettings(s = {}) {
    return {
        max_players: Math.round(num(s.max_players, 1, 200, 40)),
        tap_ms: Math.round(num(s.tap_ms, 100, 10000, 250)),
        guests: s.guests !== false,
        // Kept on tape while it runs, so the stream's recordings play the game too (server/stage/tape.js).
        tape: s.tape !== false,
    };
}

function cleanProps(kind, props = {}) {
    const p = props && typeof props === 'object' ? props : {};
    const own = cleanKindProps(kind, p);
    if (NO_STYLE.has(kind)) return own;
    const style = cleanStyle(p.style);
    return Object.keys(style).length ? { ...own, style } : own;
}

// A drawn character's looks and markings (public/stage-view.js draws them).
const LOOKS = ['plain', 'glass', 'robot', 'paper', 'neon', 'pixel'];
const PATTERNS = ['none', 'stripes', 'spots', 'band'];
// What a drawn character is: the shrimp, a shape, a glyph (a letter or an emoji), or parts (vector art: ellipses, boxes,
// polygons and lines in a box from -1 to 1, facing right, each able to swing, bob or blink).
const BODIES = ['shrimp', 'shape', 'glyph', 'parts'];
const SHAPES = ['circle', 'square', 'triangle', 'diamond', 'star', 'hex', 'blob', 'heart', 'ring'];
const PART_KINDS = ['ellipse', 'circle', 'rect', 'poly', 'line', 'tri', 'arc'];
// A part's colour: its own, or one of the character's (body: its colour, accent, dark and light: shades of it, eye).
const PART_COLORS = ['body', 'accent', 'dark', 'light', 'eye', 'white', 'black'];
const LIMITS_ART = Object.freeze({ parts: 48, points: 16, art: 16 });

const pc = (v, def) => (COLOR.test(String(v || '')) || PART_COLORS.includes(v) ? String(v) : def);
const n2 = (v, lo, hi, def) => Math.round(num(v, lo, hi, def) * 1000) / 1000;
/** Vector parts: what each one is, where, its colour, and how it moves (swing about a point, bob, blink). */
function cleanParts(list) {
    const out = [];
    for (const p of Array.isArray(list) ? list.slice(0, LIMITS_ART.parts) : []) {
        if (!p || typeof p !== 'object' || !PART_KINDS.includes(p.p)) continue;
        const o = { p: p.p, x: n2(p.x, -2, 2, 0), y: n2(p.y, -2, 2, 0), c: pc(p.c, 'body') };
        if (['ellipse', 'rect', 'tri', 'arc'].includes(p.p)) { o.w = n2(p.w, 0, 4, 1); o.h = n2(p.h, 0, 4, 1); }
        if (p.p === 'circle') o.r = n2(p.r, 0, 2, 0.5);
        if (p.p === 'poly' || p.p === 'line') {
            o.pts = (Array.isArray(p.pts) ? p.pts : []).slice(0, LIMITS_ART.points).filter((q) => Array.isArray(q) && q.length >= 2)
                .map((q) => [n2(q[0], -2, 2, 0), n2(q[1], -2, 2, 0)]);
            if (o.pts.length < 2) continue;
        }
        if (p.p === 'arc') { o.from = n2(p.from, -360, 360, 0); o.to = n2(p.to, -360, 360, 180); }
        if (p.a !== undefined) o.a = n2(p.a, 0, 1, 1);
        if (p.rot !== undefined) o.rot = n2(p.rot, -360, 360, 0);
        if (p.round !== undefined && p.p === 'rect') o.round = n2(p.round, 0, 1, 0);
        // A line's width, or an outline round any other part (in the body's units: 0.05 is thin, 0.2 bold).
        if (p.line !== undefined) o.line = n2(p.line, 0, 0.5, 0.06);
        if (p.p === 'line' && o.line === undefined) o.line = 0.06;
        if (p.lc !== undefined) o.lc = pc(p.lc, 'dark');
        if (p.swing && typeof p.swing === 'object') {
            o.swing = { deg: n2(p.swing.deg, -120, 120, 15), hz: n2(p.swing.hz, 0, 12, 2), phase: n2(p.swing.phase, 0, 1, 0),
                at: Array.isArray(p.swing.at) ? [n2(p.swing.at[0], -2, 2, 0), n2(p.swing.at[1], -2, 2, 0)] : [o.x, o.y],
                when: ['move', 'still'].includes(p.swing.when) ? p.swing.when : 'always' };
        }
        if (p.bob && typeof p.bob === 'object') o.bob = { dy: n2(p.bob.dy, -1, 1, 0.05), hz: n2(p.bob.hz, 0, 12, 1.5), phase: n2(p.bob.phase, 0, 1, 0) };
        if (p.blink === true) o.blink = true;
        // Drawn only while it moves (a thruster's flame) or only while still.
        if (['move', 'still'].includes(p.show)) o.show = p.show;
        out.push(o);
    }
    return out;
}

/**
 * One character's look: an uploaded sprite sheet (asset, frame size, rows), or drawn by every viewer's browser — the
 * shrimp, a shape, a glyph or vector parts — in a look (plain, glass, robot, paper, neon, pixel) and colours. art: a
 * game's own (meta.art): drawn only, no sheet (the code uploads nothing), and nothing defaulted that the owner's own
 * style of the same key should not override.
 */
function cleanCharacter(s, { art = false, name = '' } = {}) {
    const at = name ? `style ${name}: ` : '';
    const o = {};
    if (!art) {
        if (s.asset != null && !ASSET.test(String(s.asset))) throw bad(`${at}asset must be an uploaded asset's id`);
        const anims = {};
        const animList = Object.entries(s.anims && typeof s.anims === 'object' ? s.anims : {});
        if (animList.length > MAX_ANIMS) throw bad(`${at}a look keeps at most ${MAX_ANIMS} animations (this has ${animList.length})`);
        for (const [a, v] of animList) {
            if (!NAME.test(a)) throw bad(`${at}an animation is a short name`);
            anims[a] = { row: Math.round(num(v && v.row, 0, 63, 0)), frames: Math.round(num(v && v.frames, 1, 64, 1)), fps: num(v && v.fps, 0, 60, 8) };
        }
        Object.assign(o, { asset: s.asset ? String(s.asset) : null, frame_w: Math.round(num(s.frame_w, 1, 4096, 64)), frame_h: Math.round(num(s.frame_h, 1, 4096, 64)),
            faces: s.faces === 'left' ? 'left' : 'right', anims, color: COLOR.test(String(s.color || '')) ? s.color : null });
    } else {
        if (s.faces === 'left') o.faces = 'left';
        if (COLOR.test(String(s.color || ''))) o.color = s.color;
        if (typeof s.label === 'string') o.label = storable(s.label).slice(0, 24);
    }
    // Drawn (no sheet, or under one): what it is, how, an accent, markings.
    if (BODIES.includes(s.body)) o.body = s.body;
    if (LOOKS.includes(s.look)) o.look = s.look;
    if (COLOR.test(String(s.accent || ''))) o.accent = s.accent;
    if (PATTERNS.includes(s.pattern)) o.pattern = s.pattern;
    if (SHAPES.includes(s.shape)) o.shape = s.shape;
    if (typeof s.glyph === 'string' && s.glyph.trim()) o.glyph = [...storable(s.glyph).trim()].slice(0, 8).join('');
    if (typeof s.eyes === 'boolean') o.eyes = s.eyes;
    if (s.parts !== undefined) { const parts = cleanParts(s.parts); if (parts.length) o.parts = parts; }
    // A picture of one frame swims (its body bends); still: it does not.
    if (s.still === 'still') o.still = 'still';
    return o;
}

/** A game's own characters' art (meta.art): { key: a drawn character }, at most 16. */
function cleanArt(art) {
    const out = {};
    for (const [k, v] of Object.entries(art && typeof art === 'object' && !Array.isArray(art) ? art : {}).slice(0, LIMITS_ART.art)) {
        if (!NAME.test(k) || !v || typeof v !== 'object') continue;
        out[k] = cleanCharacter(v, { art: true });
    }
    return out;
}

// What an event looks like on every screen: built-in effects, each with a colour and words.
const FX = ['ring', 'burst', 'bubbles', 'word', 'flash', 'shake', 'confetti', 'sparkle'];
function cleanRecipe(r) {
    if (typeof r === 'string') r = { fx: r };
    if (!r || typeof r !== 'object' || !FX.includes(r.fx)) return null;
    const o = { fx: r.fx };
    if (COLOR.test(String(r.color || ''))) o.color = r.color;
    if (typeof r.text === 'string') o.text = storable(r.text).slice(0, 24);
    if (r.count !== undefined) o.count = Math.round(num(r.count, 1, 40, 8));
    if (r.size !== undefined) o.size = n2(r.size, 0.2, 4, 1);
    if (r.life !== undefined) o.life = Math.round(num(r.life, 100, 4000, 800));
    return o;
}
/** meta.effects: { event: an effect or a list of them }, at most 16 events, 3 effects each. */
function cleanEffects(fx) {
    const out = {};
    for (const [ev, v] of Object.entries(fx && typeof fx === 'object' && !Array.isArray(fx) ? fx : {}).slice(0, 16)) {
        if (!NAME.test(ev)) continue;
        const list = (Array.isArray(v) ? v : [v]).slice(0, 3).map(cleanRecipe).filter(Boolean);
        if (list.length) out[ev] = list;
    }
    return out;
}

/**
 * meta.tools: the owner's (and Mods') tools, each an owner action of the game: [{ name, label, words, tap, args,
 * confirm }]. tap: the owner taps the play area where it happens (its x and y join the args). The same name may be
 * listed twice (food here, food anywhere).
 */
function cleanTools(list) {
    const out = [];
    // 16 (12-10, Maticus: Shrimp Quest's Game Masters needed more than 8).
    for (const t of Array.isArray(list) ? list.slice(0, 16) : []) {
        if (!t || typeof t !== 'object' || !NAME.test(String(t.name || '')) || ['settings', 'reset'].includes(t.name)) continue;
        let args = t.args && typeof t.args === 'object' && !Array.isArray(t.args) ? t.args : {};
        if (JSON.stringify(args).length > 300) args = {};
        out.push({ name: String(t.name), label: storable(String(t.label || t.name)).slice(0, 30), ...(typeof t.words === 'string' ? { words: storable(t.words).slice(0, 80) } : {}),
            tap: t.tap === true, args: JSON.parse(JSON.stringify(args)), ...(typeof t.confirm === 'string' ? { confirm: storable(t.confirm).slice(0, 60) } : {}) });
    }
    return out;
}

// How viewers play: taps (a point), aim (the point follows a held finger or mouse), keys (arrows, WASD, A and B; a pad
// on a touch screen).
const KEYS = ['up', 'down', 'left', 'right', 'a', 'b'];
// A game's own buttons (12-10, Maticus: "a per-player button or toggle … shield on/off, shoot"): up to six, each a
// short key (never a key's name), a label, and toggle (on until pressed again) or not (held while pressed).
const BUTTON_KEY = /^[a-z][a-z0-9_-]{0,15}$/;
const MAX_BUTTONS = 6;
function cleanButtons(list) {
    const out = [];
    for (const b of Array.isArray(list) ? list : []) {
        if (out.length >= MAX_BUTTONS) break;
        const key = b && typeof b === 'object' ? String(b.key || '') : '';
        if (!BUTTON_KEY.test(key) || KEYS.includes(key) || out.some((x) => x.key === key)) continue;
        const label = storable(typeof b.label === 'string' && b.label.trim() ? b.label.trim() : key).slice(0, 14);
        out.push({ key, label, ...(b.toggle === true ? { toggle: true } : {}) });
    }
    return out;
}
function cleanInput(i) {
    const o = i && typeof i === 'object' ? i : {};
    const keys = o.keys === true ? KEYS.slice() : (Array.isArray(o.keys) ? KEYS.filter((k) => o.keys.includes(k)) : []);
    const buttons = cleanButtons(o.buttons);
    return { tap: o.tap !== false, aim: o.aim === true, keys, ...(buttons.length ? { buttons } : {}), ...(o.chat === false ? { chat: false } : {}), ...(typeof o.a === 'string' ? { a: storable(o.a).slice(0, 12) } : {}), ...(typeof o.b === 'string' ? { b: storable(o.b).slice(0, 12) } : {}) };
}

function cleanKindProps(kind, p) {
    if (kind === 'game') {
        const styles = {};
        const styleList = Object.entries(p.styles && typeof p.styles === 'object' ? p.styles : {});
        if (styleList.length > MAX_LOOKS) throw bad(`a game keeps at most ${MAX_LOOKS} looks (this has ${styleList.length}): delete some in the Look tab`);
        for (const [name, s] of styleList) {
            if (!NAME.test(name) || !s || typeof s !== 'object') throw bad('a style is a short name with a sprite sheet or a drawn look');
            styles[name] = cleanCharacter(s, { name });
        }
        // The game's own options (its meta.options says what they are): kept as set, checked against the schema when the
        // game runs (resolveOptions), so a game that adds or drops an option never makes an element unreadable.
        let options = p.options && typeof p.options === 'object' && !Array.isArray(p.options) ? p.options : {};
        if (JSON.stringify(options).length > 24576) throw bad('a game\'s options are at most 24 KB');
        options = JSON.parse(JSON.stringify(options));
        // Its sounds: one of its events (meta.events: eat, food …) → an uploaded sound and how loud.
        const sounds = {};
        for (const [ev, v] of Object.entries(p.sounds && typeof p.sounds === 'object' && !Array.isArray(p.sounds) ? p.sounds : {}).slice(0, 16)) {
            if (!NAME.test(ev) || !v || typeof v !== 'object' || !ASSET.test(String(v.asset || ''))) continue;
            sounds[ev] = { asset: String(v.asset), ext: ['mp3', 'ogg', 'wav'].includes(v.ext) ? v.ext : 'mp3', volume: num(v.volume, 0, 1, 0.8) };
        }
        const controls = p.controls == null ? null : cleanControls(p.controls);
        return { template: p.template ? str(p.template, 'template', 40) : '', settings: cleanSettings(p.settings), styles, options, ...(Object.keys(sounds).length ? { sounds } : {}), ...(controls ? { controls } : {}), ...(BACKDROPS.includes(p.backdrop) ? { backdrop: p.backdrop } : {}) };
    }
    if (kind === 'text') {
        const text = str(p.text, 'text', 280, { required: true });
        for (const b of bindingsOf(text)) binding(b, `{${b}}`);
        return { text, size: num(p.size, 0.5, 4, 1), color: COLOR.test(String(p.color || '')) ? p.color : '', align: ['left', 'center', 'right'].includes(p.align) ? p.align : 'left', background: p.background !== false };
    }
    if (kind === 'stat') return { label: str(p.label, 'label', 40), value: binding(p.value, 'value') || '', unit: str(p.unit, 'unit', 12), color: COLOR.test(String(p.color || '')) ? p.color : '' };
    if (kind === 'meter') {
        const min = num(p.min, -1e9, 1e9, 0); const max = num(p.max, -1e9, 1e9, 100);
        if (max <= min) throw bad('a meter\'s max must be above its min');
        return { label: str(p.label, 'label', 40), value: binding(p.value, 'value') || '', min, max, color: COLOR.test(String(p.color || '')) ? p.color : '' };
    }
    if (kind === 'mod') {
        const values = Array.isArray(p.values) ? p.values : [];
        if (values.length > 12) throw bad('a custom element reads at most 12 live values');
        const presses = Array.isArray(p.presses) ? p.presses : [];
        if (presses.length > 8 || presses.some((x) => !NAME.test(String(x || '')))) throw bad('a custom element may press at most 8 of the game\'s actions, each a short name');
        return { title: str(p.title, 'title', 80), values: [...new Set(values.map((v, i) => binding(v, `values[${i}]`)).filter(Boolean))], presses: [...new Set(presses.map(String))] };
    }
    if (kind === 'image') {
        if (!ASSET.test(String(p.asset || ''))) throw bad('an image needs an uploaded asset');
        return { asset: String(p.asset), alt: str(p.alt, 'alt', 120), fit: p.fit === 'cover' ? 'cover' : 'contain' };
    }
    if (kind === 'leaderboard') {
        const board = str(p.board, 'board', 32, { required: true });
        if (!/^[A-Za-z0-9_]{1,32}$/.test(board)) throw bad('a leaderboard names one of the game\'s boards: biggest, score …');
        return { board, title: str(p.title, 'title', 40), rows: Math.round(num(p.rows, 1, 20, 5)), value_label: str(p.value_label, 'value label', 20), color: COLOR.test(String(p.color || '')) ? p.color : '' };
    }
    if (kind === 'rule') {
        const t = p.trigger && typeof p.trigger === 'object' ? p.trigger : {};
        let trigger;
        if (t.type === 'daily') {
            const at = String(t.at || '');
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw bad('a daily rule\'s time is HH:MM, as 09:30');
            const tz = str(t.tz, 'trigger.tz', 64) || 'UTC';
            try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw bad('trigger.tz must be a time zone, as America/Los_Angeles'); }
            trigger = { type: 'daily', at, tz };
        } else if (t.type === 'when') {
            const value = binding(t.value, 'trigger.value');
            if (!value) throw bad('a "when" rule watches a value, as game.hud.food or poll.<id>.total');
            const op = OPS.includes(t.op) ? t.op : '>';
            const than = typeof t.than === 'number' && Number.isFinite(t.than) ? t.than : str(t.than, 'trigger.than', 40);
            trigger = { type: 'when', value, op, ...(op === 'set' || op === 'empty' ? {} : { than }), cooldown_s: Math.round(num(t.cooldown_s, 10, 86400, 60)) };
        } else {
            trigger = { type: 'every', minutes: Math.round(num(t.minutes, 1, 1440, 30)) };
        }
        const actions = (Array.isArray(p.actions) ? p.actions : []).slice(0, 4).map(cleanRuleAction);
        if (!actions.length) throw bad('a rule does at least one thing');
        return { trigger, actions, note: str(p.note, 'note', 120) };
    }
    if (kind === 'timer') {
        const mode = ['countdown', 'stopwatch', 'clock'].includes(p.mode) ? p.mode : 'countdown';
        const when = (v, field) => { if (!v) return ''; const t = Date.parse(String(v)); if (!Number.isFinite(t)) throw bad(`${field} must be a date and time`); return new Date(t).toISOString(); };
        return { mode, to: mode === 'countdown' ? when(p.to, 'to') : '', since: mode === 'stopwatch' ? when(p.since, 'since') : '', label: str(p.label, 'label', 40), done: str(p.done, 'done', 60) };
    }
    if (kind === 'goal') {
        return { label: str(p.label, 'label', 40), value: binding(p.value, 'value') || '', target: num(p.target, 1, 1e9, 100), unit: str(p.unit, 'unit', 12), color: COLOR.test(String(p.color || '')) ? p.color : '' };
    }
    if (kind === 'deck') {
        const only = (Array.isArray(p.only) ? p.only : []).map((x) => String(x)).filter((x) => /^[A-Za-z0-9_-]{1,64}$/.test(x)).slice(0, 24);
        return { title: str(p.title, 'title', 40), layout: p.layout === 'column' ? 'column' : 'row', only, notes: p.notes === true };
    }
    if (kind === 'ticker') {
        const text = str(p.text, 'text', 280, { required: true });
        for (const b of bindingsOf(text)) binding(b, `{${b}}`);
        return { text, speed: num(p.speed, 0.25, 4, 1) };
    }
    if (kind === 'shape') {
        return { fill: COLOR.test(String(p.fill || '')) ? p.fill : '#000000', fill_to: COLOR.test(String(p.fill_to || '')) ? p.fill_to : '', opacity: num(p.opacity, 0, 1, 0.4) };
    }
    if (kind === 'poll') {
        const question = str(p.question, 'question', 120, { required: true });
        const choices = (Array.isArray(p.choices) ? p.choices : []).map((c, i) => str(c, `choice ${i + 1}`, 40)).filter(Boolean).slice(0, 6);
        if (choices.length < 2) throw bad('a poll needs two choices or more (six at most)');
        return { question, choices, who: p.who === 'signed_in' ? 'signed_in' : 'everyone', results: p.results === 'after' ? 'after' : 'live', chat: p.chat !== false };
    }
    if (kind === 'button') {
        const action = str(p.action, 'action', 20, { required: true });
        if (!ACTION.test(action)) throw bad('a button\'s action is game.owner (an owner tool) or game.input (a viewer\'s move)');
        const name = str(p.name, 'name', 32, { required: true });
        if (!NAME.test(name)) throw bad('a button\'s name is a short word: food, reset, jump');
        let args = p.args && typeof p.args === 'object' && !Array.isArray(p.args) ? p.args : {};
        if (JSON.stringify(args).length > 500) throw bad('a button\'s args are at most 500 characters');
        args = JSON.parse(JSON.stringify(args));
        const who = action === 'game.owner' ? 'owner' : (['everyone', 'signed_in'].includes(p.who) ? p.who : 'everyone');
        // Its chat word: !feed in the channel's chat presses it (OpenVibe.Live forwards the word; Bot checks who may).
        const chat = str(p.chat, 'chat', 40).replace(/^!/, '').toLowerCase();
        if (chat && !CHAT_WORD.test(chat)) throw bad('a chat word is one word of letters, digits, - _ or . (it is typed as !word)');
        if (/^[1-6]$/.test(chat)) throw bad('!1 to !6 are a poll\'s votes: pick another word');
        return { label: str(p.label, 'label', 40, { required: true }), action, name, args, who, color: COLOR.test(String(p.color || '')) ? p.color : '', ...(chat ? { chat } : {}) };
    }
    throw bad(`there is no element kind ${kind}`);
}

const ELEMENT_REF = /^stg_[0-9A-Za-z_-]{6,64}$/;
/** One thing a rule does: a game's owner tool, a poll's close / open / reset, or showing or hiding another element. */
function cleanRuleAction(a, i) {
    const at = `action ${i + 1}`;
    if (!a || typeof a !== 'object') throw bad(`${at} must be an object`);
    if (a.do === 'tool') {
        const name = str(a.name, `${at}: name`, 32, { required: true });
        if (!NAME.test(name)) throw bad(`${at}: a tool's name is a short word: food, reset, clear_food`);
        const args = a.args && typeof a.args === 'object' && !Array.isArray(a.args) ? a.args : {};
        if (JSON.stringify(args).length > 500) throw bad(`${at}: args are at most 500 characters`);
        return { do: 'tool', name, args: JSON.parse(JSON.stringify(args)) };
    }
    const element = String(a.element || '');
    if (a.do === 'poll') {
        if (!ELEMENT_REF.test(element)) throw bad(`${at}: name the poll (its element id)`);
        if (!['close', 'open', 'reset'].includes(a.op)) throw bad(`${at}: a poll is closed, opened or reset`);
        return { do: 'poll', element, op: a.op };
    }
    if (a.do === 'show' || a.do === 'hide') {
        if (!ELEMENT_REF.test(element)) throw bad(`${at}: name the element to ${a.do} (its id)`);
        return { do: a.do, element };
    }
    throw bad(`${at}: do is tool, poll, show or hide`);
}

function cleanElement(body = {}, partial = false, had = null) {
    const kind = had ? had.kind : str(body.kind, 'kind', 16, { required: true });
    if (!KINDS[kind]) throw bad(`kind must be one of ${Object.keys(KINDS).join(', ')}`);
    if (had && body.kind !== undefined && body.kind !== had.kind) throw bad('an element keeps its kind: add a new one instead');
    const pick = (k, fallback) => (body[k] !== undefined ? body[k] : (had ? had[k] : fallback));
    const name = str(pick('name', KINDS[kind].label), 'name', 60) || KINDS[kind].label;
    const props = body.props !== undefined || !partial ? cleanProps(kind, body.props !== undefined ? body.props : (had ? had.props : {})) : had.props;
    const place = cleanPlace(pick('place', {}), kind);
    // A rule is the owner's: never sent to viewers.
    const visible = kind === 'rule' ? 'owner' : (VISIBLE.has(pick('visible', 'everyone')) ? pick('visible', 'everyone') : 'everyone');
    const enabled = pick('enabled', true) !== false;
    return { kind, name, props, place, visible, enabled };
}

// ── The view a game answers (stage.view@1): clamped and cut to size; anything else is dropped ─────────────────────────
const LIMITS = Object.freeze({ sprites: 300, dots: 600, shapes: 200, events: 40, hud: 24, label: 32 });
// A game's looks and a look's animations (12-12, Maticus: Shrimp Quest's 12 were full and a pack's LOOI mech was dropped without a
// word): room for several playable characters with bosses and effects; over it is an error that says so, never a silent cut.
const MAX_LOOKS = 48;
// What a game is drawn on when no stream is under it (12-12, Maticus: "confirm the Games page can run Shrimp Quest on its
// own without a stream. If it can, we just add the tank background and it's playable"): the play page and the Stage
// page's preview; never over a stream.
const BACKDROPS = ['tank', 'sky', 'space', 'grass', 'night', 'plain'];
const MAX_ANIMS = 16;
// A shape in the world, under the sprites (z below 0) or over them: a box, a circle, a ring, a line, a polygon, a star or
// words. Sizes are shares of the play area's height (w and x2 of its width).
const SHAPE_KINDS = ['rect', 'circle', 'ring', 'line', 'poly', 'star', 'text'];
function cleanShape(s) {
    if (!s || typeof s !== 'object' || !SHAPE_KINDS.includes(s.kind)) return null;
    const x = Number(s.x); const y = Number(s.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const pos = (v) => round(Math.min(1.2, Math.max(-0.2, Number(v))));
    const o = { kind: s.kind, x: pos(x), y: pos(y), color: COLOR.test(String(s.color || '')) ? s.color : '#ffffff' };
    if (s.id != null) o.id = String(s.id).slice(0, 40);
    if (s.kind === 'rect') { o.w = round(num(s.w, 0, 1.4, 0.1)); o.h = round(num(s.h, 0, 1.4, 0.1)); if (s.round !== undefined) o.round = round(num(s.round, 0, 0.2, 0)); }
    if (['circle', 'ring', 'star'].includes(s.kind)) o.r = round(num(s.r, 0.002, 0.8, 0.03));
    if (s.kind === 'line') { o.x2 = pos(Number.isFinite(Number(s.x2)) ? s.x2 : x); o.y2 = pos(Number.isFinite(Number(s.y2)) ? s.y2 : y); }
    if (s.kind === 'poly') {
        o.points = (Array.isArray(s.points) ? s.points : []).slice(0, 24).filter((q) => Array.isArray(q) && Number.isFinite(Number(q[0])) && Number.isFinite(Number(q[1]))).map((q) => [pos(q[0]), pos(q[1])]);
        if (o.points.length < 3) return null;
    }
    if (s.kind === 'text') {
        o.text = typeof s.text === 'string' ? storable(s.text).slice(0, 60) : '';
        if (!o.text) return null;
        o.size = round(num(s.size, 0.01, 0.3, 0.04));
        o.align = ['left', 'right'].includes(s.align) ? s.align : 'center';
    }
    // Lines and rings are drawn; boxes, circles, polygons and stars are filled unless fill is false.
    if (['ring', 'line'].includes(s.kind) || s.fill === false) o.width = round(num(s.width, 0.001, 0.05, 0.004));
    if (s.fill === false && !['ring', 'line', 'text'].includes(s.kind)) o.fill = false;
    if (s.alpha !== undefined) o.alpha = round(num(s.alpha, 0, 1, 1));
    if (s.angle !== undefined) o.angle = round(num(s.angle, -360, 360, 0));
    if (s.z !== undefined) o.z = Math.round(num(s.z, -9, 9, 0));
    if (COLOR.test(String(s.glow || ''))) o.glow = s.glow;
    return o;
}
const round = (n) => Math.round(n * 1e4) / 1e4;
/**
 * Where a game's buttons sit over the video (Maticus, 12-04: the bar covered the top of his tank, where the food falls).
 * bar: 'top' (under the robot's pill), 'bottom' (over the player's bar), or a point { x, y } the owner dragged it to,
 * its centre as a share of the video. you: the viewer's own card (their numbers, Upgrades) the same way, or left out for
 * its usual corner.
 */
function cleanControls(c) {
    const o = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
    const point = (q) => (q && typeof q === 'object' && Number.isFinite(Number(q.x)) && Number.isFinite(Number(q.y))
        ? { x: round(num(q.x, 0, 1, 0.5)), y: round(num(q.y, 0, 1, 0.5)) } : null);
    const bar = o.bar === 'bottom' ? 'bottom' : (point(o.bar) || 'top');
    const you = point(o.you);
    // How the game shows on a phone by default (12-12, plan 10j; the owner on Maticus's cockpit): faint or off; a
    // viewer's own Overlay choice wins. Full is the default and is left out.
    const phone = o.phone === 'faint' || o.phone === 'off' ? o.phone : null;
    return { bar, ...(you ? { you } : {}), ...(phone ? { phone } : {}) };
}
function cleanView(view) {
    if (!view || typeof view !== 'object') return { sprites: [], dots: [], shapes: [], hud: {}, events: [] };
    const sprites = [];
    for (const s of Array.isArray(view.sprites) ? view.sprites.slice(0, LIMITS.sprites) : []) {
        if (!s || typeof s !== 'object' || (typeof s.id !== 'string' && typeof s.id !== 'number')) continue;
        const x = Number(s.x); const y = Number(s.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        sprites.push({
            ...(s.dim === true ? { dim: true } : {}),
            // How hard it swims, 0 to 1: the drawn shrimp's antennae and swimmerets follow it.
            ...(Number.isFinite(Number(s.pace)) && s.pace != null ? { pace: round(Math.min(1, Math.max(0, Number(s.pace)))) } : {}),
            id: String(s.id).slice(0, 64), style: NAME.test(String(s.style || '')) ? String(s.style) : '', anim: NAME.test(String(s.anim || '')) ? String(s.anim) : 'idle',
            x: round(Math.min(1.2, Math.max(-0.2, x))), y: round(Math.min(1.2, Math.max(-0.2, y))), size: round(num(s.size, 0.05, 10, 1)),
            flip: s.flip === true, angle: round(num(s.angle, -360, 360, 0)), label: typeof s.label === 'string' ? storable(s.label).slice(0, LIMITS.label) : '',
            ...(COLOR.test(String(s.glow || '')) ? { glow: String(s.glow) } : {}), ...(COLOR.test(String(s.tint || '')) ? { tint: String(s.tint) } : {}),
            // The glow is the game's (12-10, Maticus: a shield that deflects spears): steady or pulsing, how strong, how
            // wide. Without these a glow pulses as it always did.
            ...(COLOR.test(String(s.glow || '')) && ['steady', 'pulse'].includes(s.glowMode) ? { glowMode: s.glowMode } : {}),
            ...(COLOR.test(String(s.glow || '')) && s.glowStrength !== undefined && Number.isFinite(Number(s.glowStrength)) ? { glowStrength: round(num(s.glowStrength, 0.05, 1, 0.55)) } : {}),
            ...(COLOR.test(String(s.glow || '')) && s.glowSize !== undefined && Number.isFinite(Number(s.glowSize)) ? { glowSize: round(num(s.glowSize, 0.4, 3, 1)) } : {}),
            // Small bars over it (health, air, poop…): up to four, each a share 0..1 and a colour; the game shows or
            // hides them by sending them or not.
            ...(Array.isArray(s.bars) && s.bars.length ? { bars: s.bars.slice(0, 4).filter((b) => b && typeof b === 'object' && Number.isFinite(Number(b.v)))
                .map((b) => ({ v: round(Math.min(1, Math.max(0, Number(b.v)))), ...(COLOR.test(String(b.color || '')) ? { color: String(b.color) } : {}) })) } : {}),
            ...(s.mine === true ? { mine: true } : {}), ...(typeof s.player === 'string' ? { player: s.player.slice(0, 64) } : {}),
            ...(s.ring === false ? { ring: false } : {}),   // no ring under its viewer's own (it is still theirs)
            // Words in a bubble over it, how see-through it is, and which sprites it is drawn over (higher z on top).
            ...(typeof s.say === 'string' && s.say.trim() ? { say: storable(s.say).trim().slice(0, 48) } : {}),
            ...(s.alpha !== undefined && Number.isFinite(Number(s.alpha)) ? { alpha: round(num(s.alpha, 0.05, 1, 1)) } : {}),
            ...(s.z !== undefined && Number.isFinite(Number(s.z)) ? { z: Math.round(num(s.z, -9, 9, 0)) } : {}),
        });
    }
    const shapes = [];
    for (const s of Array.isArray(view.shapes) ? view.shapes.slice(0, LIMITS.shapes) : []) { const c = cleanShape(s); if (c) shapes.push(c); }
    const dots = [];
    for (const d of Array.isArray(view.dots) ? view.dots.slice(0, LIMITS.dots) : []) {
        if (!d || typeof d !== 'object') continue;
        const x = Number(d.x); const y = Number(d.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        dots.push({ x: round(Math.min(1, Math.max(0, x))), y: round(Math.min(1, Math.max(0, y))), r: round(num(d.r, 0.001, 0.1, 0.006)), color: COLOR.test(String(d.color || '')) ? d.color : '#d9a066', ...(d.id != null ? { id: String(d.id).slice(0, 40) } : {}) });
    }
    const hud = {};
    for (const [k, v] of Object.entries(view.hud && typeof view.hud === 'object' ? view.hud : {}).slice(0, LIMITS.hud)) {
        if (!/^[A-Za-z0-9_]{1,32}$/.test(k)) continue;
        if (typeof v === 'number' && Number.isFinite(v)) hud[k] = round(v);
        else if (typeof v === 'string') hud[k] = storable(v).slice(0, 60);
        else if (typeof v === 'boolean') hud[k] = v;
    }
    const events = [];
    for (const e of Array.isArray(view.events) ? view.events.slice(0, LIMITS.events) : []) {
        if (!e || typeof e !== 'object' || !NAME.test(String(e.type || ''))) continue;
        events.push({ type: String(e.type), x: round(num(e.x, 0, 1, 0.5)), y: round(num(e.y, 0, 1, 0.5)), ...(typeof e.text === 'string' ? { text: storable(e.text).slice(0, 60) } : {}),
            // Its own effect, else the game's meta.effects for its type.
            ...(FX.includes(e.fx) ? { fx: e.fx } : {}), ...(COLOR.test(String(e.color || '')) ? { color: e.color } : {}) });
    }
    // Each player's own line (game.you.*): their numbers and the moves the game offers them (an upgrade, a dash). Bot
    // sends each viewer only their own line.
    const players = {};
    for (const [id, pl] of Object.entries(view.players && typeof view.players === 'object' ? view.players : {}).slice(0, 500)) {
        if (!pl || typeof pl !== 'object' || id.length > 64) continue;
        const actions = [];
        for (const a of Array.isArray(pl.actions) ? pl.actions.slice(0, 8) : []) {
            if (!a || typeof a !== 'object' || !NAME.test(String(a.name || ''))) continue;
            let args = a.args && typeof a.args === 'object' && !Array.isArray(a.args) ? a.args : {};
            if (JSON.stringify(args).length > 300) args = {};
            actions.push({ name: String(a.name), label: storable(String(a.label || a.name)).slice(0, 40), args: JSON.parse(JSON.stringify(args)),
                enabled: a.enabled !== false, ...(typeof a.words === 'string' ? { words: storable(a.words).slice(0, 80) } : {}) });
        }
        // Which of the game's toggle buttons are on for this player (their buttons light from it).
        const on = Array.isArray(pl.on) ? [...new Set(pl.on.filter((k) => typeof k === 'string' && BUTTON_KEY.test(k)))].slice(0, MAX_BUTTONS) : null;
        // How long each of the game's buttons still rests (seconds, 0.05 to 60): the button draws it as a sweep.
        const cool = {};
        for (const [k, v] of Object.entries(pl.cooldowns && typeof pl.cooldowns === 'object' && !Array.isArray(pl.cooldowns) ? pl.cooldowns : {}).slice(0, MAX_BUTTONS)) {
            const n = Number(v);
            if (BUTTON_KEY.test(k) && Number.isFinite(n) && n >= 0.05) cool[k] = Math.min(60, Math.round(n * 100) / 100);
        }
        // The player's own meters (12-10, Maticus's air and poop): up to four bars in their corner, each a share 0..1,
        // a label and a colour; alert (the game decides: air running out) makes it pulse.
        const meters = meterList(pl.meters);
        players[id] = { hud: hudOf(pl.hud), actions, ...(on ? { on } : {}), ...(Object.keys(cool).length ? { cooldowns: cool } : {}),
            ...(meters.length ? { meters } : {}) };
    }
    // Rankings (a leaderboard element reads one by name): up to 4 boards, 20 rows each.
    const boards = {};
    for (const [name, rows] of Object.entries(view.boards && typeof view.boards === 'object' ? view.boards : {}).slice(0, 4)) {
        if (!/^[A-Za-z0-9_]{1,32}$/.test(name) || !Array.isArray(rows)) continue;
        boards[name] = rows.slice(0, 20).filter((r) => r && typeof r === 'object').map((r) => ({
            name: storable(String(r.name || '')).slice(0, 32), value: typeof r.value === 'number' && Number.isFinite(r.value) ? round(r.value) : storable(String(r.value ?? '')).slice(0, 20),
            ...(typeof r.player === 'string' ? { player: r.player.slice(0, 64) } : {}),
        }));
    }
    return { sprites, dots, shapes, hud, events, players, boards };
}

function meterList(list) {
    const out = [];
    const seen = new Set();
    for (const m of Array.isArray(list) ? list.slice(0, 8) : []) {
        if (out.length >= 4 || !m || typeof m !== 'object') continue;
        const key = String(m.key || '');
        const v = Number(m.v);
        if (!/^[A-Za-z0-9_]{1,32}$/.test(key) || seen.has(key) || !Number.isFinite(v)) continue;
        seen.add(key);
        out.push({ key, label: storable(String(m.label == null ? key : m.label)).slice(0, 24) || key, v: round(Math.min(1, Math.max(0, v))),
            ...(COLOR.test(String(m.color || '')) ? { color: String(m.color) } : {}), ...(m.alert === true ? { alert: true } : {}) });
    }
    return out;
}

function hudOf(h) {
    const out = {};
    for (const [k, v] of Object.entries(h && typeof h === 'object' ? h : {}).slice(0, LIMITS.hud)) {
        if (!/^[A-Za-z0-9_]{1,32}$/.test(k)) continue;
        if (typeof v === 'number' && Number.isFinite(v)) out[k] = round(v);
        else if (typeof v === 'string') out[k] = storable(v).slice(0, 60);
        else if (typeof v === 'boolean') out[k] = v;
    }
    return out;
}

// ── A game's options (meta.options): what the owner can change without code ────────────────────────────────────────
// Types: number, integer, boolean, text, choice ({ value, label } choices), color (#rrggbb), list (rows of fields, each
// one of the above but list). A list marked `styles: true` is the game's characters: each row's `key` is a style the
// renderer draws and the picker offers (its `label` the name viewers read).
const OPTION_TYPES = new Set(['number', 'integer', 'boolean', 'text', 'choice', 'color', 'list']);
const OPTION_KEY = /^[a-z][a-z0-9_]{0,31}$/;
function cleanOptionField(o, inList) {
    if (!o || typeof o !== 'object' || !OPTION_KEY.test(String(o.key || '')) || !OPTION_TYPES.has(o.type) || (inList && o.type === 'list')) return null;
    const f = { key: o.key, type: o.type, label: storable(String(o.label || o.key)).slice(0, 40) };
    if (typeof o.help === 'string') f.help = storable(o.help).slice(0, 160);
    if (typeof o.group === 'string') f.group = storable(o.group).slice(0, 30);
    if (o.type === 'number' || o.type === 'integer') {
        f.min = Number.isFinite(Number(o.min)) ? Number(o.min) : -1e9;
        f.max = Number.isFinite(Number(o.max)) ? Number(o.max) : 1e9;
        if (f.max < f.min) [f.min, f.max] = [f.max, f.min];
        f.step = Number.isFinite(Number(o.step)) && Number(o.step) > 0 ? Number(o.step) : (o.type === 'integer' ? 1 : 0.01);
        if (typeof o.unit === 'string') f.unit = storable(o.unit).slice(0, 12);
    }
    if (o.type === 'text') f.max_length = Math.round(num(o.max_length, 1, 200, 40));
    if (o.type === 'choice') {
        f.choices = (Array.isArray(o.choices) ? o.choices : []).slice(0, 20).map((c) => (c && typeof c === 'object' ? c : { value: c }))
            .filter((c) => typeof c.value === 'string' || typeof c.value === 'number').map((c) => ({ value: c.value, label: storable(String(c.label ?? c.value)).slice(0, 40) }));
        if (!f.choices.length) return null;
    }
    if (o.type === 'list') {
        f.fields = (Array.isArray(o.fields) ? o.fields : []).slice(0, 8).map((x) => cleanOptionField(x, true)).filter(Boolean);
        if (!f.fields.length) return null;
        f.max_items = Math.round(num(o.max_items, 1, 24, 6));
        f.min_items = Math.round(num(o.min_items, 0, f.max_items, 0));
        if (o.styles === true && f.fields.some((x) => x.key === 'key')) f.styles = true;
    }
    f.default = optionValue(f, o.default, undefined);
    return f;
}
function cleanOptionSchema(list) {
    const seen = new Set();
    const out = [];
    // 100 settings (12-10, Maticus: the editor showed only the first 40).
    for (const o of Array.isArray(list) ? list.slice(0, 100) : []) {
        const f = cleanOptionField(o, false);
        if (!f || seen.has(f.key)) continue;
        seen.add(f.key);
        out.push(f);
    }
    return out;
}
/** One option's value: the set one when it fits the field, else the default (else the field's own zero). */
function optionValue(f, v, fallback) {
    const def = fallback !== undefined ? fallback : f.default;
    if (f.type === 'number' || f.type === 'integer') {
        const n = Number(v);
        if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return def !== undefined ? def : Math.min(Math.max(0, f.min), f.max);
        const c = Math.min(f.max, Math.max(f.min, n));
        return f.type === 'integer' ? Math.round(c) : Math.round(c * 1e6) / 1e6;
    }
    if (f.type === 'boolean') return typeof v === 'boolean' ? v : (def !== undefined ? def : false);
    if (f.type === 'text') return typeof v === 'string' ? storable(v).trim().slice(0, f.max_length) : (def !== undefined ? def : '');
    if (f.type === 'color') return COLOR.test(String(v || '')) ? String(v) : (def !== undefined ? def : '#ffffff');
    if (f.type === 'choice') return f.choices.some((c) => c.value === v) ? v : (def !== undefined ? def : f.choices[0].value);
    if (f.type === 'list') {
        const rows = Array.isArray(v) ? v : (def !== undefined ? def : []);
        const out = [];
        const keys = new Set();
        for (const r of rows.slice(0, f.max_items)) {
            if (!r || typeof r !== 'object') continue;
            const row = {};
            for (const x of f.fields) row[x.key] = optionValue(x, r[x.key], x.default);
            if (f.styles) {
                row.key = String(row.key || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
                if (!row.key || keys.has(row.key)) continue;
                keys.add(row.key);
            }
            out.push(row);
        }
        return out.length >= f.min_items ? out : (Array.isArray(def) ? def : out);
    }
    return def;
}
/** Every option's value for this game: the owner's where they fit, the game's defaults elsewhere. */
function resolveOptions(schema, values) {
    const v = values && typeof values === 'object' ? values : {};
    const out = {};
    for (const f of schema || []) out[f.key] = optionValue(f, v[f.key], undefined);
    return out;
}
/** The game's characters, when one list option holds them (styles: true): [{ key, label }]. */
function stylesFromOptions(schema, options) {
    const f = (schema || []).find((x) => x.type === 'list' && x.styles);
    if (!f) return null;
    return (options[f.key] || []).map((r) => ({ key: r.key, label: String(r.label || r.key), ...(typeof r.color === 'string' && COLOR.test(r.color) ? { color: r.color } : {}) }));
}

module.exports = { MAX_LOOKS, MAX_ANIMS, BACKDROPS, LOOKS, PATTERNS, BODIES, SHAPES, PART_KINDS, PART_COLORS, FX, KEYS, SHAPE_KINDS, MAX_BUTTONS, cleanButtons, cleanCharacter, cleanParts, cleanArt, cleanEffects, cleanTools, cleanInput, cleanShape, cleanControls, CHAT_WORD, chatSlug, KINDS, cleanElement, cleanSettings, cleanView, bindingsOf, BINDING, ROBOT_PATHS, robotPaths, LIMITS, cleanOptionSchema, resolveOptions, stylesFromOptions, cleanStyle, FONTS, ANIMATIONS, OPS };
