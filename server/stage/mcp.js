'use strict';
/**
 * The stage as tools for the person's own agent, on Bot's one /mcp endpoint beside the crowd mixers (server/crowd/mcp.js
 * mounts them). The owner, 12-03: "plug in an AI or tell your AI agent to add shit onto your stream". Only the robot's
 * owner; an agent with a read grant reaches the read tools, the rest need read and write.
 *
 *   stage                 read   a robot's stage: its elements (a game with its code), pictures, the catalog, the game
 *                                templates and how its game is running (players, the last error)
 *   stage_template        read   a template's code (Shrimp Quest): the example to copy
 *   stage_game_check      read   try a game's code in the sandbox: does it load, take a join, a tap and an owner tool,
 *                                and answer a view
 *   stage_element_save    write  add an element or change one (a game's new code is tried first, and starts a new world)
 *   stage_element_remove  write, destructive
 *   stage_tool            write  use the game's owner tool (food, reset, remove …), as the owner would from the overlay
 *   stage_asset_add       write  a picture or sound for the stage, from a public HTTPS link or as base64
 *   stage_pack_import     write  a pack (.zip with pack.json: characters with their sprite sheets, sounds, pictures), from a
 *                                link or as base64; its characters become the game's
 *   stage_module_publish  write  publish the next version of the person's own Stage module @<them>/<name>
 *   stage_module_get      read   a Stage module's versions, or one version's code
 */
const { BotError } = require('../util');
const { KINDS } = require('./catalog');
const { present, ELEMENT_ID, MAX_CODE } = require('./store');
const { TEMPLATES, templateCode } = require('./games');
const packs = require('./pack');
const { useListing } = require('./gallery');
const { fetchPublic } = require('../net/fetch-public');

// What a tool call may carry as base64 (the /mcp body is 4 MB): bigger goes by link.
const MAX_INLINE = 2 * 1024 * 1024;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const ROBOT = { type: 'string', pattern: '^rob_[0-9A-Za-z_-]{4,60}$', description: 'The robot (from robots).' };
const ELEMENT = { type: 'string', pattern: ELEMENT_ID.source, description: 'The element (from stage).' };
const tool = (name, title, description, properties = {}, { required = [], annotations = READ } = {}) => ({
    name, title, description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: { title, ...annotations },
});

