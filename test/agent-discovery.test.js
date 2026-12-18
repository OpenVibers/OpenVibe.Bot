'use strict';
// Agent discovery on OpenVibe.Bot (plan-seo-agents-1216 §2): agent.json advertises the network MCP server,
// /.well-known/mcp.json and /mcp answer the MCP servers card, robots.txt greets agents and names MCP, and the
// Command line recipes in llms.txt / llms-full.txt really run against fixtures.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ openre: false });
    const get = (p, headers = {}) => fetch(t.base + p, { headers });
    try {
        await check('agent.json advertises MCP; /.well-known/mcp.json and /.well-known/mcp serve the network MCP card', async () => {
            const agent = await get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = await agent.json();
            assert.strictEqual(manifest.mcp.url, 'https://openvibe.services/mcp');
            assert.strictEqual(manifest.mcp.transport, 'streamable-http');
            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const r = await get(path);
                assert.strictEqual(r.status, 200, path);
                assert.match(r.headers.get('content-type') || '', /^application\/json/);
                const card = await r.json();
                assert.strictEqual(card.network, 'OpenVibe');
                assert.strictEqual(card.site, 'openvibe.bot');
                assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'));
                assert.equal(card.agentCard, 'https://openvibe.bot/.well-known/agent.json');
                assert.equal(card.llms, 'https://openvibe.bot/llms.txt');
            }
        });

        await check('robots.txt greets agents and names MCP while keeping the crawl rules', async () => {
            const r = await get('/robots.txt');
            const txt = await r.text();
            assert.ok(txt.startsWith('# Hello, crawlers and AI agents'), 'agent greeting first');
            assert.ok(txt.includes('/.well-known/mcp.json') && txt.includes('https://openvibe.services/mcp'), 'MCP card and server named');
            assert.ok(txt.includes('Allow: /$\n'), 'front page allowed');
            assert.ok(txt.includes('Disallow: /api/') && txt.includes('Disallow: /panel/\n'));
        });

        await check('the documented Command line recipes run: profiles/kits JSON with jq, /try Markdown twin', async () => {
            const profiles = await get('/api/v1/profiles');
            assert.strictEqual(profiles.status, 200);
            const pj = await profiles.json();
            assert.ok(Array.isArray(pj.profiles) && pj.profiles.length > 0);
            const jqP = execFileSync('jq', ['-e', '.profiles | length | numbers'], { input: JSON.stringify(pj), encoding: 'utf8' }).trim();
            assert.strictEqual(Number(jqP), pj.profiles.length);

            const kits = await get('/api/v1/kits');
            assert.strictEqual(kits.status, 200);
            const kj = await kits.json();
            assert.ok(Array.isArray(kj.kits));
            const jqK = execFileSync('jq', ['-e', '.kits | map(.id)'], { input: JSON.stringify(kj), encoding: 'utf8' });
            assert.deepStrictEqual(JSON.parse(jqK), kj.kits.map((k) => k.id));

            const md = await get('/try', { accept: 'text/markdown' });
            assert.strictEqual(md.status, 200, 'Accept: text/markdown on /try answers');
            assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok((await md.text()).trim().length > 0, 'the try twin carries the page');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
