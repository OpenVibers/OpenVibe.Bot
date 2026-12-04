'use strict';
// Stage games on OpenVibe.Design's gallery (the stage plan's "a gallery: install and remix"). The owner shares their game
// as themselves (their own token, document bot.stage-game@1); pretend viewers must play it first; its pictures and
// sounds are kept on Bot by sha256 (a copy still gets them after the sharer deleted theirs). Anyone watches a listing
// played (/stage/gallery/<id>, framed by Design). "Use on your robot", the Stage page and agents put a copy on a robot:
// checked again, files copied, it replaces the robot's game, and sharing it back names the original.
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const { templateCode } = require('../server/stage/games');

const png = (w = 1) => {
    const b = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a0f8c97b0000000049454e44ae426082', 'hex');
    b.writeUInt32BE(w, 16);
    return b;
};
const BROKEN = "module.exports = { meta: { name: 'Oops' }, init(w) {}, join(w) {}, input(w, p, i) { if (i.type === 'tap') w.q.x = 1; }, view(w) { return { sprites: [] }; } };";

(async () => {
    // A stand-in for OpenVibe.Design's gallery: what Bot hands over, and the listings it answers.
    const listings = new Map();
    const shares = [];
    let reads = 0;
    const gallery = {
        share: async ({ token, doc, sourceId, remixOf }) => {
            const id = `del_game${String(listings.size + 1).padStart(4, '0')}`;
            shares.push({ token, doc, sourceId, remixOf });
            listings.set(id, { id, slug: `game-${listings.size + 1}`, kind: 'game', status: 'published', name: doc.name, summary: doc.description, author: { name: 'alex' },
                document: { game: 'bot.stage-game@1', ...doc }, remix_of: remixOf || null, updated_at: '2026-12-04T10:00:00.000Z' });
            return { ok: true, listing: listings.get(id) };
        },
        listing: async (id) => { reads += 1; return listings.get(id) || null; },
        search: async ({ q }) => ({ ok: true, listings: [...listings.values()].filter((l) => !q || l.name.toLowerCase().includes(q.toLowerCase())).map((l) => ({ id: l.id, slug: l.slug, name: l.name, summary: l.summary, by: l.author.name, installs: 0, remix_of: l.remix_of, url: `https://openvibe.design/gallery/${l.slug}` })) }),
        url: (l) => `https://openvibe.design/gallery/${l.slug || l.id}`,
        origin: () => 'https://openvibe.design',
    };
    const t = await boot({ appOpts: { stageGallery: gallery } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    // Whose token Design was handed (a fresh one is signed for every call): its username.
    const whose = (token) => JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString()).username;
    try {
        const { robot } = await t.robot(alex, { name: 'Sky', profile_id: 'stream.stage' });
        const { robot: bobs } = await t.robot(bob, { name: 'Bob tank', profile_id: 'stream.stage' });
        const api = (user, method, p, body) => t.call(method, `/api/v1/robots/${p}`, { user, body });
        const sheet = png(7);
        const sha = crypto.createHash('sha256').update(sheet).digest('hex');
        let listing;

        await check('share: pretend viewers play it first, then it goes to the gallery as its owner, with its files by sha256', async () => {
            const up = await fetch(`${t.base}/api/v1/robots/${robot.id}/stage/assets?name=blob.png`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.signUser(alex)}`, 'Content-Type': 'image/png' }, body: sheet });
            assert.strictEqual(up.status, 201, await up.text());
            const made = await api(alex, 'POST', `${robot.id}/stage/elements`, { kind: 'game', name: 'Sky stars', code: templateCode('star-catch'), props: { options: { names: false }, styles: { blob: { asset: sha, frame_w: 1, frame_h: 1 } } } });
            assert.strictEqual(made.status, 201, made.text);
            const r = await api(alex, 'POST', `${robot.id}/stage/share`, { name: 'Star Catch, Sky\'s', description: 'Catch the stars I drop.' });
            assert.strictEqual(r.status, 201, r.text);
            listing = listings.get(r.json.listing.id);
            const s = shares[0];
            assert.strictEqual(whose(s.token), 'alex', 'the person\'s own token, never Bot\'s');
            assert.strictEqual(s.sourceId, made.json.element.id);
            assert.strictEqual(s.doc.source, templateCode('star-catch'));
            assert.deepStrictEqual(s.doc.props.options, { names: false });
            assert.deepStrictEqual(s.doc.assets, [{ id: sha, ext: 'png', name: 'blob.png' }]);
            assert.strictEqual(r.json.listing.url, `https://openvibe.design/gallery/${listing.slug}`);
            const st = await api(alex, 'GET', `${robot.id}/stage`);
            assert.strictEqual(st.json.elements.find((e) => e.kind === 'game').gallery_listing_id, listing.id);
            assert.strictEqual(st.json.gallery.listing_base, 'https://openvibe.design/gallery/');
        });

        await check('new code clears the share (sharing again shares it); a game that breaks when played is not shared', async () => {
            const el = (await api(alex, 'GET', `${robot.id}/stage`)).json.elements.find((e) => e.kind === 'game');
            const changed = await api(alex, 'PATCH', `${robot.id}/stage/elements/${el.id}`, { code: `${templateCode('star-catch')}\n// v2` });
            assert.strictEqual(changed.status, 200, changed.text);
            assert.strictEqual(changed.json.element.gallery_listing_id, null);
            const { robot: other } = await t.robot(alex, { name: 'Broken', profile_id: 'stream.stage' });
            await t.db.query("INSERT INTO stage_elements (id, robot_id, kind, name, props, place, visible, enabled, code, created_at, updated_at) VALUES ('stg_broken000001', $1, 'game', 'Oops', '{}', '{}', 'everyone', true, $2, now(), now())", [other.id, BROKEN]);
            const r = await api(alex, 'POST', `${other.id}/stage/share`, {});
            assert.strictEqual(r.status, 422, r.text);
            assert.match(r.json.detail, /broke when pretend viewers played it/);
            assert.strictEqual(shares.length, 1);
        });

        await check('its files stay on the gallery after the sharer deletes theirs', async () => {
            const del = await fetch(`${t.base}/api/v1/robots/${robot.id}/stage/assets/${sha}`, { method: 'DELETE', headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            assert.strictEqual(del.status, 204);
            const got = await fetch(`${t.base}/stage-assets/${sha}.png`);
            assert.strictEqual(got.status, 200);
            assert.deepStrictEqual(Buffer.from(await got.arrayBuffer()), sheet);
        });

        await check('anyone watches a listing played by pretend viewers; the page is framed by Design; the recording is kept', async () => {
            const page = await fetch(`${t.base}/stage/gallery/${listing.id}`);
            assert.strictEqual(page.status, 200);
            assert.match(await page.text(), new RegExp(`data-listing="${listing.id}"`));
            assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/openvibe\.design/);
            const before = reads;
            const rec = await (await fetch(`${t.base}/stage/gallery/${listing.id}/play.json`)).json();
            assert.strictEqual(rec.ok, true, rec.error);
            assert.strictEqual(rec.game.name, 'Star Catch');
            assert.ok(rec.frames.length >= 50 && rec.tally.players === 3);
            assert.strictEqual(rec.styles.blob.asset, sha, 'its owner\'s sheet draws from the gallery\'s copy');
            const again = await fetch(`${t.base}/stage/gallery/${listing.id}/play.json`);
            assert.strictEqual(again.status, 200);
            assert.strictEqual(reads, before + 1, 'a second look within two minutes asks Design nothing');
            assert.strictEqual((await fetch(`${t.base}/stage/gallery/del_nothing01/play.json`)).status, 404);
        });

        await check('the Stage page\'s search and Use: checked, its files copied, it replaces the game, and it names the original', async () => {
            const found = await api(bob, 'GET', `${bobs.id}/stage/gallery?q=star`);
            assert.strictEqual(found.status, 200, found.text);
            assert.deepStrictEqual(found.json.listings.map((l) => l.id), [listing.id]);
            await api(bob, 'POST', `${bobs.id}/stage/elements`, { kind: 'game', props: { template: 'shrimp-quest' } });
            const used = await api(bob, 'POST', `${bobs.id}/stage/gallery/${listing.id}/use`);
            assert.strictEqual(used.status, 201, used.text);
            assert.deepStrictEqual([used.json.replaced, used.json.files, used.json.element.remix_of, used.json.element.code], [true, 1, listing.id, templateCode('star-catch')]);
            assert.strictEqual(used.json.element.props.styles.blob.asset, sha);
            const st = await api(bob, 'GET', `${bobs.id}/stage`);
            assert.deepStrictEqual(st.json.assets.map((a) => a.id), [sha]);
            assert.strictEqual(st.json.elements.filter((e) => e.kind === 'game').length, 1, 'still one game');
            // Bob shares his copy: the listing names Alex's as the original.
            const shared = await api(bob, 'POST', `${bobs.id}/stage/share`, { name: 'Bob\'s stars' });
            assert.strictEqual(shared.status, 201, shared.text);
            assert.strictEqual(shares[shares.length - 1].remixOf, listing.id);
            assert.strictEqual(whose(shares[shares.length - 1].token), 'bob');
            const nobody = await api(alex, 'POST', `${bobs.id}/stage/gallery/${listing.id}/use`);
            assert.ok([403, 404].includes(nobody.status), String(nobody.status));
        });

        await check('"Use on your robot" from the listing: one button per robot of yours, then its Stage page', async () => {
            const page = await fetch(`${t.base}/stage/from-design/${listing.id}`, { headers: cookie(alex) });
            assert.strictEqual(page.status, 200);
            const html = await page.text();
            assert.ok(html.includes('Put it on Sky') && html.includes('Replaces Sky stars'), 'its robots, and what each one plays now');
            assert.ok(html.includes(`src="/stage/gallery/${listing.id}"`), 'the recording plays above');
            const r = await fetch(`${t.base}/stage/from-design/${listing.id}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...cookie(alex) }, body: `robot=${robot.id}` });
            assert.strictEqual(r.status, 303, await r.text());
            assert.strictEqual(r.headers.get('location'), `/panel/${robot.id}/stage?from=gallery`);
            const theirs = await fetch(`${t.base}/stage/from-design/${listing.id}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...cookie(bob) }, body: `robot=${robot.id}` });
            assert.strictEqual(theirs.status, 403);
        });

        await check('agents: stage_gallery finds games, stage_gallery_use puts one on a robot', async () => {
            let n = 0;
            const rpc = async (token, name, args) => {
                const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
                return (await res.json()).result;
            };
            const found = await rpc(t.network.signDelegated(bob, { scope: 'read' }), 'stage_gallery', { q: 'star' });
            assert.ok(found.structuredContent.listings.some((l) => l.id === listing.id && l.watch.endsWith(`/stage/gallery/${listing.id}`)), JSON.stringify(found));
            const { robot: third } = await t.robot(bob, { name: 'Third', profile_id: 'stream.stage' });
            const used = await rpc(t.network.signDelegated(bob, { scope: 'write' }), 'stage_gallery_use', { robot: third.id, listing: listing.id });
            assert.ok(!used.isError, JSON.stringify(used));
            assert.deepStrictEqual([used.structuredContent.replaced, used.structuredContent.name], [false, listing.name]);
        });
    } finally { await t.close(); }
    done();
})();
