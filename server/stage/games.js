'use strict';
/**
 * Stage games (design ~/openvibe/research-2026-12-03/stage.md; Maticus's Shrimp Quest, 12-03): one world per robot's
 * game element, run on Bot in QuickJS (worker.js) and drawn by every viewer from the same view. Bot is the only
 * authority: a viewer's tap is a request, and these rules sit before every game and no game can change them:
 *   - who may play: signed-in people, and guests while the owner allows them (settings.guests);
 *   - a tap rate limit per player (settings.tap_ms), a cap on players (settings.max_players, the game checks it too),
 *     and the robot's time-outs (the play-by-play's moderation);
 *   - the owner's tools (food, reset, remove …) only from the owner or a Mod;
 *   - a game that throws or runs late skips that tick; after FAIL_LIMIT failed ticks in a row it stops until saved again;
 *   - saves for signed-in players only (store.putSaves), the world snapshotted every SNAPSHOT_MS.
 * A game ticks only while someone watches its robot, and is dropped a minute after the last viewer left.
 *
 *   createStageGames({ store, hub, log, now, limits, WorkerImpl, templates }) → {
 *     attach(robotId), frameFor(robotId, viewer), input(viewer, msg), owner(viewer, msg), left(viewer),
 *     changed(robotId), running(robotId), close(),
 *     play(code, { seconds, players (1-20), options, styles }),
 *   }
 *   play: the game played by pretend viewers for a few seconds in the same sandbox, nobody watching: they join, tap,
 *   steer, press keys, and the owner's tools are used (never one that asks first). Its views, recorded, are what the
 *   Stage page's Try it and the gallery play back (public/stage-replay.js); its tally is what an agent reads.
 *   hub: { send(conn, type, fields), subscribers(robotId) → [conn], viewerOf(conn) → viewer }
 *   viewer: { conn, robotId, playerId, name, guest, role, signedIn }
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { cleanView, cleanSettings, cleanOptionSchema, resolveOptions, stylesFromOptions, chatSlug, cleanArt, cleanTools, cleanEffects, cleanInput, cleanControls, KEYS } = require('./catalog');
const { present } = require('./store');
const { createStagePolls } = require('./polls');
const { createStageRules } = require('./rules');
const { resolveModules } = require('./modules');
const { EMPTY_ROBOT, robotContext } = require('./robot');

const LIMITS = Object.freeze({ memory: 16 * 1024 * 1024, loadMs: 500, callMs: 20 });
const FAIL_LIMIT = 20;
const REPLY_MS = 400;
const LOAD_REPLY_MS = 4000;
const SNAPSHOT_MS = 30000;
const SAVES_EVERY_MS = 5000;
const IDLE_DROP_MS = 60000;
// How long a join waits for the player's kept progress (store.save) before it gives up, by the game's clock (holdOf).
const SAVE_WAIT_MS = 3000;
const MAX_CALLS = 200;
const PLAY_MAX_STEPS = 240;
const PLAY_NAMES = ['Ada', 'Bo', 'Cy', 'Dee'];
// Dev mode (12-10, Maticus's write-up): a crowd of up to 20 pretend viewers, so a game is tried at stream size.
const PLAY_MAX_PLAYERS = 20;
const DIRS = ['up', 'down', 'left', 'right'];
/** A small seeded generator (mulberry32): the same game and seed play the same way every time. */
function seeded(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** A view with its numbers cut to 4 places: a recording is a tenth of the size and draws the same. */
const compact = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isInteger(x) ? Math.round(x * 1e4) / 1e4 : x)));

const TEMPLATES = Object.freeze({
    'shrimp-quest': { name: 'Shrimp Quest', backdrop: 'tank', file: path.join(__dirname, 'templates', 'shrimp-quest.js'), words: 'Viewers spawn a shrimp, tap where it swims, and grow by eating the food you drop.' },
    'shrimp-race': { name: 'Shrimp Race', file: path.join(__dirname, 'templates', 'shrimp-race.js'), words: 'Viewers pick a racer and tap to swim it across; the first over the line wins the round. Wins are kept.' },
    'pixel-board': { name: 'Pixel Board', file: path.join(__dirname, 'templates', 'pixel-board.js'), words: 'Everyone paints a board of lights over the stream together, one dot at a time.' },
    'star-catch': { name: 'Star Catch', file: path.join(__dirname, 'templates', 'star-catch.js'), words: 'Viewers pick a critter, steer it by tap or arrow keys, and catch the stars you drop. The kit\'s example: start your own game from it.' },
    'cockpit': { name: 'Cockpit', backdrop: 'plain', file: path.join(__dirname, 'templates', 'cockpit.js'), words: 'A display-only robot cockpit: battery and link gauges, status lamp, drive stick and throttles, head dial and sensors, built on ctx.robot.' },
    'show-keys': { name: 'Show keys', file: path.join(__dirname, 'templates', 'show-keys.js'), words: 'A keypad for your own show: it reads each viewer\'s press (arrows, A, B, buttons) from the public feed. Draws nothing over the video.' },
});
const templateCode = (name) => { const t = TEMPLATES[name]; return t ? fs.readFileSync(t.file, 'utf8') : null; };

