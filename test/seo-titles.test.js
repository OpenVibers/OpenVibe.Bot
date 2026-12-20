'use strict';
// Searched titles for the Bot directory surfaces: a bare "Robots" or "Models" (plus the site suffix) is not what
// anyone types; the robots a visitor can drive live and the models Bot drives are. Titles stay within 60 chars
// after entity decoding, and the home title/description match the llms.txt twins in routes.js verbatim.
const assert = require('assert');
const { renderDirectory, renderModels, renderModel, renderAddRobot } = require('../server/web/directory');
const { renderHome } = require('../server/web/home');

const config = { baseUrl: 'https://openvibe.bot', installer: { scriptUrl: 'https://openvibe.bot/install.sh' } };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
function titleOf(html) {
    const m = String(html).match(/<title>([^<]*)<\/title>/);
    assert.ok(m, 'page has a <title>');
    return decode(m[1]);
}
function metaOf(html, name) {
    const m = String(html).match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`));
    assert.ok(m, `page has meta ${name}`);
    return decode(m[1]);
}

const directory = renderDirectory({ config, listed: [], models: [], signedIn: false });
assert.strictEqual(titleOf(directory), 'Robots you can drive live · OpenVibe.Bot');
assert.strictEqual(metaOf(directory, 'og:title'), titleOf(directory), 'directory OG title matches');

const models = renderModels({ config, models: [], signedIn: false });
assert.strictEqual(titleOf(models), 'Every robot model OpenVibe.Bot drives · OpenVibe.Bot');
assert.strictEqual(metaOf(models, 'og:title'), titleOf(models), 'models OG title matches');

const model = renderModel({
    config,
    model: {
        id: 'testbot', name: 'Testbot', connect: 'browser', vendor: 'Test Labs',
        description: 'A test robot with drive controls.', widgets: [{ type: 'drive', label: 'Drive' }],
        setup: ['Plug it in.'], profile: {},
    },
});
assert.strictEqual(titleOf(model), 'Testbot robot profile · OpenVibe.Bot');
assert.ok(metaOf(model, 'description').startsWith('Testbot on OpenVibe.Bot:'), 'model description still names the model');

const add = renderAddRobot({ config, models: [], values: {}, error: null });
assert.strictEqual(titleOf(add), 'Add your robot · OpenVibe.Bot');

const home = renderHome({ config, signedIn: false, models: [], robots: [], kit: null, jobs: [] });
assert.strictEqual(titleOf(home), 'OpenVibe.Bot — drive your robot from any browser');
assert.strictEqual(metaOf(home, 'description'), 'An open control panel for robots: pair a robot with one pasted command and drive it from any browser, with roles and limits on every command.', 'home description is the llms.txt summary verbatim');
assert.ok(metaOf(home, 'description').length <= 160, 'home description fits the snippet budget');

for (const t of [titleOf(directory), titleOf(models), titleOf(model), titleOf(add), titleOf(home)]) {
    assert.ok(t.length <= 60, `title within 60 chars: ${t} (${t.length})`);
}
console.log('seo-titles: ok');
