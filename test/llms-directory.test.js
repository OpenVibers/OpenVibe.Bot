'use strict';
// /llms.txt names every other OpenVibe site once (openvibe-shared's "The rest of OpenVibe", read from the shared
// site catalog), and never Bot itself, whatever address this copy runs at: the test runs at http://bot.test, not
// https://openvibe.bot, so the site is known by its id. Bot's own sections stay where they were.
const assert = require('assert');
const { catalog } = require('openvibe-shared/crawlable');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ openre: false });

    await check('GET /llms.txt: one link and one map for each of the other catalog sites, and not Bot', async () => {
        const body = await (await fetch(t.base + '/llms.txt')).text();
        assert.strictEqual((body.match(/^## The rest of OpenVibe$/gm) || []).length, 1, 'one directory section');
        const from = body.indexOf('## The rest of OpenVibe\n');
        const end = body.indexOf('\n## ', from + 1);
        const directory = body.slice(from, end < 0 ? body.length : end);
        const urls = [...directory.matchAll(/^- \[[^\n]*?\]\((https:\/\/[^)]+)\): [^\n]*Map: (\S+)$/gm)];
        const others = catalog.sites.filter((s) => s.id !== 'bot');
        assert.ok(others.length >= 40, `the catalog has the network (${others.length} other sites)`);
        assert.strictEqual(urls.length, others.length, `${urls.length} sites named, ${others.length} expected`);
        assert.deepStrictEqual(urls.map((m) => m[1]).sort(), others.map((s) => s.url).sort(), 'every other catalog site, once');
        for (const m of urls) assert.strictEqual(m[2], new URL('/llms.txt', m[1]).href, `${m[1]} with its own map`);
        assert.ok(!directory.includes('https://openvibe.bot/'), 'Bot is not one of the other sites');

        // What stood there before: the pages first, the command line and Optional after the directory, Optional last.
        const at = (h) => body.indexOf(`\n## ${h}\n`);
        assert.ok(at('Pages') >= 0 && at('Pages') < from, 'Pages before the directory');
        assert.ok(end >= 0 && at('Command line') >= end - 1 && at('Optional') > at('Command line'), 'Command line, then Optional, after it');
        assert.strictEqual(body.slice(at('Optional') + 1).indexOf('\n## '), -1, 'Optional is the last section');
    });

    await t.close();
    done();
})();