function createStageGames({ store, hub, log = console, now = () => Date.now(), limits = LIMITS, WorkerImpl = null, tape = null }) {
    let worker = null;
    let seq = 0;
    let closed = false;
    const waiting = new Map();   // id → { resolve, timer }
    const games = new Map();     // robotId → game
    const robotViews = new Map();      // robotId → the last frozen ctx.robot view (realtime's broadcast → robotChanged)
    const elementsCache = new Map();   // robotId → { at, list }

    /** Realtime's public robot state changed: the next tick gives this frozen, read-only snapshot to the game. */
    function robotChanged(robotId, view) {
        robotViews.set(robotId, robotContext(view));
        if (robotViews.size > 5000) robotViews.delete(robotViews.keys().next().value);
    }
    const robotFor = (robotId) => (robotId && robotViews.get(robotId)) || EMPTY_ROBOT;

    function spawn() {
        if (worker || closed) return worker;
        const W = WorkerImpl || require('worker_threads').Worker;
        worker = new W(path.join(__dirname, 'worker.js'));
        if (typeof worker.unref === 'function') worker.unref();
        worker.on('message', (msg) => {
            const w = msg && waiting.get(msg.id);
            if (!w) return;
            waiting.delete(msg.id); clearTimeout(w.timer); w.resolve(msg);
        });
        const lost = (why) => {
            worker = null;
            for (const g of games.values()) g.loaded = false;
            for (const [id, w] of waiting) { clearTimeout(w.timer); w.resolve({ id, error: why }); }
            waiting.clear();
        };
        worker.on('error', (err) => { log.warn(`[stage] game worker failed: ${err && err.message}`); lost('the game worker stopped'); });
        worker.on('exit', () => lost('the game worker stopped'));
        return worker;
    }
    function ask(msg, ms) {
        const w = spawn();
        if (!w) return Promise.resolve({ error: 'closed' });
        const id = ++seq;
        return new Promise((resolve) => {
            const timer = setTimeout(() => { waiting.delete(id); resolve({ id, error: 'no answer in time' }); }, ms);
            if (typeof timer.unref === 'function') timer.unref();
            waiting.set(id, { resolve, timer });
            w.postMessage({ ...msg, id });
        });
    }

    async function elementsOf(robotId, fresh = false) {
        const hit = elementsCache.get(robotId);
        if (hit && !fresh && now() - hit.at < 30000) return hit.list;
        let list;
        // A failed reload forgets the list it should have replaced: a button the owner just took away is not kept for
        // a Mod (modMay reads this cache), and the next read asks the store again.
        try { list = await store.list(robotId); } catch (e) { elementsCache.delete(robotId); throw e; }
        elementsCache.set(robotId, { at: now(), list });
        return list;
    }
    const gameElement = (list) => list.find((e) => e.kind === 'game' && e.enabled) || null;
    // eslint-disable-next-line no-use-before-define
    const polls = createStagePolls({ store, hub, elementsOf, canSee: (el, viewer) => canSee(el, viewer), now, log });
    // The stage's rules (rules.js): the owner's own tools and polls, as the owner, when their time comes.
    const OWNER = (robotId) => ({ robotId, playerId: null, name: 'A rule', guest: false, role: 'owner', signedIn: true, timedOut: false });
    async function ruleValue(robotId, name) {
        const g = games.get(robotId);
        if (name === 'game.players' || name === 'stage.players') return g ? g.players.size : 0;
        if (name.startsWith('game.hud.')) { const v = g && g.lastView && g.lastView.hud ? g.lastView.hud[name.slice(9)] : undefined; return v === undefined ? '' : v; }
        if (name.startsWith('poll.')) {
            const [, id, what] = name.split('.');
            const el = (await elementsOf(robotId)).find((e) => e.id === id && e.kind === 'poll');
            if (!el) return '';
            const f = await polls.frame(el, OWNER(robotId));
            if (what === 'total') return f.total;
            let best = -1; let n = 0;
            (f.counts || []).forEach((c, i) => { if (c > n) { n = c; best = i; } });
            return what === 'leader_votes' ? n : (best >= 0 ? el.props.choices[best] : '');
        }
        return '';
    }
    async function ruleAct(robotId, a) {
        if (a.do === 'tool') {
            return new Promise((resolve) => {
                const timer = setTimeout(() => resolve({ ok: true }), 1500);
                // eslint-disable-next-line no-use-before-define
                const r = owner(OWNER(robotId), { action: a.name, args: a.args || {} }, (x) => { clearTimeout(timer); resolve(x); });
                if (!r.ok || !r.pending) { clearTimeout(timer); resolve(r); }
            });
        }
        if (a.do === 'poll') return polls.tool(OWNER(robotId), { element: a.element, action: a.op });
        const el = (await elementsOf(robotId)).find((e) => e.id === a.element);
        if (!el) return { ok: false, error: 'That element is not on the stage any more.' };
        if (el.kind === 'game' || el.kind === 'rule') return { ok: false, error: 'A rule shows and hides elements, not the game or rules.' };
        if (el.enabled === (a.do === 'show')) return { ok: true };
        await store.update(robotId, el.id, { enabled: a.do === 'show' });
        // eslint-disable-next-line no-use-before-define
        await changed(robotId);
        return { ok: true };
    }
    const rules = createStageRules({ store, elementsOf, valueOf: ruleValue, act: ruleAct, now, log });
    const codeOf = (el) => el.code || templateCode(el.props && el.props.template) || null;
    /** Resolve the modules a game's code requires when it starts (newest for an unversioned @owner/name). */
    async function resolveFor(code) {
        return await resolveModules(code, (owner, name, version) => (typeof store.moduleResolve === 'function' ? store.moduleResolve(owner, name, version) : Promise.resolve(null)));
    }

    // ── One robot's game ─────────────────────────────────────────────────────────────────────────────────────────
    async function attach(robotId) {
        rules.watch(robotId, (id) => hub.subscribers(id).length > 0);
        const list = await elementsOf(robotId);
        const el = gameElement(list);
        let g = games.get(robotId);
        if (g && (!el || g.element.id !== el.id || g.element.revision !== el.revision)) { await stop(robotId, { snapshot: !!el && g.element.id === el.id && g.element.revision === el.revision }); g = null; }
        if (!el) return null;
        if (g) {
            g.element = el; g.settings = cleanSettings(el.props && el.props.settings); g.idleSince = 0;
            if (g.meta) g.options = resolveOptions(g.meta.options, el.props && el.props.options);
            if (!g.timer && !g.error) start(g);
            return g;
        }
        g = {
            robotId, element: el, settings: cleanSettings(el.props && el.props.settings), meta: null, options: {}, players0: {}, loaded: false, loading: null,
            timer: null, busy: false, calls: [], taps: new Map(), keyAt: new Map(), players: new Map(), came: new Map(), failures: 0, error: null, lastView: null,
            viewText: '', viewSeq: 0, lastStep: 0, lastSnapshot: now(), lastSaves: now(), savedText: new Map(), idleSince: 0,
        };
        games.set(robotId, g);
        await load(g);
        if (!g.error) start(g);
        return g;
    }

    async function load(g) {
        if (g.loading) return g.loading;
        g.loading = (async () => {
            const code = codeOf(g.element);
            if (!code) { g.error = 'This game has no code yet.'; return; }
            const snap = await store.world(g.element.id).catch(() => null);
            const world = snap && snap.revision === g.element.revision ? snap.world : null;
            let resolved;
            try { resolved = await resolveFor(code); }
            catch (err) { g.error = `It did not start: ${(err && err.message) || 'its modules could not be resolved'}`; g.loaded = false; return; }
            const r = await ask({ type: 'load', key: g.element.id, code, world, limits, modules: resolved.modules, aliases: resolved.aliases }, LOAD_REPLY_MS + limits.loadMs);
            if (!r.ok) { g.error = `It did not start: ${r.error || 'no answer'}`; g.loaded = false; return; }
            const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
            g.meta = metaOf(meta, g.element.name);
            g.options = resolveOptions(g.meta.options, g.element.props && g.element.props.options);
            g.loaded = true; g.error = null; g.stopped = false;
        })().finally(() => { g.loading = null; });
        return g.loading;
    }

    function start(g) {
        if (g.timer || closed) return;
        g.lastStep = now();
        const every = Math.round(1000 / ((g.meta && g.meta.tick_hz) || 10));
        g.timer = setInterval(() => { tick(g).catch((e) => log.warn(`[stage] ${g.robotId}: ${e.message}`)); }, every);
        if (typeof g.timer.unref === 'function') g.timer.unref();
    }

    async function stop(robotId, { snapshot = true } = {}) {
        const g = games.get(robotId);
        if (!g) return;
        games.delete(robotId);
        if (g.timer) clearInterval(g.timer);
        g.timer = null;
        if (tape) tape.close(robotId);
        // Joins still waiting for their kept progress: no tick plays or times them out now, so they are let go here and
        // holdOf answers their senders (it sees the game is gone), however long their lookup takes.
        if (g.joining) for (const waits of g.joining.values()) for (const w of waits) { if (w.giveUp) { w.giveUp(); w.giveUp = null; } }
        if (snapshot && g.loaded) {
            const r = await ask({ type: 'step', key: g.element.id, input: { dt: 0, now: now(), seed: 1, calls: [], settings: g.settings, saves: true, world: true, robot: robotFor(robotId) }, limits }, REPLY_MS + limits.callMs);
            if (!r.error) await keep(g, r);
        }
        if (worker) worker.postMessage({ type: 'drop', key: g.element.id });
    }

    async function keep(g, r) {
        if (r.saves && typeof r.saves === 'object') {
            const changed = {};
            for (const [subject, data] of Object.entries(r.saves).slice(0, 500)) {
                const text = JSON.stringify(data);
                if (g.savedText.get(subject) !== text) { changed[subject] = data; g.savedText.set(subject, text); }
            }
            if (Object.keys(changed).length) await store.putSaves(g.element.id, changed).catch((e) => log.warn(`[stage] saves: ${e.message}`));
        }
        if (r.world !== undefined) await store.putWorld(g.element.id, g.element.revision, r.world).catch((e) => log.warn(`[stage] world: ${e.message}`));
    }

    async function tick(g) {
        if (g.busy || closed) return;
        const subs = hub.subscribers(g.robotId);
        if (!subs.length) {
            if (!g.idleSince) g.idleSince = now();
            if (now() - g.idleSince > IDLE_DROP_MS) await stop(g.robotId);
            return;
        }
        g.idleSince = 0;
        lateWaits(g);
        g.busy = true;
        try {
            if (!g.loaded) { await load(g); if (!g.loaded) return; }
            const t = now();
            const dt = Math.min(0.25, Math.max(0, (t - g.lastStep) / 1000));
            g.lastStep = t;
            const calls = g.calls.splice(0, MAX_CALLS);
            const wantSaves = t - g.lastSaves >= SAVES_EVERY_MS;
            const wantWorld = t - g.lastSnapshot >= SNAPSHOT_MS;
            const input = { dt, now: t, seed: crypto.randomBytes(4).readUInt32LE(0), calls: calls.map((c) => c.call), settings: g.settings, options: g.options, saves: wantSaves, world: wantWorld, robot: robotFor(g.robotId) };
            const r = await ask({ type: 'step', key: g.element.id, input, limits }, REPLY_MS + limits.callMs);
            if (r.error) {
                if (r.dropped || /stopped|in time/.test(r.error)) g.loaded = false;
                for (const c of calls) if (c.reply) c.reply({ ok: false, error: 'The game skipped a beat: try again.' });
                return fail(g, r.error);
            }
            g.failures = 0;
            if (Array.isArray(r.errors) && r.errors.length) g.lastError = r.errors[0];
            const byRef = new Map(calls.filter((c) => c.reply).map((c) => [c.call.ref, c.reply]));
            for (const rep of Array.isArray(r.replies) ? r.replies : []) {
                const reply = byRef.get(rep.ref);
                if (reply) { byRef.delete(rep.ref); reply({ ok: rep.ok !== false, error: rep.ok === false ? String(rep.error || 'refused').slice(0, 160) : undefined }); }
            }
            for (const reply of byRef.values()) reply({ ok: true });
            if (wantSaves) g.lastSaves = t;
            if (wantWorld) g.lastSnapshot = t;
            if (wantSaves || wantWorld) await keep(g, { saves: wantSaves ? r.saves : null, world: wantWorld ? r.world : undefined });
            const full = cleanView(r.view);
            const text = JSON.stringify(full);
            if (text !== g.viewText || full.events.length) {
                // What everyone sees, and each viewer's own line (game.you: their numbers and moves) to them alone.
                const { players, ...view } = full;
                g.viewText = text; g.lastView = view; g.players0 = players; g.viewSeq += 1;
                if (tape && g.settings.tape !== false) tape.frame(g.robotId, g.element.id, view, () => tapeHead(g));
                for (const conn of subs) {
                    const v = hub.viewerOf(conn);
                    const you = v && v.playerId ? players[v.playerId] : undefined;
                    hub.send(conn, 'stage_view', { element: g.element.id, n: g.viewSeq, view, ...(you ? { you } : {}) });
                }
            } else if (tape && g.settings.tape !== false) tape.touch(g.robotId);   // still running, as it looks
        } finally { g.busy = false; }
    }

    function fail(g, why) {
        g.failures += 1;
        g.lastError = String(why || 'failed').slice(0, 300);
        if (g.failures >= FAIL_LIMIT) {
            g.error = `It stopped after ${FAIL_LIMIT} failed turns in a row: ${g.lastError}`;
            g.stopped = true;
            if (g.timer) clearInterval(g.timer);
            g.timer = null;
            log.warn(`[stage] game ${g.element.id} on ${g.robotId} stopped: ${g.lastError}`);
            // No tick runs now to play or time out what is queued or still joining (stop lets its joins go the
            // same way): answer the queued calls here, and let the joins go — holdOf sees g.stopped and answers
            // them and what they hold rather than queue them where nothing plays them.
            const no = { ok: false, error: 'The game stopped: press Play again.' };
            for (const c of g.calls.splice(0)) if (c.reply) c.reply(c.call.fn === 'leave' ? { ok: true } : no);
            if (g.joining) for (const waits of g.joining.values()) for (const w of waits) if (w.giveUp) { w.giveUp(); w.giveUp = null; }
            broadcastFrames(g.robotId).catch(() => {});
        }
    }

    // ── What viewers see and send ───────────────────────────────────────────────────────────────────────────────
    /** The owner's choice of backdrop (the Look tab), else the game's own (meta.backdrop), else its template's (a game grown
     *  from Shrimp Quest's code keeps the tank: Maticus's own Shrimp Quest names none), else none. */
    const backdropOf = (g) => {
        const p = g.element.props || {};
        return p.backdrop || (g.meta && g.meta.backdrop) || ((TEMPLATES[p.template] || {}).backdrop) || null;
    };
    const canSee = (el, viewer) => el.enabled && (el.visible === 'everyone' || (el.visible === 'signed_in' && viewer.signedIn) || (el.visible === 'owner' && ['owner', 'mod'].includes(viewer.role)));
    async function frameFor(robotId, viewer) {
        const list = await elementsOf(robotId);
        const g = games.get(robotId) || null;
        const tools = ['owner', 'mod'].includes(viewer.role);
        const game = g ? {
            element: g.element.id, name: (g.meta && g.meta.name) || g.element.name, styles: stylesOf(g),
            actions_label: (g.meta && g.meta.actions) || 'Your moves', you_labels: (g.meta && g.meta.you) || {},
            ...(viewer.playerId && g.players0 && g.players0[viewer.playerId] ? { you: g.players0[viewer.playerId] } : {}),
            join: (g.meta && g.meta.join) || 'Join', tap: (g.meta && g.meta.tap) || '', ...(g.meta && g.meta.tap_touch ? { tap_touch: g.meta.tap_touch } : {}),
            tick_hz: (g.meta && g.meta.tick_hz) || 10, picker: (g.meta && g.meta.picker) || 'sprite',
            backdrop: backdropOf(g),
            ...(g.meta && g.meta.area ? { area: g.meta.area } : {}), ...(g.meta && g.meta.bleed ? { bleed: g.meta.bleed } : {}),
            controls: cleanControls((g.element.props && g.element.props.controls) || (g.meta && g.meta.controls) || {}),
            // The game's own: its characters' drawn art, what its events look like, how viewers play, and (for the
            // owner and Mods) its tools.
            art: (g.meta && g.meta.art) || {}, effects: (g.meta && g.meta.effects) || {}, input: (g.meta && g.meta.input) || cleanInput({}),
            ...(tools ? { tools: (g.meta && g.meta.tools) || [] } : {}),
            running: !!g.timer && !g.error, ...(tools && g.error ? { error: g.error } : {}), ...(tools && !g.error && g.lastError ? { last_error: g.lastError } : {}),
            settings: g.settings, can_play: viewer.signedIn || g.settings.guests, playing: !!(viewer.playerId && g.players.has(viewer.playerId)),
            view: g.lastView, n: g.viewSeq,
        } : null;
        const seen = list.filter((e) => canSee(e, viewer));
        const pollFrames = {};
        for (const e of seen) if (e.kind === 'poll') pollFrames[e.id] = await polls.frame(e, viewer);
        return {
            elements: seen.map((e) => present(e)), polls: pollFrames,
            game, you: viewer.playerId || null, tools, owner: viewer.role === 'owner', now: now(),
        };
    }
    async function broadcastFrames(robotId) {
        for (const conn of hub.subscribers(robotId)) {
            const viewer = hub.viewerOf(conn);
            if (viewer) hub.send(conn, 'stage', await frameFor(robotId, viewer));
        }
    }

    // A key or button pressed again too soon is answered (12-31): the viewer's pad says so once and unlights the key,
    // where a quiet drop left it lit as if it counted. Taps and aims stay quiet (a drag sends many).
    const TOO_FAST = 'Too fast: wait a moment.';
    /** A viewer's move: join (with a style), leave, a tap, or the game's own input → { ok, error? } (the game's answer later). */
    function input(viewer, msg, reply) {
        const g = games.get(viewer.robotId);
        if (!g || !g.timer) return { ok: false, error: 'There is no game running here.' };
        if (!viewer.playerId) return { ok: false, error: viewer.signedIn ? 'Join first.' : 'Sign in to play.' };
        if (viewer.guest && !g.settings.guests) return { ok: false, error: 'Sign in to play: the owner keeps this game for signed-in people.' };
        if (viewer.timedOut) return { ok: false, error: 'You are timed out here.' };
        // Their joins that wait for their kept progress, and the moves behind them (holdOf): counted here too.
        const waits = (g.joining && g.joining.get(viewer.playerId)) || [];
        if (g.calls.length + waits.reduce((n, w) => n + w.n + w.held.length, 0) >= MAX_CALLS) return { ok: false, error: 'Busy: try again in a moment.' };
        const type = String(msg.input && msg.input.type || msg.action || '');
        const player = { id: viewer.playerId, name: viewer.name, role: viewer.role, guest: !!viewer.guest };
        const ref = `${++seq}`;
        if (type === 'join') {
            // In already (a repeat Play): a join of theirs that gives up must leave them in (holdOf).
            const had = g.players.has(viewer.playerId);
            if (!had && g.players.size >= g.settings.max_players * 2) return { ok: false, error: 'The game is full right now.' };
            g.players.set(viewer.playerId, { name: viewer.name, guest: !!viewer.guest });
            const style = typeof (msg.input && msg.input.style) === 'string' ? msg.input.style.slice(0, 32) : '';
            g.came.set(viewer.playerId, style);
            if (g.came.size > 5000) g.came.delete(g.came.keys().next().value);
            holdOf(g, viewer, 1, (save) => [{ call: { ref, fn: 'join', player, args: { style }, save }, reply }], had);
            return { ok: true, pending: true };
        }
        // Back after a dropped connection (another tab, a phone asleep, a new network) or after Bot restarted: the game
        // still has their character, so their first move puts them back in, as the character they had, and is played.
        const back = !g.players.has(viewer.playerId);
        if (back) {
            // Not in the game: a Leave has nothing to do, and says so (the page waits for its answer: 12-31).
            if (type === 'leave') { if (reply) reply({ ok: true }); return { ok: true }; }
            // A game with nothing to pick (meta.picker: 'none', a keypad) joins them on their first move, as chat does.
            if (!g.came.has(viewer.playerId) && !hasCharacter(g, viewer.playerId) && !(g.meta && g.meta.picker === 'none')) return { ok: false, error: 'Join first.' };
            // A key's or a button's release never puts them back in: its press came before they left (a key held
            // through Leave, let go before Leave's answer), and the game already heard them go.
            if ((type === 'key' || type === 'button') && msg.input && msg.input.down === false) return { ok: true };
            if (g.players.size >= g.settings.max_players * 2) return { ok: false, error: 'The game is full right now.' };
        }
        const wait = waits[waits.length - 1];
        const push = (c) => (back ? rejoin(g, viewer, player, c) : wait ? wait.held.push(c) : g.calls.push(c));
        if (type === 'leave') { g.players.delete(viewer.playerId); g.came.delete(viewer.playerId); push({ call: { ref, fn: 'leave', player }, reply }); return { ok: true, pending: true }; }
        if (type === 'button') {
            // One of the game's own buttons (meta.input.buttons): a hold sends down and up, a toggle sends its press
            // with the state the player asked for (on). Only a button the game declared; as fast as keys, no faster.
            const raw = msg.input && typeof msg.input === 'object' ? msg.input : {};
            const name = String(raw.key || '');
            const declared = ((g.meta && g.meta.input && g.meta.input.buttons) || []).find((b) => b.key === name);
            if (!declared) return { ok: false, error: 'That is not a button this game has.', quiet: true };
            const down = raw.down !== false;
            if (declared.toggle && !down) return { ok: true };
            if (down) {
                const at = now(); const k = `${viewer.playerId}:button:${name}`;
                if (at - (g.keyAt.get(k) || 0) < Math.max(40, g.settings.tap_ms / 5)) return { ok: false, error: TOO_FAST };
                g.keyAt.set(k, at);
                if (g.keyAt.size > 5000) g.keyAt.delete(g.keyAt.keys().next().value);
            }
            const input = { type: 'button', key: name, down, ...(declared.toggle ? { on: raw.on === true } : {}) };
            push({ call: { ref, fn: 'input', player, input }, reply });
            return { ok: true, pending: true };
        }
        if (type === 'key') {
            const raw = msg.input && typeof msg.input === 'object' ? msg.input : {};
            const key = String(raw.key || '');
            if (!KEYS.includes(key)) return { ok: false, error: 'That is not a key a game takes.', quiet: true };
            const down = raw.down !== false;
            if (down) {
                const at = now(); const k = `${viewer.playerId}:${key}`;
                if (at - (g.keyAt.get(k) || 0) < Math.max(40, g.settings.tap_ms / 5)) return { ok: false, error: TOO_FAST };
                g.keyAt.set(k, at);
                if (g.keyAt.size > 5000) g.keyAt.delete(g.keyAt.keys().next().value);
            }
            push({ call: { ref, fn: 'input', player, input: { type: 'key', key, down } }, reply });
            return { ok: true, pending: true };
        }
        const t = now();
        const last = g.taps.get(viewer.playerId) || 0;
        if (t - last < g.settings.tap_ms) return { ok: false, error: 'slow', quiet: true };
        g.taps.set(viewer.playerId, t);
        if (g.taps.size > 5000) g.taps.delete(g.taps.keys().next().value);
        const raw = msg.input && typeof msg.input === 'object' ? msg.input : {};
        const clean = { type: /^[A-Za-z0-9_-]{1,32}$/.test(type) ? type : 'tap' };
        if (Number.isFinite(Number(raw.x))) clean.x = Math.min(1, Math.max(0, Number(raw.x)));
        if (Number.isFinite(Number(raw.y))) clean.y = Math.min(1, Math.max(0, Number(raw.y)));
        if (raw.args && typeof raw.args === 'object' && JSON.stringify(raw.args).length <= 500) clean.args = JSON.parse(JSON.stringify(raw.args));
        push({ call: { ref, fn: 'input', player, input: clean }, reply });
        return { ok: true, pending: true };
    }
    /**
     * A join waits for the player's kept progress (store.save); their moves meanwhile (a key's release right after its
     * press, a first key and the next, a Leave, a closed page) wait behind it, so the game never hears them before the
     * join: a key-up first, then the join, then its key-down left the key held. A join that comes while one waits (a
     * second Play, a key after Leave) waits behind that one and what it holds, however soon its own progress is read:
     * a later join's quicker read went first, and the Leave behind the earlier one left the player out (12-31).
     * calls(save) → the join's calls (n of them), queued in that order with the moves held behind it.
     *
     * A lookup that has not answered in SAVE_WAIT_MS (lateWaits, each tick) is given up: the join is not played (never
     * without their progress, which the game would then save over), its sender hears so, and so does every move held
     * behind it, but a Leave behind it (the page's, or the page closed) still reaches the game. A lookup that never
     * answered left the player "Busy" for good and their Leave never reached the game (12-31). A join given up takes
     * out only the membership it brought (had: they were in before it): a repeat Play by someone the game holds, given
     * up, took them out on Bot while the game kept them, so their next Leave was answered and never reached the game.
     *
     * A game that is replaced or stopped while a join waits for it (the owner saves the game as someone presses Play,
     * the element goes, nobody watches any more) plays nothing more and times nothing out: what the join holds is not
     * queued in the game that went, and its sender, and every move held behind it, hears so. A Leave behind it is
     * answered yes: the game they left is gone, and they are not in the one that replaced it.
     */
    function holdOf(g, viewer, n, calls, had = false) {
        if (!g.joining) g.joining = new Map();
        const waits = g.joining.get(viewer.playerId) || [];
        if (!viewer.signedIn && !waits.length) { g.calls.push(...calls(null)); return; }
        const before = waits[waits.length - 1];
        // Their membership before this join leans on the join before it while that one waits (on).
        const wait = { n, held: [], at: now(), had, on: had ? before : null };
        const late = new Promise((r) => { wait.giveUp = r; });
        waits.push(wait);
        g.joining.set(viewer.playerId, waits);
        const saved = viewer.signedIn
            ? Promise.race([store.save(g.element.id, viewer.playerId).then((s) => ({ save: s }), () => ({ save: null })), late.then(() => ({ late: true }))])
            : { save: null };
        wait.done = Promise.all([saved, before && before.done]).then(([got]) => {
            wait.giveUp = null;
            const i = waits.indexOf(wait);
            if (i >= 0) waits.splice(i, 1);
            // In before this join and that from a join the game played (not only one given up too): theirs to keep.
            wait.kept = wait.had && (!wait.on || !!wait.on.joined || !!wait.on.kept);
            if (!waits.length && g.joining.get(viewer.playerId) === waits) g.joining.delete(viewer.playerId);
            // Taken out while it waited (a Mod's Remove, the owner's Reset): the join and what waits behind it are not
            // played; their senders hear so.
            if (wait.dropped) { for (const c of [...calls(null), ...wait.held]) if (c.reply) c.reply({ ok: false, error: 'You were taken out of the game.' }); return; }
            // The game it waited for is gone (stop, or stopped after failed turns): nothing would play what it
            // holds, so their senders hear so.
            if (games.get(g.robotId) !== g || g.stopped) {
                const no = { ok: false, error: 'The game stopped while you were joining: press Play again.' };
                for (const c of [...calls(null), ...wait.held]) if (c.reply) c.reply(c.call.fn === 'leave' ? { ok: true } : no);
                return;
            }
            if (got.late) {
                // Out on Bot too (unless a later join of theirs still waits), so their next move joins them again.
                // A membership they had before it stays: the game holds them still, so their Leave must reach it.
                if (!waits.length && !wait.kept && g.players.has(viewer.playerId)) g.players.delete(viewer.playerId);
                const no = { ok: false, error: 'Your progress did not load in time: try again.' };
                for (const c of calls(null)) if (c.reply) c.reply(no);
                for (const c of wait.held) { if (c.call.fn === 'leave') g.calls.push(c); else if (c.reply) c.reply(no); }
                return;
            }
            wait.joined = true;
            g.calls.push(...calls(got.save), ...wait.held);
        });
    }
    /** Joins whose kept progress has not come in SAVE_WAIT_MS are given up (holdOf). */
    function lateWaits(g) {
        if (!g.joining) return;
        const t = now();
        for (const waits of g.joining.values()) for (const w of waits) if (w.giveUp && t - w.at >= SAVE_WAIT_MS) { w.giveUp(); w.giveUp = null; }
    }
    /** A player taken out (or everyone, no id): their joins still waiting are dropped (holdOf) and let go at once: once
     *  out of g.joining neither a tick (lateWaits) nor a stop or a last failed turn can give them up, so a lookup that
     *  never answered left the join and the moves behind it unanswered for good. */
    function dropWaits(g, playerId) {
        if (!g.joining) return;
        for (const [id, waits] of [...g.joining]) {
            if (playerId !== undefined && id !== playerId) continue;
            for (const w of waits) { w.dropped = true; if (w.giveUp) { w.giveUp(); w.giveUp = null; } }
            g.joining.delete(id);
        }
    }
    /** A character of theirs is in the game's last view (by its id or its player). */
    function hasCharacter(g, playerId) {
        const sprites = (g.lastView && g.lastView.sprites) || [];
        return sprites.some((s) => s.player === playerId || s.id === playerId);
    }
    /** Join again (their kept progress, the character they picked last), then play the move that brought them back. */
    function rejoin(g, viewer, player, next) {
        g.players.set(viewer.playerId, { name: viewer.name, guest: !!viewer.guest });
        holdOf(g, viewer, 2, (save) => [{ call: { ref: `${++seq}`, fn: 'join', player, args: { style: g.came.get(viewer.playerId) || '' }, save } }, next]);
    }

    /** The owner's or a Mod's tool: food, reset, remove … (the game decides what its tools are). The owner wrote the game
     *  and may send it any action (their agent, the API, a rule); a Mod has only what the game declared (meta.tools), an
     *  owner button the owner placed, and the Players sheet's Remove and Reset: the game never hears the rest (plan card 84). */
    function owner(viewer, msg, reply) {
        const g = games.get(viewer.robotId);
        if (!g || !g.loaded) return { ok: false, error: 'There is no game running here.' };
        if (!['owner', 'mod'].includes(viewer.role)) return { ok: false, error: 'Only the owner and Mods use the game\'s tools.' };
        const action = String(msg.action || '');
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(action)) return { ok: false, error: 'Name a tool: food, reset, remove …' };
        const args = msg.args && typeof msg.args === 'object' && JSON.stringify(msg.args).length <= 500 ? JSON.parse(JSON.stringify(msg.args)) : {};
        // The game's rules (players at once, tap pace, guests) are Bot's, kept on the element: the owner's alone.
        if (action === 'settings') {
            if (viewer.role !== 'owner') return { ok: false, error: 'Only the owner changes the game\'s rules.' };
            const props = { ...(g.element.props || {}), settings: cleanSettings({ ...g.settings, ...args }) };
            store.update(g.robotId, g.element.id, { props })
                .then(() => changed(g.robotId)).then(() => reply && reply({ ok: true }), (e) => reply && reply({ ok: false, error: e.message }));
            return { ok: true, pending: true };
        }
        if (viewer.role !== 'owner' && !modMay(g, action, args)) return { ok: false, error: 'That is not one of this game\'s tools.' };
        // Stopped (after failed turns in a row): no tick plays the queue and start() is not called for a game with an
        // error, so a queued tool was never answered, and a Reset or Remove took players out of a game that never
        // heard. Refused here, before it touches players, as input() refuses a move.
        if (!g.timer && g.error) return { ok: false, error: 'There is no game running here.' };
        if (action === 'remove' && typeof args.player === 'string') { g.players.delete(args.player); g.came.delete(args.player); dropWaits(g, args.player); }
        if (action === 'reset') { g.players.clear(); g.came.clear(); dropWaits(g); }
        g.calls.push({ call: { ref: `${++seq}`, fn: 'owner', action, args }, reply });
        if (!g.timer && !g.error) start(g);
        return { ok: true, pending: true };
    }

    /** A Mod's tool: declared by the game, or placed as a button by the owner (the list as last saved: a button taken
     *  away is gone at once, and no list known is no button). A placed button is pressed as the owner placed it: its
     *  args, never ones the Mod wrote. */
    function modMay(g, action, args) {
        if (MOD_TOOLS.includes(action) || ((g.meta && g.meta.tools) || []).some((t) => t.name === action)) return true;
        const list = (elementsCache.get(g.robotId) || {}).list || [];
        const sent = sameArgs(args);
        return list.some((e) => e.kind === 'button' && e.enabled && e.props && e.props.action === 'game.owner' && e.props.name === action
            && sameArgs(e.props.args) === sent);
    }

    /** A viewer's last connection to the robot closed: their player leaves (the game decides how long it stays). */
    function left(viewer) {
        const g = games.get(viewer.robotId);
        if (!g || !viewer.playerId || !g.players.has(viewer.playerId)) return;
        const still = hub.subscribers(viewer.robotId).some((c) => { const v = hub.viewerOf(c); return v && v.playerId === viewer.playerId && c !== viewer.conn; });
        if (still) return;
        g.players.delete(viewer.playerId);
        const leave = { call: { ref: `${++seq}`, fn: 'leave', player: { id: viewer.playerId, name: viewer.name, guest: !!viewer.guest } } };
        const waits = g.joining && g.joining.get(viewer.playerId);
        if (waits && waits.length) waits[waits.length - 1].held.push(leave); else g.calls.push(leave);
    }

    /** An element was saved or removed (the API, the editor, an agent): reload what changed and tell every viewer. */
    async function changed(robotId, { reset = false } = {}) {
        const fresh = await elementsOf(robotId, true);
        polls.forget(new Set(fresh.filter((e) => e.kind === 'poll').map((e) => e.id)));
        rules.forget(new Set(fresh.filter((e) => e.kind === 'rule').map((e) => e.id)));
        const g = games.get(robotId);
        if (g && reset) {
            await stop(robotId, { snapshot: false });
            await store.forgetWorld(g.element.id).catch(() => {});
        }
        if (hub.subscribers(robotId).length) await attach(robotId);
        else if (games.has(robotId)) await stop(robotId);
        await broadcastFrames(robotId);
    }

    /**
     * A word typed as !word in a bound channel's chat (OpenVibe.Live forwards it as the viewer): a vote in an open poll
     * that takes chat votes (!1 .. !6, or an answer's own word), or a button with that chat word (an owner tool for the
     * owner and Mods, a move for the rest). → { handled, ok, message } in the viewer's words; handled false: not the
     * stage's (Live then tries the robot's own button of that name).
     */
    async function chat(viewer, word) {
        const list = (await elementsOf(viewer.robotId)).filter((e) => canSee(e, viewer));
        const w = String(word || '').toLowerCase();
        const slug = chatSlug(w);
        for (const e of [...list].reverse()) {
            if (e.kind !== 'poll' || e.props.chat === false) continue;
            const choices = e.props.choices || [];
            let i = /^[1-6]$/.test(w) ? Number(w) - 1 : choices.findIndex((c) => chatSlug(c) === slug);
            if (i < 0 && slug) {
                const firsts = choices.map((c) => chatSlug(String(c).split(/\s+/)[0]));
                if (firsts.filter((f) => f === slug).length === 1) i = firsts.indexOf(slug);
            }
            if (i < 0 || i >= choices.length) continue;
            const state = await polls.frame(e, viewer);
            if (state.closed && /^[1-6]$/.test(w)) continue;   // a number goes to the open poll, if there is one
            const r = await polls.vote(viewer, { element: e.id, choice: i });
            if (r.quiet) return { handled: true, ok: true };
            return { handled: true, ok: r.ok, message: r.ok ? `You voted ${choices[i]}.` : r.error };
        }
        const button = list.find((e) => e.kind === 'button' && e.props.chat && e.props.chat === w);
        if (!button) return gameWord(viewer, w);
        const p = button.props;
        const answer = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ ok: true }), 1500);
            const reply = (r) => { clearTimeout(timer); resolve(r); };
            const r = p.action === 'game.owner'
                ? owner(viewer, { action: p.name, args: p.args || {} }, reply)
                : input(viewer, { input: { type: p.name, args: p.args || {} } }, reply);
            if (!r.ok || !r.pending) { clearTimeout(timer); resolve(r); }
        });
        return { handled: true, ok: answer.ok !== false, message: answer.ok === false ? (answer.error || 'That did not work.') : `${p.label}: done.` };
    }

    // A game played from chat (12-10, Maticus's write-up: "chat commands as inputs", so a stream's viewers play without
    // opening the panel). !play (or !join where the robot takes no turns) joins, !leave leaves, one of the game's buttons
    // presses it (!shield flips a toggle, !shoot taps a hold) and one of its keys takes one step (!left). A move from
    // someone not playing yet joins them first. Quiet when the move was played (chat is not flooded); its words when not.
    // A game that wants none of it says meta.input.chat: false.
    const CHAT_STEP_MS = 300;
    const chatOn = new Map();
    async function gameWord(viewer, w) {
        const g = games.get(viewer.robotId);
        if (!g || !g.timer) return { handled: false };
        const how = (g.meta && g.meta.input) || {};
        if (how.chat === false) return { handled: false };
        const button = (how.buttons || []).find((b) => b.key === w);
        const key = (how.keys || []).includes(w) ? w : null;
        const joinWord = w === 'play' || w === 'join';
        if (!button && !key && !joinWord && w !== 'leave') return { handled: false };
        const ask = (msg) => new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ ok: true }), 1500);
            const r = input(viewer, msg, (x) => { clearTimeout(timer); resolve(x || { ok: true }); });
            if (!r.ok || !r.pending) { clearTimeout(timer); resolve(r); }
        });
        // The key-up follows the press, for someone still playing: a !leave inside those CHAT_STEP_MS must not have the
        // late key-up count as "back after a dropped connection" (input's rejoin) and put the player back in.
        const release = (msg) => {
            const t = setTimeout(() => { const now = games.get(viewer.robotId); if (now && now.players.has(viewer.playerId)) input(viewer, msg, () => {}); }, CHAT_STEP_MS);
            if (t.unref) t.unref();
        };
        const name = (g.meta && g.meta.name) || 'the game';
        const playing = g.players.has(viewer.playerId) || hasCharacter(g, viewer.playerId);
        if (w === 'leave') {
            if (!playing) return { handled: true, ok: true, message: `You are not playing ${name}.` };
            const r = await ask({ input: { type: 'leave' } });
            return { handled: true, ok: r.ok !== false, message: r.ok === false ? r.error : `You left ${name}.` };
        }
        if (joinWord && playing) return { handled: true, ok: true, message: `You are playing ${name}. ${chatHint(how)}`.trim() };
        if (!playing) {
            const j = await ask({ input: { type: 'join' } });
            if (j.ok === false) return { handled: true, ok: false, message: j.error || `You could not join ${name}.` };
            if (joinWord) return { handled: true, ok: true, message: `You joined ${name}. ${chatHint(how)}`.trim() };
        }
        let r;
        if (button && button.toggle) {
            // Its state: the game's own word for it when it says (players[id].on), else what chat last asked.
            const mine = (g.players0 || {})[viewer.playerId];
            const k = `${viewer.robotId}:${viewer.playerId}:${button.key}`;
            const wasOn = mine && Array.isArray(mine.on) ? mine.on.includes(button.key) : chatOn.get(k) === true;
            r = await ask({ input: { type: 'button', key: button.key, down: true, on: !wasOn } });
            if (r.ok !== false) { chatOn.set(k, !wasOn); if (chatOn.size > 5000) chatOn.delete(chatOn.keys().next().value); }
        } else if (button) {
            r = await ask({ input: { type: 'button', key: button.key, down: true } });
            release({ input: { type: 'button', key: button.key, down: false } });
        } else {
            r = await ask({ input: { type: 'key', key, down: true } });
            release({ input: { type: 'key', key, down: false } });
        }
        if (r.ok === false && r.error !== 'slow' && r.error !== TOO_FAST) return { handled: true, ok: false, message: r.error };   // chat stays quiet about pace
        return { handled: true, ok: true };
    }
    /** The words a game takes from chat, for the line that welcomes a player. */
    function chatHint(how) {
        const words = [...(how.keys || []), ...((how.buttons || []).map((b) => b.key))].slice(0, 8);
        return words.length ? `Play with ${words.map((x) => `!${x}`).join(', ')}.` : '';
    }

    async function close() {
        closed = true;
        await polls.close().catch(() => {});
        rules.close();
        for (const robotId of [...games.keys()]) await stop(robotId).catch(() => {});
        if (tape) await tape.close();
        const w = worker; worker = null;
        for (const [id, x] of waiting) { clearTimeout(x.timer); x.resolve({ id, error: 'closed' }); }
        waiting.clear();
        if (w) await w.terminate();
    }

    /** Whether a robot's stage shows anything (a signed-in non-member may then join it as a viewer). */
    const open = async (robotId) => (await elementsOf(robotId)).some((e) => e.enabled);
    /** The characters viewers pick from: the game's list option marked styles, else meta.styles. [{ key, label }] */
    /**
     * What a tape needs to draw this game again (server/stage/tape.js): its look, as viewers' frames carry it, and the
     * elements everyone sees (never a rule, never the code). A tape takes no moves.
     */
    function tapeHead(g) {
        const m = g.meta || {};
        const hit = elementsCache.get(g.robotId);
        const elements = ((hit && hit.list) || []).filter((e) => e.enabled && e.visible === 'everyone' && e.kind !== 'rule' && e.kind !== 'game' && e.kind !== 'deck')
            .map((e) => ({ id: e.id, kind: e.kind, name: e.name, props: e.props || {}, place: e.place || {}, visible: 'everyone', enabled: true }));
        return {
            game: {
                element: g.element.id, name: m.name || g.element.name, styles: stylesOf(g), join: m.join || 'Join', tap: '', tick_hz: m.tick_hz || 10,
                picker: m.picker || 'sprite', backdrop: backdropOf(g), ...(m.area ? { area: m.area } : {}), ...(m.bleed ? { bleed: m.bleed } : {}), art: m.art || {}, effects: m.effects || {}, input: cleanInput({}), settings: g.settings,
                can_play: false, playing: false, actions_label: m.actions || 'Your moves', you_labels: m.you || {},
            },
            styles: (g.element.props && g.element.props.styles) || {},
            place: g.element.place || {},
            elements,
        };
    }
    function stylesOf(g) {
        const fromOptions = g.meta ? stylesFromOptions(g.meta.options, g.options) : null;
        if (fromOptions && fromOptions.length) return fromOptions;
        return ((g.meta && g.meta.styles) || []).map((s) => ({ key: s, label: s }));
    }
    // A game's meta (its name, options and characters) without running it: the Stage page draws the option fields from
    // it. Loaded once per version of the code, kept for the 50 most recent.
    const metaCache = new Map();
    async function metaFor(el) {
        const code = codeOf(el);
        if (!code) return null;
        let resolved;
        try { resolved = await resolveFor(code); } catch { return null; }
        const hash = crypto.createHash('sha1').update(code).update(JSON.stringify(resolved.refs)).update(JSON.stringify(resolved.modules)).digest('hex');
        if (metaCache.has(hash)) return metaCache.get(hash);
        const key = `meta:${hash}`;
        const r = await ask({ type: 'load', key, code, world: null, limits, modules: resolved.modules, aliases: resolved.aliases }, LOAD_REPLY_MS + limits.loadMs);
        if (worker) worker.postMessage({ type: 'drop', key });
        if (!r.ok) return null;
        const meta = metaOf(r.meta || {}, el.name);
        if (metaCache.size >= 50) metaCache.delete(metaCache.keys().next().value);
        metaCache.set(hash, meta);
        return meta;
    }
    const running = (robotId) => { const g = games.get(robotId); return g ? { element: g.element.id, running: !!g.timer && !g.error, error: g.error, last_error: g.lastError || null, players: g.players.size, meta: g.meta } : null; };
    /** Check a game's code without keeping it: it loads, starts, takes a join and a tap, and answers a view. */
    // ── A game played by pretend viewers ─────────────────────────────────────────────────────────────────────────
    // One at a time: the worker is the live stages' too, and a play is a burst of steps.
    let playQueue = Promise.resolve();
    function play(code, opts = {}) {
        const run = playQueue.then(() => playOnce(code, opts));
        playQueue = run.catch(() => {});
        return run;
    }
    async function playOnce(code, { seconds = 10, players = 3, options = null, styles = null, seed = 7 } = {}) {
        if (typeof code !== 'string' || !code.trim()) return { ok: false, error: 'a game needs code' };
        const key = `play:${++seq}`;
        const began = Date.now();
        try {
            let resolved;
            try { resolved = await resolveFor(code); } catch (err) { return { ok: false, error: (err && err.message) || 'its modules could not be resolved' }; }
            const r = await ask({ type: 'load', key, code, world: null, limits, modules: resolved.modules, aliases: resolved.aliases }, LOAD_REPLY_MS + limits.loadMs);
            if (!r.ok) return { ok: false, error: r.error || 'it did not load' };
            const meta = metaOf(r.meta || {}, 'A game');
            const opts = resolveOptions(meta.options, options);
            const fromOptions = stylesFromOptions(meta.options, opts);
            const kinds = fromOptions && fromOptions.length ? fromOptions.map((s) => s.key) : meta.styles;
            const hz = meta.tick_hz;
            const dt = 1 / hz;
            const steps = Math.min(PLAY_MAX_STEPS, Math.round(Math.min(20, Math.max(2, Number(seconds) || 8)) * hz));
            const rnd = seeded(seed);
            const between = (lo, hi) => lo + rnd() * (hi - lo);
            const settings = cleanSettings({});
            const taps = meta.input.tap !== false || meta.input.aim;
            const dirs = DIRS.filter((k) => meta.input.keys.includes(k));
            const buttons = ['a', 'b'].filter((k) => meta.input.keys.includes(k));
            const own = meta.input.buttons || [];
            // Each pretend viewer joins a little after the last, as a different character; one in two steers by keys
            // when the game takes both (all of them when it takes no taps). A crowd all joins in the first half.
            const count = Math.min(PLAY_MAX_PLAYERS, Math.max(1, Math.round(Number(players)) || 3));
            const gap = Math.min(0.6, Math.max(0.05, (steps / hz) * 0.5 / count));
            const crowd = Array.from({ length: count }, (_, i) => ({
                p: { id: `usr_play${String(i + 1).padStart(4, '0')}`, name: PLAY_NAMES[i] || `Player ${i + 1}`, role: 'viewer', guest: false },
                style: kinds.length ? kinds[i % kinds.length] : '', joinAt: Math.round(i * hz * gap),
                keys: dirs.length > 0 && (!taps || i % 2 === 1), next: 0, aim: null, held: null, button: null, own: null, on: new Set(),
            }));
            const stepMs = [];
            // The owner's first tool once (Shrimp Race's start), then the ones placed by a tap (food, a star); never one
            // that asks first (clear) nor a later button that would undo the first (stop).
            const usable = meta.tools.filter((t) => !t.confirm);
            const tools = usable.length ? [usable[0], ...usable.slice(1).filter((t) => t.tap), ...(usable[0].tap ? [usable[0]] : [])] : [];
            const toolAt = !tools.length ? [] : (tools.length > 1 ? [0.3, 0.55, 0.8] : [0.3]).map((k) => Math.round(steps * k));
            const frames = []; const errors = []; const events = {};
            let refused = 0; let lastText = ''; let n = 0; let usedTools = 0;
            const used = [];
            for (let i = 0; i < steps; i++) {
                const calls = [];
                const call = (c) => calls.push({ ref: `${++n}`, ...c });
                for (const s of crowd) {
                    if (i < s.joinAt) continue;
                    if (i === s.joinAt) { call({ fn: 'join', player: s.p, args: { style: s.style }, save: null }); s.next = i + Math.round(hz * between(0.2, 0.6)); continue; }
                    if (s.button) { call({ fn: 'input', player: s.p, input: { type: 'key', key: s.button, down: false } }); s.button = null; }
                    // The game's own buttons (meta.input.buttons): now and then a press; a hold lets go the next step,
                    // a toggle flips.
                    if (s.own) { call({ fn: 'input', player: s.p, input: { type: 'button', key: s.own, down: false } }); s.own = null; }
                    if (own.length && rnd() < 0.03) {
                        const b = own[Math.floor(rnd() * own.length)];
                        if (b.toggle) {
                            const on = !s.on.has(b.key);
                            if (on) s.on.add(b.key); else s.on.delete(b.key);
                            call({ fn: 'input', player: s.p, input: { type: 'button', key: b.key, down: true, on } });
                        } else { call({ fn: 'input', player: s.p, input: { type: 'button', key: b.key, down: true } }); s.own = b.key; }
                    }
                    if (s.keys) {
                        if (i >= s.next) {
                            if (s.held) call({ fn: 'input', player: s.p, input: { type: 'key', key: s.held, down: false } });
                            s.held = dirs[Math.floor(rnd() * dirs.length)];
                            call({ fn: 'input', player: s.p, input: { type: 'key', key: s.held, down: true } });
                            s.next = i + Math.round(hz * between(0.5, 1.4));
                        }
                        if (buttons.length && rnd() < 0.04) { s.button = buttons[Math.floor(rnd() * buttons.length)]; call({ fn: 'input', player: s.p, input: { type: 'key', key: s.button, down: true } }); }
                        continue;
                    }
                    if (!taps) continue;
                    if (s.aim && s.aim.left > 0 && i % Math.max(1, Math.round(hz * 0.3)) === 0) {
                        s.aim.x = Math.min(0.95, Math.max(0.05, s.aim.x + s.aim.vx)); s.aim.y = Math.min(0.9, Math.max(0.1, s.aim.y + s.aim.vy)); s.aim.left -= 1;
                        call({ fn: 'input', player: s.p, input: { type: 'aim', x: s.aim.x, y: s.aim.y } });
                    }
                    if (i >= s.next) {
                        const x = between(0.1, 0.9); const y = between(0.2, 0.85);
                        call({ fn: 'input', player: s.p, input: { type: 'tap', x, y } });
                        if (meta.input.aim) s.aim = { x, y, vx: between(-0.06, 0.06), vy: between(-0.04, 0.04), left: 3 };
                        s.next = i + Math.round(hz * between(0.8, 2));
                    }
                }
                if (toolAt.includes(i)) {
                    const t = usedTools === 0 ? tools[0] : tools[1 + ((usedTools - 1) % (tools.length - 1))]; usedTools += 1;
                    used.push(t.name);
                    call({ fn: 'owner', action: t.name, args: { ...t.args, ...(t.tap ? { x: between(0.2, 0.8), y: between(0.25, 0.75) } : {}) } });
                }
                const stepAt = Date.now();
                const s = await ask({ type: 'step', key, input: { dt, now: 1000 + Math.round(i * dt * 1000), seed: seed + i, calls, settings, options: opts, saves: false, world: false, robot: EMPTY_ROBOT }, limits }, REPLY_MS + limits.callMs);
                stepMs.push(Date.now() - stepAt);
                if (s.error) { errors.push(s.error); break; }
                for (const e of s.errors || []) if (errors.length < 5 && !errors.includes(e)) errors.push(e);
                for (const rep of s.replies || []) if (rep.ok === false) refused += 1;
                const { players: _p, ...view } = cleanView(s.view);
                for (const e of view.events) events[e.type] = (events[e.type] || 0) + 1;
                const text = JSON.stringify(view);
                // An unchanged view is recorded as null: the player keeps the last one.
                frames.push(text === lastText && !view.events.length ? null : compact(view));
                lastText = text;
                if (s.errors && s.errors.length) break;   // shown up to where it broke
            }
            const last = [...frames].reverse().find(Boolean) || null;
            return {
                ok: !errors.length, ...(errors.length ? { error: errors[0] } : {}),
                meta: r.meta || {},
                ...(resolved.refs.length ? { modules: resolved.refs } : {}),
                // What a viewer's stage frame says about the game, so the recording plays in the same renderer.
                game: {
                    element: 'play', name: meta.name, styles: fromOptions && fromOptions.length ? fromOptions : meta.styles.map((k) => ({ key: k, label: k })),
                    join: meta.join, tap: meta.tap, ...(meta.tap_touch ? { tap_touch: meta.tap_touch } : {}), tick_hz: hz, picker: meta.picker, art: meta.art, effects: meta.effects, input: meta.input,
                    settings, can_play: false, playing: false, actions_label: meta.actions, you_labels: meta.you,
                },
                ...(styles && typeof styles === 'object' ? { styles } : {}),
                hz, frames,
                tally: {
                    seconds: Math.round((frames.length / hz) * 10) / 10, players: crowd.filter((c) => c.joinAt < frames.length).length,
                    sprites: last ? last.sprites.length : 0, shapes: last ? last.shapes.length : 0, hud: last ? last.hud : {},
                    events, refused, tools: used, keys: crowd.some((c) => c.keys), errors, ms: Date.now() - began,
                    // How long a step took in the sandbox (the shared worker's queue included), against the step's time.
                    step_ms: { avg: stepMs.length ? Math.round((stepMs.reduce((a, b) => a + b, 0) / stepMs.length) * 10) / 10 : 0, max: stepMs.length ? Math.max(...stepMs) : 0, budget: Math.round(1000 / hz) },
                    buttons: own.length > 0,
                },
            };
        } finally { if (worker) worker.postMessage({ type: 'drop', key }); }
    }

    async function check(code) {
        if (typeof code !== 'string' || !code.trim()) return { ok: false, error: 'a game needs code' };
        const key = `check:${++seq}`;
        try {
            let resolved;
            try { resolved = await resolveFor(code); } catch (err) { return { ok: false, error: (err && err.message) || 'its modules could not be resolved' }; }
            const r = await ask({ type: 'load', key, code, world: null, limits, modules: resolved.modules, aliases: resolved.aliases }, LOAD_REPLY_MS + limits.loadMs);
            if (!r.ok) return { ok: false, error: r.error || 'it did not load' };
            const p = { id: 'usr_check0000', name: 'Tester', role: 'viewer', guest: false };
            const meta = metaOf(r.meta || {}, 'A game');
            const calls = [{ ref: '1', fn: 'join', player: p, args: {}, save: null }, { ref: '2', fn: 'input', player: p, input: { type: 'tap', x: 0.5, y: 0.5 } }];
            // Its first tool, as the owner would use it (at the middle when it is placed by a tap); a key when it takes keys.
            const tool = meta.tools[0];
            if (tool) calls.push({ ref: '3', fn: 'owner', action: tool.name, args: { ...tool.args, ...(tool.tap ? { x: 0.5, y: 0.5 } : {}) } });
            if (meta.input.keys.length) calls.push({ ref: '4', fn: 'input', player: p, input: { type: 'key', key: meta.input.keys[0], down: true } });
            const s = await ask({ type: 'step', key, input: { dt: 0.1, now: 1000, seed: 7, calls, settings: cleanSettings({}), saves: true, world: true, robot: EMPTY_ROBOT }, limits }, REPLY_MS + limits.callMs);
            if (s.error) return { ok: false, error: s.error };
            if (s.errors && s.errors.length) return { ok: false, error: s.errors[0] };
            if (!s.view || typeof s.view !== 'object') return { ok: false, error: 'view(world) must answer { sprites, dots, shapes, hud }' };
            return { ok: true, meta: r.meta || {}, view: cleanView(s.view), tried: { tool: tool ? tool.name : null, key: meta.input.keys[0] || null }, modules: resolved.refs };
        } finally { if (worker) worker.postMessage({ type: 'drop', key }); }
    }

    return { attach, frameFor, input, owner, left, changed, running, check, play, open, close, broadcastFrames, metaFor, robotChanged, vote: polls.vote, pollTool: polls.tool, chat, chatGame: gameWord, runRule: rules.run, ruleHistory: rules.historyOf, _rules: rules, _games: games, _polls: polls, _robotViews: robotViews };
}

