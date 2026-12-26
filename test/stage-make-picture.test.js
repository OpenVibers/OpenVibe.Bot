'use strict';
// Make a picture on the Stage page (plan 368): the owner's words go to OpenVibe.Design's POST /api/v1/stage-art/picture
// as the owner (their own token). Design checks its gate, prices the picture and keeps it within its owner's budget; Bot
// keeps what comes back in Pictures, or shows Design's reason when it says no. Design is a stand-in here, as Bot's
// Design client (server/stage/gallery.js) sees it over fetch.
//
//   node test/stage-make-picture.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { createStageGallery } = require('../server/stage/gallery');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-editor.js'), 'utf8');
// A 1-px-high PNG of width w: each picture Design makes is a new one (a stage keeps a file once, by its bytes).
const png = (w = 1) => {
    const b = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a0f8c97b0000000049454e44ae426082', 'hex');
    b.writeUInt32BE(w, 16);
    return b;
};
let made = 0;
const MEDIA = 'https://openvibe.media/o/med_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3';
const MADE = { status: 201, body: { ok: true, media: [{ media_id: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', url: MEDIA, width: 1, height: 1, credit: 'Made with AI' }] } };

(async () => {
    // Design's answers, and what Bot asked it for. `hold` keeps the next answer back until it is let go.
    const asked = [];
    let answer = () => MADE;
    let hold = null;
    const fetchImpl = async (url, opts = {}) => {
        asked.push({ url: String(url), method: opts.method, headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
        if (hold) await hold.promise;
        const a = answer();
        if (a.throws) throw new Error(a.throws);
        return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': typeof a.body === 'string' ? 'text/html' : 'application/json' } });
    };
    const fetched = [];
    const fresh = async () => ({ bytes: png(++made) });
    let picture = fresh;
    const fetchUrl = async (url, opts) => { fetched.push({ url, opts }); return picture(url); };
    const design = createStageGallery({ config: { design: { url: 'https://design.test' } }, fetchImpl, fetchUrl, log: { warn() {} } });
    const holdNext = () => { let release; const promise = new Promise((r) => { release = r; }); hold = { promise, release: () => { hold = null; release(); } }; };
    const posts = () => asked.filter((a) => a.method === 'POST' && a.url === 'https://design.test/api/v1/stage-art/picture');
    // Until Bot has asked Design for the held picture (5 s at most, then the check fails, and the held answer goes).
    const asking = async () => {
        for (let i = 0; i < 500 && !posts().length; i += 1) await new Promise((r) => setTimeout(r, 10));
        if (!posts().length) { hold.release(); throw new Error('Bot never asked Design for the picture'); }
    };

    const t = await boot({ appOpts: { stageGallery: design } });
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const tokens = new Map();
    const tokenOf = (user) => { if (!tokens.has(user)) tokens.set(user, t.network.signUser(user)); return tokens.get(user); };
    const send = (robotId, user, body, headers = {}) => fetch(`${t.base}/panel/${robotId}/stage/api/art/picture`, {
        method: 'POST', headers: { Cookie: `ov_token=${tokenOf(user)}`, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers }, body: JSON.stringify(body),
    });
    const pictures = async (robotId) => (await (await fetch(`${t.base}/panel/${robotId}/stage/api`, { headers: { Cookie: `ov_token=${tokenOf(alex)}` } })).json()).assets;
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });

        await check('a picture is asked of Design as the owner, then kept in Pictures', async () => {
            asked.length = 0; fetched.length = 0; answer = () => MADE;
            const r = await send(robot.id, alex, { prompt: '  a red crab with a tiny hat  ' });
            const out = await r.json();
            assert.strictEqual(r.status, 201, JSON.stringify(out));
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.strictEqual(posts().length, 1);
            assert.strictEqual(posts()[0].headers.Authorization, `Bearer ${tokenOf(alex)}`, 'the owner\'s own token, nobody else\'s');
            assert.deepStrictEqual(posts()[0].body, { prompt: 'a red crab with a tiny hat' });
            assert.deepStrictEqual(fetched.map((f) => [f.url, f.opts.maxBytes]), [[MEDIA, 1024 * 1024]]);
            assert.strictEqual(out.credit, 'Made with AI');
            assert.strictEqual(out.asset.name, 'a red crab with a tiny hat');
            assert.deepStrictEqual((await pictures(robot.id)).map((a) => a.id), [out.asset.id]);
        });

        await check('Design\'s no is shown in its own words, and nothing is kept', async () => {
            const before = (await pictures(robot.id)).length;
            const cases = [
                [{ status: 409, body: { code: 'stage_art.budget_spent', detail: 'x', reason: 'Today\u2019s Stage art budget is spent.' } }, 409, 'Today\u2019s Stage art budget is spent.'],
                [{ status: 503, body: { code: 'stage_art.off', reason: 'Generated Stage art is off.' } }, 503, 'Generated Stage art is off.'],
                [{ status: 429, body: { code: 'stage_art.daily_cap', reason: 'You have made all the pictures allowed today. Try again tomorrow.' } }, 429, 'You have made all the pictures allowed today. Try again tomorrow.'],
                [{ status: 504, body: { code: 'stage_art.make_unsure', reason: 'The picture did not come back. Its price stays counted in case it was made.' } }, 504, 'The picture did not come back. Its price stays counted in case it was made.'],
                // Design without the route yet, a broken yes, a yes with no picture, Design down: a no, never a picture.
                [{ status: 404, body: '<!doctype html>Cannot POST' }, 502, /could not make the picture just now/],
                [{ status: 201, body: { ok: true, media: [] } }, 502, /could not make the picture just now/],
                [{ status: 200, body: { ok: true, media: [{ url: MEDIA }] } }, 502, /could not make the picture just now/],
                [{ throws: 'The operation was aborted due to timeout' }, 504, /did not answer\. If the picture was made, its price stays counted/],
            ];
            for (const [a, status, reason] of cases) {
                answer = () => a; fetched.length = 0;
                const r = await send(robot.id, alex, { prompt: 'a crab' });
                const out = await r.json();
                assert.strictEqual(r.status, status, JSON.stringify(a));
                assert.strictEqual(out.code, 'bot.stage_art_refused');
                if (typeof reason === 'string') assert.strictEqual(out.detail, reason); else assert.match(out.detail, reason);
                assert.strictEqual(fetched.length, 0, 'nothing fetched on a no');
            }
            assert.strictEqual((await pictures(robot.id)).length, before);
        });

        await check('a picture Bot cannot get or keep says so, with where it is', async () => {
            const before = (await pictures(robot.id)).length;
            answer = () => MADE;
            picture = async () => { throw new Error('the address answered 404'); };
            let r = await send(robot.id, alex, { prompt: 'a crab' });
            let out = await r.json();
            assert.strictEqual(r.status, 502);
            assert.match(out.detail, /^The picture was made, but Bot could not get it \(the address answered 404\)\. It is at https:\/\/openvibe\.media\//);
            picture = async () => ({ bytes: Buffer.from('not a picture') });
            r = await send(robot.id, alex, { prompt: 'a crab' });
            out = await r.json();
            assert.strictEqual(r.status, 415);
            assert.strictEqual(out.code, 'bot.stage_art_not_kept');
            assert.match(out.detail, /^The picture was made, but it could not be kept: /);
            picture = fresh;
            assert.strictEqual((await pictures(robot.id)).length, before);
        });

        await check('no words, another person, another site: refused before Design is asked', async () => {
            asked.length = 0;
            assert.strictEqual((await send(robot.id, alex, { prompt: '   ' })).status, 422);
            assert.strictEqual((await send(robot.id, alex, {})).status, 422);
            assert.strictEqual((await send(robot.id, bob, { prompt: 'a crab' })).status, 403);
            assert.strictEqual((await send(robot.id, alex, { prompt: 'a crab' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
            assert.ok([401, 403].includes((await fetch(`${t.base}/api/v1/robots/${robot.id}/stage/art/picture`, { method: 'POST' })).status));
            assert.strictEqual(asked.length, 0);
        });

        await check('a second press while one is out is not a second picture, on either mount', async () => {
            asked.length = 0; answer = () => MADE;
            const before = (await pictures(robot.id)).length;
            holdNext();
            const first = send(robot.id, alex, { prompt: 'a crab' });
            await asking();
            const again = await send(robot.id, alex, { prompt: 'a crab' });
            assert.strictEqual(again.status, 409);
            assert.match((await again.json()).detail, /A picture is being made for this stage/);
            const api = await t.call('POST', `/api/v1/robots/${robot.id}/stage/art/picture`, { user: alex, body: { prompt: 'a crab' } });
            assert.strictEqual(api.status, 409, api.text);
            hold.release();
            assert.strictEqual((await first).status, 201);
            assert.strictEqual(posts().length, 1, 'Design was asked once');
            assert.strictEqual((await pictures(robot.id)).length, before + 1);
            // Done, it may be asked again.
            assert.strictEqual((await send(robot.id, alex, { prompt: 'a crab' })).status, 201);
            // Two presses at the same moment, one on each mount: one picture.
            // The stage's own reads are slowed, so both are past their first look before either is asked of Design.
            asked.length = 0;
            const stage = t.domain.stage;
            const reads = { assets: stage.assets };
            stage.assets = async (...a) => { await new Promise((r) => setTimeout(r, 300)); return reads.assets(...a); };
            holdNext();
            const pair = [send(robot.id, alex, { prompt: 'a crab' }), t.call('POST', `/api/v1/robots/${robot.id}/stage/art/picture`, { user: alex, body: { prompt: 'a crab' } })];
            try {
                await asking();
                const turnedAway = await Promise.race([...pair, new Promise((r) => setTimeout(() => r({ status: 'no answer in 3 s' }), 3000))]);
                assert.strictEqual(turnedAway.status, 409);
                assert.strictEqual(posts().length, 1, 'Design was asked once');
            } finally {
                stage.assets = reads.assets;
                if (hold) hold.release();
            }
            assert.deepStrictEqual((await Promise.all(pair)).map((r) => r.status).sort(), [201, 409]);
        });

        await check('a full stage is told so before Design is asked', async () => {
            const { robot: full } = await t.robot(alex, { name: 'Full', profile_id: 'stream.stage' });
            for (let i = 0; i < 60; i += 1) await t.domain.stage.putAsset(full.id, alex.subject, { name: `p${i}`, mime: 'image/png', bytes: png(1000 + i), width: 1000 + i, height: 1 });
            asked.length = 0;
            const r = await send(full.id, alex, { prompt: 'a crab' });
            assert.strictEqual(r.status, 409);
            assert.match((await r.json()).detail, /at most 60 pictures and sounds: remove one first/);
            assert.strictEqual(asked.length, 0, 'nothing made that could not be kept');
        });

        await check('a robot that is gone by the time the picture comes back gets nothing', async () => {
            const { robot: other } = await t.robot(alex, { name: 'Spare', profile_id: 'stream.stage' });
            asked.length = 0; answer = () => MADE;
            holdNext();
            const pending = send(other.id, alex, { prompt: 'a crab' });
            await asking();
            assert.strictEqual((await t.call('DELETE', `/api/v1/robots/${other.id}`, { user: alex })).status, 204);
            hold.release();
            const r = await pending;
            assert.strictEqual(r.status, 404, await r.clone().text());
            assert.strictEqual(await t.domain.stage.assets(other.id).then((a) => a.length), 0);
        });

        await check('the editor: Make art opens Make a picture, one at a time, with Design\'s reason on a no', async () => {
            assert.match(js, /b\.addEventListener\('click', \(\) => \{ const f = pictureForm\(\); b\.replaceWith\(f\);/);
            assert.match(js, /text: 'Make a picture', 'data-se-make-picture'/);
            assert.match(js, /if \(go\.disabled\) return;\s*const prompt = words\.value\.trim\(\);/);
            assert.match(js, /await call\('POST', '\/art\/picture', \{ prompt \}\)/);
            assert.match(js, /else said\.textContent = err\.message;/);
        });
    } finally {
        await t.close();
    }
    done();
})();
