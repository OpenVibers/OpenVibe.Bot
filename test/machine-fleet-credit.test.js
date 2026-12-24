'use strict';
// Promotional API credit expiry on the fleet (plan card 59, W3-USAGE-04). The Codes probe reports credit that runs out
// on a date as each agent's own `credit_expiry` list, apart from its plan windows: nothing comes back when it expires.
// The Link sends it with the heartbeat; Bot keeps it and answers it on GET /api/v1/machines, where Codes reads it.
//
// What this checks: a credit list in the Codes probe's shape reaches /api/v1/machines as its own list beside the
// windows, bounded (a label, what is left, a currency, an expiry that is a date; never a key or an account); a grant
// with no readable expiry is no reading; a reading from a Link that sends no credits answers as before; a balance that
// changes is stored at once; only the owner sees it; and erasing the account leaves no balance on the machine's row.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0' } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    let seq = 0;
    const frame = (type, fields) => ({ v: 1, seq: ++seq, ts: Date.now(), type, ...fields });
    const poll = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await t.wait(30); } return null; };
    const rowOf = (id) => t.db.maybe('SELECT * FROM devices WHERE id = $1', [id]);
    const list = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
    const machines = async (user) => { const r = await t.call('GET', '/api/v1/machines', { user }); assert.strictEqual(r.status, 200, r.text); return r.json.machines; };

    async function machine(owner) {
        const principal = t.network.addNode({ owner: owner.subject, ref: `worker:${owner.subject}`, name: 'desk-pc' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        await c.waitFor((m) => m.type === 'config');
        const beat = (fields = {}) => c.send(frame('heartbeat', { t: Date.now(), ...fields }));
        return { c, deviceId, beat };
    }

    const WEEK = { name: 'week', used: 40, limit: 100, resets_at: '2027-01-02T00:00:00Z' };
    // What `openvibe-codes logins` reports for a credit (Codes engine/credit-expiry.js): kind, name, balance, currency, expiry.
    const PROMO = { kind: 'credit_expiry', name: 'promo API credit', balance: 4.5, currency: 'USD', expires_at: '2026-12-27T10:00:00.000Z' };
    const fleetOf = async (deviceId, pred) => poll(async () => { const r = await rowOf(deviceId); const f = list(r && r.fleet); return f && pred(f) ? f : null; });

    let mine;
    let onRobot;
    try {
        await check('a credit list reaches /api/v1/machines as its own list beside the windows', async () => {
            mine = await machine(alex);
            mine.beat({ fleet: [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK], credit_expiry: [PROMO] }] });
            const stored = await fleetOf(mine.deviceId, (f) => f.length === 1 && f[0].credit_expiry);
            assert.ok(stored, 'the credit was stored');
            const want = [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK],
                credit_expiry: [{ name: 'promo API credit', balance: 4.5, currency: 'USD', expires_at: '2026-12-27T10:00:00.000Z' }] }];
            assert.deepStrictEqual(stored, want);
            const [m] = await machines(alex);
            assert.deepStrictEqual(m.fleet, want, 'Codes reads the credit, never as a window');
            assert.deepStrictEqual(m.fleet[0].windows.map((w) => w.name), ['week']);
        });

        await check('a credit is bounded: no expiry, no reading; never a key or an account', async () => {
            const junk = [
                { kind: 'credit', name: 'no date', balance: 3 },
                { kind: 'credit', name: 'bad date', balance: 3, expires_at: 'soon' },
                { kind: 'credit', name: 'epoch', balance: 3, expires_at: 1797976800 },
                'promo',
                ['x'],
                { name: 'trial', balance: 'lots', currency: 'US Dollars', expires_at: '2026-12-30T00:00:00Z', api_key: 'sk-secret', account: 'ada@example.com' },
                { name: 'x'.repeat(80), balance: 1, currency: 'eur', expires_at: '2026-12-31T00:00:00Z' },
            ];
            const many = Array.from({ length: 14 }, (_, i) => ({ name: `grant ${i}`, balance: i, expires_at: '2027-01-01T00:00:00Z' }));
            mine.beat({ fleet: [
                { agent: 'codex', installed: true, signed_in: true, windows: [WEEK], credit_expiry: junk },
                { agent: 'opencode', installed: true, signed_in: true, credit_expiry: { promo: 4 } },
                { agent: 'deepseek', installed: true, signed_in: true, credit_expiry: many },
                { agent: 'minimax-code', installed: true, signed_in: true, credit_expiry: [{ name: 'gone' }] },
            ] });
            const f = await fleetOf(mine.deviceId, (x) => x.length === 4);
            assert.ok(f, 'the reading was stored');
            assert.deepStrictEqual(f[0].credit_expiry, [
                { name: 'trial', expires_at: '2026-12-30T00:00:00Z' },
                { name: 'API credit', balance: 1, currency: 'EUR', expires_at: '2026-12-31T00:00:00Z' },
            ], 'only a label, a number, a currency and a date');
            assert.ok(!JSON.stringify(f).includes('sk-secret') && !JSON.stringify(f).includes('ada@'), 'no key, no account');
            assert.ok(!('credit_expiry' in f[1]), 'a list that is not a list is no reading');
            assert.strictEqual(f[2].credit_expiry.length, 10, '10 credits at most');
            assert.ok(!('credit_expiry' in f[3]), 'a credit with no expiry is no reading');
        });

        await check('a Link that sends no credits answers as before; a changed balance is stored at once', async () => {
            mine.beat({ fleet: [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK] }] });
            const old = await fleetOf(mine.deviceId, (f) => f.length === 1);
            assert.deepStrictEqual(old, [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK] }]);

            mine.beat({ fleet: [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK], credit_expiry: [PROMO] }] });
            await fleetOf(mine.deviceId, (f) => f[0].credit_expiry && f[0].credit_expiry[0].balance === 4.5);
            // Same windows, a lower balance: a new reading, not the one Bot already has (well within the minute).
            mine.beat({ fleet: [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK], credit_expiry: [{ ...PROMO, balance: 2 }] }] });
            const lower = await fleetOf(mine.deviceId, (f) => f[0].credit_expiry && f[0].credit_expiry[0].balance === 2);
            assert.ok(lower, 'the lower balance was stored');
            assert.strictEqual((await machines(alex))[0].fleet[0].credit_expiry[0].balance, 2);
        });

        await check('only the owner sees the credit, and erasing the account leaves no balance on the row', async () => {
            assert.strictEqual((await machines(bob)).find((m) => m.id === mine.deviceId), undefined, 'a machine is its owner\'s');
            mine.c.close();
            const accountData = require('../server/account-data').create({ domain: t.domain, log: { log() {}, warn() {} } });
            await accountData.erase([alex.subject]);
            const row = await rowOf(mine.deviceId);
            assert.ok(row, 'the machine row is kept, ownerless');
            assert.deepStrictEqual([row.owner_subject, row.fleet, row.fleet_at], [null, null, null]);
        });

        await check('erasing the account also leaves no balance on a machine paired for one of its robots', async () => {
            // A Link paired for a robot has no owner_subject of its own: it is the robot owner's through the robot.
            const cleo = t.network.newUser('cleo');
            const { robot } = await t.robot(cleo);
            const principal = t.network.addNode({ owner: cleo.subject, ref: robot.id });
            onRobot = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
            const deviceId = (await onRobot.waitFor((m) => m.type === 'hello')).device_id;
            await onRobot.waitFor((m) => m.type === 'config');
            onRobot.send(frame('heartbeat', { t: Date.now(), fleet: [{ agent: 'codex', installed: true, signed_in: true, windows: [WEEK], credit_expiry: [PROMO] }] }));
            assert.ok(await fleetOf(deviceId, (f) => f.length === 1 && f[0].credit_expiry), 'the credit was stored');
            onRobot.close();
            const accountData = require('../server/account-data').create({ domain: t.domain, log: { log() {}, warn() {} } });
            await accountData.erase([cleo.subject]);
            const row = await rowOf(deviceId);
            assert.ok(row && row.revoked_at, 'the machine row is kept, revoked');
            assert.deepStrictEqual([row.name, row.fleet, row.fleet_at], [null, null, null]);
        });
    } finally {
        if (onRobot) onRobot.close();
        if (mine) mine.c.close();
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
