'use strict';
// Custom stage elements (12-04, the owner: "a modular, moddable system … anyone can add elements"): an element whose
// code is the owner's own HTML, drawn in a sealed frame. What it may name is checked; its document is sealed by its
// policy (sandboxed, no network, framed only where the stage may be); only those who may see the stage load it; and
// viewers' frames never carry its code.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { cleanElement } = require('../server/stage/catalog');
const { modDocument, modCsp } = require('../server/stage/mod');

const CODE = '<style>.n{font-size:40px}</style><div class="n" id="n">0</div><script>stage.on(function(v){document.getElementById("n").textContent=v["game.hud.food"];});</script>';

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    try {
        await check('a custom element names up to 12 live values and up to 8 game actions it may press', async () => {
            const c = cleanElement({ kind: 'mod', props: { title: 'Food count', values: ['game.hud.food', 'game.hud.food', 'robot.battery.percent'], presses: ['feed', 'feed'] } });
            assert.deepStrictEqual(c.props, { title: 'Food count', values: ['game.hud.food', 'robot.battery.percent'], presses: ['feed'] });
            assert.throws(() => cleanElement({ kind: 'mod', props: { values: ['document.cookie'] } }), /must name a value like game\.hud\.food/);
            assert.throws(() => cleanElement({ kind: 'mod', props: { presses: ['drop table'] } }), /at most 8 of the game's actions/);
            assert.throws(() => cleanElement({ kind: 'mod', props: { values: Array.from({ length: 13 }, (_, i) => `game.hud.v${i}`) } }), /at most 12 live values/);
        });

        await check('its document: the bridge, then the owner\'s HTML; sealed by its policy', async () => {
            const html = modDocument(CODE, { title: 'Food <count>' });
            assert.match(html, /<title>Food &lt;count&gt;<\/title>/);
            assert.ok(html.indexOf('window.stage=') < html.indexOf('stage.on(function'), 'the bridge before the owner\'s script');
            assert.match(html, /<meta name="color-scheme" content="light">/, 'see-through over the video');
            const csp = modCsp({ origin: 'https://openvibe.bot/', ancestors: "'self' https://openvibe.live" });
            for (const part of ['sandbox allow-scripts', "default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'", 'img-src data: blob: https://openvibe.bot/stage-assets/', "frame-ancestors 'self' https://openvibe.live"]) {
                assert.ok(csp.split('; ').includes(part), `${part} in ${csp}`);
            }
            assert.ok(!/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/.test(csp), 'an opaque origin: no cookies, no reach into the page, no navigation, no popups, no forms');
        });

        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        let mod;
        await check('the owner adds one with its code; the API reads the code back to them only', async () => {
            const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'mod', name: 'Food', props: { title: 'Food count', values: ['game.hud.food'], presses: ['feed'] }, code: CODE } });
            assert.strictEqual(made.status, 201, made.text);
            mod = made.json.element;
            assert.deepStrictEqual([mod.kind, mod.code, mod.revision], ['mod', CODE, 1]);
            const big = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'mod', code: 'x'.repeat(120001) } });
            assert.strictEqual(big.status, 422);
            assert.match(big.text, /a custom element is at most 120000 characters/);
            const changed = await t.call('PATCH', `/api/v1/robots/${robot.id}/stage/elements/${mod.id}`, { user: alex, body: { code: CODE.replace('40px', '48px') } });
            assert.strictEqual(changed.json.element.revision, 2, 'new code, a new revision: viewers load it again');
            mod = changed.json.element;
        });

        await check('its frame answers for whoever may see the stage, sealed, and never the code in viewers\' frames', async () => {
            const url = `/stage/mod/${robot.id}/${mod.id}?r=2`;
            assert.strictEqual((await t.call('GET', url, { token: null })).status, 404, 'a stage not on its stream: not for strangers');
            // Pages read the person from their session cookie, as a browser sends it.
            const as = (u) => ({ token: null, headers: { Cookie: `ov_token=${t.network.signUser(u)}` } });
            assert.strictEqual((await t.call('GET', url, as(bob))).status, 404, 'nor for someone who is not a member');
            const own = await t.call('GET', url, as(alex));
            assert.strictEqual(own.status, 200);
            assert.strictEqual(own.headers.get('cache-control'), 'private, no-store');
            await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
            const res = await t.call('GET', url, { token: null });
            assert.strictEqual(res.status, 200);
            assert.match(res.headers.get('content-type'), /text\/html/);
            const csp = res.headers.get('content-security-policy');
            assert.match(csp, /^sandbox allow-scripts; default-src 'none'/);
            assert.match(csp, /connect-src 'none'/);
            assert.match(csp, /frame-ancestors 'self' [^;]*https:\/\/openvibe\.live/);
            assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
            assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(res.text.includes(CODE.replace('40px', '48px')), 'the newest code');
            assert.strictEqual((await t.call('GET', `/stage/mod/${robot.id}/stg_nope000`, { token: null })).status, 404);
            const owners = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'mod', visible: 'owner', code: '<p>mine</p>' } });
            assert.strictEqual((await t.call('GET', `/stage/mod/${robot.id}/${owners.json.element.id}`, { token: null })).status, 404, 'an owner-only element: its owner only');
            assert.strictEqual((await t.call('GET', `/stage/mod/${robot.id}/${owners.json.element.id}`, as(alex))).status, 200);
            const text = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'text', props: { text: 'hi' } } });
            assert.strictEqual((await t.call('GET', `/stage/mod/${robot.id}/${text.json.element.id}`, { token: null })).status, 404, 'only a custom element has a frame');

            // What a viewer's overlay is sent: the element, its revision and what it may name; never its code.
            const ws = await t.ws('/control', { headers: { Authorization: `Bearer ${t.network.signUser(bob)}` } });
            try {
                ws.send({ type: 'join', robot_id: robot.id });
                const frame = await ws.waitFor((m) => m.type === 'stage' && Array.isArray(m.elements) && m.elements.some((e) => e.kind === 'mod'));
                const seen = frame.elements.find((e) => e.id === mod.id);
                assert.deepStrictEqual([seen.revision, seen.props.values, seen.props.presses], [2, ['game.hud.food'], ['feed']]);
                assert.ok(!JSON.stringify(frame).includes('stage.on(function'), 'never the code');
            } finally { ws.close(); }
        });

        await check('an agent is told how to write one (the save tool takes its HTML as code)', async () => {
            const { STAGE_TOOLS } = require('../server/stage/mcp');
            const save = STAGE_TOOLS.find((x) => x.name === 'stage_element_save');
            assert.match(save.inputSchema.properties.kind.pattern, /\|mod\|/);
            assert.match(save.inputSchema.properties.code.description, /a mod's HTML/);
            assert.match(save.inputSchema.properties.props.description, /mod \{ title, values, presses \}/);
        });

        await check('the overlay frames it sealed, feeds it its values, and takes back only the presses it was allowed', async () => {
            const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
            assert.match(src, /sandbox: 'allow-scripts'/);
            assert.match(src, /\/stage\/mod\/\$\{encodeURIComponent\(robot\)\}\/\$\{encodeURIComponent\(e\.id\)\}\?r=/);
            assert.match(src, /includes\(name\)\) return;/, 'a press it was not allowed is dropped');
            assert.match(src, /ask\('stage_input', \{ input: \{ type: name, args \} \}\)/);
        });
    } finally { await t.close(); }
    done();
})();
