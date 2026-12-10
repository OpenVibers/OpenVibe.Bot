'use strict';
/**
 * A game's code in plain Node, for tests and tools (never for a stage: Bot runs games only in its sandbox, worker.js).
 * Its require() hands the same modules as the sandbox (stage/kit, stage/meters, stage/school, stage/hunt); nothing else.
 *
 *   loadGame(code) → the game's module.exports      loadTemplate(id) → a template's
 */
const MODULES = { 'stage/kit': require('./kit'), 'stage/meters': require('./lib/meters'), 'stage/school': require('./lib/school'), 'stage/hunt': require('./lib/hunt') };

function loadGame(code) {
    const module = { exports: {} };
    const require = (asked) => {
        const m = MODULES[String(asked).replace(/@1$/, '')];
        if (!m) throw new Error(`a game can require ${Object.keys(MODULES).join(', ')} (not ${asked})`);
        return m;
    };
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', String(code))(module, module.exports, require);
    return module.exports;
}
const loadTemplate = (id) => loadGame(require('./games').templateCode(id));

module.exports = { loadGame, loadTemplate };
