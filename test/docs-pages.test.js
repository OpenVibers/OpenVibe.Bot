'use strict';
// The public build pages (plan T15): GET /docs, /docs/drivers and /docs/profiles, the profile validator they
// carry (POST /docs/profiles/validate, POST /api/v1/profiles/validate), and the sitemap that lists them. The
// pages run inside the OpenVibe Frame with the front page's CSP; the validator runs the same checks a shipped profile does.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

const ROOT = path.join(__dirname, '..');
const sim = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'profiles', 'sim.rover.json'), 'utf8'));
// The docs pages run inside the OpenVibe Frame (navbar, footer, theme), so they carry the front page's CSP.
const { HOME_CSP: SITE_CSP } = require('../server/web/home');

(async () => {
    const t = await boot({ openre: false });
    const get = (p, opts) => fetch(t.base + p, { redirect: 'manual', ...opts });
    const form = (profile) => fetch(t.base + '/docs/profiles/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ profile }).toString(),
    });

    await check('GET /docs: the build index, linking both guides and the robots page, inside the OpenVibe Frame', async () => {
        const r = await get('/docs');
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('content-type'), /^text\/html/);
        assert.strictEqual(r.headers.get('content-security-policy'), SITE_CSP);
        const html = await r.text();
        assert.match(html, /Build for OpenVibe\.Bot/);
        assert.match(html, /href="\/docs\/drivers"/);
        assert.match(html, /href="\/docs\/profiles"/);
        assert.match(html, /href="\/robots"/);
        assert.ok(html.includes('id="navbar-mount"') && html.includes('/docs/docs.css'), 'inside the OpenVibe Frame, with the docs stylesheet');
        assert.ok(html.includes('aria-current="page"'), 'the sidebar marks the current page');
    });

    await check('GET /docs/drivers: the guide, connection kinds, every message, safety rules and testing', async () => {
        const r = await get('/docs/drivers');
        assert.strictEqual(r.status, 200);
        // Code blocks scroll sideways on a phone, so each is a keyboard stop (axe scrollable-region-focusable).
        assert.strictEqual(r.headers.get('content-security-policy'), SITE_CSP);
        const html = await r.text();
        assert.ok(!/<pre(?![^>]*tabindex)[\s>]/.test(html), 'every <pre> is focusable');
        assert.match(html, /Write a driver/);
        assert.match(html, /stdin\/stdout/);
        assert.match(html, /openvibe_plugin/);
        assert.match(html, /dryrun/);
        // The three connection kinds.
        for (const kind of ['onboard', 'bridge', 'server']) assert.ok(html.includes(kind), `no ${kind} connection kind`);
        // The lifecycle.
        for (const step of ['hello', 'describe', 'ready', 'heartbeat']) assert.ok(html.includes(step), `no ${step} in the lifecycle`);
        // Every message type, each with a JSON example.
        for (const op of ['hello', 'command', 'heartbeat', 'stop', 'describe', 'ready', 'fault', 'ack', 'nack', 'telemetry', 'event', 'video']) {
            assert.ok(html.includes(`&quot;op&quot;: &quot;${op}&quot;`), `no ${op} JSON example`);
        }
        // The safety rules.
        assert.match(html, /must stop every actuator/);
        assert.match(html, /deadline/);
        assert.match(html, /no_heartbeat/);
        assert.match(html, /local Stop/);
        // Links out to the full protocol and the contributor path.
        assert.match(html, /OpenVibe\.Link\/blob\/main\/docs\/plugins\.md/);
        assert.match(html, /OpenVibe\.Link\/blob\/main\/docs\/protocol\.md/);
        assert.match(html, /pull request/);
    });

    await check('GET /docs/profiles: the fields, the sim.rover example and the validator form', async () => {
        const r = await get('/docs/profiles');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-security-policy'), SITE_CSP);
        const html = await r.text();
        assert.match(html, /Robot profiles/);
        assert.match(html, /bot\.robot-profile@1/);
        assert.match(html, /sim\.rover/);
        assert.match(html, /action="\/docs\/profiles\/validate"/);
        assert.match(html, /<textarea name="profile"/);
        assert.ok(html.includes('id="navbar-mount"'), 'inside the OpenVibe Frame');
    });

    await check('GET /docs/automation: steps, routines, signed webhooks with a verification sample, and the agent switch', async () => {
        const r = await get('/docs/automation');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-security-policy'), SITE_CSP);
        const html = await r.text();
        assert.match(html, /<h1>Routines, webhooks and your agent<\/h1>/);
        for (const word of ['forward 2', 'every N minutes', 'bot.command.refused', 'whsec_', 'X-OpenVibe-Signature-V2', 'verifyDeliveryV2', 'Let my OpenVibe.Actor agent drive this robot', '/api/v1/robots/rob_…/steps', 'bot.agent_not_allowed']) {
            assert.ok(html.includes(word), word);
        }
        assert.ok(html.includes('href="/docs/automation" aria-current="page"'), 'in the build nav');
        assert.match(await (await get('/docs')).text(), /href="\/docs\/automation"/, 'the index links it');
        assert.ok(html.includes('id="navbar-mount"'), 'inside the OpenVibe Frame');
    });

    await check('GET /docs/computers: desks in plain words (two kinds, watch and take over, hand-offs, sign in once, the network guard, desk hosts, stopping them) and the desk command', async () => {
        const r = await get('/docs/computers');
        assert.strictEqual(r.status, 200);
        const html = await r.text();
        assert.match(html, /<h2 id="desks-h">Desks: a computer of its own for each task<\/h2>/);
        for (const word of ['browser desk', 'whole desk', 'Watch and take over', 'Needs you', 'Sign in once', 'Never your own network', 'desk host', 'See its desks', '<code>detach</code>']) {
            assert.ok(html.includes(word), word);
        }
    });

    await check('GET /docs/computers: your own models in plain words (set up, turn on, use, any of yours, only yours) and the ai command', async () => {
        const html = await (await get('/docs/computers')).text();
        assert.match(html, /<h2 id="models-c-h">Your own models<\/h2>/);
        const words = ['Ollama, LM Studio or llama.cpp', '<code>--ai</code>', 'Let my AI use this computer\'s models', 'Use these models in OpenVibe.Chat',
            'A model on my own computer', 'any of my computers', 'never answered by another provider', '<code>ai</code>: <code>model</code>'];
        for (const word of words) assert.ok(html.includes(word), word);
    });

    await check('POST /docs/profiles/validate: the shipped sim.rover profile is valid', async () => {
        const r = await form(JSON.stringify(sim));
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        const html = await r.text();
        assert.match(html, /This profile is valid\./);
        assert.ok(!/not valid/.test(html), 'no problem is reported');
    });

    await check('POST /docs/profiles/validate: a missing required field is refused with a readable problem', async () => {
        const broken = JSON.parse(JSON.stringify(sim));
        delete broken.name;
        const html = await (await form(JSON.stringify(broken))).text();
        assert.match(html, /This profile is not valid/);
        assert.match(html, /must have required property/);
        assert.match(html, /name/);
    });

    await check('POST /docs/profiles/validate: an unknown driver is refused with a readable problem', async () => {
        const broken = JSON.parse(JSON.stringify(sim));
        broken.mapping.driver = 'bogus';
        const html = await (await form(JSON.stringify(broken))).text();
        assert.match(html, /This profile is not valid/);
        assert.match(html, /mapping\.driver/);
    });

    await check('POST /docs/profiles/validate: malformed JSON and a cross-site post are refused', async () => {
        const html = await (await form('{ not json')).text();
        assert.match(html, /not valid JSON/);
        const r = await fetch(t.base + '/docs/profiles/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' },
            body: new URLSearchParams({ profile: JSON.stringify(sim) }).toString(),
        });
        assert.strictEqual(r.status, 403);
    });

    await check('POST /api/v1/profiles/validate: valid and broken profiles, as { valid, problems }', async () => {
        const post = (value) => fetch(t.base + '/api/v1/profiles/validate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
        });
        const ok = await (await post(sim)).json();
        assert.strictEqual(ok.valid, true);
        assert.deepStrictEqual(ok.problems, []);
        assert.strictEqual(ok.profile.id, 'sim.rover');

        const missing = JSON.parse(JSON.stringify(sim));
        delete missing.capabilities;
        const a = await (await post(missing)).json();
        assert.strictEqual(a.valid, false);
        assert.ok(a.problems.length > 0 && a.problems.every((p) => typeof p === 'string' && p.length), 'readable problems');
        assert.ok(a.problems.some((p) => /capabilities/.test(p)), 'names the missing field');

        const badDriver = JSON.parse(JSON.stringify(sim));
        badDriver.mapping.driver = 'bogus';
        const b = await (await post(badDriver)).json();
        assert.strictEqual(b.valid, false);
        assert.ok(b.problems.some((p) => /mapping\.driver/.test(p)), 'names the unknown driver');
    });

    await check('GET /sitemap.xml lists the three docs pages', async () => {
        const xml = await (await get('/sitemap.xml')).text();
        for (const p of ['/docs', '/docs/drivers', '/docs/profiles']) assert.ok(xml.includes(`http://bot.test${p}<`), `sitemap has no ${p}`);
        assert.ok(xml.includes('http://bot.test/setup/sd-card<'), 'the microSD setup page (12-15)');
    });

    await check('GET /updates: the shared update log in the Frame, one heading, canonical', async () => {
        const r = await get('/updates');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-security-policy'), SITE_CSP);
        const html = await r.text();
        assert.ok(html.includes('<h1>What shipped on OpenVibe.Bot</h1>') && html.includes('data-ov-shipped="log" data-service="bot"'));
        assert.strictEqual((html.match(/<h1[\s>]/g) || []).length, 1);
        assert.match(html, /<script src="\/shared\/shipped\.js\?v=[0-9a-f]+" defer><\/script>/);
        assert.match(html, /<link rel="canonical" href="[^"]+\/updates">/);
        assert.match(await (await get('/sitemap.xml')).text(), /<loc>[^<]+\/updates<\/loc>/);
    });

    await check('GET / links the build pages', async () => {
        const html = await (await get('/')).text();
        assert.match(html, /href="\/docs"/);
    });

    await t.close();
    done();
})();
