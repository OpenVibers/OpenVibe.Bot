'use strict';
/**
 * POST /mcp: a robot's crowd mixers as tools, for the person's own agent (plan §H2 stage 3, "the agent writing straight
 * into the API with a delegated token"). Their agent on OpenVibe.Codes (or any key they allow) reaches it through
 * Network's Connect (/mcp/all, OpenVibe Bot as a first-party app): Network mints a delegated person token for this one
 * call and service (SDK 0.187, svc 'bot'), and the person's own sign-in token works too. Bot's pages and API never take
 * a delegated token; this route takes nothing else from a cookie.
 *
 *   robots                read   the person's own robots (id, name, whether the crowd steers it, the mixer in use)
 *   crowd_mixers          read   a robot's mixers: code, replay result, which one drives
 *   crowd_mixer_save      write  write a new mixer or new code for one (checked on a sample crowd first; new code
 *                                must pass a replay again before it can drive)
 *   crowd_mixer_replay    write  play the mixer over the robot's recorded crowd (or a sample crowd) beside the
 *                                built-in styles; a pass is what lets it drive
 *   crowd_mixer_use       write, destructive  make it drive the crowd: Network asks the person first
 *
 * Only the robot's owner. A read grant reaches the read tools; the others need read and write. The owner's and Mods'
 * overrides, the viewer cap, the robot's ranges and its own safety always come after any mixer.
 */
const mcp = require('openvibe-sdk/mcp');
const { isDelegated } = require('openvibe-sdk/auth/delegated');
const { BotError } = require('../util');
const { presentMixer, MIXER_ID } = require('./store');

const SERVER_INFO = { name: 'openvibe-bot', title: 'OpenVibe Bot', version: require('../../package.json').version };
const INSTRUCTIONS = 'Write how a crowd steers one of the person\'s robots on OpenVibe Bot, as them. A mixer is JavaScript: '
    + 'function mix(inputs, config, state) returns { axes: { throttle, steer, … }, why }, every quarter second, from each person\'s '
    + 'latest press (inputs: [{ who, role, axes, at, count }]; config: { axes: { name: [min, max] }, cap, windowMs }; state is kept '
    + 'between calls). It runs sandboxed (no network or files, 15 ms a call). Save it, replay it, read the replay, change it until '
    + 'it does what the person asked, then ask to use it. The owner, Mods, the speed cap and the robot\'s own limits always win.';
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const ROBOT = { type: 'string', pattern: '^rob_[0-9A-Za-z_-]{4,60}$', description: 'The robot (from robots).' };
const MIXER = { type: 'string', pattern: MIXER_ID.source, description: 'The mixer (from crowd_mixers).' };
const tool = (name, title, description, properties = {}, { required = [], annotations = READ } = {}) => ({
    name, title, description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: { title, ...annotations },
});

const TOOLS = [
    tool('robots', 'Your robots', 'The person\'s own robots: id, name, whether its crowd steers it (access_policy crowd), how (style) and which of their mixers is in use.'),
    tool('crowd_mixers', 'A robot\'s crowd mixers', 'Every mixer on one robot: id, name, description, code, its last replay (ok, ticks, how often it moved, its average push beside the built-in Mixed style, an error) and whether it drives now.', { robot: ROBOT }, { required: ['robot'] }),
    tool('crowd_mixer_save', 'Save a crowd mixer', 'Write a new mixer on one robot, or new code for one (mixer). The code is run once on a sample crowd first and refused in words when it fails. New code must pass crowd_mixer_replay again before it can drive.', {
        robot: ROBOT, mixer: MIXER,
        name: { type: 'string', minLength: 1, maxLength: 60, description: 'A short name.' },
        description: { type: 'string', maxLength: 300, description: 'What it does, in a line.' },
        source: { type: 'string', minLength: 1, maxLength: 20000, description: 'JavaScript defining function mix(inputs, config, state).' },
    }, { required: ['robot', 'name', 'source'], annotations: WRITE }),
    tool('crowd_mixer_replay', 'Replay a crowd mixer', 'Play one mixer over the robot\'s last ten minutes of crowd presses (or a sample crowd of three when there are none), beside the built-in styles. Answers ok or the error, the ticks, how often it moved and its average push per axis beside Mixed\'s. Passing is what lets it drive.', { robot: ROBOT, mixer: MIXER }, { required: ['robot', 'mixer'], annotations: { ...WRITE, idempotentHint: true } }),
    tool('crowd_mixer_use', 'Use a crowd mixer', 'Make a mixer that passed its replay steer the robot\'s crowd now. This changes how a real robot moves, so the person is asked first.', { robot: ROBOT, mixer: MIXER }, { required: ['robot', 'mixer'], annotations: { ...WRITE, destructiveHint: true, idempotentHint: true } }),
];

