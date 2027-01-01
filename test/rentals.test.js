'use strict';
/**
 * Rented machines join as OpenVibe's (plan S12, 12-13). Run asks Bot for a join code per rental (POST /api/v1/rentals/pairings,
 * Run only, acting for BOT_RENTAL_OWNER); Network pairs it with ref rental:<id>, one live code per rental. A Link that
 * redeems it binds as that owner's machine, named by the rental id from the ref, already an official desk host that lends
 * browser desks with agents allowed. Nobody else can mint one, and a rental pairing for anyone else never binds.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const OWNER = ids.newId('user');
    const t = await boot({ env: { BOT_ROUTINE_TICK_MS: '0', BOT_WEBHOOK_TICK_MS: '0', BOT_RENTAL_OWNER: OWNER } });
    const RID = 'ov-3f2b8c1e-9a4d-4b6f-8e2a-1c5d7e9f0a3b';
    const run = (cap = ['bot.desk.session']) => t.network.signService({ sub: 'svc:run', cap });
    const asRun = (subject, token = run()) => ({ token, headers: { 'X-OV-Subject': subject } });

    await check('the compute owner comes from BOT_RENTAL_OWNER', async () => {
        assert.strictEqual(t.config.rentals.owner, OWNER);
    });

    await check('a join code: Run only, for the compute owner only, one rental id', async () => {
        const body = { rental_id: RID };
        { const so = await t.call('POST', '/api/v1/rentals/pairings', { body }); assert.ok([401, 403].includes(so.status), 'no Run token: refused, ' + so.status); }
        assert.strictEqual((await t.call('POST', '/api/v1/rentals/pairings', { ...asRun(OWNER, t.network.signService({ sub: 'svc:actor', cap: ['bot.desk.session'] })), body })).status, 403, 'Run only');
        assert.strictEqual((await t.call('POST', '/api/v1/rentals/pairings', { ...asRun(OWNER, run(['bot.computer.control'])), body })).status, 403, 'needs bot.desk.session');
        const stranger = t.network.newUser('mallory');
        assert.strictEqual((await t.call('POST', '/api/v1/rentals/pairings', { ...asRun(stranger.subject), body })).status, 403, 'never for anyone else');
        assert.strictEqual((await t.call('POST', '/api/v1/rentals/pairings', { ...asRun(OWNER), body: { rental_id: 'ov-nope' } })).status, 422, 'a rental id');
        const ok = await t.call('POST', '/api/v1/rentals/pairings', { ...asRun(OWNER), body });
        assert.strictEqual(ok.status, 201, ok.text);
        assert.ok(ok.json.pairing.code && ok.json.pairing.pairing_id && ok.json.pairing.network_url, 'the code, its pairing id and where to redeem it');
        const asked = t.network.pairings[t.network.pairings.length - 1];
        assert.deepStrictEqual([asked.body.ref, asked.body.owner && asked.body.owner.subject], [`rental:${RID}`, OWNER], 'Network pairs it for this rental alone');
    });

    await check('a Link redeeming it binds as the owner\'s official desk host, named by the rental id', async () => {
        const principal = t.network.addNode({ owner: OWNER, ref: `rental:${RID}`, name: 'whatever-the-machine-says' });
        const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
        const deviceId = (await c.waitFor((m) => m.type === 'hello')).device_id;
        const d = await t.db.maybe('SELECT * FROM devices WHERE id = $1', [deviceId]);
        assert.deepStrictEqual([d.name, d.kind, d.owner_subject], [RID, 'server', OWNER], 'named by the ref, the owner\'s');
        assert.deepStrictEqual([d.agent_computer, d.shared_desks, d.official], [true, true, true], 'agents, lent desks, official');
        assert.strictEqual(d.network_for, 'everyone', 'a data-centre machine: everybody\'s jobs may use its connection');
        assert.deepStrictEqual(typeof d.roles === 'string' ? JSON.parse(d.roles) : d.roles, ['desks.host']);
        c.close();
    });

    await check('a rental pairing for anyone but the compute owner never binds', async () => {
        const eve = t.network.newUser('eve');
        const principal = t.network.addNode({ owner: eve.subject, ref: 'rental:ov-0b2b8c1e-9a4d-4b6f-8e2a-1c5d7e9f0a3c', name: 'x' });
        const before = await t.db.maybe('SELECT count(*)::int AS n FROM devices');
        let hello = null;
        try {
            const c = await t.ws('/device', { headers: { Authorization: `Bearer ${t.network.signNode(principal)}` } });
            hello = await c.waitFor((m) => m.type === 'hello', 2500).catch(() => null);
            try { c.close(); } catch { /* closed */ }
        } catch { /* the upgrade itself refused */ }
        assert.ok(!hello, 'no hello');
        const after = await t.db.maybe('SELECT count(*)::int AS n FROM devices');
        assert.strictEqual(after.n, before.n, 'no device made');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
