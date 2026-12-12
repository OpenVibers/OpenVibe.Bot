'use strict';
// Live's Viewer Deck on the stage (the stage plan's "Deck elements"): a `deck` element marks where the robot's stream shows
// its OpenVibe.Live channel's elements. Live owns them: the overlay asks the page around it (ov-bot-deck-want, to its
// allowed parent origins only), draws the buttons Live hands over (ov-bot-deck, words only, each a tap area), and sends
// a press back (ov-bot-deck-press) for Live to do as the viewer. Off Live nothing answers and it stays hidden.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const catalog = require('../server/stage/catalog');

(async () => {
    await check('a deck element is checked: a short title, a row or a column, at most 24 element ids, notes on or off', () => {
        const d = catalog.cleanElement({ kind: 'deck', props: { title: 'Press me', layout: 'sideways', only: ['el_1', 'el 2', '<b>', ...Array.from({ length: 30 }, (_, i) => `e${i}`)], notes: 'yes' } });
        assert.deepStrictEqual([d.kind, d.props.title, d.props.layout, d.props.only.length, d.props.only[0], d.props.notes], ['deck', 'Press me', 'row', 24, 'el_1', false]);
        assert.ok(catalog.KINDS.deck && /Live/.test(catalog.KINDS.deck.words));
    });

    await check('the overlay asks only the page it may be framed by, draws words only, and each button is a tap area', () => {
        const view = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
        assert.match(view, /toParent\(\{ type: 'ov-bot-deck-want' \}\)/);
        assert.match(view, /for \(const origin of origins\) \{\s*try \{ win\.parent\.postMessage\(\{ \.\.\.msg, robot_id: robot \}, origin\);/, 'to the allowed parent origins, never *');
        assert.match(view, /if \(d\.type === 'ov-bot-deck'\) \{\s*if \(d\.robot_id != null && d\.robot_id !== main\.dataset\.robotId\) return;/);
        assert.match(view, /el\('button', 'stage-chip is-primary stage-deck-btn', \{ type: 'button', 'data-bot-hit': '' \}\)/);
        assert.match(view, /toParent\(\{ type: 'ov-bot-deck-press', id: String\(it\.id\) \}\)/);
        // 12-12 (Maticus's cockpit on a phone): the page hears of a game in overlay mode too, so Live lays the layer to the
        // picture's bottom edge; only the panel told it, and a phone's frame is the overlay from the start.
        assert.match(view, /if \(m\.game && win\.parent !== win\) tellParent\(\);/, 'a game is announced in either mode');
        assert.ok(!/innerHTML/.test(view.slice(view.indexOf('function paintDeck'), view.indexOf('function paintDeck') + 2000)), 'no markup from the page');
    });

    const t = await boot();
    const alex = t.network.newUser('alex');
    try {
        await check('a deck goes on a stage like any element and reaches every viewer\'s frame', async () => {
            const { robot } = await t.robot(alex, { name: 'Sky', profile_id: 'stream.stage' });
            const made = await t.call('POST', `/api/v1/robots/${robot.id}/stage/elements`, { user: alex, body: { kind: 'deck', props: { title: 'Help the tank', layout: 'column' } } });
            assert.strictEqual(made.status, 201, made.text);
            const st = await t.call('GET', `/api/v1/robots/${robot.id}/stage`, { user: alex });
            const deck = st.json.elements.find((e) => e.kind === 'deck');
            assert.deepStrictEqual([deck.props.title, deck.props.layout, deck.visible], ['Help the tank', 'column', 'everyone']);
            assert.ok(st.json.catalog.some((c) => c.kind === 'deck'), 'the Stage page offers it');
        });
    } finally { await t.close(); }
    done();
})();