const INSTRUCTIONS = 'The stage is what the person shows on their stream: elements drawn over the video on OpenVibe Live and in the robot\'s panel '
    + `on OpenVibe Bot. Kinds: ${Object.keys(KINDS).join(', ')}. Place each with place.overlay { x, y, w, h } as shares of the video (0 to 1); `
    + 'place.phone is its own box on phones (a video under 560 px wide) and place.when { value: a binding, op: > >= < <= = != set empty, than } '
    + 'shows it only while that holds. Any element but a game takes props.style { font: system|rounded|serif|mono|display, size 0.5-4, weight '
    + '400|600|800, color, bg, bg_opacity, border, border_width, radius, padding, shadow, opacity, align, animation: fade|pop|slide|pulse|float|glow }. '
    + 'A timer is { mode: countdown|stopwatch|clock, to or since (ISO time), label, done }; a goal { label, value: a binding, target, unit }; a '
    + 'ticker { text with {bindings}, speed }; a shape { fill, fill_to, opacity }; a poll { question, choices (2-6), who: everyone|signed_in, '
    + 'results: live|after } that viewers vote on over the stream, its count bound as {poll.<element id>.total} and {poll.<element id>.leader}. '
    + 'A rule is never drawn: { trigger: { type: every, minutes } | { type: daily, at: "HH:MM", tz } | { type: when, value: a binding, op, than, '
    + 'cooldown_s }, actions: up to 4 of { do: tool, name, args } (a game owner tool) | { do: poll, element, op: close|open|reset } | { do: show|hide, '
    + 'element } }; it runs as the owner while the stage is open. A mod (Custom) is your own HTML with <style> and <script> (code, up to 120,000 '
    + 'characters) drawn in a sealed frame with no network: props { title, values: up to 12 bindings it is sent, presses: up to 8 game actions it may '
    + 'press }; in it, stage.on(fn) calls fn(values) now and on every change, stage.values holds them, stage.press(name, args) presses an allowed '
    + 'action; pictures as data: URIs or the stage\'s own /stage-assets/ files. A game keeps the code each change replaced (the last 20): '
    + 'GET /api/v1/robots/:id/stage/elements/:eid/versions, …/versions/:rev, POST …/versions/:rev/restore. '
    + 'A game\'s sounds: props.sounds { [event type]: { asset: an uploaded sound\'s id (MP3, OGG, WAV), ext, volume 0-1 } } for the moments its '
    + 'meta.events names. '
    + 'Copy another of the owner\'s robots\' stage here: POST /api/v1/robots/:id/stage/copy { from, replace }. '
    + 'Text shows live values in {braces}: {game.hud.<name>}, {game.you.<name>}, {game.players}, {stage.viewers}, {poll.<id>.total}, and the robot\'s public state {robot.online}, {robot.latency_ms}, {robot.battery} (0 to 1), {robot.battery_percent} (0 to 100), {robot.ready.<field>} (LOOI: why, link, armed, yaw_from_center …), {robot.sensors.<a readout the profile declares>}, {robot.drive.x|y|left|right|at} (the latest accepted drive, zeroed after 500 ms, no identity) and {robot.head.value|at}; every path and what is public is in https://openvibe.bot/docs/stage.md#what-a-game-and-its-elements-can-read. A game\'s ctx is { now, random, settings, options, robot }, and ctx.robot is the frozen public state { online, latency_ms, battery, battery_percent, ready, sensors, drive, head } (same values as {robot.*}), read-only; nothing on a stage can command the robot. A button is { label, action: game.owner '
    + '(an owner tool) or game.input (a viewer\'s move), name, args }. A game is JavaScript run on Bot in a sandbox (no network or files, 20 ms '
    + 'a turn): module.exports = { meta: { name, tick_hz, styles }, init(world), join(world, player, args, save), leave(world, player), '
    + 'input(world, player, { type, x, y }), owner(world, action, args), tick(world, dt, ctx), view(world) → { sprites: [{ id, style, anim, x, '
    + 'y, size, flip, label }], dots: [{ x, y, r, color }], hud: {}, events: [] }, saves(world) → { [player id]: progress } }. Coordinates '
    + 'are shares of the video. A handler returns a string to refuse in words. meta.options declares what the owner can change without code '
    + '(number, integer, boolean, text, choice, color, list; a list with styles: true is the game\'s characters) and handlers read ctx.options; '
    + 'set the values with stage_element_save props.options (stage answers game_meta with the schema). view.players gives each player their '
    + 'own { hud, actions } (moves such as upgrades, sent back as input), view.boards rankings for leaderboard elements. '
    + 'Art: stage_asset_add puts a picture (PNG, WebP, GIF; transparent is best) or a sound (MP3, OGG, WAV) on the stage from a public '
    + 'HTTPS link or as base64, and answers its asset id. A character\'s look is a sprite sheet: rows of equal frames, one row per '
    + 'animation; set it on the game with stage_element_save props.styles { [character key]: { asset, frame_w, frame_h, faces: left|right, '
    + 'anims: { idle, swim, settle, turn: { row, frames, fps } } } } (Shrimp Quest plays swim while a shrimp swims, settle while it slows '
    + 'and sinks at its point, idle while it hovers; a missing row plays idle) and list it in props.options.characters [{ key, label, color }] '
    + 'so viewers can pick it. No art needed: a style with no asset is drawn live in each viewer\'s browser, in its look { look: '
    + 'plain|glass|robot|paper|neon|pixel, color, accent, pattern: none|stripes|spots|band }, with all of its motion. A sheet of one frame '
    + 'per row swims anyway (its body bends; still: "still" keeps it still). A change to props replaces them: send the whole props (stage answers them). '
    + `A pack does all of that at once: one .zip with a pack.json { format: "${packs.FORMAT}", name, by, template, characters: [{ key, label, `
    + 'color, sheet: "path in the zip", frame_w, frame_h, faces, anims }], sounds: { [event]: { file, volume } }, pictures: [{ file, name }] } '
    + 'and the files it names: stage_pack_import (mode replace: the pack\'s characters become the game\'s; merge: added to them). '
    + 'GET /api/v1/robots/:id/stage/pack answers any stage as a pack, to keep, share or load elsewhere. '
    + 'The stage kit makes any game, not only shrimp (the whole guide, for agents: https://openvibe.bot/docs/stage.md): meta.art { [character '
    + 'key]: { body: shrimp|shape|glyph|parts, shape: circle|square|triangle|diamond|star|hex|blob|heart|ring, glyph: letters or an emoji, '
    + 'parts: vector art in a box from -1 to 1 facing right [{ p: ellipse|circle|rect|poly|line|tri|arc, x, y, w, h, r, pts, c: #hex|body|accent|'
    + 'dark|light|eye|white|black, a, rot, line, lc, round, swing: { deg, hz, at: [x, y], when: always|move|still }, bob: { dy, hz }, blink, '
    + 'show: move|still }], color, accent, look } } draws its characters with no picture; meta.tools [{ name, label, words, tap, args, confirm }] '
    + 'are the owner\'s buttons (tap: placed where the owner taps); meta.effects { [event type]: [{ fx: ring|burst|bubbles|word|flash|shake|'
    + 'confetti|sparkle, color, text, count, size }] } is what each event looks like (an event may carry its own fx); meta.input { tap, aim (hold '
    + 'and drag sends { type: aim, x, y }), keys: [up, down, left, right, a, b] (input { type: key, key, down }), a, b: button words }; '
    + 'view.shapes up to 200 of { kind: rect|circle|ring|line|poly|star|text, x, y, w, h, r, x2, y2, points, text, size, color, fill, width, '
    + 'alpha, angle, z, glow, id } and sprites may carry say (a bubble), alpha and z. const kit = require(\'stage/kit\') gives clamp, lerp, dist, '
    + 'angle, toward, steer, keep, bounce, wrap, hits, nearest, pick, chance, between, id, every, fx, drain, press, held, axis and board. '
    + 'A pack may carry the whole game: pack.json game: "game.js" and options. '
    + 'Read stage_template star-catch first: it is the kit\'s example (shrimp-quest, shrimp-race, pixel-board and cockpit too; cockpit is the display-only ctx.robot dashboard example). '
    + 'Games people shared are on OpenVibe.Design\'s gallery: stage_gallery finds them, stage_gallery_use puts one on a robot. '
    + 'People\'s own modules: publish a versioned piece of game code once with stage_module_publish { name, code, about? } as @<you>/<name>@N and require it in any game with require(\'@owner/name@N\'); without @N the newest version is used; one module may require built-ins and other modules, up to 8 levels deep with no cycles, and a game records and credits the modules it uses (e.g. Uses @maticus/schools v2). stage_module_get { owner, name, version? } reads a module\'s versions or one version\'s code. '
    + 'Try code with stage_game_check before saving it. Bot keeps the rules: who may play, the tap pace, the player cap, time-outs.';

