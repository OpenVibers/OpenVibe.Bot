'use strict';
// Searched titles for the Bot directory surfaces: a bare "Robots" or "Models" (plus the site suffix) is not what
// anyone types; the robots a visitor can drive live and the models Bot drives are. Titles stay within 60 chars
// after entity decoding, and the home title/description match the llms.txt twins in routes.js verbatim.
// Model titles keep the full model name and a meaningful label at every length (review round on #786): short
// names get "robot profile" plus the site suffix, the stock Adeept mecanum name fills the budget exactly with
// "profile" plus suffix, and a long community name keeps name + "robot profile" with no room for the suffix.
// The served section asserts the same through the real routes: HTML, OG, Twitter and all three Markdown
// variants (.md, Accept: text/markdown, ?format=markdown).
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { renderDirectory, renderModels, renderModel, renderAddRobot, modelTitle } = require('../server/web/directory');
const { renderHome } = require('../server/web/home');
const { loadProfiles } = require('../server/profiles');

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

// Fit cases at the builder: the full name and a label survive every length, inside 60 chars with the suffix
// whenever the suffix fits too.
const ADEEPT = 'Adeept ADR036 4WD Smart Car (mecanum)';
const LONG_NAME = 'Kitchen Rover Deluxe with Camera and Lights';
assert.strictEqual(modelTitle('Testbot'), 'Testbot robot profile');
assert.strictEqual(modelTitle(ADEEPT), `${ADEEPT} profile`);
assert.strictEqual(`${modelTitle(ADEEPT)} · OpenVibe.Bot`.length, 60, 'stock Adeept title fills the budget exactly');
assert.strictEqual(modelTitle(LONG_NAME), `${LONG_NAME} robot profile`);
assert.ok(modelTitle(LONG_NAME).length <= 60, 'long community title fits without the suffix');
const HUGE_NAME = 'A very long community robot name that goes on and on and onward';
assert.strictEqual(modelTitle(HUGE_NAME), HUGE_NAME, 'a name beyond every label keeps the bare name (the shared clip is the last resort)');

function renderedModel(name) {
    return renderModel({
        config,
        model: {
            id: 'community.long', name, connect: 'onboard', vendor: '',
            description: 'A long-named test robot.', widgets: [{ type: 'drive', label: 'Drive' }],
            setup: [], profile: {},
        },
    });
}
const stockRendered = renderedModel(ADEEPT);
assert.strictEqual(titleOf(stockRendered), `${ADEEPT} profile · OpenVibe.Bot`);
assert.strictEqual(metaOf(stockRendered, 'og:title'), titleOf(stockRendered), 'stock OG title matches');
assert.strictEqual(metaOf(stockRendered, 'twitter:title'), titleOf(stockRendered), 'stock Twitter title matches');
const longRendered = renderedModel(LONG_NAME);
assert.strictEqual(titleOf(longRendered), `${LONG_NAME} robot profile`);
assert.strictEqual(metaOf(longRendered, 'og:title'), titleOf(longRendered), 'long OG title matches');
assert.strictEqual(metaOf(longRendered, 'twitter:title'), titleOf(longRendered), 'long Twitter title matches');

const add = renderAddRobot({ config, models: [], values: {}, error: null });
assert.strictEqual(titleOf(add), 'Add your robot · OpenVibe.Bot');

const home = renderHome({ config, signedIn: false, models: [], robots: [], kit: null, jobs: [] });
assert.strictEqual(titleOf(home), 'OpenVibe.Bot — drive your robot from any browser');
assert.strictEqual(metaOf(home, 'description'), 'An open control panel for robots: pair a robot with one pasted command and drive it from any browser, with roles and limits on every command.', 'home description is the llms.txt summary verbatim');
assert.ok(metaOf(home, 'description').length <= 160, 'home description fits the snippet budget');

for (const t of [titleOf(directory), titleOf(models), titleOf(model), titleOf(add), titleOf(home), titleOf(stockRendered), titleOf(longRendered)]) {
    assert.ok(t.length <= 60, `title within 60 chars: ${t} (${t.length})`);
}

// Served: the real routes, HTML + OG + Twitter + the three Markdown variants, for a short stock model, the
// stock Adeept mecanum, and a community-long name seeded into the catalogue.
const { boot, check, done } = require('./helpers/app');
(async () => {
    const t = await boot({ openre: false });
    try {
        const base = loadProfiles().get('sim.rover');
        const longProfile = { ...base, id: 'community.kitchen-rover-deluxe', name: LONG_NAME };
        await t.db.query('INSERT INTO robot_profiles (id, version, profile, created_at) VALUES ($1, 1, $2, $3)',
            [longProfile.id, JSON.stringify(longProfile), new Date().toISOString()]);

        const cases = [
            { path: '/models/sim.rover', name: 'Simulated rover', title: 'Simulated rover robot profile · OpenVibe.Bot' },
            { path: '/models/adeept.adr036.mecanum', name: ADEEPT, title: `${ADEEPT} profile · OpenVibe.Bot` },
            { path: '/models/community.kitchen-rover-deluxe', name: LONG_NAME, title: `${LONG_NAME} robot profile` },
        ];
        for (const c of cases) {
            await check(`served ${c.path}: title, OG and Twitter keep the full name and label`, async () => {
                const res = await fetch(t.base + c.path);
                assert.strictEqual(res.status, 200);
                const html = await res.text();
                assert.strictEqual(titleOf(html), c.title);
                assert.strictEqual(metaOf(html, 'og:title'), c.title);
                assert.strictEqual(metaOf(html, 'twitter:title'), c.title);
                assert.ok(titleOf(html).length <= 60, 'served title within 60 chars');
                assert.ok(titleOf(html).includes(c.name), 'served title keeps the full model name');
                assert.ok(/profile/.test(titleOf(html)), 'served title keeps a meaningful label');
            });
            for (const [variant, url, headers] of [
                ['.md', `${c.path}.md`, {}],
                ['Accept', c.path, { accept: 'text/markdown' }],
                ['?format=markdown', `${c.path}?format=markdown`, {}],
            ]) {
                await check(`served ${c.path} via ${variant}: Markdown twin keeps the full name and label`, async () => {
                    const res = await fetch(t.base + url, { headers });
                    assert.strictEqual(res.status, 200);
                    assert.match(res.headers.get('content-type') || '', /^text\/markdown/);
                    const md = await res.text();
                    assert.ok(md.includes(c.name), `${variant} twin keeps the full model name`);
                    assert.ok(md.includes('profile'), `${variant} twin keeps the profile label`);
                });
            }
        }
    } finally {
        await t.close();
    }
    console.log('seo-titles renders: ok');
    done();
})().catch((e) => { console.error(e); process.exit(1); });
