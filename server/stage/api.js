'use strict';
/**
 * The stage's API (design ~/openvibe/research-2026-12-03/stage.md), under /api/v1. The robot's owner, a service acting
 * for them, or their agent (the same calls Bot's MCP stage tools make):
 *
 *   GET    /robots/:id/stage                    the elements (a game with its code), pictures, the catalog, templates,
 *                                               how the game is running, and the robot data picker's paths + public state
 *   GET    /robots/:id/stage/robot              the robot data picker's paths (catalog ROBOT_PATHS + declared sensors)
 *                                               and the same public state a stage view gets, live for the picker
 *   POST   /robots/:id/stage/elements           add one { kind, name, props, place, visible, enabled, code? }
 *   PATCH  /robots/:id/stage/elements/:eid      change one (a game's new code is checked first, and starts a new world)
 *   DELETE /robots/:id/stage/elements/:eid
 *   POST   /robots/:id/stage/check              { code } → does this game load, take a join and a tap, and answer a view
 *   POST   /robots/:id/stage/play               { code?, seconds? } → the game (this code, or the stage's own) played by
 *                                               pretend viewers for a few seconds: its recording and what happened
 *   POST   /robots/:id/stage/share              { name?, description? } → the stage's game on OpenVibe.Design's gallery,
 *                                               as its owner (their own token); pretend viewers must play it first
 *   GET    /robots/:id/stage/gallery?q=         stage games on the gallery
 *   POST   /robots/:id/stage/gallery/:listing/use   put one on this stage (checked again; it replaces the game)
 *   GET    /robots/:id/stage/art                can a picture be made now (OpenVibe.Design's Stage art gate) → { available }
 *                                               or { available: false, code, reason }; the editor shows Make art or why not
 *   POST   /robots/:id/stage/art/picture        { prompt } → one picture made by OpenVibe.Design within its owner's budget,
 *                                               as the owner (their own token), kept in Pictures → { asset, credit }; a
 *                                               refusal carries Design's plain reason. One at a time per stage.
 *   POST   /robots/:id/stage/assets?name=       a picture's bytes (image/png, image/webp, image/gif; 1 MB, 4096 px)
 *   DELETE /robots/:id/stage/assets/:aid
 *   POST   /robots/:id/stage/actions            { action, args } an owner tool of the game: food, reset, remove …
 *   POST   /robots/:id/stage/reset              the game's world starts again (players keep their saved progress)
 *
 * Every change tells the robot's viewers at once (games.changed). A game is checked in the sandbox before it is saved.
 */
const express = require('express');
const { fail } = require('../util');
const { KINDS, robotPaths } = require('./catalog');
const { present, sniffImage, sniffAudio, MAX_ASSETS } = require('./store');
const { TEMPLATES, templateCode } = require('./games');
const packs = require('./pack');
const { fetchPublic } = require('../net/fetch-public');
const { shareGame, useListing, ART_DOWN } = require('./gallery');

/** The person's own Network token on this request (Bot's session cookie, or the Bearer they called with). */
const personToken = (req) => (req.cookies && req.cookies.ov_token) || (/^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || '')) || [])[1] || null;

const MAX_ASSET = 1024 * 1024;
// The stages making a picture now, shared by both mounts: a second press (a double click, a retry after the page gave
// up) while one is out would be a second paid picture.
const making = new Set();
const MAX_SOUND = 512 * 1024;   // an event sound: short
const SOUND_TYPES = ['audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/wave'];
const MAX_SIDE = 4096;
const PACK_TYPES = ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'];

/**
 * Mounted twice: on /api/v1 (prefix /robots/:id/stage; a token, a service, an agent) and on Bot's own pages (prefix
 * /panel/:id/stage/api; the owner's session cookie, every change from this site only: guard). Same calls, same checks.
 */