/** A game's meta, checked: its name, pace, characters, the words on its picker and taps, and its options' schema. */
function metaOf(meta, fallbackName) {
    const m = meta && typeof meta === 'object' ? meta : {};
    return {
        name: typeof m.name === 'string' ? m.name.slice(0, 60) : fallbackName,
        tick_hz: Math.min(20, Math.max(2, Number(m.tick_hz) || 10)),
        styles: Array.isArray(m.styles) ? m.styles.filter((s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(s)).slice(0, require('./catalog').MAX_LOOKS) : [],
        join: typeof m.join === 'string' ? m.join.slice(0, 60) : 'Join the game',
        tap: typeof m.tap === 'string' ? m.tap.slice(0, 60) : '',
        // The same hint for a touch screen (a phone has no arrow keys): shown instead of tap on a coarse pointer. Optional.
        ...(typeof m.tap_touch === 'string' && m.tap_touch.trim() ? { tap_touch: m.tap_touch.trim().slice(0, 120) } : {}),
        // How the join picker shows the styles: drawn as the game draws them, as plain colours (a paint game), or not at
        // all (a keypad with no characters): Play joins at once.
        picker: ['swatch', 'none'].includes(m.picker) ? m.picker : 'sprite',
        options: cleanOptionSchema(m.options),
        actions: typeof m.actions === 'string' ? m.actions.slice(0, 30) : 'Your moves',
        you: Object.fromEntries(Object.entries(m.you && typeof m.you === 'object' ? m.you : {}).filter(([k, v]) => /^[A-Za-z0-9_]{1,32}$/.test(k) && typeof v === 'string').slice(0, 8).map(([k, v]) => [k, v.slice(0, 24)])),
        // The events its view sends (for sounds on the Stage page): { eat: 'A shrimp eats a pellet' }.
        events: Object.fromEntries(Object.entries(m.events && typeof m.events === 'object' ? m.events : {}).filter(([k, v]) => /^[A-Za-z0-9_-]{1,32}$/.test(k) && typeof v === 'string').slice(0, 16).map(([k, v]) => [k, v.slice(0, 60)])),
        ...(typeof m.description === 'string' ? { description: m.description.slice(0, 280) } : {}),
        // What it is drawn on with no stream under it (the play page): one of catalog's BACKDROPS.
        ...(require('./catalog').BACKDROPS.includes(m.backdrop) ? { backdrop: m.backdrop } : {}),
        // Its play area (12-12, Maticus's cockpit): 'picture' (the default, the picture as drawn) or 'fill' (the whole
        // player, bars and all); bleed 0 to 0.1 lets art run that share past the area's edges (a cockpit's frame).
        ...(m.area === 'fill' ? { area: 'fill' } : {}),
        ...(Number(m.bleed) > 0 ? { bleed: Math.round(Math.min(0.1, Number(m.bleed)) * 1000) / 1000 } : {}),
        art: cleanArt(m.art),
        tools: Array.isArray(m.tools) ? cleanTools(m.tools) : (m.events && typeof m.events === 'object' && m.events.food ? cleanTools(LEGACY_TOOLS) : []),
        effects: cleanEffects(m.effects),
        input: cleanInput(m.input),
        // Where its buttons sit unless the owner says otherwise (the game element's props.controls).
        ...(m.controls ? { controls: cleanControls(m.controls) } : {}),
    };
}
// Bot's own tools for the owner and Mods on any game (the Players sheet): take one player out, start again.
const MOD_TOOLS = ['remove', 'reset'];
/** Args as one comparable string, whatever the order of their keys (an owner button's against a Mod's press). */
function sameArgs(v) {
    const sort = (x) => (Array.isArray(x) ? x.map(sort) : x && typeof x === 'object'
        ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x);
    return JSON.stringify(sort(v && typeof v === 'object' ? v : {}));
}
// A game written before meta.tools (a copy of Shrimp Quest's code) that drops food keeps the food tools it had.
const LEGACY_TOOLS = [
    { name: 'food', label: 'Food here', words: 'Tap where it should fall', tap: true },
    { name: 'food', label: 'Food', words: 'A handful, anywhere' },
    { name: 'clear_food', label: 'Clear food', words: 'Every pellet goes' },
];

module.exports = { createStageGames, TEMPLATES, templateCode, LIMITS, FAIL_LIMIT, metaOf };