const TOOLS = [
    tool('stage', 'A robot\'s stage', 'Everything on one robot\'s stage: its elements (id, kind, name, props, place, who sees it; a game with its code), the pictures uploaded for it, the kinds of element, the game templates, and how its game is running (players, the last error).', { robot: ROBOT }, { required: ['robot'] }),
    tool('stage_template', 'A game template', 'A template game\'s code, to read and copy: star-catch (the stage kit\'s example: drawn critters from parts, tap, drag or arrow keys, owner tools, effects, shapes), shrimp-quest (spawn a shrimp, tap to swim, owner food, growth and upgrades kept per account), shrimp-race (tap to race across, rounds, wins kept), pixel-board (paint a shared board of lights, a wait between dots), cockpit (display-only ctx.robot dashboard: battery and link gauges, status lamp, drive stick and throttles, head dial, sensors), show-keys (a keypad for a show that runs elsewhere: no characters, the presses in the hud, read by https://openvibe.bot/docs/stage/keys.js).', { template: { type: 'string', pattern: '^[a-z0-9-]{1,40}$', description: `One of: ${Object.keys(TEMPLATES).join(', ')}.` } }, { required: ['template'] }),
    tool('stage_game_check', 'Try a game', 'Run a game\'s code in the sandbox, without saving it: it must load, take a join, a tap, its first owner tool (meta.tools) and a key when it takes keys, and answer a view; then pretend viewers (three, or players: up to 20) play it for ten seconds (they join as different characters, tap, drag, hold arrow keys, press A and B, and the owner\'s tools are used). Answers ok, its meta, the view, and played: { seconds, players, sprites, shapes, hud (at the end), events (count by type), refused, tools, keys, buttons, errors (each with the game\'s line that threw), step_ms: { avg, max, budget } }, or the error in words. Zero events or a hud that never moved means the game loads but does not play yet; step_ms.max over budget means it is too slow for that crowd.', { robot: ROBOT, code: { type: 'string', minLength: 1, maxLength: MAX_CODE, description: 'The game: JavaScript setting module.exports.' }, players: { type: 'integer', minimum: 1, maximum: 20, description: 'How many pretend viewers play it (3 when left out; 20 tries it at stream size).' } }, { required: ['robot', 'code'] }),
    tool('stage_element_save', 'Save a stage element', 'Add an element to a robot\'s stage (no element), or change one (element). Every field is checked; a game\'s code is tried in the sandbox before it is saved, and new code starts a new world. Viewers see the change at once.', {
        robot: ROBOT, element: ELEMENT,
        kind: { type: 'string', pattern: `^(${Object.keys(KINDS).join('|')})$`, description: `A new element's kind: ${Object.keys(KINDS).join(', ')}.` },
        name: { type: 'string', minLength: 1, maxLength: 60, description: 'A short name.' },
        props: { type: 'object', description: 'What it shows or does; per kind: game { template, settings: { max_players, tap_ms, guests }, styles }, text { text, size, color, align, background }, stat { label, value, unit }, meter { label, value, min, max }, image { asset, alt, fit }, button { label, action, name, args, who }, mod { title, values, presses } (its HTML is code).' },
        place: { type: 'object', description: 'Where: { overlay: { x, y, w, h, z }, panel: { order, show }, on_stream } (shares of the video).' },
        visible: { type: 'string', pattern: '^(everyone|signed_in|owner)$', description: 'Who sees it.' },
        enabled: { type: 'boolean', description: 'Off hides it without removing it.' },
        code: { type: 'string', maxLength: MAX_CODE, description: 'A game\'s own code (else its template\'s), or a mod\'s HTML (with <style> and <script>; stage.on, stage.values, stage.press).' },
    }, { required: ['robot'], annotations: WRITE }),
    tool('stage_element_remove', 'Remove a stage element', 'Take an element off a robot\'s stage (a game\'s kept progress goes with it).', { robot: ROBOT, element: ELEMENT }, { required: ['robot', 'element'], annotations: { ...WRITE, destructiveHint: true, idempotentHint: true } }),
    tool('stage_asset_add', 'Add a picture or sound', 'Put a picture (PNG, WebP or GIF, up to 4096 px a side and 1 MB) or a sound (MP3, OGG or WAV, up to 512 KB) on a robot\'s stage, from a public HTTPS link or as base64. Answers the asset: use its id in an image element, a game\'s styles (a sprite sheet) or its sounds.', {
        robot: ROBOT,
        url: { type: 'string', maxLength: 2000, pattern: '^https://', description: 'A public HTTPS link to the file.' },
        data: { type: 'string', maxLength: Math.ceil(MAX_INLINE * 4 / 3) + 4, description: 'Or the file itself, base64.' },
        name: { type: 'string', maxLength: 80, description: 'What to call it.' },
    }, { required: ['robot'], annotations: { ...WRITE, idempotentHint: true, openWorldHint: true } }),
    tool('stage_pack_import', 'Import a stage pack', `Load a pack onto a robot's stage: a .zip with pack.json (format ${packs.FORMAT}) naming characters with their sprite sheets, sounds and pictures. Its files are checked and kept, its characters become the game's (or are added to them: mode merge), its sounds the game's. Makes the pack's template game when the stage has none.`, {
        robot: ROBOT,
        url: { type: 'string', maxLength: 2000, pattern: '^https://', description: 'A public HTTPS link to the .zip (up to 16 MB).' },
        data: { type: 'string', maxLength: Math.ceil(MAX_INLINE * 4 / 3) + 4, description: 'Or the .zip itself, base64 (up to 2 MB; bigger by link).' },
        mode: { type: 'string', pattern: '^(replace|merge)$', description: 'replace (default): the pack\'s characters are the game\'s. merge: added to them.' },
    }, { required: ['robot'], annotations: { ...WRITE, openWorldHint: true } }),
    tool('stage_tool', 'Use a game\'s owner tool', 'Do what the owner does from the overlay: drop food (args { x, y, count } or none for a random spot), clear_food, remove (args { player }), reset, or the game\'s own tool.', {
        robot: ROBOT, action: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$', description: 'The tool: food, clear_food, remove, reset, …' }, args: { type: 'object', description: 'The tool\'s arguments.' },
    }, { required: ['robot', 'action'], annotations: WRITE }),
    tool('stage_module_publish', 'Publish a stage module', 'Publish the next version of one of your own Stage modules, @<you>/<name>, from game code: any game can then use it with require(\'@owner/name@N\') for that exact version or require(\'@owner/name\') for the newest. Versions are immutable and only you can publish under your name; a game that uses it lists and credits its modules (Uses @owner/name vN).', {
        name: { type: 'string', minLength: 2, maxLength: 40, pattern: '^[a-z0-9-]{2,40}$', description: 'The module name: lowercase letters, digits and dashes, 2 to 40 characters.' },
        code: { type: 'string', minLength: 1, maxLength: MAX_CODE, description: 'The module code: CommonJS setting module.exports.' },
        about: { type: 'string', maxLength: 280, description: 'A line about what it does (optional).' },
    }, { required: ['name', 'code'], annotations: { ...WRITE, destructiveHint: true } }),
    tool('stage_module_get', 'Read a stage module', 'A Stage module\'s versions, or one version\'s code. Omit version for the newest (and the version list); owner defaults to you.', {
        owner: { type: 'string', maxLength: 41, pattern: '^@?[a-z0-9_.-]{1,40}$', description: 'Who published it (default: you).' },
        name: { type: 'string', minLength: 2, maxLength: 40, pattern: '^[a-z0-9-]{2,40}$', description: 'The module name.' },
        version: { type: 'integer', minimum: 1, description: 'Exact version to read; omit for the newest and the list.' },
    }, { required: ['name'] }),
    tool('stage_gallery', 'Stage games on the gallery', 'Search the stage games people shared on OpenVibe.Design\'s gallery (free): each with its id, name, line, who made it, and its page. Anyone can watch one played by pretend viewers at https://openvibe.bot/stage/gallery/<id>; put one on a robot with stage_gallery_use.', {
        q: { type: 'string', maxLength: 120, description: 'Words to look for; empty answers the newest.' },
    }, { annotations: { ...READ, openWorldHint: true } }),
    tool('stage_gallery_use', 'Use a game from the gallery', 'Put a stage game from the gallery on one of the person\'s robots: its code is checked again here, its pictures and sounds come with it, and it becomes the robot\'s game (the game there before keeps its code in the history). Sharing it later from the Stage page names the original.', {
        robot: ROBOT, listing: { type: 'string', pattern: '^[A-Za-z0-9_-]{3,120}$', description: 'The listing id from stage_gallery.' },
    }, { required: ['robot', 'listing'], annotations: { ...WRITE, openWorldHint: true } }),
];