function stageRoutes(r, { domain, owner, manage, wrap, me, stageGames, stageGallery = null, robotSnapshot = null, prefix = '/robots/:id/stage', guard = [], fetchUrl = fetchPublic }) {
    const P = prefix;
    const m = [...(Array.isArray(manage) ? manage : [manage]), ...guard];
    const store = domain.stage;
    const ready = () => { if (!store || !stageGames) fail(503, 'bot.stage_unavailable', 'the stage is not available here'); };

    async function checkGame(body, had) {
        const kind = had ? had.kind : body.kind;
        if (kind !== 'game') return [];
        const template = body.props && body.props.template !== undefined ? body.props.template : had && had.props && had.props.template;
        const code = body.code !== undefined ? body.code : null;
        if (code == null && !(had && had.code) && !TEMPLATES[template]) fail(422, 'bot.invalid_element', `a game needs code or a template (${Object.keys(TEMPLATES).join(', ')})`);
        if (typeof code === 'string' && code.trim()) {
            const c = await stageGames.check(code);
            if (!c.ok) fail(422, 'bot.game_failed', c.error);
            return Array.isArray(c.modules) ? c.modules : [];
        }
        // Back to the template (code: null): no own code, so no modules. A props-only change keeps the saved game's.
        if (body.code !== undefined && (body.code === null || body.code === '')) return [];
        if (had && had.code && code == null) return Array.isArray(had.modules) ? had.modules : [];
        return Array.isArray(had && had.modules) ? had.modules : [];
    }

    /** The stage's game's meta (its options' schema, its characters), for the editor and agents. */
    async function gameMeta(list) {
        const el = list.find((e) => e.kind === 'game');
        return el ? stageGames.metaFor(el).catch(() => null) : null;
    }
    /** The Stage editor's Robot data picker: catalog paths + this robot's declared sensors and its public state. */
    async function robotData(robotId) {
        let snap = null;
        if (robotSnapshot) { try { snap = await robotSnapshot(robotId); } catch { snap = null; } }
        const sensors = [...new Set((Array.isArray(snap && snap.sensors) ? snap.sensors : []).filter((k) => typeof k === 'string'))];
        return {
            // The same public state a watcher's robot_state frame carries (server/realtime.js publicState).
            state: snap && snap.state && typeof snap.state === 'object' ? snap.state : null,
            sensors,
            paths: robotPaths(sensors),
        };
    }
    r.get(P, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const list = await store.list(robot.id);
        res.json({
            elements: list.map((e) => present(e, { code: true })),
            assets: await store.assets(robot.id),
            // Where a shared game's listing lives (its id after this), for the Share tab's link.
            ...(stageGallery ? { gallery: { listing_base: stageGallery.url({ id: '' }) } } : {}),
            catalog: Object.entries(KINDS).map(([kind, k]) => ({ kind, label: k.label, words: k.words, props: k.props })),
            templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, words: t.words })),
            game: stageGames.running(robot.id),
            game_meta: await gameMeta(list),
            robot: await robotData(robot.id),
            // Each rule's last runs (when, why, what each action answered), for the Stage page and agents.
            rules: Object.fromEntries(await Promise.all(list.filter((e) => e.kind === 'rule').map(async (e) => [e.id, await stageGames.ruleHistory(e.id)]))),
        });
    }));
    r.get(`${P}/robot`, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        res.json(await robotData(robot.id));
    }));
    r.get(`${P}/templates/:tid`, wrap(async (req, res) => {
        ready();
        await owner(req, req.params.id);
        const code = templateCode(req.params.tid);
        if (!code) fail(404, 'bot.template_not_found', `no template ${req.params.tid}`);
        res.json({ id: req.params.tid, name: TEMPLATES[req.params.tid].name, code });
    }));
    r.post(`${P}/elements`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const body = req.body || {};
        const modules = await checkGame(body, null);
        const made = await store.create(robot.id, me(req), { ...body, modules });
        await stageGames.changed(robot.id);
        res.status(201).json({ element: present(made, { code: true }) });
    }));
    r.patch(`${P}/elements/:eid`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const had = await store.get(robot.id, req.params.eid);
        if (!had) fail(404, 'bot.element_not_found', 'no such element on this robot\'s stage');
        const body = req.body || {};
        const modules = await checkGame(body, had);
        const updated = await store.update(robot.id, had.id, { ...body, modules }, me(req));
        await stageGames.changed(robot.id);
        res.json({ element: present(updated, { code: true }) });
    }));
    // A game's code history: the versions its changes replaced (the last 20), one with its code, and a restore (the old
    // code becomes the newest version, checked like any new code; the code it replaces is kept too).
    r.get(`${P}/elements/:eid/versions`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const el = await store.get(robot.id, req.params.eid);
        if (!el || el.kind !== 'game') fail(404, 'bot.not_found', 'no such game on this stage');
        res.json({ element: el.id, revision: el.revision, versions: await store.versions(el.id) });
    }));
    r.get(`${P}/elements/:eid/versions/:rev`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const el = await store.get(robot.id, req.params.eid);
        const v = el && el.kind === 'game' ? await store.version(el.id, Number(req.params.rev) || 0) : null;
        if (!v) fail(404, 'bot.not_found', 'no such version');
        res.json({ element: el.id, revision: v.revision, size: v.size, code: v.code });
    }));
    r.post(`${P}/elements/:eid/versions/:rev/restore`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const el = await store.get(robot.id, req.params.eid);
        const v = el && el.kind === 'game' ? await store.version(el.id, Number(req.params.rev) || 0) : null;
        if (!v) fail(404, 'bot.not_found', 'no such version');
        const c = await stageGames.check(v.code);
        if (!c.ok) fail(422, 'bot.game_failed', c.error);
        const saved = await store.update(robot.id, el.id, { code: v.code, modules: c.modules || [] }, me(req));
        await stageGames.changed(robot.id, { reset: true });
        res.json({ element: present(saved, { code: true }), restored: v.revision });
    }));
    // Copy a stage from another of this owner's robots (a setup made once, used on each; the Stage page's "From another
    // robot", an agent): its elements, a game's code, its pictures and sounds; worlds and players' progress stay behind.
    r.get(`${P}/copy-sources`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const mine = (await domain.robots.list(robot.owner_subject)).filter((x) => x.id !== robot.id);
        const sources = [];
        for (const x of mine.slice(0, 50)) {
            const els = await store.list(x.id);
            if (els.length) sources.push({ id: x.id, name: x.name, elements: els.length, kinds: [...new Set(els.map((e) => e.kind))] });
        }
        res.json({ sources });
    }));
    r.post(`${P}/copy`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const from = await owner(req, String((req.body && req.body.from) || ''));
        if (from.id === robot.id) fail(422, 'bot.invalid_input', 'copy from another robot');
        const out = await store.copyFrom(from.id, robot.id, me(req), { replace: !!(req.body && req.body.replace) });
        await stageGames.changed(robot.id, { reset: true });
        res.json({ copied: out, elements: (await store.list(robot.id)).map((e) => present(e, { code: true })) });
    }));
    // A rule's "Run it now" (the Stage page, an agent): its actions at once, as on its time → each one's answer.
    r.post(`${P}/elements/:eid/run`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const el = await store.get(robot.id, req.params.eid);
        if (!el || el.kind !== 'rule') fail(404, 'bot.not_found', 'no such rule on this stage');
        const results = await stageGames.runRule(robot.id, el, 'now');
        res.json({ element: el.id, results, ...(await stageGames.ruleHistory(el.id)) });
    }));
    r.delete(`${P}/elements/:eid`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        if (!(await store.remove(robot.id, req.params.eid))) fail(404, 'bot.element_not_found', 'no such element on this robot\'s stage');
        await stageGames.changed(robot.id);
        res.status(204).end();
    }));
    r.post(`${P}/check`, ...m, wrap(async (req, res) => {
        ready();
        await owner(req, req.params.id);
        res.json(await stageGames.check(String((req.body && req.body.code) || '')));
    }));
    // The game played by pretend viewers (games.play): a draft's code from the body, else the stage's own game; the
    // owner's options and looks either way. Nobody else sees it and nothing is saved.
    r.post(`${P}/play`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const body = req.body || {};
        const el = (await store.list(robot.id)).find((e) => e.kind === 'game') || null;
        const own = el ? (el.code || templateCode(el.props && el.props.template)) : null;
        const code = typeof body.code === 'string' && body.code.trim() ? body.code : own;
        if (!code) fail(422, 'bot.invalid_element', 'there is no game to play: send its code');
        const p = (el && el.props) || {};
        res.setHeader('Cache-Control', 'no-store');
        res.json(await stageGames.play(code, { seconds: body.seconds, players: body.players, options: p.options, styles: p.styles }));
    }));
    // The gallery (OpenVibe.Design's, server/stage/gallery.js): share this stage's game, find others, take one.
    const galleryReady = () => { if (!stageGallery) fail(503, 'bot.unavailable', 'the gallery is not available here'); };
    r.post(`${P}/share`, ...m, wrap(async (req, res) => {
        ready(); galleryReady();
        const robot = await owner(req, req.params.id);
        const el = (await store.list(robot.id)).find((e) => e.kind === 'game') || null;
        const code = el ? (el.code || templateCode(el.props && el.props.template)) : null;
        const body = req.body || {};
        const out = await shareGame({ gallery: stageGallery, store, stageGames, robot, el, code, token: personToken(req), name: body.name, description: body.description });
        if (!out.ok) fail(out.status >= 400 && out.status < 600 ? out.status : 502, 'bot.share_refused', out.reason);
        res.status(201).json({ listing: { id: out.listing.id, slug: out.listing.slug, url: stageGallery.url(out.listing) } });
    }));
    r.get(`${P}/gallery`, ...m, wrap(async (req, res) => {
        ready(); galleryReady();
        await owner(req, req.params.id);
        const out = await stageGallery.search({ q: typeof req.query.q === 'string' ? req.query.q : '' });
        if (!out.ok) fail(502, 'bot.gallery_down', out.reason);
        res.json({ listings: out.listings });
    }));
    r.post(`${P}/gallery/:listing/use`, ...m, wrap(async (req, res) => {
        ready(); galleryReady();
        const robot = await owner(req, req.params.id);
        const listing = await stageGallery.listing(req.params.listing);
        if (!listing) fail(404, 'bot.listing_not_found', 'that game is not on the gallery (or OpenVibe.Design did not answer)');
        const got = await useListing({ store, stageGames, robot, subject: me(req), listing });
        res.status(201).json({ element: present(got.element, { code: true }), files: got.files, replaced: got.replaced });
    }));
    // Make art (plan 368): only Design's owner gate decides. This asks; it makes nothing and spends nothing.
    r.get(`${P}/art`, ...m, wrap(async (req, res) => {
        ready();
        await owner(req, req.params.id);
        res.setHeader('Cache-Control', 'no-store');
        res.json(stageGallery && typeof stageGallery.art === 'function' ? await stageGallery.art() : { ...ART_DOWN });
    }));
    r.post(`${P}/art/picture`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        res.setHeader('Cache-Control', 'no-store');
        const prompt = typeof (req.body && req.body.prompt) === 'string' ? req.body.prompt.trim().slice(0, 1000) : '';
        if (!prompt) fail(422, 'bot.invalid_prompt', 'Say what the picture should show.');
        if (!stageGallery || typeof stageGallery.picture !== 'function') fail(503, 'bot.stage_art_refused', ART_DOWN.reason);
        if (making.has(robot.id)) fail(409, 'bot.stage_art_busy', 'A picture is being made for this stage. It shows in Pictures when it is ready.');
        making.add(robot.id);   // before any wait, so two presses at the same moment are still one picture
        try {
            // A full stage could not keep it, so it is not made (and paid for) at all.
            if ((await store.assets(robot.id)).length >= MAX_ASSETS) fail(409, 'bot.too_many_assets', `A stage keeps at most ${MAX_ASSETS} pictures and sounds: remove one first.`);
            const out = await stageGallery.picture({ token: personToken(req), prompt });
            if (!out.ok) fail(out.status, 'bot.stage_art_refused', out.reason);
            // It may have taken minutes: the robot must still be this person's before the picture goes on its stage.
            await owner(req, req.params.id);
            const asset = await keepAsset(store, robot.id, me(req), out.bytes, prompt.slice(0, 60)).catch((e) => {
                fail(e.status || 422, 'bot.stage_art_not_kept', `The picture was made, but it could not be kept: ${e.detail || e.message}`);
            });
            res.status(201).json({ asset, credit: out.credit || null });
        } finally {
            making.delete(robot.id);
        }
    }));
    r.post(`${P}/assets`, ...m, express.raw({ type: ['image/png', 'image/webp', 'image/gif', ...SOUND_TYPES], limit: MAX_ASSET }), wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const bytes = Buffer.isBuffer(req.body) ? req.body : null;
        res.status(201).json({ asset: await keepAsset(store, robot.id, me(req), bytes, req.query.name) });
    }));
    // A picture or sound from a link (an agent that made or found one, a file on the owner's own site): fetched by Bot
    // over HTTPS from a public address only, checked by its bytes as any upload.
    r.post(`${P}/assets/from-url`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const body = req.body || {};
        const got = await fetchUrl(String(body.url || ''), { maxBytes: MAX_ASSET }).catch((e) => fail(422, 'bot.fetch_failed', `could not get that file: ${e.message}`));
        const name = body.name || decodeURIComponent(String(body.url).split(/[?#]/)[0].split('/').pop() || '').replace(/\.[a-z0-9]{2,4}$/i, '');
        res.status(201).json({ asset: await keepAsset(store, robot.id, me(req), got.bytes, name) });
    }));
    // A pack (server/stage/pack.js, ov-stage-pack@1): one .zip with a pack.json and its files. Its characters become
    // the game's (mode=merge adds them to the ones it has), its sounds the game's, its pictures the stage's.
    r.post(`${P}/pack`, ...m, express.raw({ type: PACK_TYPES, limit: packs.LIMITS.zip }), wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const bytes = Buffer.isBuffer(req.body) ? req.body : null;
        if (!bytes || !bytes.length) fail(415, 'bot.invalid_pack', 'send the pack\'s .zip as the body (Content-Type: application/zip)');
        const out = await packs.importPack({ store, stageGames, templates: TEMPLATES }, robot.id, me(req), bytes, { mode: req.query.mode === 'merge' ? 'merge' : 'replace' });
        res.status(201).json({ imported: out, elements: (await store.list(robot.id)).map((e) => present(e, { code: true })), assets: await store.assets(robot.id) });
    }));
    r.post(`${P}/pack/from-url`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const body = req.body || {};
        const got = await fetchUrl(String(body.url || ''), { maxBytes: packs.LIMITS.zip, timeoutMs: 30_000 }).catch((e) => fail(422, 'bot.fetch_failed', `could not get that pack: ${e.message}`));
        const out = await packs.importPack({ store, stageGames, templates: TEMPLATES }, robot.id, me(req), got.bytes, { mode: body.mode === 'merge' ? 'merge' : 'replace' });
        res.status(201).json({ imported: out, elements: (await store.list(robot.id)).map((e) => present(e, { code: true })), assets: await store.assets(robot.id) });
    }));
    // The stage as a pack: to keep, to share, to load on another robot or another person's stage.
    r.get(`${P}/pack`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const zip = await packs.exportPack({ store, stageGames }, robot);
        const file = `${String(robot.name || 'stage').replace(/[^\w-]+/g, '-').slice(0, 40) || 'stage'}-stage-pack.zip`;
        res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' }).send(zip);
    }));
    r.delete(`${P}/assets/:aid`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        if (!(await store.removeAsset(robot.id, req.params.aid))) fail(404, 'bot.asset_not_found', 'no such picture on this robot\'s stage');
        res.status(204).end();
    }));
    // The owner's tools from outside the overlay (an agent, a routine, the editor): the same queue the overlay uses.
    r.post(`${P}/actions`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        const g = await stageGames.attach(robot.id);
        if (!g) fail(409, 'bot.no_game', 'this stage has no game on');
        const body = req.body || {};
        const answer = await new Promise((resolve) => {
            const r0 = stageGames.owner({ robotId: robot.id, role: 'owner', playerId: me(req) }, { action: body.action, args: body.args }, resolve);
            if (!r0.ok) resolve(r0);
            setTimeout(() => resolve({ ok: true, queued: true }), 3000).unref();
        });
        if (!answer.ok) fail(409, 'bot.game_refused', answer.error || 'the game refused that');
        res.json({ ok: true, ...(answer.queued ? { queued: true } : {}) });
    }));
    r.post(`${P}/reset`, ...m, wrap(async (req, res) => {
        ready();
        const robot = await owner(req, req.params.id);
        await stageGames.changed(robot.id, { reset: true });
        res.json({ ok: true });
    }));
}

