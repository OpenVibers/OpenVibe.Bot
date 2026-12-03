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
const BINDING = /^(game\.(hud\.[A-Za-z0-9_]{1,32}|players)|stage\.(viewers|players)|robot\.[A-Za-z0-9_.]{1,64})$/;
// What a button does: a game's own action (owner tools are the owner's and Mods'), or a viewer input to the game.
const ACTION = /^(game\.owner|game\.input)$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const ASSET = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9_-]{1,32}$/;

const KINDS = Object.freeze({
    game: { label: 'Game', words: 'A game played over the whole video: every viewer sees the same world, Bot runs it.', overlay: 'full', props: ['template', 'settings', 'styles'] },
    text: { label: 'Text', words: 'Words over the stream, with live values in {braces}: "{game.hud.shrimp} shrimp in the tank".', props: ['text', 'size', 'color', 'align', 'background'] },
    stat: { label: 'Stat', words: 'A label and one live value, big.', props: ['label', 'value', 'unit', 'color'] },
    meter: { label: 'Meter', words: 'A bar between two numbers, filled by a live value.', props: ['label', 'value', 'min', 'max', 'color'] },
    image: { label: 'Image', words: 'A picture you uploaded (PNG, WebP or GIF).', props: ['asset', 'alt', 'fit'] },
    button: { label: 'Button', words: 'A press: a game action for viewers, or an owner tool (drop food, reset).', props: ['label', 'action', 'name', 'args', 'who', 'color'] },
});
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

function cleanPlace(p, kind) {
    const o = (p && p.overlay) || {};
    const full = KINDS[kind] && KINDS[kind].overlay === 'full';
    const overlay = full ? { x: 0, y: 0, w: 1, h: 1, z: num(o.z, 0, 9, 0) } : {
        x: num(o.x, 0, 0.98, 0.02), y: num(o.y, 0, 0.98, 0.02), w: num(o.w, 0.04, 1, 0.24), h: num(o.h, 0.03, 1, 0.1), z: num(o.z, 0, 9, 1),
    };
    overlay.x = Math.min(overlay.x, 1 - overlay.w); overlay.y = Math.min(overlay.y, 1 - overlay.h);
    const panel = { order: Math.round(num(p && p.panel && p.panel.order, 0, 999, 100)), show: !(p && p.panel && p.panel.show === false) };
    return { overlay, panel, on_stream: !(p && p.on_stream === false) };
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
            };
        }
        return { template: p.template ? str(p.template, 'template', 40) : '', settings: cleanSettings(p.settings), styles };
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
    if (kind === 'button') {
        const action = str(p.action, 'action', 20, { required: true });
        if (!ACTION.test(action)) throw bad('a button\'s action is game.owner (an owner tool) or game.input (a viewer\'s move)');
        const name = str(p.name, 'name', 32, { required: true });
        if (!NAME.test(name)) throw bad('a button\'s name is a short word: food, reset, jump');
        let args = p.args && typeof p.args === 'object' && !Array.isArray(p.args) ? p.args : {};
        if (JSON.stringify(args).length > 500) throw bad('a button\'s args are at most 500 characters');
        args = JSON.parse(JSON.stringify(args));
        const who = action === 'game.owner' ? 'owner' : (['everyone', 'signed_in'].includes(p.who) ? p.who : 'everyone');
        return { label: str(p.label, 'label', 40, { required: true }), action, name, args, who, color: COLOR.test(String(p.color || '')) ? p.color : '' };
    }
    throw bad(`there is no element kind ${kind}`);
}

function cleanElement(body = {}, partial = false, had = null) {
    const kind = had ? had.kind : str(body.kind, 'kind', 16, { required: true });
    if (!KINDS[kind]) throw bad(`kind must be one of ${Object.keys(KINDS).join(', ')}`);
    if (had && body.kind !== undefined && body.kind !== had.kind) throw bad('an element keeps its kind: add a new one instead');
    const pick = (k, fallback) => (body[k] !== undefined ? body[k] : (had ? had[k] : fallback));
    const name = str(pick('name', KINDS[kind].label), 'name', 60) || KINDS[kind].label;
    const props = body.props !== undefined || !partial ? cleanProps(kind, body.props !== undefined ? body.props : (had ? had.props : {})) : had.props;
    const place = cleanPlace(pick('place', {}), kind);
    const visible = VISIBLE.has(pick('visible', 'everyone')) ? pick('visible', 'everyone') : 'everyone';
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
            id: String(s.id).slice(0, 64), style: NAME.test(String(s.style || '')) ? String(s.style) : '', anim: NAME.test(String(s.anim || '')) ? String(s.anim) : 'idle',
            x: round(Math.min(1.2, Math.max(-0.2, x))), y: round(Math.min(1.2, Math.max(-0.2, y))), size: round(num(s.size, 0.05, 10, 1)),
            flip: s.flip === true, angle: round(num(s.angle, -360, 360, 0)), label: typeof s.label === 'string' ? storable(s.label).slice(0, LIMITS.label) : '',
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
    return { sprites, dots, hud, events };
}

module.exports = { KINDS, cleanElement, cleanSettings, cleanView, bindingsOf, BINDING, LIMITS };
