'use strict';
// The Stage page (/panel/:id/stage; the owner, 12-03: "you should customize that through openvibe.bot"): the owner's
// alone; its calls carry the owner's session from openvibe.bot itself and nowhere else; the panel links to it; the
// stage's docs page is in Build.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const cookie = (user) => ({ Cookie: `ov_token=${t.network.signUser(user)}` });
    const get = (p, user, headers = {}) => fetch(`${t.base}${p}`, { redirect: 'manual', headers: { ...(user ? cookie(user) : {}), ...headers } });
    const send = (method, p, user, body, headers = {}) => fetch(`${t.base}${p}`, { method, redirect: 'manual', headers: { ...cookie(user), 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    try {
        const { robot } = await t.robot(alex, { name: 'Shrimp tank' });
        const api = `/panel/${robot.id}/stage/api`;

        await check('the page is the owner\'s: it shows the live preview and says who sees the stage', async () => {
            const r = await get(`/panel/${robot.id}/stage`, alex);
            assert.strictEqual(r.status, 200);
            const html = await r.text();
            assert.ok(html.includes('data-stage-editor') && html.includes(`/panel/${robot.id}/embed?mode=overlay&amp;video=0`));
            assert.ok(html.includes('/panel/stage-editor.js'));
            assert.match(html, /Only its members see the stage until you show it on your stream/);
            assert.ok(html.includes(`action="/robots/${robot.id}/on-stream"`), 'and the button that shows it');
            assert.strictEqual((await get(`/panel/${robot.id}/stage`, bob)).status, 403);
            assert.strictEqual((await get(`/panel/${robot.id}/stage`, null, { Accept: 'text/html' })).status, 401, 'signed out: sign in first');
            assert.strictEqual((await get('/panel/stage-editor.js')).status, 200);
        });

        await check('a sprite sheet from a video or GIF: the maker is served, and the page may play the owner\'s clip from memory', async () => {
            const r = await get(`/panel/${robot.id}/stage`, alex);
            const html = await r.text();
            assert.ok(html.indexOf('/panel/stage-sprites.js') > -1 && html.indexOf('/panel/stage-sprites.js') < html.indexOf('/panel/stage-editor.js'), 'before the editor');
            const csp = r.headers.get('content-security-policy');
            assert.match(csp, /media-src 'self' blob:/);
            assert.match(csp, /default-src 'self'/);
            assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
            assert.strictEqual((await get('/panel/stage-sprites.js')).status, 200);
        });

        await check('the owner\'s panel links to it', async () => {
            const html = await (await get(`/panel/${robot.id}`, alex)).text();
            assert.ok(html.includes(`href="/panel/${robot.id}/stage"`));
            const bobs = await get(`/panel/${robot.id}`, bob);
            assert.ok(bobs.status === 403 || !(await bobs.text()).includes('/stage"'), 'nobody else gets the link');
        });

        await check('its calls carry the owner\'s session, from this site only', async () => {
            const read = await get(api, alex);
            assert.strictEqual(read.status, 200);
            assert.deepStrictEqual((await read.json()).elements, []);
            const made = await send('POST', `${api}/elements`, alex, { kind: 'game', props: { template: 'shrimp-quest' } });
            assert.strictEqual(made.status, 201, await made.clone().text());
            const cross = await send('POST', `${api}/elements`, alex, { kind: 'text', props: { text: 'hi' } }, { Origin: 'https://evil.example' });
            assert.strictEqual(cross.status, 403, 'another site cannot ride the cookie');
            const fetched = await send('POST', `${api}/elements`, alex, { kind: 'text', props: { text: 'hi' } }, { 'Sec-Fetch-Site': 'cross-site' });
            assert.strictEqual(fetched.status, 403);
            const theirs = await send('POST', `${api}/elements`, bob, { kind: 'text', props: { text: 'hi' } });
            assert.strictEqual(theirs.status, 403, 'not their robot');
            const pic = await fetch(`${t.base}${api}/assets?name=dot.png`, { method: 'POST', headers: { ...cookie(alex), 'Content-Type': 'image/png' }, body: PNG });
            assert.strictEqual(pic.status, 201);
            const all = await (await get(api, alex)).json();
            assert.deepStrictEqual([all.elements.length, all.assets.length, all.elements[0].props.template], [1, 1, 'shrimp-quest']);
        });

        await check('a stream with no robot: made straight into its Stage page, drawn on a tank, no robot pill; shown on stream from there', async () => {
            const form = (p, body) => fetch(`${t.base}${p}`, { method: 'POST', redirect: 'manual', headers: { ...cookie(alex), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
            const made = await form('/robots', { name: 'Opae ula tank', profile_id: 'stream.stage', access_policy: 'private' });
            assert.strictEqual(made.status, 303, await made.text());
            const to = made.headers.get('location');
            assert.match(to, /^\/panel\/rob_[0-9A-Za-z_-]+\/stage$/, 'no pairing: its Stage page');
            const id = to.split('/')[2];
            const stagePage = await (await get(to, alex)).text();
            assert.ok(stagePage.includes(`action="/robots/${id}/on-stream"`) && stagePage.includes('Show on your stream'));
            const panel = await (await get(`/panel/${id}`, alex)).text();
            assert.ok(panel.includes('data-stage-box'), 'its panel draws the stage on a tank');
            const overlay = await (await get(`/panel/${id}/embed?mode=overlay&video=0`, alex)).text();
            assert.ok(!overlay.includes('data-bot-pill'), 'no robot to be online or offline');
            const shown = await form(`/robots/${id}/on-stream`, {});
            assert.strictEqual(shown.status, 303);
            const row = await t.db.maybe('SELECT embed_public FROM robots WHERE id = $1', [id]);
            assert.strictEqual(row.embed_public, true);
        });

        await check('the stage\'s docs page is in Build: the game API, sprite sheets, the agent\'s tools', async () => {
            const r = await get('/docs/stage');
            assert.strictEqual(r.status, 200);
            const html = await r.text();
            assert.ok(html.includes('Write a game') && html.includes('stage_element_save') && html.includes('sprite sheets'));
            assert.ok(html.includes('href="/docs/stage" aria-current="page"'));
            assert.ok((await (await get('/docs')).text()).includes('href="/docs/stage"'));
        });
    } finally { await t.close(); }
    done();
})();
