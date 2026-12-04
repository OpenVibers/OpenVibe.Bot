'use strict';
// Stage packs and files from a link (the owner, 12-03, with Maticus's Shrimp Quest art: "make sure that the system is
// modular … he can just upload his own assets … his AI or other agents are able to put this shit themselves"). One .zip
// with a pack.json sets a game's characters (sheets, rows, which way they face), its sounds and pictures; any stage
// answers as a pack; the agents' tools take a file or a pack from a link or inline.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { writeZip, readZip, FORMAT } = require('../server/stage/pack');
const { fetchPublic } = require('../server/net/fetch-public');

const png = (w = 1) => {
    // A 1x1 PNG; another width changes its bytes (a different asset).
    const b = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a0f8c97b0000000049454e44ae426082', 'hex');
    b.writeUInt32BE(w, 16);
    return b;
};
const wav = () => {
    const b = Buffer.alloc(48);
    b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(40, 4); b.write('WAVE', 8, 'ascii'); b.write('fmt ', 12, 'ascii');
    return b;
};
const pack = (meta, files) => writeZip([{ name: 'pack.json', data: Buffer.from(JSON.stringify({ format: FORMAT, ...meta })) }, ...files]);
const maticus = () => pack({
    name: 'Shrimp Quest by Maticus', by: 'Maticus', template: 'shrimp-quest',
    characters: [
        { key: 'mecha', label: 'Micro Mecha Lobster', color: '#c8102e', sheet: 'sheets/mecha.png', frame_w: 204, frame_h: 112, faces: 'left', anims: { idle: { row: 0, frames: 12, fps: 6 }, swim: { row: 1, frames: 12, fps: 10 }, settle: { row: 2, frames: 10, fps: 6 } } },
        { key: 'Glass', label: 'Glass Opae Ula', sheet: 'sheets/glass.png', frame_w: 194, frame_h: 112, faces: 'left', anims: { idle: { row: 0, frames: 12, fps: 6 } } },
    ],
    sounds: { eat: { file: 'sounds/plop.wav', volume: 0.5 } },
    pictures: [{ file: 'art/sign.png', name: 'Sign' }],
}, [{ name: 'sheets/mecha.png', data: png(2) }, { name: 'sheets/glass.png', data: png(3) }, { name: 'sounds/plop.wav', data: wav() }, { name: 'art/sign.png', data: png(4) }]);

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    const base = (r) => `/api/v1/robots/${r.id}/stage`;
    const send = (user, path, body, type = 'application/zip') => fetch(`${t.base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.signUser(user)}`, 'Content-Type': type }, body })
        .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
    let n = 0;
    const callTool = async (name, args, token) => {
        const res = await fetch(`${t.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
        const j = await res.json().catch(() => null);
        const r = j && j.result;
        return { status: res.status, error: r && r.isError ? r.content[0].text : null, value: r && r.structuredContent };
    };
    try {
        const a = (await t.robot(alex, { name: 'Tank A', profile_id: 'stream.stage' })).robot;
        const b = (await t.robot(alex, { name: 'Tank B', profile_id: 'stream.stage' })).robot;
        const c = (await t.robot(alex, { name: 'Tank C', profile_id: 'stream.stage' })).robot;
        const theirs = (await t.robot(bob, { name: 'Bob tank', profile_id: 'stream.stage' })).robot;

        await check('a pack on an empty stage makes its game, with its characters to pick, their sheets, its sounds and pictures', async () => {
            const r = await send(alex, `${base(a)}/pack`, maticus());
            assert.strictEqual(r.status, 201, JSON.stringify(r.json));
            assert.deepStrictEqual(r.json.imported, { name: 'Shrimp Quest by Maticus', game: false, characters: 2, sounds: 1, pictures: 1, assets: 4, element: r.json.imported.element });
            const game = r.json.elements.find((e) => e.kind === 'game');
            assert.strictEqual(game.props.template, 'shrimp-quest');
            assert.deepStrictEqual(game.props.options.characters.map((x) => [x.key, x.label]), [['mecha', 'Micro Mecha Lobster'], ['glass', 'Glass Opae Ula']], 'keys as the game keeps them: lowercase');
            const st = game.props.styles.mecha;
            assert.deepStrictEqual([st.frame_w, st.frame_h, st.faces, st.anims.settle], [204, 112, 'left', { row: 2, frames: 10, fps: 6 }]);
            assert.ok(r.json.assets.some((x) => x.id === st.asset && x.mime === 'image/png'));
            assert.strictEqual(game.props.sounds.eat.ext, 'wav');
            assert.strictEqual(game.props.sounds.eat.volume, 0.5);
            assert.ok(r.json.assets.some((x) => x.name === 'Sign'), 'its pictures, by their names');
            const stage = (await t.call('GET', base(a), { user: alex })).json;
            assert.ok(stage.game_meta.options.some((o) => o.key === 'characters' && o.styles), 'the game\'s character list is the one set');
        });

        await check('merge adds a pack\'s characters to the game\'s; replace makes them the game\'s', async () => {
            const one = pack({ characters: [{ key: 'paper', label: 'Paper Cutout', sheet: 'p.png', frame_w: 10, frame_h: 10 }] }, [{ name: 'p.png', data: png(5) }]);
            let r = await send(alex, `${base(a)}/pack?mode=merge`, one);
            assert.strictEqual(r.status, 201, JSON.stringify(r.json));
            assert.deepStrictEqual(r.json.elements.find((e) => e.kind === 'game').props.options.characters.map((x) => x.key), ['mecha', 'glass', 'paper']);
            r = await send(alex, `${base(a)}/pack`, one);
            assert.deepStrictEqual(r.json.elements.find((e) => e.kind === 'game').props.options.characters.map((x) => x.key), ['paper']);
            r = await send(alex, `${base(a)}/pack`, maticus());
            assert.strictEqual(r.status, 201);
        });

        await check('any stage answers as a pack, and that pack loads on another robot as the same game', async () => {
            const res = await fetch(`${t.base}${base(a)}/pack`, { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('content-type'), 'application/zip');
            assert.match(res.headers.get('content-disposition'), /attachment; filename="Tank-A-stage-pack\.zip"/);
            const zip = Buffer.from(await res.arrayBuffer());
            const files = readZip(zip);
            const meta = JSON.parse(files.find((f) => f.name === 'pack.json').data);
            assert.strictEqual(meta.format, FORMAT);
            assert.deepStrictEqual(meta.characters.map((x) => x.key), ['mecha', 'glass']);
            assert.ok(files.some((f) => f.name === meta.characters[0].sheet), 'with its sheets');
            assert.ok(meta.sounds.eat && files.some((f) => f.name === meta.sounds.eat.file), 'and its sounds');
            const r = await send(alex, `${base(b)}/pack`, zip);
            assert.strictEqual(r.status, 201, JSON.stringify(r.json));
            const game = r.json.elements.find((e) => e.kind === 'game');
            assert.deepStrictEqual(game.props.options.characters.map((x) => x.label), ['Micro Mecha Lobster', 'Glass Opae Ula']);
            assert.strictEqual(game.props.styles.mecha.anims.swim.fps, 10);
        });

        await check('a pack is refused in words: not a zip, no pack.json, a file it names missing, a path that climbs out, not a picture', async () => {
            const words = async (body) => { const r = await send(alex, `${base(c)}/pack`, body); assert.strictEqual(r.status, 422, JSON.stringify(r.json)); return r.json.detail || r.json.error || JSON.stringify(r.json); };
            assert.match(await words(Buffer.from('not a zip at all, just words in a file')), /not a zip/);
            assert.match(await words(writeZip([{ name: 'a.png', data: png() }])), /pack\.json/);
            assert.match(await words(pack({ characters: [{ key: 'x', sheet: 'gone.png' }] }, [])), /gone\.png is not in the pack/);
            assert.match(await words(writeZip([{ name: '../pack.json', data: Buffer.from('{}') }])), /not allowed/);
            assert.match(await words(pack({ characters: [{ key: 'x', sheet: 'x.png' }] }, [{ name: 'x.png', data: Buffer.from('<svg></svg> pretending to be a png file') }])), /x\.png: that is not a PNG/);
            assert.match(await words(pack({ format: 'other' }, [])), /format/);
            assert.strictEqual((await t.call('GET', base(c), { user: alex })).json.elements.length, 0, 'a refused pack changes nothing');
        });

        await check('only the robot\'s owner loads or reads its pack', async () => {
            assert.ok([403, 404].includes((await send(bob, `${base(a)}/pack`, maticus())).status));
            const res = await fetch(`${t.base}${base(theirs)}/pack`, { headers: { Authorization: `Bearer ${t.network.signUser(alex)}` } });
            assert.ok([403, 404].includes(res.status), String(res.status));
        });

        await check('a file or pack from a link: HTTPS to a public address only', async () => {
            const r1 = await t.call('POST', `${base(c)}/assets/from-url`, { user: alex, body: { url: 'https://127.0.0.1/sheet.png' } });
            assert.strictEqual(r1.status, 422);
            assert.match(JSON.stringify(r1.json), /not allowed|public/);
            const r2 = await t.call('POST', `${base(c)}/pack/from-url`, { user: alex, body: { url: 'http://example.com/pack.zip' } });
            assert.strictEqual(r2.status, 422);
            assert.match(JSON.stringify(r2.json), /https/i);
            await assert.rejects(fetchPublic('https://169.254.169.254/latest/meta-data'), /not allowed|public/);
            await assert.rejects(fetchPublic('https://localhost/x.png'), /not allowed|public|internal/);
            await assert.rejects(fetchPublic('https://user:pw@example.com/x.png'), /credentials/);
        });

        const agent = t.network.signDelegated(alex, { scope: 'write' });
        const reader = t.network.signDelegated(alex, { scope: 'read' });
        await check('an agent adds a picture inline and loads a pack inline; a read grant does neither', async () => {
            const pic = await callTool('stage_asset_add', { robot: c.id, data: png(9).toString('base64'), name: 'Logo' }, agent);
            assert.strictEqual(pic.error, null, pic.error);
            assert.match(pic.value.asset.id, /^[0-9a-f]{64}$/);
            assert.strictEqual(pic.value.asset.name, 'Logo');
            const dataUrl = await callTool('stage_asset_add', { robot: c.id, data: `data:image/png;base64,${png(10).toString('base64')}` }, agent);
            assert.strictEqual(dataUrl.error, null, dataUrl.error);
            const p = await callTool('stage_pack_import', { robot: c.id, data: maticus().toString('base64') }, agent);
            assert.strictEqual(p.error, null, p.error);
            assert.strictEqual(p.value.imported.characters, 2);
            assert.strictEqual(p.value.game.props.template, 'shrimp-quest');
            assert.match((await callTool('stage_asset_add', { robot: c.id, data: '!!!' }, agent)).error, /base64/);
            assert.match((await callTool('stage_asset_add', { robot: c.id }, agent)).error, /url|data/);
            assert.match((await callTool('stage_asset_add', { robot: c.id, url: 'https://10.0.0.1/a.png' }, agent)).error, /Could not get that file/);
            const ro = await callTool('stage_pack_import', { robot: c.id, data: maticus().toString('base64') }, reader);
            assert.ok(ro.error || ro.status >= 400, 'a read grant cannot write');
            assert.match((await callTool('stage_asset_add', { robot: theirs.id, data: png().toString('base64') }, agent)).error, /no robot with that id/);
        });
    } finally { await t.close(); }
    done();
})();