/** A tool's file: from its link (fetched from public addresses only) or its base64. → bytes */
async function fileOf(a, max, fetchUrl) {
    if (a.url && a.data) throw new BotError(422, 'bot.invalid_input', 'Send url or data, not both.');
    if (a.url) {
        try { return (await fetchUrl(String(a.url), { maxBytes: max, timeoutMs: 30_000 })).bytes; } catch (e) { throw new BotError(422, 'bot.fetch_failed', `Could not get that file: ${e.message}`); }
    }
    if (typeof a.data === 'string' && a.data) {
        const b64 = a.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/_-]+=*$/.test(b64)) throw new BotError(422, 'bot.invalid_input', 'data is not base64.');
        const bytes = Buffer.from(b64, 'base64');
        if (bytes.length > Math.min(max, MAX_INLINE)) throw new BotError(413, 'bot.invalid_input', 'That is too big to send inline: give a link.');
        return bytes;
    }
    throw new BotError(422, 'bot.invalid_input', 'Send the file: url (a public HTTPS link) or data (base64).');
}

function createStageMcp({ domain, stageGames, stageGallery = null, fetchUrl = fetchPublic, identity = null }) {
    async function ownRobot(me, id) {
        const robot = await domain.robots.get(String(id || ''));
        if (!robot || robot.owner_subject !== me) throw new BotError(404, 'bot.robot_not_found', 'You have no robot with that id: robots lists yours.');
        return robot;
    }
    const ready = () => { if (!domain.stage || !stageGames) throw new BotError(503, 'bot.stage_unavailable', 'The stage is not available here.'); };
    async function usernameOf(me) {
        let username = null;
        if (identity) {
            try { const names = await identity.names([me], { fresh: true }); username = names.get(me) && names.get(me).username; }
            catch (err) { throw new BotError(503, 'bot.network_unavailable', (err && err.message) || 'OpenVibe.Network did not answer'); }
        }
        if (!username) throw new BotError(403, 'bot.forbidden', 'this account has no OpenVibe username to publish a module under');
        return String(username).toLowerCase();
    }
    const RUN = {
        async stage(me, a) {
            ready();
            const robot = await ownRobot(me, a.robot);
            return {
                robot: robot.id, public: !!robot.embed_public,
                elements: (await domain.stage.list(robot.id)).map((e) => present(e, { code: true })),
                pictures: await domain.stage.assets(robot.id),
                kinds: Object.entries(KINDS).map(([kind, k]) => ({ kind, words: k.words, props: k.props })),
                templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, words: t.words })),
                game: stageGames.running(robot.id),
                game_meta: await (async () => { const el = (await domain.stage.list(robot.id)).find((e) => e.kind === 'game'); return el ? stageGames.metaFor(el).catch(() => null) : null; })(),
                ...(robot.embed_public ? {} : { note: 'This robot is not public, so only its members see the stage: turn on "Show on your stream" on OpenVibe Bot.' }),
            };
        },
        async stage_template(me, a) {
            const code = templateCode(a.template);
            if (!code) throw new BotError(404, 'bot.template_not_found', `There is no template ${a.template}: stage lists them.`);
            return { template: a.template, name: TEMPLATES[a.template].name, code };
        },
        async stage_game_check(me, a) {
            ready();
            await ownRobot(me, a.robot);
            const code = String(a.code || '');
            const c = await stageGames.check(code);
            if (!c.ok) return c;
            // Then played by pretend viewers for ten seconds: what happened, so an agent knows the game plays, not only loads.
            const p = await stageGames.play(code, { seconds: 10, players: a.players });
            return { ...c, ok: p.ok, ...(p.ok ? {} : { error: `It loads, but broke while played: ${p.error}` }), played: p.tally || null };
        },
        async stage_element_save(me, a) {
            ready();
            const robot = await ownRobot(me, a.robot);
            const body = {};
            for (const k of ['kind', 'name', 'props', 'place', 'visible', 'enabled', 'code']) if (a[k] !== undefined) body[k] = a[k];
            if (typeof body.code === 'string') {
                body.code = body.code.replace(/\r\n?/g, '\n');
                const c = await stageGames.check(body.code);
                if (!c.ok) return { saved: false, error: `Not saved: ${c.error}` };
            }
            let e;
            if (a.element) {
                e = await domain.stage.update(robot.id, a.element, body);
                if (!e) throw new BotError(404, 'bot.element_not_found', 'No such element on this robot\'s stage: stage lists them.');
            } else {
                if (!body.kind) return { saved: false, error: 'A new element needs its kind.' };
                if (body.kind === 'game' && !body.code && !(body.props && TEMPLATES[body.props.template])) return { saved: false, error: `A game needs code or props.template (${Object.keys(TEMPLATES).join(', ')}).` };
                e = await domain.stage.create(robot.id, me, body);
            }
            await stageGames.changed(robot.id);
            return { saved: true, element: present(e, { code: true }), ...(robot.embed_public ? {} : { note: 'The robot is not public: only its members see this until the owner shows it on their stream.' }) };
        },
        async stage_element_remove(me, a) {
            ready();
            const robot = await ownRobot(me, a.robot);
            if (!(await domain.stage.remove(robot.id, a.element))) throw new BotError(404, 'bot.element_not_found', 'No such element on this robot\'s stage.');
            await stageGames.changed(robot.id);
            return { removed: a.element };
        },
        async stage_asset_add(me, a) {
            ready();
            const robot = await ownRobot(me, a.robot);
            const { keepAsset, MAX_ASSET } = require('./api');
            const bytes = await fileOf(a, MAX_ASSET, fetchUrl);
            const name = a.name || (a.url ? decodeURIComponent(String(a.url).split(/[?#]/)[0].split('/').pop() || '').replace(/\.[a-z0-9]{2,4}$/i, '') : '');
            return { asset: await keepAsset(domain.stage, robot.id, me, bytes, name) };
        },
        async stage_pack_import(me, a) {
            ready();
            const robot = await ownRobot(me, a.robot);
            const bytes = await fileOf(a, packs.LIMITS.zip, fetchUrl);
            const out = await packs.importPack({ store: domain.stage, stageGames, templates: TEMPLATES }, robot.id, me, bytes, { mode: a.mode === 'merge' ? 'merge' : 'replace' });
            const el = (await domain.stage.list(robot.id)).find((e) => e.kind === 'game');
            return { imported: out, game: el ? present(el) : null, ...(robot.embed_public ? {} : { note: 'The robot is not public: only its members see this until the owner shows it on their stream.' }) };
        },
        async stage_module_publish(me, a) {
            ready();
            const owner = await usernameOf(me);
            let name = String(a.name || '').trim();
            if (name.startsWith('@')) {
                const m = /^@([^/]+)\/(.+)$/.exec(name);
                if (!m) throw new BotError(422, 'bot.invalid_module', 'a module is named @owner/name');
                if (m[1].toLowerCase() !== owner) throw new BotError(403, 'bot.forbidden', 'you may only publish under your own name');
                name = m[2];
            }
            const made = await domain.stage.publishModule(owner, { name, code: String(a.code || ''), about: a.about, subject: me });
            return { published: true, module: made, version: made.version, ref: made.ref };
        },
        async stage_module_get(me, a) {
            ready();
            const name = String(a.name || '');
            const owner = a.owner ? String(a.owner).replace(/^@/, '').toLowerCase() : await domain.stage.ownModuleNamespace(me, name);
            if (!owner) throw new BotError(404, 'bot.module_not_found', 'You have no module by that name.');
            const versions = await domain.stage.moduleVersions(owner, name);
            if (!versions.length) throw new BotError(404, 'bot.module_not_found', `module @${owner}/${name} not found`);
            const wanted = a.version != null ? Number(a.version) : Number(versions[0].version);
            const row = await domain.stage.moduleVersion(owner, name, wanted);
            if (!row) throw new BotError(404, 'bot.module_not_found', `module @${owner}/${name}@${wanted} not found`);
            return { owner, name, versions, version: row.version, ref: row.ref, about: row.about, created_at: row.created_at, size: row.size, code: row.code };
        },
        async stage_gallery(me, a) {
            if (!stageGallery) throw new BotError(503, 'bot.unavailable', 'The gallery is not available here.');
            const out = await stageGallery.search({ q: String(a.q || '') });
            if (!out.ok) throw new BotError(502, 'bot.gallery_down', out.reason);
            return { listings: out.listings.map((l) => ({ ...l, watch: `https://openvibe.bot/stage/gallery/${encodeURIComponent(l.id)}` })) };
        },
        async stage_gallery_use(me, a) {
            ready();
            if (!stageGallery) throw new BotError(503, 'bot.unavailable', 'The gallery is not available here.');
            const robot = await ownRobot(me, a.robot);
            const listing = await stageGallery.listing(a.listing);
            if (!listing) throw new BotError(404, 'bot.listing_not_found', 'That game is not on the gallery: stage_gallery lists them.');
            const got = await useListing({ store: domain.stage, stageGames, robot, subject: me, listing });
            return { element: present(got.element, { code: false }), files: got.files, replaced: got.replaced, name: listing.name };
        },
        async stage_tool(me, a) {
            ready();
            const robot = await ownRobot(me, a.robot);
            if (!(await stageGames.attach(robot.id))) return { done: false, error: 'This stage has no game on.' };
            const answer = await new Promise((resolve) => {
                const r0 = stageGames.owner({ robotId: robot.id, role: 'owner', playerId: me }, { action: a.action, args: a.args || {} }, resolve);
                if (!r0.ok) resolve(r0);
                setTimeout(() => resolve({ ok: true, queued: true }), 3000).unref();
            });
            return answer.ok ? { done: true, action: a.action } : { done: false, error: answer.error };
        },
    };
    return { tools: TOOLS, run: RUN, instructions: INSTRUCTIONS };
}

module.exports = { createStageMcp, STAGE_TOOLS: TOOLS };
