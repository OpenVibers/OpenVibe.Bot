'use strict';
/**
 * Three separate things about a machine's models (plan card 15 AW-03, OpenVibe Link's ai plugin `ai.uses`): the owner's
 * own use of them, sharing them with the network, and the desktop/browser. They are three rows, never one "AI on"
 * switch: turning one on never turns on or implies another. Each row carries the Link's own sentence (`says`).
 *
 * The Link's describe is read once, when its plugin starts, so it holds only what the configuration fixes; what own use
 * and sharing do now is in its telemetry (`ai_own`, `ai_sharing`). A state is shown only from a current reading: the
 * machine online and the reading at most AI_USES_FRESH_MS old. A missing, old or unknown one is `state: null`.
 *
 * Privacy (Link's `ai.local`): no privacy review has confirmed that prompts stay on the machine, so the own row never
 * passes a sentence or a `where` that says they do unless `ai.local.confirmed` is true. A model server off this machine
 * and its network (`where: elsewhere`) is a warning, not a claim, and is passed.
 *
 * Sharing follows Bot's own gate (offersToNetwork, the check that lets a community request reach the machine), not the
 * Link's word alone: the row never says Off while the gate lets other people's requests in.
 */
const { offersToNetwork } = require('./machine-ai');

const AI_USES_FRESH_MS = 15_000;
const OWN_STATES = new Set(['ready', 'busy', 'offline']);
const SHARING_STATES = new Set(['off', 'ready', 'closed', 'paused', 'offline', 'waiting']);
const WHERE = new Set(['this machine', 'your network', 'elsewhere']);
const NOT_CONFIRMED = 'It is not confirmed where a prompt for your models is answered or that it stays on this machine, so OpenVibe does not say it does.';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : '') || null;
const models = (v) => (Array.isArray(v) ? v.filter((m) => typeof m === 'string' && m && m.length <= 120).slice(0, 32) : []);
const stateWords = (row, state) => (isObj(row.states) ? text(row.states[state]) : null);

/**
 * → [own, sharing, desktop] rows, or null when the machine's Link does not report `ai.uses` (a Link from before it).
 * ai: the machine's ai capability ({ models, offer, uses, local }); sensors: its last telemetry's sensors;
 * reading: { online, at } (at: when Bot stored that telemetry, ms); now: ms.
 */
function aiUses(ai, sensors, { online = false, at = null } = {}, now = Date.now()) {
    if (!isObj(ai) || !isObj(ai.uses)) return null;
    const u = ai.uses;
    const own = isObj(u.own) ? u.own : {};
    const sharing = isObj(u.sharing) ? u.sharing : {};
    const desktop = isObj(u.desktop) ? u.desktop : {};
    const s = isObj(sensors) ? sensors : {};
    const current = online === true && Number.isFinite(at) && at <= now && now - at <= AI_USES_FRESH_MS;

    // Own use: the plugin is here. Where the prompts go is said only once a privacy review confirmed it.
    const ownOn = own.on === true;
    const confirmed = isObj(ai.local) && ai.local.confirmed === true;
    const where = WHERE.has(own.where) ? own.where : null;
    const claims = !(confirmed || where === 'elsewhere');
    const ownState = ownOn && current && OWN_STATES.has(s.ai_own) ? s.ai_own : null;
    const ownRow = {
        key: 'own', on: ownOn, state: ownState,
        says: claims ? (isObj(ai.local) && text(ai.local.says)) || NOT_CONFIRMED : text(own.says),
        // "A model answers your requests here" is a claim of where; busy and offline say only that a request is refused.
        now_says: ownState && !(claims && ownState === 'ready') ? stateWords(own, ownState) : null,
        where: claims ? null : where,
        models: models(own.models),
    };

    // Sharing: on exactly when Bot's gate would let a community request in.
    const gate = offersToNetwork(ai);
    const agrees = (sharing.on === true) === gate;
    const shareState = current && SHARING_STATES.has(s.ai_sharing) && (s.ai_sharing === 'off') === !gate ? s.ai_sharing : null;
    const sharingRow = {
        key: 'sharing', on: gate, state: shareState,
        says: agrees ? text(sharing.says) : (gate ? null : stateWords(sharing, 'off')),
        now_says: shareState ? stateWords(sharing, shareState) : null,
        models: gate ? models(sharing.models) : [],
    };

    // The desktop and browser: never this plugin's to give, whatever it reports. The computer plugin has its own switch.
    const desktopRow = { key: 'desktop', on: false, state: 'separate', says: text(desktop.says), now_says: null };

    return [ownRow, sharingRow, desktopRow];
}

module.exports = { aiUses, AI_USES_FRESH_MS, NOT_CONFIRMED };
