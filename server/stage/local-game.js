'use strict';
/**
 * A game's code in plain Node, for tests and tools (never for a stage: Bot runs games only in its sandbox, worker.js).
 * Its require() hands the same built-in modules as the sandbox (stage/kit, stage/meters, stage/school, stage/hunt) and
 * the people's modules resolved for this start (@owner/name@N, or @owner/name for the newest): pass the resolved
 * graph from modules.resolveModules (or a map of ref → source) as the second argument.
 *
 *   loadGame(code, { modules, aliases } | resolvedGraph) → the game's module.exports
 *   loadTemplate(id) → a template's
 */
const { resolveModules, moduleLabel } = require('./modules');
const { robotContext } = require('./robot');

const MODULES = { 'stage/kit': require('./kit'), 'stage/meters': require('./lib/meters'), 'stage/school': require('./lib/school'), 'stage/hunt': require('./lib/hunt') };
const MAX_DEPTH = 8;
// Each game handler's ctx argument: the same frozen robot context the sandbox gives (server/stage/robot.js).
const CTX_ARG = { init: 1, join: 4, leave: 2, input: 3, owner: 3, tick: 2, view: 1, saves: 1 };

/** Turn the many convenient shapes of modules into a Map of ref/specifier → source (or exports). */
function moduleEntries(options) {
    if (!options || typeof options !== 'object') return new Map();
    const map = new Map();
    const add = (key, val) => {
        if (!key) return;
        if (val && typeof val === 'object' && typeof val.code === 'string') {
            let k = String(key);
            if (val.version != null && k.startsWith('@') && !/@\d+$/.test(k)) k = `${k}@${val.version}`;
            val = val.code;
        }
        map.set(String(key), val);
    };
    const input = options.modules !== undefined ? options.modules : options;
    if (Array.isArray(input)) {
        for (const row of input) {
            if (!row || typeof row !== 'object') continue;
            const owner = row.owner || row.owner_username;
            const key = row.ref || (owner && row.name ? `@${owner}/${row.name}${row.version != null ? `@${row.version}` : ''}` : null);
            if (key) add(key, row.code !== undefined ? row.code : row);
        }
    } else if (input && typeof input === 'object' && typeof input !== 'function') {
        for (const [k, v] of Object.entries(input)) {
            if (k === 'aliases' || k === 'refs') continue;
            if (k.startsWith('stage/') || k.startsWith('@')) add(k, v);
        }
    }
    return map;
}

function loadGame(code, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const map = moduleEntries(opts);
    const aliases = opts.aliases && typeof opts.aliases === 'object' ? opts.aliases : {};
    const resolver = typeof opts.resolve === 'function' ? opts.resolve : typeof opts.lookup === 'function' ? opts.lookup : (typeof opts === 'function' ? opts : null);
    const cache = new Map();
    const stack = [];

    function missing(raw) {
        if (raw.startsWith('@')) {
            const m = /^(.*)@([1-9]\d*)$/.exec(raw);
            return new Error(`module ${m ? m[1] : raw} not found${m ? ` (version ${m[2]})` : ''}`);
        }
        return new Error(`a game can require ${Object.keys(MODULES).join(', ')} (not ${raw})`);
    }

    function loadModule(key, raw, askedFor) {
        let source = map.has(key) ? map.get(key) : undefined;
        let canonical = key;
        if (source === undefined && resolver) {
            const got = resolver(askedFor || raw);
            if (got != null) {
                source = got;
                if (got && typeof got === 'object' && typeof got.code === 'string') {
                    if (got.version != null && String(key).startsWith('@') && !/@\d+$/.test(key)) canonical = `${key}@${got.version}`;
                    source = got.code;
                }
            }
        }
        if (source === undefined) throw missing(askedFor || raw);
        if (cache.has(canonical)) return cache.get(canonical);
        if (stack.includes(canonical)) {
            const chain = [...stack.slice(stack.indexOf(canonical)), canonical].map(moduleLabel);
            throw new Error(`cycle ${chain.join(' → ')}`);
        }
        if (stack.length >= MAX_DEPTH) throw new Error(`modules are nested too deep (at most ${MAX_DEPTH} levels): ${moduleLabel(askedFor || canonical)}`);
        if (typeof source !== 'string') {
            const value = source && typeof source === 'object' && 'exports' in source ? source.exports : source;
            cache.set(canonical, value);
            return value;
        }
        const module = { exports: {} };
        stack.push(canonical);
        try {
            // eslint-disable-next-line no-new-func
            new Function('module', 'exports', 'require', source)(module, module.exports, require);
        } finally {
            stack.pop();
        }
        const value = module.exports && typeof module.exports === 'object' ? Object.freeze(module.exports) : module.exports;
        cache.set(canonical, value);
        return value;
    }

    const require = (asked) => {
        const raw = String(asked);
        const builtin = raw.replace(/@1$/, '');
        if (Object.prototype.hasOwnProperty.call(MODULES, builtin)) return MODULES[builtin];
        let key = aliases[raw] || raw;
        if (!map.has(key) && raw.startsWith('@') && !/@\d+$/.test(raw)) {
            // No alias given: use the newest canonical version in the map for an unversioned require.
            let best = null;
            let bestV = -1;
            for (const k of map.keys()) {
                if (typeof k !== 'string' || !k.startsWith(`${raw}@`)) continue;
                const m = /@([1-9]\d*)$/.exec(k);
                if (m && Number(m[1]) > bestV) { best = k; bestV = Number(m[1]); }
            }
            if (best) key = best;
        }
        if (map.has(key) || resolver) return loadModule(key, raw);
        throw missing(raw);
    };
    const gameModule = { exports: {} };
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', String(code))(gameModule, gameModule.exports, require);
    const game = gameModule.exports;
    if (game && typeof game === 'object') {
        const wrapped = {};
        for (const [name, ctxAt] of Object.entries(CTX_ARG)) {
            if (typeof game[name] !== 'function') continue;
            const fn = game[name];
            wrapped[name] = function (...args) {
                const given = args[ctxAt] && typeof args[ctxAt] === 'object' ? args[ctxAt] : {};
                const raw = given.robot !== undefined ? given.robot : (opts.robot !== undefined ? opts.robot : undefined);
                args[ctxAt] = { ...given, robot: robotContext(raw) };
                return fn.apply(this, args);
            };
        }
        if (Object.keys(wrapped).length && !Object.isExtensible(game)) return { ...game, ...wrapped };
        if (Object.isExtensible(game)) Object.assign(game, wrapped);
    }
    return game;
}
const loadTemplate = (id) => loadGame(require('./games').templateCode(id));

module.exports = { loadGame, loadTemplate, resolveModules, moduleRefs: require('./modules').moduleRefs, MAX_DEPTH, robotContext };