function badArgs(def, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return 'The arguments are an object.';
    const props = def.inputSchema.properties;
    for (const k of def.inputSchema.required || []) if (args[k] === undefined || args[k] === null) return `${def.name} needs "${k}".`;
    for (const [k, v] of Object.entries(args)) {
        const p = props[k];
        if (!p) return `${def.name} takes no "${k}".`;
        if (p.type === 'string' && (typeof v !== 'string' || (p.minLength && v.length < p.minLength) || (p.maxLength && v.length > p.maxLength) || (p.pattern && !new RegExp(p.pattern).test(v)))) return `"${k}" is not right: ${p.description || 'see the schema'}`;
    }
    return null;
}

/** A replay as an agent reads it: the numbers, never the per-tick trace. */
function replayView(r) {
    if (!r) return null;
    const own = (r.custom && r.custom.mean_abs) || {};
    const mixed = (r.styles && r.styles.mixed && r.styles.mixed.mean_abs) || {};
    return { ok: !!r.ok, error: r.error || null, crowd: r.sample ? 'a sample crowd of three' : 'your crowd\'s last ten minutes', ticks: r.ticks || 0,
        moved_on: (r.custom && r.custom.moving) || 0, failed_ticks: r.failed || 0, average_push: own, mixed_average_push: mixed };
}

