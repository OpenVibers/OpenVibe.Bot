'use strict';
/**
 * A game's code in plain Node, for tests and tools (never for a stage: Bot runs games only in its sandbox, worker.js).
 * Its require('stage/kit') is the kit (kit.js), as in the sandbox; nothing else can be required.
 *
 *   loadGame(code) → the game's module.exports      loadTemplate(id) → a template's
 */
const kit = require('./kit');

function loadGame(code) {
    const module = { exports: {} };
    const require = (name) => { if (name !== 'stage/kit') throw new Error('a game can require only stage/kit'); return kit; };
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', String(code))(module, module.exports, require);
    return module.exports;
}
const loadTemplate = (id) => loadGame(require('./games').templateCode(id));

module.exports = { loadGame, loadTemplate };
