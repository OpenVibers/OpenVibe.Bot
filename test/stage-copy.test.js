'use strict';
// Copy a stage from another of the owner's robots (12-03, "way more over-engineered … super customizable"): a setup made
// once, used on each. Its elements (a game's code with it), its pictures and sounds; every reference between elements
// (a rule's targets, a poll's bindings, show-when) moved to the new ids; worlds and players' progress stay behind.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const tpl = require('fs').readFileSync(require('path').join(__dirname, '../server/stage/templates/shrimp-quest.js'), 'utf8');

const png = () => {
    // A 1x1 PNG.
    return Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a0f8c97b0000000049454e44ae426082', 'hex');
};

(async () => {
    const t = await boot();
    const alex = t.network.newUser('alex');
    const bob = t.network.newUser('bob');
    try {
        const a = (await t.robot(alex, { name: 'Tank A', profile_id: 'stream.stage' })).robot;
        const b = (await t.robot(alex, { name: 'Tank B', profile_id: 'stream.stage' })).robot;
        const theirs = (await t.robot(bob, { name: 'Bob tank', profile_id: 'stream.stage' })).robot;
        const base = (r) => `/api/v1/robots/${r.id}/stage`;
        const add = async (r, body) => { const x = await t.call('POST', `${base(r)}/elements`, { user: alex, body }); assert.strictEqual(x.status, 201, x.text); return x.json.element; };
        await add(a, { kind: 'game', props: { template: 'shrimp-quest' }, code: tpl.replace("name: 'Shrimp Quest'", "name: 'My Quest'") });
        const poll = await add(a, { kind: 'poll', name: 'Food poll', props: { question: 'Next?', choices: ['Pellets', 'Algae'] } });
        const banner = await add(a, { kind: 'text', name: 'Banner', props: { text: '{poll.' + poll.id + '.total} votes' }, place: { overlay: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 }, when: { value: `poll.${poll.id}.total`, op: '>', than: 0 } } });
        await add(a, { kind: 'rule', name: 'Close it', props: { trigger: { type: 'every', minutes: 30 }, actions: [{ do: 'poll', element: poll.id, op: 'close' }, { do: 'show', element: banner.id }] } });
        const up = await fetch(`${t.base}${base(a)}/assets?name=dot.png`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.signUser(alex)}`, 'Content-Type': 'image/png' }, body: png() });
        assert.strictEqual(up.status, 201);

        await check('the owner\'s other robots with a stage are offered', async () => {
            const r = await t.call('GET', `${base(b)}/copy-sources`, { user: alex });
            assert.deepStrictEqual(r.json.sources.map((s) => [s.name, s.elements, s.kinds.includes('game')]), [['Tank A', 4, true]]);
        });

        await check('a copy brings every element, a game\'s code and the files; references move to the new ids', async () => {
            const r = await t.call('POST', `${base(b)}/copy`, { user: alex, body: { from: a.id } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.copied, { elements: 4, assets: 1 });
            const els = r.json.elements;
            const byName = (n) => els.find((e) => e.name === n);
            const [p2, b2, rule2, game2] = [byName('Food poll'), byName('Banner'), byName('Close it'), els.find((e) => e.kind === 'game')];
            assert.ok(p2.id !== poll.id && b2.id !== banner.id);
            assert.deepStrictEqual(rule2.props.actions.map((x) => x.element), [p2.id, b2.id], 'the rule acts on this stage\'s poll and banner');
            assert.strictEqual(b2.props.text, `{poll.${p2.id}.total} votes`);
            assert.strictEqual(b2.place.when.value, `poll.${p2.id}.total`);
            assert.match(game2.code, /My Quest/);
            const st = await t.call('GET', base(b), { user: alex });
            assert.strictEqual(st.json.assets.length, 1);
        });

        await check('a stage with a game copies only by replacing; replacing leaves just the copy', async () => {
            const again = await t.call('POST', `${base(b)}/copy`, { user: alex, body: { from: a.id } });
            assert.strictEqual(again.status, 409);
            assert.match(again.json.detail || again.text, /replace/);
            const rep = await t.call('POST', `${base(b)}/copy`, { user: alex, body: { from: a.id, replace: true } });
            assert.strictEqual(rep.status, 200, rep.text);
            assert.strictEqual(rep.json.elements.length, 4);
            assert.strictEqual(rep.json.copied.assets, 0, 'the files were here already');
        });

        await check('only from your own robots, to your own', async () => {
            const r = await t.call('POST', `${base(theirs)}/copy`, { user: bob, body: { from: a.id } });
            assert.strictEqual(r.status, 403);
            assert.strictEqual((await t.call('POST', `${base(b)}/copy`, { user: alex, body: { from: b.id } })).status, 422);
            assert.deepStrictEqual((await t.call('GET', `${base(theirs)}/copy-sources`, { user: bob })).json.sources, []);
        });
    } finally {
        await t.close();
    }
    done();
})();