/**
 * People's own Stage modules (Task G, 12-16): publish the next version of @<you>/<name>, list its versions and read
 * one version's code. Publishing has the same auth as saving a game (a signed-in person, or a service with
 * bot.robot.manage acting for them); nobody can publish under someone else's name. Reads are public: a game on any
 * stage may require them.
 */
function stageModuleRoutes(r, { domain, wrap, limit = null, guard = [], requireManage = null, identity = null, base = '/stage/modules', author = null }) {
    const store = domain && domain.stage;
    const ready = () => { if (!store || typeof store.publishModule !== 'function') fail(503, 'bot.stage_unavailable', 'the stage is not available here'); };
    const mods = [...(Array.isArray(limit) ? limit : limit ? [limit] : []), ...guard];
    const badName = (name) => !/^[a-z0-9-]{2,40}$/.test(String(name || ''));
    const badOwner = (owner) => !/^[a-z0-9_.-]{1,40}$/.test(String(owner || ''));

    async function authorOf(req) {
        const p = req.principal || { kind: 'anonymous' };
        if (p.kind === 'user') return { subject: p.subject };
        if (p.kind === 'service') {
            if (!requireManage) fail(403, 'bot.forbidden', 'this token may not publish a module');
            return { subject: requireManage(req) };
        }
        fail(401, 'bot.sign_in', 'sign in to publish a module');
        return null;
    }

    // The public Modules browser: one entry per @owner/name at its newest version, newest first, searchable.
    r.get(base, wrap(async (req, res) => {
        ready();
        const q = String(req.query.q == null ? '' : req.query.q).trim().slice(0, 80);
        const limit = req.query.limit == null || req.query.limit === '' ? 50 : (parseInt(String(req.query.limit), 10) || 50);
        let exact = null;
        if (identity && /^@?[A-Za-z0-9_]{3,24}$/.test(q)) {
            try { exact = await identity.byUsername(q.replace(/^@/, '')); } catch { /* exact aliases are optional */ }
        }
        const modules = await store.listModules({ q, limit, authorSubject: exact?.subject });
        const actors = [...new Set(modules.map(m => m.author_subject).filter(Boolean))];
        let names = null;
        if (identity && actors.length) {
            try { names = await identity.names(actors); } catch { /* old module paths remain usable */ }
        }
        res.json({ modules: modules.map(m => {
            const user = exact?.subject === m.author_subject ? exact : names?.get(m.author_subject);
            return { ...m, author: user?.display_name || user?.username || m.author };
        }) });
    }));
    r.post(base, ...mods, wrap(async (req, res) => {
        ready();
        const { subject } = author ? await author(req) : await authorOf(req);
        let username;
        try { username = (await identity?.names([subject], { fresh: true }))?.get(subject)?.username; }
        catch { fail(503, 'bot.network_unavailable', 'OpenVibe.Network did not answer'); }
        if (!username) fail(403, 'bot.forbidden', 'a current OpenVibe identity is required to publish');
        const who = { subject, username: String(username).toLowerCase() };
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        for (const k of ['owner', 'owner_username', 'username', 'author']) {
            if (body[k] != null && body[k] !== '' && String(body[k]).toLowerCase().replace(/^@/, '') !== who.username) {
                fail(403, 'bot.forbidden', 'you may only publish under your own name');
            }
        }
        let name = typeof body.name === 'string' ? body.name.trim() : '';
        let askedOwner = null;
        if (name.startsWith('@')) {
            const m = /^@([^/]+)\/(.+)$/.exec(name);
            if (!m) fail(422, 'bot.invalid_module', 'a module is named @owner/name');
            askedOwner = m[1].toLowerCase();
            name = m[2];
        } else if (body.module != null && typeof body.module === 'string' && body.module.startsWith('@')) {
            const m = /^@([^/]+)\/(.+)$/.exec(body.module.trim());
            if (!m) fail(422, 'bot.invalid_module', 'a module is named @owner/name');
            askedOwner = m[1].toLowerCase();
            if (!name) name = m[2];
        }
        if (askedOwner && askedOwner !== who.username) fail(403, 'bot.forbidden', 'you may only publish under your own name');
        if (badName(name)) fail(422, 'bot.invalid_module', 'a module name is lowercase letters, digits and dashes, 2 to 40 characters');
        if (typeof body.code !== 'string' || !body.code.trim()) fail(422, 'bot.invalid_module', 'a module needs code');
        const made = await store.publishModule(who.username, { name, code: body.code, about: body.about, subject: who.subject });
        res.status(201).json({ module: made, owner: made.owner, name: made.name, version: made.version, ref: made.ref, about: made.about, created_at: made.created_at });
    }));
    r.get(`${base}/@:owner/:name`, wrap(async (req, res) => {
        ready();
        const owner = String(req.params.owner || '').toLowerCase();
        const name = String(req.params.name || '');
        if (badOwner(owner) || badName(name)) fail(404, 'bot.module_not_found', `module @${owner}/${name} not found`);
        const versions = await store.moduleVersions(owner, name);
        if (!versions.length) fail(404, 'bot.module_not_found', `module @${owner}/${name} not found`);
        res.json({ owner, name, versions });
    }));
    r.get(`${base}/@:owner/:name/:version`, wrap(async (req, res) => {
        ready();
        const owner = String(req.params.owner || '').toLowerCase();
        const name = String(req.params.name || '');
        if (badOwner(owner) || badName(name)) fail(404, 'bot.module_not_found', `module @${owner}/${name} not found`);
        const version = /^[1-9]\d*$/.test(String(req.params.version || '')) ? Number(req.params.version) : null;
        const row = version ? await store.moduleVersion(owner, name, version) : null;
        if (!row) fail(404, 'bot.module_not_found', `module @${owner}/${name}${version ? `@${version}` : ''} not found`);
        res.json({ owner: row.owner, name: row.name, version: row.version, ref: row.ref, about: row.about, created_at: row.created_at, size: row.size, code: row.code });
    }));
}

