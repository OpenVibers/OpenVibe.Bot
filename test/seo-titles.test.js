'use strict';
// Searched titles for the Bot directory surfaces: a bare "Robots" or "Models" (plus the site suffix) is not what
// anyone types; the robots a visitor can drive live and the models Bot drives are. Titles stay within 60 chars
// after entity decoding, and the home title/description match the llms.txt twins in routes.js verbatim.
// Model titles keep the full model name and a meaningful label at every length (review round on #786): short
// names get "robot profile" plus the site suffix, the stock Adeept mecanum name fills the budget exactly with
// "profile" plus suffix, and a long community name keeps name + "robot profile" with no room for the suffix.
// The served section asserts the same through the real routes: HTML, OG, Twitter and all three Markdown
// variants (.md, Accept: text/markdown, ?format=markdown).
// Round 3: a clip keeps whole characters (an emoji across the clip once served U+FFFD in every title field), and
// the served checks assert the exact fields: the HTML H1, the Markdown frontmatter title and its two headings.
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { renderDirectory, renderModels, renderModel, renderAddRobot, modelTitle } = require('../server/web/directory');
const { renderHome } = require('../server/web/home');
const { loadProfiles } = require('../server/profiles');

const config = { baseUrl: 'https://openvibe.bot', installer: { scriptUrl: 'https://openvibe.bot/install.sh' } };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
// A title field must be whole characters: a lone UTF-16 surrogate is served as U+FFFD (review round 3 on #786).
const whole = (s, what) => {
    assert.ok(String(s).isWellFormed(), `${what} has no half character: ${JSON.stringify(s)}`);
    assert.ok(!String(s).includes('\uFFFD'), `${what} has no replacement character: ${s}`);
};
// The agent layer's Markdown escaping (openvibe-shared/agent-layer md()), for the exact heading lines.
const mdEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/([\[\]*_`])/g, '\\$1');
function h1Of(html) {
    const all = [...String(html).matchAll(/<h1[^>]*>([^<]*)<\/h1>/g)];
    assert.strictEqual(all.length, 1, 'page has exactly one <h1>');
    return decode(all[0][1]);
}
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
assert.ok(modelTitle(HUGE_NAME).endsWith(' profile'), 'a name beyond every label still reserves the label space');
assert.ok(modelTitle(HUGE_NAME).length <= 60, `huge-name title within 60 chars (${modelTitle(HUGE_NAME).length})`);
assert.ok(HUGE_NAME.startsWith(modelTitle(HUGE_NAME).replace(/ profile$/, '')), 'huge-name title clips the name on a word boundary, never mid-word');

// Whole characters (review round 3): a clip that falls inside an emoji, a ZWJ sequence or a letter with its
// accent drops the whole character, never half of it, and still reserves the label.
const EMOJI_PREFIX = 'MegaRoverUltraDeluxeEditionWithCameraAndLightsAndAr';
const EMOJI_NAME = `${EMOJI_PREFIX}🤖Pro`;
assert.strictEqual(EMOJI_PREFIX.length, 51, 'the emoji starts at UTF-16 unit 51, across the 52-unit clip');
const wholeCases = [
    [EMOJI_NAME, `${EMOJI_PREFIX} profile`],
    ['Robot' + '🤖'.repeat(28), `Robot${'🤖'.repeat(23)} profile`],
    ['x'.repeat(50) + '👨‍👩‍👧' + 'y', `${'x'.repeat(50)} profile`],
    ['x'.repeat(51) + 'e\u0301' + 'y'.repeat(9), `${'x'.repeat(51)} profile`],
];
for (const [name, want] of wholeCases) {
    const got = modelTitle(name);
    whole(got, `title for ${JSON.stringify(name)}`);
    assert.strictEqual(got, want, `whole-character clip of ${JSON.stringify(name)}`);
    assert.ok(got.length <= 60, `whole-character title within 60 chars (${got.length})`);
}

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

        // Boundary lengths (review round 2): 52 fits name + " profile" exactly; 53 and 60 must reserve the
        // label by clipping the name in the TITLE only; beyond 60 the same. The full name stays in the
        // heading/body and at the head of the description at every length.
        const boundary = [
            ['Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel zz', 52, 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel zz profile'],
            ['Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel xyz', 53, 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel profile'],
            ['Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India y zz', 60, 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel profile'],
            ['Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India y zz extra words here x', 79, 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel profile'],
            // Round 3: the 52-unit clip falls between the two halves of the emoji.
            [EMOJI_NAME, 56, `${EMOJI_PREFIX} profile`],
        ];
        for (const [name, len] of boundary) {
            assert.strictEqual(name.length, len, `boundary name is ${len} chars: ${name}`);
            const p = { ...base, id: `community.b${len}`, name };
            await t.db.query('INSERT INTO robot_profiles (id, version, profile, created_at) VALUES ($1, 1, $2, $3)',
                [p.id, JSON.stringify(p), new Date().toISOString()]);
        }

        const cases = [
            { path: '/models/sim.rover', name: 'Simulated rover', title: 'Simulated rover robot profile · OpenVibe.Bot' },
            { path: '/models/adeept.adr036.mecanum', name: ADEEPT, title: `${ADEEPT} profile · OpenVibe.Bot` },
            { path: '/models/community.kitchen-rover-deluxe', name: LONG_NAME, title: `${LONG_NAME} robot profile` },
            ...boundary.map(([name, len, title]) => ({ path: `/models/community.b${len}`, name, title })),
        ];
        for (const c of cases) {
            let servedTitle = c.title;
            await check(`served ${c.path}: title fields keep the label, full name stays in page and description`, async () => {
                const res = await fetch(t.base + c.path);
                assert.strictEqual(res.status, 200);
                const html = await res.text();
                servedTitle = titleOf(html);
                whole(servedTitle, 'served HTML title');
                assert.strictEqual(servedTitle, c.title);
                // The page heading is the full model name, exactly (not a substring found elsewhere in the body).
                assert.strictEqual(h1Of(html), c.name, 'HTML H1 is the full model name');
                // The actual title fields (HTML, OG, X) — not a substring search of the body.
                assert.strictEqual(metaOf(html, 'og:title'), servedTitle, 'OG title equals the HTML title');
                assert.strictEqual(metaOf(html, 'twitter:title'), servedTitle, 'Twitter title equals the HTML title');
                assert.ok(servedTitle.length <= 60, `served title within 60 chars (${servedTitle.length})`);
                assert.ok(/(^| )profile( · OpenVibe\.Bot)?$/.test(servedTitle), `served title ends with the profile label: ${servedTitle}`);
                assert.ok(html.includes(c.name), 'full model name survives in the page heading/body');
                assert.ok(metaOf(html, 'description').startsWith(`${c.name} on OpenVibe.Bot:`), 'full model name survives at the head of the description');
                if (c.name.length + ' profile'.length <= 60) assert.ok(servedTitle.includes(c.name), 'served title keeps the full name whenever name + label fits');
            });
            for (const [variant, url, headers] of [
                ['.md', `${c.path}.md`, {}],
                ['Accept', c.path, { accept: 'text/markdown' }],
                ['?format=markdown', `${c.path}?format=markdown`, {}],
            ]) {
                await check(`served ${c.path} via ${variant}: Markdown twin carries the title field and full name`, async () => {
                    const res = await fetch(t.base + url, { headers });
                    assert.strictEqual(res.status, 200);
                    assert.match(res.headers.get('content-type') || '', /^text\/markdown/);
                    const md = await res.text();
                    assert.ok(!md.includes('\uFFFD'), `${variant} twin has no replacement character`);
                    // Frontmatter: the title field is exactly the served title.
                    const fm = md.match(/^---\n([\s\S]*?)\n---\n/);
                    assert.ok(fm, `${variant} twin opens with frontmatter`);
                    const titleLine = fm[1].split('\n').find((l) => l.startsWith('title: '));
                    assert.ok(titleLine, `${variant} frontmatter has a title`);
                    assert.strictEqual(JSON.parse(titleLine.slice('title: '.length)), servedTitle, `${variant} frontmatter title is the served title`);
                    // Headings: the twin's own heading is the served title, then the page's H1 is the full name.
                    const h1s = md.slice(fm[0].length).split('\n').filter((l) => /^# /.test(l));
                    assert.deepStrictEqual(h1s, [`# ${mdEsc(servedTitle)}`, `# ${mdEsc(c.name)}`], `${variant} level-1 headings are the title and the full name`);
                });
            }
        }
    } finally {
        await t.close();
    }
    console.log('seo-titles renders: ok');
    done();
})().catch((e) => { console.error(e); process.exit(1); });
