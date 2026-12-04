'use strict';
// The stage's sounds (12-03, the owner: "way more over-engineered"): short MP3, OGG or WAV sounds uploaded like pictures
// (known by their bytes, never their name), a game's events (meta.events) each given a sound and how loud, sent to
// viewers with the game so their browser plays them.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { sniffAudio } = require('../server/stage/store');

/** A WAV file: a 44-byte header and `samples` 16-bit mono samples of a quiet tone. */
function wav(samples) {
    const data = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin(i / 8) * 3000), i * 2);
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(22050, 24); h.writeUInt32LE(44100, 28);
    h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}

(async () => {
    await check('a sound is known by its bytes: OGG, WAV, MP3 (ID3 or a frame); anything else is not a sound', () => {
        const pad = Buffer.alloc(32);
        assert.deepStrictEqual(sniffAudio(Buffer.concat([Buffer.from('OggS'), pad])), { mime: 'audio/ogg' });
        assert.deepStrictEqual(sniffAudio(wav(10)), { mime: 'audio/wav' });
        assert.deepStrictEqual(sniffAudio(Buffer.concat([Buffer.from('ID3'), pad])), { mime: 'audio/mpeg' });
        assert.deepStrictEqual(sniffAudio(Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), pad])), { mime: 'audio/mpeg' });
        assert.strictEqual(sniffAudio(Buffer.concat([Buffer.from('<html><script>'), pad])), null);
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    try {
        const { robot } = await t.robot(alex, { name: 'Tank', profile_id: 'stream.stage' });
        await t.db.query('UPDATE robots SET embed_public = true WHERE id = $1', [robot.id]);
        const base = `/api/v1/robots/${robot.id}/stage`;
        const upload = (bytes, type = 'audio/wav', name = 'plop.wav') => fetch(`${t.base}${base}/assets?name=${encodeURIComponent(name)}`, {
            method: 'POST', headers: { Authorization: `Bearer ${t.network.signUser(alex)}`, 'Content-Type': type }, body: bytes,
        });
        let plop;

        await check('a sound uploads like a picture and is served as what its bytes said, cached for good', async () => {
            const r = await upload(wav(4000));
            assert.strictEqual(r.status, 201, await r.clone().text());
            plop = (await r.json()).asset;
            assert.deepStrictEqual([plop.mime, /\.wav$/.test(plop.url), plop.name], ['audio/wav', true, 'plop.wav']);
            const got = await fetch(`${t.base}${plop.url}`);
            assert.deepStrictEqual([got.status, got.headers.get('content-type'), /immutable/.test(got.headers.get('cache-control'))], [200, 'audio/wav', true]);
            assert.strictEqual((await upload(Buffer.from('not a sound at all, nor a picture'), 'audio/mpeg', 'x.mp3')).status, 415);
            assert.strictEqual((await upload(wav(300000))).status, 413, 'a sound is short');
        });

        await check('a game\'s events get a sound and how loud; what is not one is dropped', async () => {
            const made = await t.call('POST', `${base}/elements`, { user: alex, body: { kind: 'game', props: { template: 'shrimp-quest',
                sounds: { eat: { asset: plop.id, ext: 'wav', volume: 3 }, food: { asset: 'not-an-asset' }, 'bad key!': { asset: plop.id } } } } });
            assert.strictEqual(made.status, 201, made.text);
            assert.deepStrictEqual(made.json.element.props.sounds, { eat: { asset: plop.id, ext: 'wav', volume: 1 } });
            const st = await t.call('GET', base, { user: alex });
            assert.deepStrictEqual(Object.keys(st.json.game_meta.events), ['eat', 'food', 'upgrade'], 'Shrimp Quest says its events');
            assert.ok(st.json.assets.some((a) => a.id === plop.id && a.mime === 'audio/wav'));
        });

        await check('viewers get the sounds with the game (their browser plays them)', async () => {
            const w = await t.ws('/watch');
            w.send({ type: 'join', robot_id: robot.id });
            const f = await w.waitFor((m) => m.type === 'stage' && m.game);
            const g = f.elements.find((e) => e.kind === 'game');
            assert.deepStrictEqual(g.props.sounds.eat, { asset: plop.id, ext: 'wav', volume: 1 });
            w.close();
        });
    } finally {
        await t.close();
    }
    done();
})();