/**
 * Check a file by its bytes and keep it on a robot's stage: a PNG, WebP or GIF picture (at most MAX_SIDE a side) or an
 * MP3, OGG or WAV sound (at most MAX_SOUND). The upload, a link and the agents' tools all come here. → the asset
 */
async function keepAsset(store, robotId, subject, bytes, name) {
    if (!bytes || !bytes.length) fail(415, 'bot.invalid_asset', 'send the file\'s bytes: a PNG, WebP or GIF picture, or an MP3, OGG or WAV sound');
    if (bytes.length > MAX_ASSET) fail(413, 'bot.invalid_asset', `a file is at most ${MAX_ASSET / 1024} KB (WebP keeps transparency and is small)`);
    const clean = (v, d) => String(v || d).replace(/[^\w .()-]/g, '').slice(0, 80) || d;
    // A sound (the stage's event sounds): known by its bytes too, at most MAX_SOUND.
    const sound = sniffImage(bytes) ? null : sniffAudio(bytes);
    if (sound) {
        if (bytes.length > MAX_SOUND) fail(413, 'bot.invalid_asset', `a sound is at most ${MAX_SOUND / 1024} KB: keep it short`);
        return store.putAsset(robotId, subject, { name: clean(name, 'sound'), mime: sound.mime, bytes, width: 0, height: 0 });
    }
    const kind = sniffImage(bytes);
    if (!kind) fail(415, 'bot.invalid_asset', 'that is not a PNG, WebP or GIF picture, nor an MP3, OGG or WAV sound');
    if (!kind.width || !kind.height || kind.width > MAX_SIDE || kind.height > MAX_SIDE) fail(422, 'bot.invalid_asset', `a picture is at most ${MAX_SIDE} px on a side`);
    return store.putAsset(robotId, subject, { name: clean(name, 'picture'), mime: kind.mime, bytes, width: kind.width, height: kind.height });
}

module.exports = { stageRoutes, stageModuleRoutes, keepAsset, MAX_ASSET, MAX_SOUND };