function createCrowdMcp({ domain, crowdManage, verify, extra = null }) {
    // Other tools on the same endpoint (the stage: server/stage/mcp.js), each with its own runner.
    const tools = extra ? [...TOOLS, ...extra.tools] : TOOLS;
    const instructions = extra && extra.instructions ? `${INSTRUCTIONS} ${extra.instructions}` : INSTRUCTIONS;
    const asResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
    const asError = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

    async function ownRobot(me, id) {
        const robot = await domain.robots.get(String(id || ''));
        if (!robot || robot.owner_subject !== me) throw new BotError(404, 'bot.robot_not_found', 'You have no robot with that id: robots lists yours.');
        return robot;
    }
    const mixerView = (m, robot) => {
        const crowd = crowdManage.crowdOf(robot);
        const p = presentMixer(m);
        return { id: p.id, name: p.name, description: p.description, source: p.source, in_use: crowd.style === 'custom' && crowd.mixer === p.id,
            replay: p.replayed_at ? replayView(p.replay) : null, replayed_at: p.replayed_at, updated_at: p.updated_at };
    };

    const RUN = {
        async robots(me) {
            const rows = await domain.robots.list(me);
            return { robots: rows.map((r) => { const c = crowdManage.crowdOf(r); return { id: r.id, name: r.name, crowd_steers: r.access_policy === 'crowd', style: r.access_policy === 'crowd' ? (c.style || 'mixed') : null, mixer_in_use: c.style === 'custom' ? c.mixer || null : null }; }) };
        },
        async crowd_mixers(me, a) {
            const robot = await ownRobot(me, a.robot);
            return { robot: robot.id, mixers: (await domain.crowdMixers.list(robot.id)).map((m) => mixerView(m, robot)) };
        },
        async crowd_mixer_save(me, a) {
            const robot = await ownRobot(me, a.robot);
            const { store, custom } = crowdManage.ready();
            const checked = await custom.check(String(a.source || ''));
            if (!checked.ok) return { saved: false, error: `Not saved: ${checked.error}` };
            const body = { name: a.name, description: a.description || '', source: a.source.replace(/\r\n?/g, '\n') };
            let m;
            if (a.mixer) {
                m = await store.update(robot.id, a.mixer, body);
                if (!m) throw new BotError(404, 'bot.mixer_not_found', 'No such mixer on this robot: crowd_mixers lists them.');
            } else m = await store.create(robot.id, me, body);
            return { saved: true, mixer: mixerView(m, await domain.robots.get(robot.id)), next: 'Replay it with crowd_mixer_replay.' };
        },
        async crowd_mixer_replay(me, a) {
            const robot = await ownRobot(me, a.robot);
            const out = await crowdManage.replayMixer(robot, a.mixer);
            return { mixer: a.mixer, replay: replayView(out.replay) };
        },
        async crowd_mixer_use(me, a) {
            const robot = await ownRobot(me, a.robot);
            const m = await crowdManage.useMixer(robot, a.mixer);
            return { mixer: m.id, in_use: true, robot: robot.id };
        },
    };

    const run = extra ? { ...RUN, ...extra.run } : RUN;
    async function call(who, params) {
        const def = tools.find((t) => t.name === String(params && params.name));
        if (!def) return { error: { code: mcp.ERRORS.invalidParams, message: `No tool named ${String(params && params.name)}.` } };
        const me = who && /^usr_/.test(String(who.subject_id || '')) ? String(who.subject_id) : null;
        if (!me) return { result: asError('OpenVibe Bot works on the person\'s own robots: connect OpenVibe Bot on the Apps page (https://openvibe.network/apps), or call with their own sign-in.') };
        const args = params.arguments == null ? {} : params.arguments;
        const bad = badArgs(def, args);
        if (bad) return { result: asError(bad) };
        // An agent acting for the person (a delegated token) changes things only with a write grant; the person may.
        const scope = isDelegated(who) ? String((who.delegated && who.delegated.scope) || who.scope || 'read') : 'write';
        if (!def.annotations.readOnlyHint && scope !== 'write') return { result: asError('This changes a robot, and this agent may only read: give it read and write in OpenVibe Bot on the Apps page (https://openvibe.network/apps).') };
        try { return { result: asResult(await run[def.name](me, args)) }; } catch (err) {
            if (err instanceof BotError || (err && err.status && err.status < 500)) return { result: asError(err.detail || err.message) };
            throw err;
        }
    }

    async function handler(req, res) {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const id = Object.prototype.hasOwnProperty.call(body, 'id') ? body.id : null;
        const method = body.method;
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        const reply = (result, status = 200) => res.status(status).json({ jsonrpc: '2.0', id, result });
        const fail = (status, error) => res.status(status).json({ jsonrpc: '2.0', id, error });
        if (body.jsonrpc !== '2.0' || typeof method !== 'string') return fail(400, { code: mcp.ERRORS.invalidRequest, message: 'A JSON-RPC 2.0 request.' });
        const modern = mcp.requestVersion(params);
        if (modern) {
            const bad = mcp.checkRequest({ header: (n) => req.get(n), method, params });
            if (bad) return fail(bad.status, bad.error);
        }
        if (!Object.prototype.hasOwnProperty.call(body, 'id') || method.startsWith('notifications/')) return res.status(202).end();
        switch (method) {
            case 'initialize':
                return reply({ protocolVersion: mcp.legacyVersion(params.protocolVersion), capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions });
            case 'server/discover':
                return reply(mcp.discoverResult({ serverInfo: SERVER_INFO, capabilities: { tools: { listChanged: false } }, instructions }));
            case 'ping':
                return reply(modern ? mcp.complete({}) : {});
            case 'tools/list':
                return reply(modern ? mcp.listResult('tools', tools, { cacheScope: 'public' }) : { tools });
            case 'tools/call': {
                const header = String(req.get('authorization') || '');
                const who = /^Bearer\s+\S/i.test(header) ? await verify(header.replace(/^Bearer\s+/i, '').trim()) : null;
                const out = await call(who, params);
                if (out.error) return fail(200, out.error);
                return reply(modern ? mcp.complete(out.result) : out.result);
            }
            default: {
                const nf = mcp.methodNotFound(method);
                return fail(nf.status, nf.error);
            }
        }
    }

    return { tools, handler };
}

module.exports = { createCrowdMcp, TOOLS };
