'use strict';
/**
 * People's own Stage modules (Task G, 12-16): a versioned piece of game code published as @owner/name@N and required
 * by any game: require('@maticus/schools@2') loads that exact version; require('@maticus/schools') loads the newest.
 * The resolver reads the module sources when a game starts (games.js for the sandbox, local-game.js for plain Node),
 * follows each module's own requires to built-ins and other modules, and refuses a missing module, a cycle and
 * nesting deeper than 8 levels in plain words. Nothing here evaluates code: the sandbox/Node runtime does, under the
 * game's existing time and memory limits.
 */
const MAX_DEPTH = 8;
const MODULE_SPEC = /^@([a-z0-9_.-]{1,40})\/([a-z0-9-]{2,40})(?:@([1-9]\d*))?$/;
const MODULE_REF = /^@([a-z0-9_.-]{1,40})\/([a-z0-9-]{2,40})@([1-9]\d*)$/;

/** '@owner/name@2' → { owner, name, version: 2 }; '@owner/name' → { owner, name, version: null }; null if not a module. */
function parseModuleRef(spec) {
    const m = MODULE_SPEC.exec(String(spec || ''));
    if (!m) return null;
    return { owner: m[1], name: m[2], version: m[3] != null ? Number(m[3]) : null };
}

/** The label without a version: '@a/b@2' → '@a/b'. */
const moduleLabel = (ref) => String(ref || '').replace(/@\d+$/, '');

/** The module specifiers a game or module requires, in the order its code names them; comments and strings are skipped. */
function moduleRefs(code) {
    const s = String(code || '');
    const out = [];
    const n = s.length;
    const add = (spec) => {
        if (MODULE_SPEC.test(spec) && !out.includes(spec)) out.push(spec);
    };
    let i = 0;
    while (i < n) {
        const c = s[i];
        if (c === '/' && s[i + 1] === '/') { i += 2; while (i < n && s[i] !== '\n') i++; continue; }
        if (c === '/' && s[i + 1] === '*') { i += 2; while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i++; i += 2; continue; }
        if (c === '"' || c === "'" || c === '`') {
            const q = c; i++;
            while (i < n) {
                if (s[i] === '\\') { i += 2; continue; }
                if (s[i] === q) { i++; break; }
                i++;
            }
            continue;
        }
        if (c === 'r' && s.startsWith('require', i) && !/[A-Za-z0-9_$]/.test(s[i - 1] || '') && !/[A-Za-z0-9_$]/.test(s[i + 7] || '')) {
            let j = i + 7;
            while (j < n && /\s/.test(s[j])) j++;
            if (s[j] === '(') {
                j++;
                while (j < n && /\s/.test(s[j])) j++;
                const q = s[j];
                if (q === '"' || q === "'" || q === '`') {
                    let k = j + 1; let val = '';
                    while (k < n && s[k] !== q) {
                        if (s[k] === '\\') { val += s[k + 1] || ''; k += 2; continue; }
                        val += s[k]; k++;
                    }
                    add(val);
                    i = k + 1;
                    continue;
                }
            }
        }
        i++;
    }
    return out;
}

/**
 * Resolve the whole require graph of `code`.
 * lookup(owner, name, version|null) → Promise<{ version, code } | null> (newest when version is null).
 * → { modules: { '@owner/name@N': code }, aliases: { '@owner/name': '@owner/name@N', '@owner/name@N': same },
 *     refs: ['@owner/name@N', …] } (the refs in the order first seen, deduplicated).
 * Throws Error('module @x/y not found'), Error('cycle @a/b → @a/b') or Error('modules are nested too deep …').
 */
async function resolveModules(code, lookup, { maxDepth = MAX_DEPTH } = {}) {
    const modules = Object.create(null);
    const aliases = Object.create(null);
    const refs = [];
    const seen = new Set();
    const stack = [];

    async function visit(src, depth) {
        for (const asked of moduleRefs(src)) {
            const parsed = parseModuleRef(asked);
            if (!parsed) continue;
            const base = `@${parsed.owner}/${parsed.name}`;
            let row;
            try {
                row = await lookup(parsed.owner, parsed.name, parsed.version);
            } catch (err) {
                throw new Error(`${base} could not be read: ${(err && err.message) || 'Media did not answer'}`);
            }
            if (!row || typeof row.code !== 'string') {
                throw new Error(`module ${base} not found${parsed.version != null ? ` (version ${parsed.version})` : ''}`);
            }
            const version = Number(row.version);
            const canonical = `${base}@${version}`;
            aliases[asked] = canonical;
            if (stack.includes(canonical)) {
                const chain = [...stack.slice(stack.indexOf(canonical)), canonical].map(moduleLabel);
                throw new Error(`cycle ${chain.join(' → ')}`);
            }
            if (depth + 1 > maxDepth) {
                throw new Error(`modules are nested too deep (at most ${maxDepth} levels): ${base}`);
            }
            if (seen.has(canonical)) continue;
            seen.add(canonical);
            refs.push(canonical);
            modules[canonical] = row.code;
            stack.push(canonical);
            try {
                await visit(row.code, depth + 1);
            } finally {
                stack.pop();
            }
        }
    }

    await visit(String(code || ''), 0);
    return { modules, aliases, refs };
}

module.exports = { resolveModules, moduleRefs, parseModuleRef, moduleLabel, MAX_DEPTH, MODULE_SPEC, MODULE_REF };
