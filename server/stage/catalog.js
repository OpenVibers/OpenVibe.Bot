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
 */
const { BotError, storable } = require('../util');

const bad = (msg) => new BotError(422, 'bot.invalid_element', msg);

// A value an element can show: the game's own numbers, the stage's counts, the robot's telemetry.
// game.you.* is the viewer's own (each viewer reads their own line of the game's view.players).
const BINDING = /^(game\.(hud\.[A-Za-z0-9_]{1,32}|you\.[A-Za-z0-9_]{1,32}|board\.[A-Za-z0-9_]{1,32}|players)|stage\.(viewers|players)|poll\.[A-Za-z0-9_]{1,40}\.(total|leader|leader_votes)|robot\.[A-Za-z0-9_.]{1,64})$/;
// What a button does: a game's own action (owner tools are the owner's and Mods'), or a viewer input to the game.
const ACTION = /^(game\.owner|game\.input)$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const ASSET = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9_-]{1,32}$/;

const KINDS = Object.freeze({
    game: { label: 'Game', words: 'A game played over the whole video: every viewer sees the same world, Bot runs it.', overlay: 'full', props: ['template', 'settings', 'styles', 'options', 'sounds'] },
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
    if (s && !BINDING.test(s)) throw bad(`${field} must name a value like game.hud.food, game.players, stage.viewers or robot.battery.percent`);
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

function cleanKindProps(kind, p) {
    if (kind === 'game') {
        const styles = {};
        for (const [name, s] of Object.entries(p.styles && typeof p.styles === 'object' ? p.styles : {}).slice(0, 12)) {
            if (!NAME.test(name) || !s || typeof s !== 'object') throw bad('a style is a short name with a sprite sheet');
            if (s.asset != null && !ASSET.test(String(s.asset))) throw bad(`style ${name}: asset must be an uploaded asset's id`);
            const anims = {};
            for (const [a, v] of Object.entries(s.anims && typeof s.anims === 'object' ? s.anims : {}).slice(0, 8)) {
                if (!NAME.test(a)) throw bad(`style ${name}: an animation is a short name`);
                anims[a] = { row: Math.round(num(v && v.row, 0, 63, 0)), frames: Math.round(num(v && v.frames, 1, 64, 1)), fps: num(v && v.fps, 0, 60, 8) };
            }
            styles[name] = {
                asset: s.asset ? String(s.asset) : null, frame_w: Math.round(num(s.frame_w, 1, 4096, 64)), frame_h: Math.round(num(s.frame_h, 1, 4096, 64)),
                faces: s.faces === 'left' ? 'left' : 'right', anims, color: COLOR.test(String(s.color || '')) ? s.color : null,
                // Drawn (no sheet, or under one): how — plain, glass, robot, paper, neon, pixel; an accent; markings.
                ...(LOOKS.includes(s.look) ? { look: s.look } : {}),
                ...(COLOR.test(String(s.accent || '')) ? { accent: s.accent } : {}),
                ...(PATTERNS.includes(s.pattern) ? { pattern: s.pattern } : {}),
                // A picture of one frame swims (its body bends); still: it does not.
                ...(s.still === 'still' ? { still: 'still' } : {}),
            };
        }
        // The game's own options (its meta.options says what they are): kept as set, checked against the schema when the
        // game runs (resolveOptions), so a game that adds or drops an option never makes an element unreadable.
        let options = p.options && typeof p.options === 'object' && !Array.isArray(p.options) ? p.options : {};
        if (JSON.stringify(options).length > 8192) throw bad('a game\'s options are at most 8 KB');
        options = JSON.parse(JSON.stringify(options));
        // Its sounds: one of its events (meta.events: eat, food …) → an uploaded sound and how loud.
        const sounds = {};
        for (const [ev, v] of Object.entries(p.sounds && typeof p.sounds === 'object' && !Array.isArray(p.sounds) ? p.sounds : {}).slice(0, 16)) {
            if (!NAME.test(ev) || !v || typeof v !== 'object' || !ASSET.test(String(v.asset || ''))) continue;
            sounds[ev] = { asset: String(v.asset), ext: ['mp3', 'ogg', 'wav'].includes(v.ext) ? v.ext : 'mp3', volume: num(v.volume, 0, 1, 0.8) };
        }
        return { template: p.template ? str(p.template, 'template', 40) : '', settings: cleanSettings(p.settings), styles, options, ...(Object.keys(sounds).length ? { sounds } : {}) };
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
const LIMITS = Object.freeze({ sprites: 300, dots: 600, events: 40, hud: 24, label: 32 });
const round = (n) => Math.round(n * 1e4) / 1e4;
function cleanView(view) {
    if (!view || typeof view !== 'object') return { sprites: [], dots: [], hud: {}, events: [] };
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
            ...(s.mine === true ? { mine: true } : {}), ...(typeof s.player === 'string' ? { player: s.player.slice(0, 64) } : {}),
        });
    }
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
        events.push({ type: String(e.type), x: round(num(e.x, 0, 1, 0.5)), y: round(num(e.y, 0, 1, 0.5)), ...(typeof e.text === 'string' ? { text: storable(e.text).slice(0, 60) } : {}) });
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
        players[id] = { hud: hudOf(pl.hud), actions };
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
    return { sprites, dots, hud, events, players, boards };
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
    for (const o of Array.isArray(list) ? list.slice(0, 40) : []) {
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

module.exports = { LOOKS, PATTERNS, CHAT_WORD, chatSlug, KINDS, cleanElement, cleanSettings, cleanView, bindingsOf, BINDING, LIMITS, cleanOptionSchema, resolveOptions, stylesFromOptions, cleanStyle, FONTS, ANIMATIONS, OPS };
