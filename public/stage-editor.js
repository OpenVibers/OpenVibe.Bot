'use strict';
/**
 * The Stage page (/panel/:id/stage; server/stage/page.js): the owner makes what their stream shows. It reads and changes
 * the stage through its own calls (server/stage/api.js at /panel/:id/stage/api, the owner's session, this site only),
 * and the preview above is the robot's own overlay, live. Plain ES, DOM nodes only (every word is textContent).
 *
 *   the list     every element: on or off, Edit, Remove (asks twice)
 *   Add          Shrimp Quest, your own game (from Shrimp Quest's code), text, a stat, a meter, an image, a button
 *   the sheet    an element's fields; Place (drag it on a 16:9 box, resize from the corner); a game's Rules, Look (a
 *                sprite sheet for each style, its frames and animations, previewed) and Code (Try it, Save)
 *   Pictures     upload (PNG, WebP, GIF), remove
 *   Make art     shown only when OpenVibe.Design's Stage art gate says yes (GET /art); otherwise its plain reason.
 *                Make a picture (POST /art/picture) puts one in Pictures, or says Design's reason why not
 */
(function () {
    const root = document.querySelector('[data-stage-editor]');
    if (!root) return;
    const ID = root.dataset.robot;
    const YOU = (root.dataset.user || '').toLowerCase();
    const API = `/panel/${encodeURIComponent(ID)}/stage/api`;
    const $ = (s, el = root) => el.querySelector(s);
    const el = (tag, cls, attrs = {}) => { const e = document.createElement(tag); if (cls) e.className = cls; for (const [k, v] of Object.entries(attrs)) { if (k === 'text') e.textContent = v; else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v); } return e; };
    let state = null;
    let modulesQuery = '';
    let modulesMounted = false;
    let refreshModules = null;

    async function call(method, path = '', body, raw) {
        const opts = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
        if (raw) { opts.body = raw; opts.headers['Content-Type'] = raw.type || 'application/octet-stream'; } else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
        const r = await fetch(API + path, opts);
        if (r.status === 204) return {};
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { const e = new Error(j.detail || j.code || `It did not work (${r.status}).`); e.status = r.status; e.code = j.code || null; throw e; }
        return j;
    }
    /**
     * Make art (plan 368): Design's owner gate (a switch, an approved model, a daily budget) answers through GET /art.
     * The button is there only on a plain yes; any other answer, or none, shows the reason in words and no button.
     */
    async function showArt() {
        const box = $('[data-se-art]');
        if (!box) return;
        let a;
        try { a = await call('GET', '/art'); } catch { a = null; }
        box.textContent = '';
        if (a && a.available === true) {
            const b = el('button', 'se-btn is-primary', { type: 'button', text: 'Make art', 'data-se-make-art': '' });
            b.addEventListener('click', () => { const f = pictureForm(); b.replaceWith(f); f.querySelector('input').focus(); });
            box.append(b);
            return;
        }
        const why = a && typeof a.reason === 'string' && a.reason ? a.reason : 'Make art could not be checked. Try again in a minute.';
        box.append(el('p', 'se-hint', { text: `Make art: ${why}`, 'data-se-art-why': '' }));
    }
    /**
     * Make a picture: the words go to POST /art/picture, which asks OpenVibe.Design as the owner (Design prices it and
     * keeps it within its owner's budget). The button is off while one is out, so a double tap is one picture. Design's
     * reason is shown when it says no. A page that gave up waiting looks again in a minute, as the picture may still come.
     */
    function pictureForm() {
        const form = el('form', 'se-art-form', { 'data-se-art-form': '' });
        const words = el('input', 'se-input', { type: 'text', maxlength: '1000', required: true, autocomplete: 'off', 'data-se-art-prompt': '' });
        const go = el('button', 'se-btn is-primary', { type: 'submit', text: 'Make a picture', 'data-se-make-picture': '' });
        const said = el('p', 'se-hint', { role: 'status', 'data-se-art-said': '' });
        form.append(field('What should the picture show?', words), go, said);
        form.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (go.disabled) return;
            const prompt = words.value.trim();
            if (!prompt) { said.textContent = 'Say what the picture should show.'; return; }
            go.disabled = true;
            go.textContent = 'Making…';
            said.textContent = 'Making the picture. This can take a minute or two.';
            try {
                const r = await call('POST', '/art/picture', { prompt });
                said.textContent = `Made. It is in Pictures as ${r.asset.name}.${r.credit ? ` ${r.credit}.` : ''}`;
                words.value = '';
                await load();
            } catch (err) {
                // No answer of Bot's own (the page's wait ran out): it may still be made and kept.
                if (!err.code) { said.textContent = 'It is taking longer than usual. It shows in Pictures when it is ready.'; setTimeout(load, 60_000); } else said.textContent = err.message;
            } finally {
                go.disabled = false;
                go.textContent = 'Make a picture';
            }
        });
        return form;
    }
    let artAsked = false;
    async function load() {
        if (!artAsked) { artAsked = true; showArt(); }
        try {
            state = await call('GET'); render();
            if (!modulesMounted) {
                modulesMounted = true;
                const box = $('[data-se-modules]');
                if (box) mountModules(box, true);
            } else if (refreshModules) refreshModules();
        } catch (e) { $('[data-se-list]').textContent = e.message; }
    }
    const reloadPreview = () => { const f = $('.se-screen iframe'); if (f) f.src = f.src; };
    /** What pretend viewers did with a game (games.play's tally), in a sentence or two. */
    function playedText(r) {
        const t = r.tally || {};
        const name = (r.game && r.game.name) || 'The game';
        if (!r.ok) return t.seconds ? `It broke after ${t.seconds} s: ${r.error}. The recording stops there.` : `Not yet: ${r.error}`;
        const ev = Object.entries(t.events || {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`);
        const tools = [...new Set(t.tools || [])];
        const sm = t.step_ms;
        // Dev mode: how long a step took against the time it has (a step every 1/tick_hz s).
        const speed = sm && sm.budget ? ` A step took ${sm.avg} ms on average and ${sm.max} ms at most, of the ${sm.budget} ms it has${sm.max > sm.budget ? ': too slow for this crowd' : ''}.` : '';
        return `${name} played for ${t.seconds} s with ${t.players} pretend viewer${t.players === 1 ? '' : 's'}${t.keys ? ' (some on the arrow keys)' : ''}${t.buttons ? ' pressing its buttons' : ''}: `
            + `${ev.length ? ev.join(', ') : 'no events yet'}${tools.length ? `; your ${tools.join(' and ')} tool${tools.length === 1 ? '' : 's'} used` : ''}. Nothing broke.${speed} Save to put it on your stream.`;
    }
    /** The recording, in the stage's own renderer (/stage/replay), above the code. */
    function showReplay(box, r) {
        box.hidden = false;
        // Bring the recording into view (the result line and Try sit right under it).
        box.scrollIntoView({ block: 'nearest', behavior: document.documentElement.getAttribute('data-ov-motion') === 'off' ? 'auto' : 'smooth' });
        let f = box.querySelector('iframe');
        const send = () => f.contentWindow.postMessage({ type: 'ov-stage-replay', play: r }, location.origin);
        if (f && f.dataset.ready) { send(); return; }
        if (!f) { f = el('iframe', '', { title: 'Your game, played by pretend viewers', src: '/stage/replay' }); box.append(f); }
        f.addEventListener('load', () => { f.dataset.ready = '1'; send(); }, { once: true });
    }

    // ── The list ─────────────────────────────────────────────────────────────────────────────────────────────────
    const KIND_WORDS = { game: 'Game', text: 'Text', stat: 'Stat', meter: 'Meter', image: 'Image', button: 'Button', leaderboard: 'Leaderboard', rule: 'Rule', timer: 'Timer', goal: 'Goal', ticker: 'Ticker', shape: 'Shape', poll: 'Poll', deck: 'Viewer Deck', mod: 'Custom' };
    // A custom element's first code (server/stage/mod.js): a live value drawn with its own look, ready to change.
    const MOD_STARTER = `<style>
  .box { display: flex; align-items: center; justify-content: center; height: 100%; gap: 8px;
         font: 800 28px system-ui, sans-serif; color: #fff; text-shadow: 0 2px 6px rgba(0,0,0,.5); }
  .dot { width: 14px; height: 14px; border-radius: 50%; background: #4ade80; animation: beat 1.2s infinite; }
  @keyframes beat { 50% { transform: scale(1.4); opacity: .6; } }
</style>
<div class="box"><span class="dot"></span><span id="food">…</span></div>
<script>
  // stage.on(fn): fn(values) now and whenever a value you named changes.
  stage.on(function (v) {
    var food = v['game.hud.food'];
    document.getElementById('food').textContent = (food == null ? '–' : food) + ' food';
  });
  // stage.press('feed') presses a game action, when you allow it below.
</script>`;
    const TIMER_WORDS = { countdown: 'Countdown', stopwatch: 'Stopwatch', clock: 'Clock' };
    /** 'Uses @maticus/schools v2' for a game's resolved modules (Task G). */
    const usesText = (modules) => {
        const list = (Array.isArray(modules) ? modules : []).map((r) => {
            const m = /^(@[^@]+)@(\d+)$/.exec(String(r));
            return m ? `${m[1]} v${m[2]}` : String(r);
        }).filter(Boolean);
        return list.length ? `Uses ${list.join(', ')}` : '';
    };
    function summary(e) {
        const p = e.props || {};
        if (e.kind === 'game') {
            const g = state.game;
            const how = e.code ? 'Your own code' : ((state.templates.find((t) => t.id === p.template) || {}).name || 'A template');
            const uses = usesText(e.modules);
            return `${how}${g && g.element === e.id ? ` · ${g.error ? 'stopped' : `${g.players} playing`}` : ''}${uses ? ` · ${uses}` : ''}`;
        }
        if (e.kind === 'text') return p.text;
        if (e.kind === 'stat' || e.kind === 'meter') return `${p.label || ''} ${p.value ? `· ${p.value}` : ''}`.trim();
        if (e.kind === 'image') { const a = state.assets.find((x) => x.id === p.asset); return a ? a.name : 'a picture'; }
        if (e.kind === 'button') return `${p.label} · ${p.action === 'game.owner' ? 'an owner tool' : 'a move for viewers'}`;
        if (e.kind === 'leaderboard') return `${p.title || p.board} · top ${p.rows || 5}`;
        if (e.kind === 'timer') return `${TIMER_WORDS[p.mode] || 'Timer'}${p.mode === 'countdown' && p.to ? ` to ${new Date(p.to).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}${p.label ? ` · ${p.label}` : ''}`;
        if (e.kind === 'goal') return `${p.label || p.value} · to ${p.target}${p.unit ? ` ${p.unit}` : ''}`;
        if (e.kind === 'ticker') return p.text;
        if (e.kind === 'shape') return p.fill_to ? `${p.fill} to ${p.fill_to}` : p.fill;
        if (e.kind === 'mod') return `${p.title || 'Your own code'}${(p.values || []).length ? ` · ${(p.values || []).join(', ')}` : ''}`;
        if (e.kind === 'poll') return `${p.question} · ${(p.choices || []).length} answers`;
        if (e.kind === 'deck') return `${p.title || 'Your Live elements'} · ${p.only && p.only.length ? `${p.only.length} of them` : 'all of them'}`;
        if (e.kind === 'rule') return ruleWords(p);
        return '';
    }
    function render() {
        const list = $('[data-se-list]');
        list.textContent = '';
        if (!state.elements.length) list.append(el('p', 'se-empty', { text: 'Nothing yet. Add a game or a live count below.' }));
        for (const e of state.elements) {
            // The row is the element: tap it to edit (Remove is in its sheet); its switch puts it on or off the stage.
            const row = el('div', 'se-item' + (e.enabled ? '' : ' is-off'));
            const open = el('button', 'se-item-open', { type: 'button', 'aria-label': `Edit ${e.name}` });
            const badge = el('span', `se-kind se-kind-${e.kind}`, { text: KIND_WORDS[e.kind] || e.kind });
            const words = el('span', 'se-item-words');
            words.append(el('strong', '', { text: e.name }), el('span', 'se-item-sub', { text: summary(e) }));
            open.append(badge, words, el('span', 'se-item-go', { 'aria-hidden': 'true', text: '›' }));
            open.addEventListener('click', () => openSheet(e));
            const sw = toggle(e.enabled, `${e.name}: on your stage`, async (on) => { await save(e, { enabled: on }); });
            row.append(open, sw);
            list.append(row);
        }
        renderAdd();
        renderPictures();
        const codes = $('[data-se-codes]');
        if (codes) codes.href = `https://openvibe.codes/?prompt=${encodeURIComponent(codesBrief())}`;
    }
    function toggle(on, label, change) {
        const b = el('button', 'se-switch', { type: 'button', role: 'switch', 'aria-checked': String(!!on), 'aria-label': label });
        b.append(el('span', 'se-knob'));
        b.addEventListener('click', async () => {
            const next = b.getAttribute('aria-checked') !== 'true';
            b.setAttribute('aria-checked', String(next));
            try { await change(next); } catch (err) { b.setAttribute('aria-checked', String(!next)); flash(err.message); }
        });
        return b;
    }
    async function save(e, patch) {
        await call('PATCH', `/elements/${e.id}`, patch);
        await load();
    }

    // ── Add ──────────────────────────────────────────────────────────────────────────────────────────────────────
    const DEFAULTS = {
        text: { name: 'Text', props: { text: '{game.hud.shrimp} shrimp in the tank', size: 1, align: 'left', background: true }, place: { overlay: { x: 0.03, y: 0.18, w: 0.4, h: 0.09 } } },
        stat: { name: 'Stat', props: { label: 'Players', value: 'game.players', unit: '' }, place: { overlay: { x: 0.78, y: 0.18, w: 0.19, h: 0.13 } } },
        meter: { name: 'Meter', props: { label: 'Food', value: 'game.hud.food', min: 0, max: 50 }, place: { overlay: { x: 0.03, y: 0.84, w: 0.3, h: 0.1 } } },
        image: { name: 'Image', props: { asset: '', alt: '', fit: 'contain' }, place: { overlay: { x: 0.8, y: 0.75, w: 0.17, h: 0.2 } } },
        button: { name: 'Button', props: { label: 'Drop food', action: 'game.owner', name: 'food', args: {}, who: 'owner' }, place: { overlay: { x: 0.03, y: 0.18, w: 0.2, h: 0.09 } } },
        leaderboard: { name: 'Biggest ever', props: { board: 'biggest', title: 'Biggest ever', rows: 5, value_label: 'x' }, place: { overlay: { x: 0.74, y: 0.2, w: 0.23, h: 0.32 } } },
        timer: { name: 'Countdown', props: { mode: 'countdown', to: '', label: 'Feeding in', done: 'Feeding time!' }, place: { overlay: { x: 0.03, y: 0.04, w: 0.22, h: 0.13 } } },
        goal: { name: 'Goal', props: { label: 'Shrimp in the tank', value: 'game.hud.shrimp', target: 20, unit: '' }, place: { overlay: { x: 0.35, y: 0.04, w: 0.3, h: 0.12 } } },
        deck: { name: 'Viewer Deck', props: { title: '', layout: 'row', only: [], notes: false }, place: { overlay: { x: 0.02, y: 0.62, w: 0.46, h: 0.2 } } },
        ticker: { name: 'Ticker', props: { text: '{game.hud.shrimp} shrimp in the tank · tap the water to swim · {game.hud.food} pellets left', speed: 1 }, place: { overlay: { x: 0, y: 0.9, w: 1, h: 0.08 } } },
        shape: { name: 'Band', props: { fill: '#000000', fill_to: '', opacity: 0.4 }, place: { overlay: { x: 0, y: 0.86, w: 1, h: 0.14, z: 0 } } },
        mod: { name: 'Custom', props: { title: 'Food, my way', values: ['game.hud.food'], presses: [] }, place: { overlay: { x: 0.35, y: 0.04, w: 0.3, h: 0.14 } } },
        rule: { name: 'Feeding time', props: { trigger: { type: 'every', minutes: 30 }, actions: [{ do: 'tool', name: 'food', args: {} }], note: '' }, place: {} },
        poll: { name: 'Poll', props: { question: 'What should the shrimp eat next?', choices: ['Pellets', 'Algae wafer', 'Blanched spinach'], who: 'everyone', results: 'live' }, place: { overlay: { x: 0.62, y: 0.3, w: 0.35, h: 0.42 } } },
    };
    const ADD_ORDER = ['text', 'stat', 'meter', 'goal', 'timer', 'poll', 'leaderboard', 'ticker', 'image', 'shape', 'button', 'rule'];
    function renderAdd() {
        const box = $('[data-se-add]');
        box.textContent = '';
        const hasGame = state.elements.some((e) => e.kind === 'game');
        let group = box;
        const section = (title) => {
            const sec = el('div', 'se-add-group');
            sec.append(el('h3', 'se-add-title', { text: title }));
            group = el('div', 'se-add-grid');
            sec.append(group);
            box.append(sec);
        };
        const chip = (label, words, fn) => { const b = el('button', 'se-add-chip', { type: 'button', title: words }); b.append(el('strong', '', { text: label }), el('span', '', { text: words })); b.addEventListener('click', fn); group.append(b); };
        if (!hasGame) section('A game');
        if (!hasGame) {
            for (const t of state.templates) chip(t.name, t.words, async () => { try { await call('POST', '/elements', { kind: 'game', name: t.name, props: { template: t.id } }); await load(); reloadPreview(); flash(`${t.name} is on your stage.`); } catch (err) { flash(err.message); } });
            if (state.gallery) chip('From the gallery', 'Games people made and shared: watch one played, then use it', openGallery);
            chip('Your own game', 'Start from Star Catch, the kit\'s example (critters, stars, taps and keys), and make it anything.', async () => {
                try {
                    const tpl = await call('GET', '/templates/star-catch');
                    // Off the stream until its first Save (UI note #468, 12-10: it went live the moment it was added,
                    // while the editor said Save puts it on).
                    const made = await call('POST', '/elements', { kind: 'game', name: 'My game', props: { template: 'star-catch' }, code: tpl.code, enabled: false });
                    await load(); reloadPreview();
                    openSheet({ ...state.elements.find((e) => e.id === made.element.id), firstSave: true }, 'code');
                } catch (err) { flash(err.message); }
            });
        }
        const SHORT = {
            text: 'Words with live values', stat: 'One live number, big', meter: 'A bar from a live value', goal: 'Progress to a target',
            timer: 'Countdown, stopwatch, clock', ticker: 'Words that scroll across', leaderboard: 'A game\'s ranking',
            poll: 'Viewers vote, live', button: 'A tool or a move to press', image: 'A picture you uploaded', shape: 'A band or box of colour',
            mod: 'Your own HTML, CSS and script, sealed',
            rule: 'Every few minutes, or when…', deck: 'Your Live elements, pressed over the stream',
        };
        const GROUPS = [['Show', ['text', 'stat', 'goal', 'meter', 'timer', 'ticker', 'leaderboard']], ['Let viewers act', ['poll', 'button', 'deck']],
            ['Decorate', ['image', 'shape']], ['Make your own', ['mod']], ['By itself', ['rule']]];
        for (const [title, kinds] of GROUPS) {
            const have = kinds.filter((kind) => state.catalog.some((c) => c.kind === kind));
            if (!have.length) continue;
            section(title);
            for (const kind of have) {
                chip(KIND_WORDS[kind], SHORT[kind] || state.catalog.find((c) => c.kind === kind).words, () => {
                    const fresh = JSON.parse(JSON.stringify(DEFAULTS[kind]));
                    if (kind === 'timer') fresh.props.to = new Date(Math.ceil((Date.now() + 3600e3) / 300e3) * 300e3).toISOString();
                    openSheet({ kind, ...fresh, visible: 'everyone', enabled: true }, null, true);
                });
            }
        }
        section('Copy');
        if (state.gallery && hasGame) chip('A game from the gallery', 'Games people shared: watch one played, use it instead of yours', openGallery);
        chip('From another robot', 'A stage you made elsewhere', openCopy);
        chip('A pack', 'Characters, sounds and pictures in one .zip, in or out', openPack);
    }

    // ── Pictures and sounds ──────────────────────────────────────────────────────────────────────────────────────
    const isSound = (a) => /^audio\//.test(a.mime || '');
    const pictures = () => state.assets.filter((a) => !isSound(a));
    const sounds = () => state.assets.filter(isSound);
    const extOf = (a) => ({ 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' }[a.mime] || 'mp3');
    let preview = null;
    const playSound = (url, volume = 0.8) => { try { if (preview) preview.pause(); preview = new Audio(url); preview.volume = volume; preview.play().catch(() => {}); } catch { /* no audio */ } };
    function renderPictures() {
        const box = $('[data-se-pictures]');
        box.textContent = '';
        const grid = el('div', 'se-pics');
        for (const a of pictures()) {
            const card = el('figure', 'se-pic');
            card.append(el('img', a.width / a.height > 3 ? 'is-strip' : '', { src: a.url, alt: '', loading: 'lazy' }));
            const cap = el('figcaption');
            cap.append(el('span', '', { text: a.name }), el('small', '', { text: `${a.width}×${a.height} · ${Math.ceil(a.size / 1024)} KB` }));
            const rm = el('button', 'se-btn is-quiet', { type: 'button', text: 'Remove', 'aria-label': `Remove ${a.name}` });
            rm.addEventListener('click', async () => { try { await call('DELETE', `/assets/${a.id}`); await load(); } catch (err) { flash(err.message); } });
            card.append(cap, rm);
            grid.append(card);
        }
        const list = el('div', 'se-sounds');
        for (const a of sounds()) {
            const row = el('div', 'se-sound');
            const play = el('button', 'se-btn', { type: 'button', text: 'Play', 'aria-label': `Play ${a.name}` });
            play.addEventListener('click', () => playSound(a.url));
            const rm = el('button', 'se-btn is-quiet', { type: 'button', text: 'Remove', 'aria-label': `Remove ${a.name}` });
            rm.addEventListener('click', async () => { try { await call('DELETE', `/assets/${a.id}`); await load(); } catch (err) { flash(err.message); } });
            const words = el('span', 'se-sound-words');
            words.append(el('strong', '', { text: a.name }), el('small', '', { text: `${extOf(a).toUpperCase()} · ${Math.ceil(a.size / 1024)} KB` }));
            row.append(play, words, rm);
            list.append(row);
        }
        box.append(grid, list, uploadButton('Upload a picture or a sound', async () => { await load(); }));
    }
    function uploadButton(label, done) {
        const wrap = el('label', 'se-btn se-upload');
        const input = el('input', '', { type: 'file', accept: 'image/png,image/webp,image/gif,audio/mpeg,audio/ogg,audio/wav,.mp3,.ogg,.wav', 'data-ov-native': '' });
        wrap.append(input, el('span', '', { text: label }));
        input.addEventListener('change', async () => {
            const f = input.files && input.files[0];
            if (!f) return;
            if (f.size > 1024 * 1024) { flash('That picture is over 1 MB.'); return; }
            try { const r = await call('POST', `/assets?name=${encodeURIComponent(f.name)}`, undefined, f); await done(r.asset); flash(`${f.name} is uploaded.`); } catch (err) { flash(err.message); }
            input.value = '';
        });
        return wrap;
    }

    // ── The sheet ────────────────────────────────────────────────────────────────────────────────────────────────
    let sheet = null;
    function closeSheet() { if (sheet) { sheet.remove(); sheet = null; document.removeEventListener('keydown', onKey); } }
    function onKey(e) { if (e.key === 'Escape') closeSheet(); }
    function field(label, input, hint) {
        // A label around buttons (chips, swatches) would press the first one when its words are tapped: a div there.
        const holdsButtons = input && (input.tagName === 'BUTTON' || (input.querySelector && input.querySelector('button')));
        const f = el(holdsButtons ? 'div' : 'label', 'se-field', holdsButtons ? { role: 'group', 'aria-label': label } : {});
        f.append(el('span', 'se-label', { text: label }), input);
        if (hint) f.append(el('small', 'se-hint', { text: hint }));
        return f;
    }
    const textInput = (value, attrs = {}) => { const i = el('input', 'se-input', { type: 'text', ...attrs }); i.value = value == null ? '' : String(value); return i; };
    const numInput = (value, min, max, step) => { const i = el('input', 'se-input se-num', { type: 'number', min: String(min), max: String(max), step: String(step) }); i.value = String(value); return i; };
    function chips(options, value, onPick, label) {
        const row = el('div', 'se-chips', { role: 'radiogroup', 'aria-label': label });
        for (const [v, words] of options) {
            const b = el('button', 'se-chip', { type: 'button', role: 'radio', 'aria-checked': String(v === value), text: words });
            b.addEventListener('click', () => { for (const x of row.children) x.setAttribute('aria-checked', String(x === b)); onPick(v); });
            row.append(b);
        }
        return row;
    }
    // ── Robot data (12-16): the Robot data picker and the game-code help read the same catalog paths ──────────────
    const ROBOT_DASH = '—';
    /** The robot's public value at robot.<path>, resolved as public/stage-view.js valueOf does (top-level, sensors, telemetry). */
    function robotValue(robotState, path) {
        if (!robotState || typeof robotState !== 'object') return undefined;
        const parts = String(path || '').replace(/^robot\./, '').split('.');
        const t = robotState.telemetry && typeof robotState.telemetry === 'object' ? robotState.telemetry : null;
        const sensors = t && t.sensors && typeof t.sensors === 'object' ? t.sensors : null;
        for (const root of [robotState, sensors, t]) {
            if (!root) continue;
            let v = root;
            for (const k of parts) v = v && typeof v === 'object' ? v[k] : undefined;
            if (v !== undefined) return v;
        }
        return undefined;
    }
    const robotScalar = (v) => (v == null || v === '' ? ROBOT_DASH : typeof v === 'number' ? (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : ROBOT_DASH) : typeof v === 'boolean' ? String(v) : String(v));
    /** A robot value as one short line beside its path; empty readings are "—", never a made-up number. */
    function robotValueText(robotState, path) {
        const v = robotValue(robotState, path);
        if (v == null || v === '') return ROBOT_DASH;
        if (typeof v !== 'object') { const s = robotScalar(v); return s.length > 28 ? `${s.slice(0, 27)}…` : s; }
        const parts = Object.entries(v).filter(([, x]) => x == null || typeof x !== 'object').slice(0, 4).map(([k, x]) => `${k}: ${robotScalar(x)}`);
        if (!parts.length) return ROBOT_DASH;
        const s = parts.join(' · ');
        return s.length > 32 ? `${s.slice(0, 31)}…` : s;
    }
    const robotPathList = () => (state && state.robot && Array.isArray(state.robot.paths) ? state.robot.paths : []);
    const robotCodePaths = () => robotPathList().map((p) => p.path.replace(/^robot\./, 'ctx.robot.'));
    /** Whether the picker shows as a bottom sheet (a phone) or a popover anchored to its button (a computer). */
    const robotPickerPhone = () => !!(window.matchMedia && window.matchMedia('(max-width: 640px), (pointer: coarse) and (max-width: 900px)').matches);
    let robotPickerOpen = null;
    let robotPickerSeq = 0;
    function closeRobotPicker({ focus = true } = {}) {
        if (!robotPickerOpen) return;
        const cur = robotPickerOpen;
        robotPickerOpen = null;
        document.removeEventListener('keydown', cur.onKey, true);
        document.removeEventListener('pointerdown', cur.onDown, true);
        window.removeEventListener('resize', cur.place);
        cur.layer.remove();
        cur.anchor.setAttribute('aria-expanded', 'false');
        if (focus) { try { if (cur.anchor.focus) cur.anchor.focus({ preventScroll: true }); } catch { /* gone */ } }
    }
    /** The Robot data picker: a bottom sheet on a phone, a popover by its button on a computer. */
    async function robotPicker(anchor, onPick) {
        const seq = ++robotPickerSeq;
        let data = (state && state.robot) || { state: null, sensors: [], paths: [] };
        try {
            const fresh = await call('GET', '/robot');
            if (fresh && typeof fresh === 'object') { data = fresh; if (state) state.robot = fresh; }
        } catch { /* use what the page loaded */ }
        if (seq !== robotPickerSeq) return;
        closeRobotPicker({ focus: false });
        const order = ['Robot', 'Drive', 'Head', 'Sensors'];
        const paths = Array.isArray(data.paths) ? data.paths : [];
        const groups = order.concat([...new Set(paths.map((p) => p.group || 'Robot'))].filter((g) => !order.includes(g)));
        const layer = el('div', 'se-robot-layer');
        const veil = el('div', 'se-robot-veil');
        const picker = el('div', 'se-robot-picker', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Robot data', tabindex: '-1' });
        const head = el('div', 'se-robot-picker-head');
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        head.append(el('h2', '', { text: 'Robot data' }), x);
        const list = el('div', 'se-robot-picker-list', { role: 'listbox', 'aria-label': 'Robot data' });
        for (const title of groups) {
            const items = paths.filter((p) => (p.group || 'Robot') === title);
            if (!items.length) continue;
            list.append(el('div', 'se-robot-picker-sec', { text: title }));
            for (const p of items) {
                const value = robotValueText(data.state, p.path);
                const row = el('button', 'se-robot-picker-row', { type: 'button', role: 'option', 'data-path': p.path, 'aria-label': `${p.path}: ${value}`, title: `${p.path}: ${value}` });
                const words = el('span', 'se-robot-picker-words');
                words.append(el('code', 'se-robot-picker-path', { text: p.path }), el('small', '', { text: p.label || p.words || '' }));
                row.append(words, el('span', 'se-robot-picker-value', { text: value }));
                row.addEventListener('click', () => { closeRobotPicker({ focus: false }); if (typeof onPick === 'function') onPick(p.path); });
                list.append(row);
            }
        }
        picker.append(
            head,
            el('p', 'se-hint', { text: 'Choose a robot value: the reading beside each path is what the robot reports now, or — when empty. It fills in at the caret.' }),
            list,
        );
        layer.append(veil, picker);
        const place = () => {
            if (robotPickerPhone()) { picker.style.left = ''; picker.style.top = ''; return; }
            const r = anchor.getBoundingClientRect();
            const w = picker.offsetWidth; const h = picker.offsetHeight;
            const vw = window.innerWidth; const vh = window.innerHeight;
            const left = Math.max(12, Math.min(r.left, vw - w - 12));
            const below = r.bottom + 8 + h <= vh - 12 || r.top < vh / 2;
            const top = below ? Math.min(r.bottom + 8, vh - h - 12) : Math.max(12, r.top - 8 - h);
            picker.style.left = `${Math.round(left)}px`;
            picker.style.top = `${Math.round(top)}px`;
        };
        const onKey = (ev) => {
            if (ev.key === 'Escape') { ev.preventDefault(); ev.stopImmediatePropagation(); closeRobotPicker(); }
        };
        const onDown = (ev) => {
            if (layer.contains(ev.target) || ev.target === anchor) return;
            closeRobotPicker();
        };
        x.addEventListener('click', () => closeRobotPicker());
        veil.addEventListener('click', () => closeRobotPicker());
        document.body.append(layer);
        anchor.setAttribute('aria-expanded', 'true');
        robotPickerOpen = { layer, anchor, onKey, onDown, place };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('pointerdown', onDown, true);
        window.addEventListener('resize', place);
        place();
        const first = list.querySelector('.se-robot-picker-row');
        try { (first || picker).focus({ preventScroll: true }); } catch { /* not focusable */ }
    }
    /** A "Robot data" button for a text box (braces at the caret), a binding field (one robot.<path>) or a comma list. */
    function robotPickerButton(target, mode) {
        const b = el('button', 'se-btn is-quiet se-robot-pick', { type: 'button', text: 'Robot data', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' });
        let caret = null;
        const noteCaret = () => {
            try {
                const raw = String(target.value == null ? '' : target.value);
                const a = Number.isInteger(target.selectionStart) ? target.selectionStart : raw.length;
                const z = Number.isInteger(target.selectionEnd) ? target.selectionEnd : a;
                caret = [Math.max(0, Math.min(raw.length, a)), Math.max(0, Math.min(raw.length, z))];
            } catch { /* no selection to keep */ }
        };
        for (const ev of ['input', 'keyup', 'select', 'click', 'blur']) target.addEventListener(ev, noteCaret);
        b.addEventListener('pointerdown', noteCaret);
        b.addEventListener('mousedown', noteCaret);
        b.addEventListener('click', () => {
            if (robotPickerOpen && robotPickerOpen.anchor === b) { closeRobotPicker(); return; }
            if (document.activeElement === target) noteCaret();
            robotPicker(b, (path) => {
                const raw = String(target.value == null ? '' : target.value);
                if (mode === 'binding') {
                    target.value = path;
                    try { target.focus(); target.setSelectionRange(path.length, path.length); } catch { /* not selectable */ }
                } else {
                    const at = caret || [raw.length, raw.length];
                    const a = Math.max(0, Math.min(raw.length, at[0]));
                    const z = Math.max(a, Math.min(raw.length, at[1]));
                    const before = raw.slice(0, a);
                    const after = raw.slice(z);
                    let insert = mode === 'list' ? path : `{${path}}`;
                    if (mode === 'list') {
                        if (before.trim() && !/[\s,]$/.test(before)) insert = `, ${insert}`;
                        if (after.trim() && !/^[\s,]/.test(after)) insert = `${insert}, `;
                    }
                    target.value = before + insert + after;
                    const pos = a + insert.length;
                    caret = [pos, pos];
                    try { target.focus(); target.setSelectionRange(pos, pos); } catch { /* not selectable */ }
                }
                target.dispatchEvent(new Event('input', { bubbles: true }));
            });
        });
        return b;
    }
    /** The game-code help in a game's Code tab: the same robot paths as ctx.robot.*, with a copy button. */
    function robotCodeHelp() {
        const box = el('div', 'se-robot-help');
        const head = el('div', 'se-robot-help-head');
        head.append(el('h3', '', { text: 'Robot data in game code' }), copyButton(() => robotCodePaths().join('\n'), 'Copy'));
        const list = el('div', 'se-robot-code');
        const paths = robotPathList();
        if (!paths.length) list.append(el('p', 'se-hint', { text: 'No robot paths yet: reload the page.' }));
        for (const p of paths) {
            const row = el('div', 'se-robot-code-row');
            row.append(el('code', '', { text: p.path.replace(/^robot\./, 'ctx.robot.') }), el('small', '', { text: p.words || p.label || '' }));
            list.append(row);
        }
        box.append(
            head,
            el('p', 'se-hint', { text: 'In a game, ctx.robot is frozen, read-only public state (the same values as {robot.…}), refreshed when the robot changes. Read it in any handler after init; a reading it does not have stays empty.' }),
            list,
        );
        return box;
    }
    const BINDINGS = [['game.players', 'players'], ['game.hud.shrimp', 'shrimp in the tank'], ['game.hud.food', 'food'], ['game.hud.biggest', 'the biggest'], ['robot.battery', 'battery'], ['robot.battery_percent', 'battery %'], ['robot.drive.y', 'drive'], ['robot.head.value', 'head']];
    function bindingField(label, value, set) {
        const i = textInput(value, { placeholder: 'game.hud.food', spellcheck: 'false', autocapitalize: 'off' });
        i.addEventListener('input', () => set(i.value.trim()));
        const f = field(label, i, 'A live value: what your game puts in its hud, the players, or the robot\'s telemetry.');
        const row = el('div', 'se-chips');
        const polls = ((state && state.elements) || []).filter((x) => x.kind === 'poll').flatMap((x) => [[`poll.${x.id}.total`, `${x.name}: votes`], [`poll.${x.id}.leader`, `${x.name}: winning`]]);
        const yours = Object.entries((state && state.game_meta && state.game_meta.you) || {}).map(([k, w]) => [`game.you.${k}`, `their ${String(w).toLowerCase()}`]);
        row.append(robotPickerButton(i, 'binding'));
        for (const [b, words] of [...BINDINGS, ...yours, ...polls]) { const c = el('button', 'se-chip is-small', { type: 'button', text: words }); c.addEventListener('click', () => { i.value = b; set(b); }); row.append(c); }
        f.append(row);
        return f;
    }
    function openSheet(e, tab = null, isNew = false) {
        closeSheet();
        const draft = JSON.parse(JSON.stringify({ name: e.name, props: e.props || {}, place: e.place || {}, visible: e.visible || 'everyone', enabled: e.enabled !== false }));
        if (e.kind === 'mod') draft.code = e.code || (isNew ? MOD_STARTER : '');
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': `${isNew ? 'Add' : 'Edit'} ${KIND_WORDS[e.kind] || e.kind}` });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: `${isNew ? 'Add' : 'Edit'}: ${KIND_WORDS[e.kind] || e.kind}` }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const bodyBox = el('div', 'se-sheet-body');
        const err = el('p', 'se-error', { role: 'alert' });
        err.hidden = true;
        const name = textInput(draft.name, { maxlength: '60' });
        name.addEventListener('input', () => { draft.name = name.value; });
        bodyBox.append(field('Name', name));
        const p = draft.props;
        if (e.kind === 'game') return openGame(e, draft, tab, card, head, bodyBox, err);
        if (e.kind === 'text') {
            const t = el('textarea', 'se-input', { rows: '2', maxlength: '280' }); t.value = p.text || '';
            t.addEventListener('input', () => { p.text = t.value; });
            const words = field('Words', t, 'Live values go in braces: {game.hud.shrimp}, {game.players}, {robot.battery_percent} (0 to 100), {robot.drive.y}. Or pick Robot data below.');
            words.append(robotPickerButton(t, 'braces'));
            bodyBox.append(words);
            bodyBox.append(field('Size', chips([[0.8, 'Small'], [1, 'Medium'], [1.4, 'Large'], [2, 'Huge']], p.size || 1, (v) => { p.size = v; }, 'Size')));
            bodyBox.append(field('Align', chips([['left', 'Left'], ['center', 'Centre'], ['right', 'Right']], p.align || 'left', (v) => { p.align = v; }, 'Align')));
            const bg = el('div', 'se-row'); bg.append(el('span', 'se-label', { text: 'Dark backing' }), toggle(p.background !== false, 'Dark backing', (v) => { p.background = v; }));
            bodyBox.append(bg);
        }
        if (e.kind === 'stat' || e.kind === 'meter') {
            const label = textInput(p.label, { maxlength: '40' }); label.addEventListener('input', () => { p.label = label.value; });
            bodyBox.append(field('Label', label), bindingField('Value', p.value, (v) => { p.value = v; }));
            if (e.kind === 'stat') { const u = textInput(p.unit, { maxlength: '12' }); u.addEventListener('input', () => { p.unit = u.value; }); bodyBox.append(field('Unit', u)); }
            else {
                const lo = numInput(p.min ?? 0, -1e9, 1e9, 1); lo.addEventListener('input', () => { p.min = Number(lo.value); });
                const hi = numInput(p.max ?? 100, -1e9, 1e9, 1); hi.addEventListener('input', () => { p.max = Number(hi.value); });
                const r = el('div', 'se-pair'); r.append(field('Empty at', lo), field('Full at', hi)); bodyBox.append(r);
            }
        }
        if (e.kind === 'image') {
            const grid = el('div', 'se-pics is-pick', { role: 'radiogroup', 'aria-label': 'Picture' });
            const fill = () => {
                grid.textContent = '';
                for (const a of pictures()) {
                    const b = el('button', 'se-pic-pick', { type: 'button', role: 'radio', 'aria-checked': String(a.id === p.asset), 'aria-label': a.name });
                    b.append(el('img', a.width / a.height > 3 ? 'is-strip' : '', { src: a.url, alt: '' }));
                    b.addEventListener('click', () => { p.asset = a.id; for (const c of grid.children) c.setAttribute('aria-checked', String(c === b)); });
                    grid.append(b);
                }
                if (!pictures().length) grid.append(el('p', 'se-empty', { text: 'Upload a picture first.' }));
            };
            fill();
            bodyBox.append(field('Picture', grid), uploadButton('Upload one', async (a) => { await load(); p.asset = a.id; fill(); }));
            const alt = textInput(p.alt, { maxlength: '120' }); alt.addEventListener('input', () => { p.alt = alt.value; });
            bodyBox.append(field('Describe it', alt, 'For screen readers.'), field('Fit', chips([['contain', 'Whole picture'], ['cover', 'Fill the box']], p.fit || 'contain', (v) => { p.fit = v; }, 'Fit')));
        }
        if (e.kind === 'button') {
            const label = textInput(p.label, { maxlength: '40' }); label.addEventListener('input', () => { p.label = label.value; });
            const name2 = textInput(p.name, { maxlength: '32', spellcheck: 'false', autocapitalize: 'off' }); name2.addEventListener('input', () => { p.name = name2.value.trim(); });
            const ownerTools = el('div', 'se-chips');
            for (const [n, w] of [['food', 'Drop food'], ['clear_food', 'Clear food'], ['reset', 'Reset']]) { const c = el('button', 'se-chip is-small', { type: 'button', text: w }); c.addEventListener('click', () => { p.name = n; name2.value = n; if (!label.value) { label.value = w; p.label = w; } }); ownerTools.append(c); }
            bodyBox.append(field('Words on it', label), field('What it does', chips([['game.owner', 'An owner tool'], ['game.input', 'A move for viewers']], p.action, (v) => { p.action = v; p.who = v === 'game.owner' ? 'owner' : 'everyone'; }, 'What it does')));
            const nf = field('Tool or move', name2, 'The game\'s own name for it: food, reset, jump …'); nf.append(ownerTools); bodyBox.append(nf);
            const word = textInput(p.chat ? `!${p.chat}` : '', { maxlength: '41', spellcheck: 'false', autocapitalize: 'off', placeholder: '!feed' });
            word.addEventListener('input', () => { p.chat = word.value.trim().replace(/^!/, '').toLowerCase(); });
            bodyBox.append(field('From chat', word, 'Typed in your channel\'s chat, it presses this button: an owner tool for you and your Mods, a move for anyone.'));
        }
        kindForm(e.kind, p, bodyBox);
        if (e.kind === 'mod') modForm(draft, p, bodyBox);
        if (e.kind === 'rule') ruleForm(e, p, bodyBox, isNew);
        else {
            bodyBox.append(field('Who sees it', chips([['everyone', 'Everyone'], ['signed_in', 'Signed in'], ['owner', 'You and your Mods']], draft.visible, (v) => { draft.visible = v; }, 'Who sees it')));
            bodyBox.append(placeBox(e, draft), phoneBox(e, draft), whenBox(draft), styleBox(e.kind, p));
        }
        const actions = el('div', 'se-actions');
        const go = el('button', 'se-btn is-primary', { type: 'button', text: isNew ? 'Add to the stage' : 'Save' });
        go.addEventListener('click', async () => {
            go.disabled = true; err.hidden = true;
            try {
                if (isNew) await call('POST', '/elements', { kind: e.kind, ...draft });
                else await call('PATCH', `/elements/${e.id}`, draft);
                closeSheet(); await load(); flash(isNew ? 'Added. It is live on your stage.' : 'Saved.');
            } catch (ex) { err.textContent = ex.message; err.hidden = false; go.disabled = false; }
        });
        if (!isNew) actions.append(removeButton(e));
        actions.append(go);
        card.append(head, bodyBox, err, actions);
        show(card);
        return undefined;
    }
    /** Copy another of your robots' stages here (POST /copy): add to this one, or replace it. */
    async function openCopy() {
        closeSheet();
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Copy a stage' });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: 'Copy a stage' }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const body = el('div', 'se-sheet-body');
        const err = el('p', 'se-error', { role: 'alert' }); err.hidden = true;
        const actions = el('div', 'se-actions');
        card.append(head, body, err, actions);
        show(card);
        body.append(el('p', 'se-hint', { text: 'Looking for your robots with a stage…' }));
        let sources = [];
        try { sources = (await call('GET', '/copy-sources')).sources; } catch (ex) { body.textContent = ''; body.append(el('p', 'se-error', { text: ex.message })); return; }
        body.textContent = '';
        if (!sources.length) { body.append(el('p', 'se-empty', { text: 'None of your other robots has a stage yet.' })); return; }
        let from = sources[0].id; let replace = false;
        const words = (s) => `${s.elements} ${s.elements === 1 ? 'element' : 'elements'}${s.kinds.includes('game') ? ', a game' : ''}${s.kinds.includes('rule') ? ', rules' : ''}`;
        body.append(field('From', chips(sources.map((s) => [s.id, `${s.name} · ${words(s)}`]), from, (v) => { from = v; }, 'From')));
        const hasGame = state.elements.some((e) => e.kind === 'game');
        body.append(field('Here', chips([[false, 'Add to this stage'], [true, 'Replace this stage']], replace, (v) => { replace = v; go.textContent = v ? 'Replace it' : 'Copy it'; }, 'Here'),
            hasGame ? 'This stage has a game: a stage with a game of its own copies here only by replacing.' : 'Worlds and players\' progress stay on the other robot.'));
        const go = el('button', 'se-btn is-primary', { type: 'button', text: 'Copy it' });
        go.addEventListener('click', async () => {
            if (replace && !go.dataset.sure) { go.dataset.sure = '1'; go.textContent = 'Everything here goes. Sure?'; return; }
            go.disabled = true; err.hidden = true;
            try {
                const r = await call('POST', '/copy', { from, replace });
                closeSheet(); await load(); reloadPreview();
                flash(`Copied ${r.copied.elements} ${r.copied.elements === 1 ? 'element' : 'elements'}${r.copied.assets ? ` and ${r.copied.assets} files` : ''}.`);
            } catch (ex) { err.textContent = ex.message; err.hidden = false; go.disabled = false; }
        });
        actions.append(go);
    }
    /** Remove, in an element's sheet: asks once more (a game takes its players' progress with it). */
    function removeButton(e) {
        const rm = el('button', 'se-btn is-quiet se-remove', { type: 'button', text: 'Remove', 'aria-label': `Remove ${e.name}` });
        rm.addEventListener('click', async () => {
            if (!rm.dataset.sure) { rm.dataset.sure = '1'; rm.textContent = e.kind === 'game' ? 'Remove it and its players\' progress?' : 'Remove it?'; return; }
            try { await call('DELETE', `/elements/${e.id}`); closeSheet(); await load(); reloadPreview(); flash(`${e.name} is off your stage.`); } catch (err) { flash(err.message); }
        });
        return rm;
    }
    /** Stage games on OpenVibe.Design's gallery: watch one played by pretend viewers, then put it on this stage. */
    function openGallery() {
        closeSheet();
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Games from the gallery' });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: 'Games from the gallery' }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const body = el('div', 'se-sheet-body');
        const hasGame = state.elements.some((e) => e.kind === 'game');
        body.append(el('p', 'se-hint', { text: `Games people made and shared on OpenVibe.Design, free. Watch one played by pretend viewers, then use it${hasGame ? ': it takes your game\'s place, and your game\'s code stays in its Code history' : ''}.` }));
        const q = textInput('', { type: 'search', placeholder: 'Search games', 'aria-label': 'Search games', enterkeyhint: 'search' });
        const note = el('p', 'se-hint', { role: 'status' });
        const list = el('div', 'se-gallery');
        body.append(q, note, list);
        let timer = 0; let asked = 0;
        const find = async () => {
            const n = ++asked;
            note.textContent = 'Looking…';
            try {
                const r = await call('GET', `/gallery${q.value.trim() ? `?q=${encodeURIComponent(q.value.trim())}` : ''}`);
                if (n !== asked) return;
                list.textContent = '';
                note.textContent = r.listings.length ? '' : (q.value.trim() ? 'No game matches that yet.' : 'No games shared yet. Share yours from its Share tab.');
                for (const l of r.listings) list.append(galleryRow(l, hasGame));
            } catch (ex) { if (n === asked) note.textContent = ex.message; }
        };
        q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(find, 300); });
        card.append(head, body);
        show(card);
        find();
    }
    function galleryRow(l, hasGame) {
        const row = el('div', 'se-g-row');
        const text = el('div', 'se-g-text');
        text.append(el('strong', '', { text: l.name }), el('span', 'se-g-by', { text: `${l.by}${l.remix_of ? ' · a remix' : ''}` }));
        if (l.summary) text.append(el('span', 'se-g-line', { text: l.summary }));
        const uses = usesText(l.modules);
        if (uses) text.append(el('span', 'se-g-uses', { text: uses }));
        const box = el('div', 'se-replay');
        box.hidden = true;
        const watch = el('button', 'se-btn is-quiet', { type: 'button', text: 'Watch', 'aria-expanded': 'false' });
        watch.addEventListener('click', () => {
            const open = box.hidden;
            box.hidden = !open;
            watch.textContent = open ? 'Stop' : 'Watch';
            watch.setAttribute('aria-expanded', String(open));
            if (open) box.append(el('iframe', '', { src: `/stage/gallery/${encodeURIComponent(l.id)}`, title: `${l.name}, played by pretend viewers` }));
            else box.textContent = '';
        });
        const use = el('button', 'se-btn is-primary', { type: 'button', text: hasGame ? 'Use instead' : 'Use it' });
        use.addEventListener('click', async () => {
            use.disabled = true;
            try {
                const r = await call('POST', `/gallery/${encodeURIComponent(l.id)}/use`);
                closeSheet(); await load(); reloadPreview();
                flash(`${l.name} is your game now${r.files ? `, with ${r.files} picture${r.files === 1 ? '' : 's'} and sound${r.files === 1 ? '' : 's'}` : ''}.`);
            } catch (ex) { flash(ex.message); use.disabled = false; }
        });
        const acts = el('div', 'se-actions is-left');
        acts.append(watch, use);
        row.append(text, acts, box);
        return row;
    }

    // ── Modules (Task H, 12-16): people's own versioned Stage modules ────────────────────────────────────────────
    const modulePath = (owner, name, version) => `/modules/@${encodeURIComponent(owner)}/${encodeURIComponent(name)}${version != null ? `/${encodeURIComponent(version)}` : ''}`;
    const moduleReq = (owner, name, version) => `require('@${owner}/${name}@${version}')`;
    function copyButton(text, label = 'Copy') {
        const b = el('button', 'se-btn is-quiet', { type: 'button', text: label });
        const value = () => (typeof text === 'function' ? text() : text);
        b.addEventListener('click', () => {
            const said = (word) => { b.textContent = word; setTimeout(() => { b.textContent = label; }, 1600); };
            const fallback = () => {
                const ta = el('textarea', '', { 'aria-hidden': 'true' });
                ta.value = value();
                ta.style.position = 'fixed'; ta.style.opacity = '0';
                document.body.append(ta); ta.select();
                try { document.execCommand('copy'); said('Copied'); } catch { said('Copy failed'); }
                ta.remove();
            };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value()).then(() => said('Copied'), fallback);
            else fallback();
        });
        return b;
    }
    const moduleUsedText = (n) => { const k = Number(n) || 0; return `Used by ${k} saved game${k === 1 ? '' : 's'}`; };
    function moduleRow(m) {
        const row = el('button', 'se-module-row', { type: 'button', 'aria-label': `Open @${m.owner}/${m.name}` });
        const top = el('span', 'se-module-top');
        top.append(el('span', 'se-module-ref', { text: `@${m.owner}/${m.name}` }), el('span', 'se-module-ver', { text: `v${m.version}` }));
        row.append(top, el('span', 'se-module-meta', { text: `by @${m.author || m.owner} · ${moduleUsedText(m.used_by)}` }));
        if (m.about) row.append(el('span', 'se-module-about', { text: m.about }));
        row.addEventListener('click', () => openModule(m));
        return row;
    }
    function mountModules(box, inline = false) {
        box.textContent = '';
        const search = textInput(modulesQuery, { type: 'search', placeholder: 'Search modules by name or author', 'aria-label': 'Search modules' });
        search.classList.add('se-modules-search');
        const status = el('p', 'se-hint', { role: 'status' });
        const list = el('div', 'se-modules-list');
        box.append(search, status, list);
        let seq = 0; let timer = 0;
        const refresh = async (q) => {
            const mine = ++seq;
            status.textContent = 'Looking…';
            try {
                const r = await call('GET', `/modules?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}`);
                if (mine !== seq) return;
                const mods = r.modules || [];
                status.textContent = mods.length ? '' : (q ? 'No module matches that.' : 'No modules published yet.');
                list.textContent = '';
                for (const m of mods) list.append(moduleRow(m));
            } catch (e) { if (mine === seq) { status.textContent = e.message; list.textContent = ''; } }
        };
        search.addEventListener('input', () => {
            modulesQuery = search.value.trim();
            clearTimeout(timer);
            timer = setTimeout(() => refresh(modulesQuery), 250);
        });
        if (inline) refreshModules = () => refresh(modulesQuery);
        refresh(modulesQuery);
    }
    function openModulesSheet() {
        closeSheet();
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Modules' });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: 'Modules' }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const body = el('div', 'se-sheet-body');
        card.append(head, body);
        show(card);
        mountModules(body, false);
    }
    function openPublishModule() {
        closeSheet();
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Publish a module' });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: 'Publish a module' }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const body = el('div', 'se-sheet-body');
        body.append(el('p', 'se-sub', { text: 'Publish versioned game code under your own name: any game can then require it with require(\'@you/name@N\') for that exact version, or without @N for the newest. Versions never change once published.' }));
        const name = textInput('', { placeholder: 'schools', maxlength: '40', pattern: '[a-z0-9-]{2,40}', spellcheck: 'false', autocapitalize: 'off' });
        const about = textInput('', { maxlength: '280', placeholder: 'What it does' });
        const code = el('textarea', 'se-input se-code', { rows: '14', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Module code' });
        const err = el('p', 'se-error', { role: 'alert' }); err.hidden = true;
        const note = el('p', 'se-hint', { role: 'status' });
        const actions = el('div', 'se-actions');
        const go = el('button', 'se-btn is-primary', { type: 'button', text: 'Publish' });
        go.addEventListener('click', async () => {
            err.hidden = true;
            const nm = name.value.trim();
            if (!/^[a-z0-9-]{2,40}$/.test(nm)) { err.textContent = 'A module name is lowercase letters, digits and dashes, 2 to 40 characters.'; err.hidden = false; return; }
            go.disabled = true; note.textContent = 'Publishing…';
            try {
                const r = await call('POST', '/modules', { name: nm, code: code.value, about: about.value });
                flash(`Published ${r.module.ref}.`);
                closeSheet();
                if (refreshModules) refreshModules();
            } catch (ex) { err.textContent = ex.message; err.hidden = false; go.disabled = false; note.textContent = ''; }
        });
        actions.append(go);
        body.append(field('Name', name, 'Lowercase letters, digits and dashes, 2 to 40 characters; your module is @' + (YOU || 'you') + '/name.'), field('About', about), field('Code', code), note, err);
        card.append(head, body, actions);
        show(card);
    }
    function openModule(m) {
        closeSheet();
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': `Module @${m.owner}/${m.name}` });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: `@${m.owner}/${m.name}` }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const body = el('div', 'se-sheet-body');
        const err = el('p', 'se-error', { role: 'alert' }); err.hidden = true;
        if (m.about) body.append(el('p', 'se-sub', { text: m.about }));
        body.append(el('p', 'se-module-sheet-meta', { text: `by @${m.author || m.owner} · latest v${m.version} · ${moduleUsedText(m.used_by)}` }));
        const versionsBox = el('div', 'se-module-versions', { role: 'radiogroup', 'aria-label': 'Versions' });
        const reqCode = el('code', 'se-module-req');
        const reqRow = el('div', 'se-module-req-row');
        reqRow.append(reqCode, copyButton(() => reqCode.textContent, 'Copy'));
        const codeBox = el('pre', 'se-module-code');
        const codeEl = el('code');
        codeBox.append(codeEl);
        body.append(field('Versions', versionsBox), field('Use it in a game', reqRow), field('Code (read-only)', codeBox));
        let selected = m.version;
        let codeInput = null;
        let aboutInput = null;
        let publishArea = null;
        const selectVersion = async (v) => {
            selected = Number(v);
            for (const b of versionsBox.children) b.setAttribute('aria-checked', String(Number(b.dataset.version) === selected));
            reqCode.textContent = moduleReq(m.owner, m.name, selected);
            codeEl.textContent = 'Loading…';
            try {
                const r = await call('GET', modulePath(m.owner, m.name, selected));
                codeEl.textContent = r.code || '';
                if (selected === Number(m.version) && codeInput && !codeInput.value) codeInput.value = r.code || '';
            } catch (e) { codeEl.textContent = e.message; }
        };
        if (YOU && String(m.owner).toLowerCase() === YOU) {
            publishArea = el('div', 'se-module-publish');
            publishArea.append(el('h3', '', { text: 'Publish a new version' }));
            aboutInput = textInput(m.about || '', { maxlength: '280', placeholder: 'What it does or what changed' });
            codeInput = el('textarea', 'se-input se-code', { rows: '14', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'New version code' });
            const note = el('p', 'se-hint', { role: 'status' });
            const go = el('button', 'se-btn is-primary', { type: 'button', text: 'Publish a new version' });
            go.addEventListener('click', async () => {
                go.disabled = true; note.textContent = 'Publishing…'; err.hidden = true;
                try {
                    const r = await call('POST', '/modules', { name: m.name, code: codeInput.value, about: aboutInput.value });
                    const made = r.module;
                    flash(`Published ${made.ref}.`);
                    if (refreshModules) refreshModules();
                    openModule({ ...m, version: made.version, about: made.about, ref: made.ref, author: made.owner });
                } catch (ex) { err.textContent = ex.message; err.hidden = false; go.disabled = false; note.textContent = ''; }
            });
            publishArea.append(field('About', aboutInput), field('New version\'s code', codeInput), note, go);
            body.append(publishArea);
        }
        card.append(head, body, err);
        show(card);
        (async () => {
            try {
                const r = await call('GET', modulePath(m.owner, m.name));
                const list = Array.isArray(r.versions) && r.versions.length ? r.versions : [{ version: m.version, about: m.about }];
                const newest = list.reduce((a, b) => (Number(b.version) > Number(a.version) ? b : a), list[0]);
                if (publishArea && newest && newest.about) aboutInput.value = newest.about;
                for (const v of list) {
                    const b = el('button', 'se-chip is-small', { type: 'button', role: 'radio', 'aria-checked': 'false', text: `v${v.version}` });
                    b.dataset.version = String(v.version);
                    b.addEventListener('click', () => selectVersion(v.version));
                    versionsBox.append(b);
                }
                await selectVersion(m.version);
            } catch (e) { err.textContent = e.message; err.hidden = false; }
        })();
    }

    /** A pack (one .zip: pack.json and the files it names): load one here, or download this stage as one. */
    function openPack() {
        closeSheet();
        sheet = el('div', 'se-sheet', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'A pack' });
        const card = el('div', 'se-sheet-card');
        const head = el('div', 'se-sheet-head');
        head.append(el('h2', '', { text: 'A pack' }));
        const x = el('button', 'se-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const body = el('div', 'se-sheet-body');
        const err = el('p', 'se-error', { role: 'alert' }); err.hidden = true;
        const actions = el('div', 'se-actions');
        body.append(el('p', 'se-hint', { text: 'One .zip with a pack.json and its files: each character\'s sprite sheet and rows, the game\'s sounds, pictures. Your agent can make one and load it too.' }));
        let mode = 'replace';
        const hasGame = state.elements.some((e) => e.kind === 'game');
        if (hasGame) body.append(field('Its characters', chips([['replace', 'Become the game\'s'], ['merge', 'Join the game\'s']], mode, (v) => { mode = v; }, 'Its characters')));
        const pick = el('label', 'se-btn se-upload is-primary');
        const input = el('input', '', { type: 'file', accept: '.zip,application/zip,application/x-zip-compressed', 'data-ov-native': '' });
        pick.append(input, el('span', '', { text: 'Load a pack' }));
        input.addEventListener('change', async () => {
            const f = input.files && input.files[0];
            input.value = '';
            if (!f) return;
            if (f.size > 16 * 1024 * 1024) { err.textContent = 'A pack is at most 16 MB.'; err.hidden = false; return; }
            err.hidden = true; pick.classList.add('is-busy');
            try {
                const r = await call('POST', `/pack?mode=${mode}`, undefined, f.type ? f : new Blob([f], { type: 'application/zip' }));
                const i = r.imported;
                closeSheet(); await load(); reloadPreview();
                const parts = [i.characters && `${i.characters} ${i.characters === 1 ? 'character' : 'characters'}`, i.sounds && `${i.sounds} ${i.sounds === 1 ? 'sound' : 'sounds'}`, i.pictures && `${i.pictures} ${i.pictures === 1 ? 'picture' : 'pictures'}`].filter(Boolean);
                flash(`${i.name}: ${parts.join(', ') || 'loaded'}.`);
            } catch (ex) { err.textContent = ex.message; err.hidden = false; } finally { pick.classList.remove('is-busy'); }
        });
        const down = el('a', 'se-btn', { href: `${API}/pack`, download: '', text: 'Download this stage as a pack' });
        if (!state.elements.length && !state.assets.length) down.hidden = true;
        actions.append(down, pick);
        card.append(head, body, err, actions);
        show(card);
    }
    function show(card) {
        sheet.append(card);
        sheet.addEventListener('click', (ev) => { if (ev.target === sheet) closeSheet(); });
        $('[data-se-sheet]').append(sheet);
        document.addEventListener('keydown', onKey);
        const first = card.querySelector('input, textarea, button.se-chip, button.se-btn');
        if (first) first.focus();
    }

    // ── Stage 5: the new kinds' own forms ────────────────────────────────────────────────────────────────────────
    /** A colour, with an optional way back to none ("Its own", "No fade"): nothing picked shows no swatch chosen. */
    const colorField = (label, get, set, { clear = null } = {}) => {
        let chip = null;
        const input = optionInput({ type: 'color', label, default: clear ? '' : '#ffffff' }, get, (v) => { set(v); if (chip) chip.setAttribute('aria-checked', 'false'); });
        const f = field(label, input);
        if (clear) {
            const row = el('div', 'se-chips');
            chip = el('button', 'se-chip is-small', { type: 'button', role: 'checkbox', 'aria-checked': String(!get()), text: clear });
            chip.addEventListener('click', () => {
                set(undefined);
                chip.setAttribute('aria-checked', 'true');
                for (const sw of input.querySelectorAll('.se-swatch')) sw.setAttribute('aria-checked', 'false');
                const hex = input.querySelector('input'); if (hex) hex.value = '';
                const dot = input.querySelector('.se-color-now'); if (dot) dot.style.background = 'transparent';
            });
            row.append(chip); f.append(row);
        }
        return f;
    };
    /** A custom element: what it is called, its code, the live values it is sent and the game actions it may press. */
    function modForm(draft, p, bodyBox) {
        const title = textInput(p.title, { maxlength: '80' }); title.addEventListener('input', () => { p.title = title.value; });
        const code = el('textarea', 'se-input se-code', { rows: '14', spellcheck: 'false', autocapitalize: 'off', maxlength: '120000', 'aria-label': 'Its code' });
        code.value = draft.code || '';
        code.addEventListener('input', () => { draft.code = code.value; });
        const list = (v) => v.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
        const values = textInput((p.values || []).join(', '), { placeholder: 'game.hud.food, game.players', spellcheck: 'false', autocapitalize: 'off' });
        values.addEventListener('input', () => { p.values = list(values.value).slice(0, 12); });
        const presses = textInput((p.presses || []).join(', '), { placeholder: 'feed, jump', spellcheck: 'false', autocapitalize: 'off' });
        presses.addEventListener('input', () => { p.presses = list(presses.value).slice(0, 8); });
        const valuesField = field('Live values it gets', values, 'Up to 12, as in a text: game.hud.food, game.players, poll.<id>.total, robot.battery_percent, robot.drive.y.');
        valuesField.append(robotPickerButton(values, 'list'));
        bodyBox.append(
            field('What it shows', title, 'For screen readers, and your list.'),
            field('Its code', code, 'HTML with <style> and <script>, drawn in a sealed box: no network, nothing of the page around it. In the script, stage.on(fn) gets the values below; stage.press(name) presses an action you allow.'),
            valuesField,
            field('Game actions it may press', presses, 'Up to 8 of your game\'s moves. None: taps pass through it to the video.'),
            el('p', 'se-hint', { text: 'Your agent can write one too: ask it for "a custom element that shows the food as a fish tank gauge".' }),
        );
    }
    function kindForm(kind, p, bodyBox) {
        const text = (label, key, max, hint) => { const i = textInput(p[key], { maxlength: String(max) }); i.addEventListener('input', () => { p[key] = i.value; }); bodyBox.append(field(label, i, hint)); return i; };
        if (kind === 'leaderboard') {
            const b = textInput(p.board, { maxlength: '32', spellcheck: 'false', autocapitalize: 'off' }); b.addEventListener('input', () => { p.board = b.value.trim(); });
            const f = field('Which ranking', b, 'The game\'s own name for it. Shrimp Quest has biggest (the biggest ever) and hungry (who ate the most).');
            const row = el('div', 'se-chips');
            for (const [n, w] of [['biggest', 'Biggest ever'], ['hungry', 'Hungriest']]) { const c = el('button', 'se-chip is-small', { type: 'button', text: w }); c.addEventListener('click', () => { b.value = n; p.board = n; }); row.append(c); }
            f.append(row); bodyBox.append(f);
            text('Title', 'title', 40);
            bodyBox.append(field('Rows', chips([[3, '3'], [5, '5'], [10, '10'], [20, '20']], p.rows || 5, (v) => { p.rows = v; }, 'Rows')));
            text('After each number', 'value_label', 12, 'A unit: x, points, pellets.');
            bodyBox.append(colorField('Number colour', () => p.color, (v) => { p.color = v || ''; }, { clear: 'Its own' }));
        }
        if (kind === 'timer') {
            const parts = el('div', 'se-timer-parts');
            const paint = () => {
                parts.textContent = '';
                if (p.mode === 'countdown') {
                    const i = el('input', 'se-input', { type: 'datetime-local', 'aria-label': 'Counts down to' });
                    const local = (iso) => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''; };
                    i.value = p.to ? local(p.to) : '';
                    i.addEventListener('input', () => { const d = new Date(i.value); if (Number.isFinite(d.getTime())) p.to = d.toISOString(); });
                    const quick = el('div', 'se-chips');
                    for (const [min, w] of [[5, 'In 5 min'], [15, '15 min'], [60, '1 hour'], [180, '3 hours'], [1440, 'Tomorrow']]) {
                        const c = el('button', 'se-chip is-small', { type: 'button', text: w });
                        c.addEventListener('click', () => { p.to = new Date(Date.now() + min * 60000).toISOString(); i.value = local(p.to); });
                        quick.append(c);
                    }
                    const f = field('Counts down to', i, 'Your time here; every viewer sees the same moment.'); f.append(quick); parts.append(f);
                    const d = textInput(p.done, { maxlength: '60' }); d.addEventListener('input', () => { p.done = d.value; });
                    parts.append(field('When it reaches zero', d, 'Words in place of 0:00.'));
                }
                if (p.mode === 'stopwatch') {
                    const r = el('div', 'se-row');
                    const words = el('span', 'se-hint', { text: p.since ? `Counting since ${new Date(p.since).toLocaleString()}` : 'Not started' });
                    const go = el('button', 'se-btn', { type: 'button', text: p.since ? 'Start again now' : 'Start now' });
                    go.addEventListener('click', () => { p.since = new Date().toISOString(); words.textContent = `Counting since ${new Date(p.since).toLocaleString()} (save to start it)`; });
                    r.append(words, go); parts.append(r);
                }
            };
            bodyBox.append(field('Kind', chips([['countdown', 'Countdown'], ['stopwatch', 'Stopwatch'], ['clock', 'Clock']], p.mode || 'countdown', (v) => { p.mode = v; paint(); }, 'Kind')), parts);
            paint();
            text('Label', 'label', 40);
        }
        if (kind === 'goal') {
            text('Label', 'label', 40);
            bodyBox.append(bindingField('Counts', p.value, (v) => { p.value = v; }));
            const t = numInput(p.target ?? 100, 1, 1e9, 1); t.addEventListener('input', () => { p.target = Number(t.value); });
            const u = textInput(p.unit, { maxlength: '12' }); u.addEventListener('input', () => { p.unit = u.value; });
            const r = el('div', 'se-pair'); r.append(field('Goal', t), field('Unit', u)); bodyBox.append(r);
            bodyBox.append(colorField('Bar colour', () => p.color, (v) => { p.color = v || ''; }, { clear: 'Its own' }));
        }
        if (kind === 'deck') {
            bodyBox.append(el('p', 'se-hint', { text: 'Your OpenVibe.Live channel\'s elements (its Viewer Deck: buttons, channel points), over the stream. Live draws what each viewer may press and does the press as them; turn the deck on and make elements on Live. It shows on Live only.' }));
            text('Title', 'title', 40);
            bodyBox.append(field('Lay them out', chips([['row', 'In a row'], ['column', 'In a column']], p.layout || 'row', (v) => { p.layout = v; }, 'Lay them out')));
            const notes = el('div', 'se-row');
            notes.append(el('span', 'se-label', { text: 'Show why a button cannot be pressed' }), toggle(p.notes === true, 'Show why a button cannot be pressed', (on) => { p.notes = on; }));
            bodyBox.append(notes);
        }
        if (kind === 'ticker') {
            const t = el('textarea', 'se-input', { rows: '2', maxlength: '280' }); t.value = p.text || '';
            t.addEventListener('input', () => { p.text = t.value; });
            const words = field('Words', t, 'They scroll across. Live values go in braces: {game.hud.shrimp}, {poll.<id>.leader}.');
            words.append(robotPickerButton(t, 'braces'));
            bodyBox.append(words);
            bodyBox.append(field('Speed', chips([[0.6, 'Slow'], [1, 'Normal'], [1.6, 'Fast']], p.speed || 1, (v) => { p.speed = v; }, 'Speed')));
        }
        if (kind === 'shape') {
            bodyBox.append(colorField('Colour', () => p.fill, (v) => { p.fill = v || '#000000'; }));
            bodyBox.append(colorField('Fades into', () => p.fill_to, (v) => { p.fill_to = v || ''; }, { clear: 'No fade' }));
            bodyBox.append(field('See-through', chips([[0.15, 'Faint'], [0.4, 'Half'], [0.7, 'Strong'], [1, 'Solid']], p.opacity ?? 0.4, (v) => { p.opacity = v; }, 'See-through')));
        }
        if (kind === 'poll') {
            const q = textInput(p.question, { maxlength: '120' }); q.addEventListener('input', () => { p.question = q.value; });
            bodyBox.append(field('Question', q));
            if (!Array.isArray(p.choices)) p.choices = ['', ''];
            const list = el('div', 'se-poll-choices');
            const paint = () => {
                list.textContent = '';
                p.choices.forEach((c, i) => {
                    const row = el('div', 'se-poll-choice');
                    const inp = textInput(c, { maxlength: '40', 'aria-label': `Answer ${i + 1}` });
                    inp.addEventListener('input', () => { p.choices[i] = inp.value; });
                    const rm = el('button', 'se-btn is-quiet', { type: 'button', text: 'Remove', 'aria-label': `Remove answer ${i + 1}` });
                    rm.disabled = p.choices.length <= 2;
                    rm.addEventListener('click', () => { p.choices.splice(i, 1); paint(); });
                    row.append(inp, rm); list.append(row);
                });
                if (p.choices.length < 6) {
                    const add = el('button', 'se-btn', { type: 'button', text: 'Add an answer' });
                    add.addEventListener('click', () => { p.choices.push(''); paint(); const last = list.querySelectorAll('input'); if (last.length) last[last.length - 1].focus(); });
                    list.append(add);
                }
            };
            paint();
            bodyBox.append(field('Answers', list, 'Two to six. Changing them keeps the votes on the answers still there.'));
            bodyBox.append(field('Who votes', chips([['everyone', 'Everyone watching'], ['signed_in', 'Signed in']], p.who || 'everyone', (v) => { p.who = v; }, 'Who votes')));
            bodyBox.append(field('Results', chips([['live', 'Live, as votes come'], ['after', 'When you close it']], p.results || 'live', (v) => { p.results = v; }, 'Results')));
            const cv = el('div', 'se-row');
            cv.append(el('span', 'se-label', { text: 'Votes from chat (!1, !2 … or the answer\'s word)' }), toggle(p.chat !== false, 'Votes from chat', (on) => { p.chat = on; }));
            bodyBox.append(cv);
            bodyBox.append(el('small', 'se-hint', { text: 'You close, open and reset it from the poll itself, on your stream.' }));
        }
    }

    // ── A rule: when, what, its note; Run it now and its last runs ─────────────────────────────────────────────────
    const TOOL_WORDS = { food: 'Drop food', clear_food: 'Clear the food', reset: 'Reset the game', shuffle: 'Shuffle' };
    const nameOf = (id) => { const x = state.elements.find((e) => e.id === id); return x ? x.name : 'a removed element'; };
    function ruleWords(p) {
        const t = p.trigger || {};
        const when = t.type === 'daily' ? `Each day at ${t.at}` : t.type === 'when' ? `When ${t.value} ${t.op} ${t.than ?? ''}`.trim() : `Every ${t.minutes} min`;
        const what = (p.actions || []).map((a) => (a.do === 'tool' ? (TOOL_WORDS[a.name] || a.name) : a.do === 'poll' ? `${a.op} ${nameOf(a.element)}` : `${a.do} ${nameOf(a.element)}`)).join(', ');
        return `${when}: ${what}`;
    }
    function ruleForm(e, p, bodyBox, isNew) {
        p.trigger = p.trigger || { type: 'every', minutes: 30 };
        p.actions = Array.isArray(p.actions) && p.actions.length ? p.actions : [{ do: 'tool', name: 'food', args: {} }];
        // When.
        const whenBox = el('div', 'se-timer-parts');
        const paintWhen = () => {
            whenBox.textContent = '';
            const t = p.trigger;
            if (t.type === 'every') {
                t.minutes = t.minutes || 30;
                const n = numInput(t.minutes, 1, 1440, 1); n.addEventListener('input', () => { t.minutes = Math.round(Number(n.value)) || 1; });
                const unit = el('span', 'se-unit'); unit.append(n, el('small', '', { text: 'min' }));
                const f = field('Every', unit);
                f.append(chips([[5, '5 min'], [15, '15'], [30, '30'], [60, '1 hour'], [180, '3 hours']], t.minutes, (v) => { t.minutes = v; n.value = String(v); }, 'Every'));
                whenBox.append(f);
            } else if (t.type === 'daily') {
                t.at = t.at || '20:00';
                t.tz = t.tz || (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
                const at = el('input', 'se-input', { type: 'time', 'aria-label': 'At' }); at.value = t.at;
                at.addEventListener('input', () => { if (/^\d\d:\d\d$/.test(at.value)) t.at = at.value; });
                whenBox.append(field('At', at, `Your time (${t.tz}). It runs once a day, when the stage is open then.`));
            } else {
                t.op = t.op || '>='; t.cooldown_s = t.cooldown_s || 60;
                whenBox.append(bindingField('Watch', t.value || '', (v) => { t.value = v; }));
                const than = textInput(t.than ?? '', { maxlength: '40', 'aria-label': 'Than' });
                than.addEventListener('input', () => { const n = Number(than.value); t.than = than.value.trim() !== '' && Number.isFinite(n) ? n : than.value; });
                const thanField = field('Than', than);
                const sync = () => { thanField.hidden = t.op === 'set' || t.op === 'empty'; };
                whenBox.append(field('Becomes', chips([['>', 'more than'], ['>=', 'at least'], ['<', 'less than'], ['=', 'exactly'], ['set', 'there'], ['empty', 'empty or 0']], t.op, (v) => { t.op = v; sync(); }, 'Becomes')), thanField);
                whenBox.append(field('At most once in', chips([[30, '30 s'], [60, '1 min'], [300, '5 min'], [900, '15 min'], [3600, '1 hour']], t.cooldown_s, (v) => { t.cooldown_s = v; }, 'At most once in')));
                sync();
            }
        };
        bodyBox.append(field('When', chips([['every', 'Every few minutes'], ['daily', 'Each day at'], ['when', 'When a value crosses']], p.trigger.type || 'every', (v) => {
            p.trigger = v === 'every' ? { type: 'every', minutes: 30 } : v === 'daily' ? { type: 'daily', at: '20:00' } : { type: 'when', value: 'game.players', op: '>=', than: 5, cooldown_s: 300 };
            paintWhen();
        }, 'When')), whenBox);
        paintWhen();
        // What (up to four).
        const list = el('div', 'se-rule-actions');
        const others = state.elements.filter((x) => x.kind !== 'game' && x.kind !== 'rule' && x.id !== e.id);
        const polls = state.elements.filter((x) => x.kind === 'poll');
        const paintActions = () => {
            list.textContent = '';
            p.actions.forEach((a, i) => {
                const row = el('div', 'se-rule-action');
                row.append(chips([['tool', 'A game tool'], ['poll', 'A poll'], ['show', 'Show'], ['hide', 'Hide']], a.do, (v) => {
                    p.actions[i] = v === 'tool' ? { do: 'tool', name: 'food', args: {} } : v === 'poll' ? { do: 'poll', element: (polls[0] || {}).id || '', op: 'close' } : { do: v, element: (others[0] || {}).id || '' };
                    paintActions();
                }, `Action ${i + 1}`));
                if (a.do === 'tool') {
                    const name = textInput(a.name, { maxlength: '32', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Tool' });
                    name.addEventListener('input', () => { a.name = name.value.trim(); });
                    const f = field('Tool', name, 'The game\'s own name for it.');
                    const quick = el('div', 'se-chips');
                    for (const [n, w] of Object.entries(TOOL_WORDS)) { const c = el('button', 'se-chip is-small', { type: 'button', text: w }); c.addEventListener('click', () => { a.name = n; name.value = n; }); quick.append(c); }
                    f.append(quick); row.append(f);
                    if (a.name === 'food') {
                        const count = numInput((a.args && a.args.count) || 6, 1, 50, 1);
                        count.addEventListener('input', () => { a.args = { ...(a.args || {}), count: Math.round(Number(count.value)) || 6 }; });
                        row.append(field('Pellets', count));
                    }
                } else if (a.do === 'poll') {
                    if (!polls.length) row.append(el('p', 'se-hint', { text: 'Add a poll first.' }));
                    else {
                        row.append(field('Which poll', chips(polls.map((x) => [x.id, x.name]), a.element, (v) => { a.element = v; }, 'Which poll')));
                        row.append(field('Does', chips([['close', 'Close it'], ['open', 'Open it'], ['reset', 'Reset its votes']], a.op, (v) => { a.op = v; }, 'Does')));
                    }
                } else if (!others.length) row.append(el('p', 'se-hint', { text: 'Add something to show or hide first.' }));
                else row.append(field(a.do === 'show' ? 'Show' : 'Hide', chips(others.map((x) => [x.id, x.name]), a.element, (v) => { a.element = v; }, a.do)));
                if (p.actions.length > 1) {
                    const rm = el('button', 'se-btn is-quiet', { type: 'button', text: 'Remove this' });
                    rm.addEventListener('click', () => { p.actions.splice(i, 1); paintActions(); });
                    row.append(rm);
                }
                list.append(row);
            });
            if (p.actions.length < 4) {
                const add = el('button', 'se-btn', { type: 'button', text: 'And then…' });
                add.addEventListener('click', () => { p.actions.push({ do: 'tool', name: 'food', args: {} }); paintActions(); });
                list.append(add);
            }
        };
        paintActions();
        bodyBox.append(field('Does', list, 'In order, as you. Rules run while your stage is open (someone watching it).'));
        const note = textInput(p.note, { maxlength: '120', placeholder: 'Why: so the tank never goes hungry' });
        note.addEventListener('input', () => { p.note = note.value; });
        bodyBox.append(field('Note', note));
        if (isNew) return;
        // Run it now, and what it did lately.
        const runs = el('div', 'se-rule-runs');
        const paintRuns = (h) => {
            runs.textContent = '';
            const items = (h && h.history) || [];
            if (!items.length) { runs.append(el('p', 'se-hint', { text: 'It has not run yet.' })); return; }
            const ol = el('ol', 'se-rule-log');
            for (const r of items.slice(0, 5)) {
                const bad = (r.results || []).filter((x) => !x.ok);
                ol.append(el('li', bad.length ? 'is-bad' : '', { text: `${new Date(r.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })} · ${r.why === 'now' ? 'run by you' : 'on its own'}${bad.length ? ` · ${bad.map((x) => x.error || 'refused').join('; ')}` : ' · done'}` }));
            }
            runs.append(ol);
        };
        paintRuns(state.rules && state.rules[e.id]);
        const go = el('button', 'se-btn', { type: 'button', text: 'Run it now' });
        go.addEventListener('click', async () => {
            go.disabled = true;
            try { const r = await call('POST', `/elements/${e.id}/run`); paintRuns(r); flash(r.results.every((x) => x.ok) ? 'It ran.' : 'It ran; something was refused.'); } catch (err) { flash(err.message); }
            go.disabled = false;
        });
        const f = field('Lately', runs); f.append(go);
        bodyBox.append(f);
    }

    /** Style: any element's look over its kind's own (catalog cleanStyle). Folded away until wanted. */
    function styleBox(kind, p) {
        const box = el('details', 'se-more');
        box.append(el('summary', '', { text: 'Style' }));
        const body = el('div', 'se-more-body');
        const paint = () => {
            body.textContent = '';
            const s = p.style || (p.style = {});
            const pick = (label, key, options) => body.append(field(label, chips(options, s[key] ?? options[0][0], (v) => { if (v === null) delete s[key]; else s[key] = v; }, label)));
            pick('Font', 'font', [[null, 'Its own'], ['rounded', 'Rounded'], ['serif', 'Serif'], ['mono', 'Mono'], ['display', 'Display']]);
            pick('Size', 'size', [[null, 'Its own'], [0.8, 'Small'], [1.3, 'Large'], [1.7, 'Larger'], [2.4, 'Huge']]);
            pick('Weight', 'weight', [[null, 'Its own'], [400, 'Regular'], [800, 'Heavy']]);
            if (kind !== 'shape') body.append(colorField('Words', () => s.color, (v) => { if (v) s.color = v; else delete s.color; }, { clear: 'Its own' }));
            if (kind !== 'shape') {
                body.append(colorField('Backing', () => s.bg, (v) => { if (v) s.bg = v; else delete s.bg; }, { clear: 'Its own' }));
                pick('Backing shows', 'bg_opacity', [[null, 'Its own'], [0, 'None'], [0.25, 'Light'], [0.6, 'Strong'], [0.9, 'Solid']]);
            }
            body.append(colorField('Border', () => s.border, (v) => { if (v) s.border = v; else delete s.border; }, { clear: 'None' }));
            pick('Border width', 'border_width', [[null, 'Its own'], [1, 'Thin'], [2, 'Medium'], [4, 'Thick']]);
            pick('Corners', 'radius', [[null, 'Its own'], [0, 'Square'], [6, 'Soft'], [16, 'Round'], [40, 'Pill']]);
            pick('Room inside', 'padding', [[null, 'Its own'], [0.2, 'Tight'], [0.6, 'Roomy'], [1.1, 'Airy']]);
            pick('Shadow', 'shadow', [[null, 'Its own'], [true, 'Lifted'], [false, 'Flat']]);
            pick('See-through', 'opacity', [[null, 'Solid'], [0.85, 'A little'], [0.6, 'Half'], [0.35, 'Faint']]);
            if (kind !== 'shape' && kind !== 'image') pick('Align', 'align', [[null, 'Its own'], ['left', 'Left'], ['center', 'Centre'], ['right', 'Right']]);
            pick('How it moves', 'animation', [[null, 'Still'], ['fade', 'Fades in'], ['pop', 'Pops in'], ['slide', 'Slides in'], ['pulse', 'Pulses'], ['float', 'Floats'], ['glow', 'Glows']]);
            const reset = el('button', 'se-btn is-quiet', { type: 'button', text: 'Back to its own look' });
            reset.addEventListener('click', () => { delete p.style; paint(); });
            body.append(reset);
        };
        paint();
        box.append(body);
        if (p.style && Object.keys(p.style).length) box.open = true;
        return box;
    }

    /** Its own place on phones (a video under 560 px wide): a second box, from the first. */
    function phoneBox(e, draft) {
        const wrap = el('div', 'se-field');
        const r = el('div', 'se-row');
        const slot = el('div');
        const paint = () => { slot.textContent = ''; if (draft.place.phone) slot.append(placeBox(e, draft, 'phone')); };
        r.append(el('span', 'se-label', { text: 'Somewhere else on phones' }), toggle(!!draft.place.phone, 'Somewhere else on phones', (on) => {
            if (on) draft.place.phone = { ...(draft.place.overlay || {}) }; else delete draft.place.phone;
            paint();
        }));
        wrap.append(r, el('small', 'se-hint', { text: 'A phone shows the video small: give it a bigger box, or move it out of the thumb\'s way.' }), slot);
        paint();
        return wrap;
    }

    /** Show it only while a live value says so (place.when). */
    function whenBox(draft) {
        const wrap = el('div', 'se-field');
        const slot = el('div', 'se-when');
        const paint = () => {
            slot.textContent = '';
            const w = draft.place.when;
            if (!w) return;
            slot.append(bindingField('While', w.value, (v) => { w.value = v; }));
            const than = textInput(w.than ?? '', { maxlength: '40', 'aria-label': 'Than' });
            than.addEventListener('input', () => { const n = Number(than.value); w.than = than.value.trim() !== '' && Number.isFinite(n) ? n : than.value; });
            const thanField = field('Than', than);
            const sync = () => { thanField.hidden = w.op === 'set' || w.op === 'empty'; };
            slot.append(field('Is', chips([['>', 'more than'], ['>=', 'at least'], ['<', 'less than'], ['=', 'exactly'], ['!=', 'not'], ['set', 'there'], ['empty', 'empty or 0']], w.op || '>', (v) => { w.op = v; sync(); }, 'Is')), thanField);
            sync();
        };
        wrap.append(el('span', 'se-label', { text: 'Show it' }), chips([[false, 'Always'], [true, 'Only while…']], !!draft.place.when, (v) => {
            if (v) draft.place.when = draft.place.when || { value: 'game.players', op: '>', than: 0 }; else delete draft.place.when;
            paint();
        }, 'Show it'), slot);
        paint();
        return wrap;
    }

    /** Place: the element's box on a 16:9 picture of the video; drag it, resize it from its corner. */
    function placeBox(e, draft, key = 'overlay') {
        const o = draft.place[key] = { x: 0.03, y: 0.04, w: 0.25, h: 0.1, ...(draft.place[key] || {}) };
        const f = el('div', 'se-field');
        f.append(el('span', 'se-label', { text: key === 'phone' ? 'Place on a phone' : 'Place on the video' }));
        const box = el('div', 'se-place', { 'aria-label': 'Drag to move; drag the corner to resize' });
        for (const other of state.elements) {
            if (other.id === e.id || other.kind === 'game' || !other.place || !other.place.overlay) continue;
            const g = el('div', 'se-place-other', { title: other.name });
            const q = other.place.overlay;
            Object.assign(g.style, { left: `${q.x * 100}%`, top: `${q.y * 100}%`, width: `${q.w * 100}%`, height: `${q.h * 100}%` });
            box.append(g);
        }
        const me = el('div', 'se-place-me', { tabindex: '0', role: 'slider', 'aria-label': `${draft.name}: where it sits`, 'aria-valuetext': '' });
        const grip = el('span', 'se-place-grip', { 'aria-hidden': 'true' });
        me.append(el('span', '', { text: draft.name || '' }), grip);
        box.append(me);
        const paint = () => {
            Object.assign(me.style, { left: `${o.x * 100}%`, top: `${o.y * 100}%`, width: `${o.w * 100}%`, height: `${o.h * 100}%` });
            me.setAttribute('aria-valuetext', `${Math.round(o.x * 100)}% from the left, ${Math.round(o.y * 100)}% from the top, ${Math.round(o.w * 100)}% wide`);
        };
        paint();
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        let drag = null;
        me.addEventListener('pointerdown', (ev) => {
            const r = box.getBoundingClientRect();
            drag = { resize: ev.target === grip, sx: ev.clientX, sy: ev.clientY, o: { ...o }, w: r.width, h: r.height };
            me.setPointerCapture(ev.pointerId); ev.preventDefault();
        });
        me.addEventListener('pointermove', (ev) => {
            if (!drag) return;
            const dx = (ev.clientX - drag.sx) / drag.w; const dy = (ev.clientY - drag.sy) / drag.h;
            if (drag.resize) { o.w = clamp(drag.o.w + dx, 0.04, 1 - o.x); o.h = clamp(drag.o.h + dy, 0.03, 1 - o.y); }
            else { o.x = clamp(drag.o.x + dx, 0, 1 - o.w); o.y = clamp(drag.o.y + dy, 0, 1 - o.h); }
            paint();
        });
        const end = () => { drag = null; };
        me.addEventListener('pointerup', end); me.addEventListener('pointercancel', end);
        me.addEventListener('keydown', (ev) => {
            const step = ev.shiftKey ? 0.05 : 0.01;
            const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[ev.key];
            if (!mv) return;
            ev.preventDefault();
            o.x = clamp(o.x + mv[0], 0, 1 - o.w); o.y = clamp(o.y + mv[1], 0, 1 - o.h); paint();
        });
        if (key === 'phone') box.classList.add('is-phone');
        f.append(box, el('small', 'se-hint', { text: 'Drag it; drag its corner to size it. Arrow keys move it too.' }));
        if (key === 'phone') return f;
        const sw = el('div', 'se-row');
        sw.append(el('span', 'se-label', { text: 'Over the video on Live' }), toggle(draft.place.on_stream !== false, 'Over the video on Live', (v) => { draft.place.on_stream = v; }));
        f.append(sw);
        return f;
    }

    /** Where the game's buttons sit over the video (props.controls): along the top, the bottom, or where the owner drags them. */
    function controlsBox(e, p) {
        const wrap = el('div', 'se-field');
        const slot = el('div');
        const meta = state.game_meta || {};
        const c = p.controls && typeof p.controls === 'object' ? p.controls : (meta.controls || {});
        const which = c.bar && typeof c.bar === 'object' ? 'own' : (c.bar === 'bottom' ? 'bottom' : 'top');
        // How the game shows on a phone by default (12-12, plan 10j): kept with the buttons' place (controls.phone).
        let phone = c.phone === 'faint' || c.phone === 'off' ? c.phone : 'full';
        const withPhone = (o) => { const out = { ...o }; if (phone === 'full') delete out.phone; else out.phone = phone; return out; };
        const paint = (k) => {
            slot.textContent = '';
            if (k !== 'own') { p.controls = withPhone({ bar: k }); return; }
            p.controls = withPhone(c.bar && typeof c.bar === 'object' ? { ...c } : { bar: { x: 0.5, y: 0.8 }, you: { x: 0.14, y: 0.66 } });
            slot.append(dragPieces(e, p.controls));
        };
        const pickPhone = (v) => { phone = v; p.controls = withPhone(p.controls && typeof p.controls === 'object' ? p.controls : { ...c, bar: c.bar || 'top' }); };
        wrap.append(el('span', 'se-label', { text: 'The game\'s buttons' }),
            chips([['top', 'Along the top'], ['bottom', 'Along the bottom'], ['own', 'Where I put them']], which, paint, 'The game\'s buttons'),
            el('small', 'se-hint', { text: 'Play, Leave, your tools and each viewer\'s own card. Keep them off where the action is.' }), slot,
            el('span', 'se-label', { text: 'On a phone' }),
            chips([['full', 'Full'], ['faint', 'Faint'], ['off', 'Hidden']], phone, pickPhone, 'How the game shows on a phone'),
            el('small', 'se-hint', { text: 'A phone\'s picture is small: faint lets the stream show through, hidden leaves only the buttons. Each viewer can still change it.' }));
        if (which === 'own') paint('own');
        return wrap;
    }
    /** The bar and the viewer's card as two pills on a picture of the video: drag them (they snap to the edges and the middle). */
    function dragPieces(e, ctl) {
        const box = el('div', 'se-place se-pieces', { 'aria-label': 'Drag the buttons and the viewer\'s card' });
        for (const other of state.elements) {
            if (other.kind === 'game' || other.kind === 'rule' || !other.place || !other.place.overlay) continue;
            const g = el('div', 'se-place-other', { title: other.name });
            const q = other.place.overlay;
            Object.assign(g.style, { left: `${q.x * 100}%`, top: `${q.y * 100}%`, width: `${q.w * 100}%`, height: `${q.h * 100}%` });
            box.append(g);
        }
        const clamp = (v) => Math.max(0, Math.min(1, v));
        const paints = [];
        if (typeof ResizeObserver === 'function') new ResizeObserver(() => { for (const p of paints) p(); }).observe(box);
        const snap = (v, marks) => { const m = marks.find((k) => Math.abs(k - v) < 0.035); return m === undefined ? Math.round(v * 1000) / 1000 : m; };
        for (const [key, words, def] of [['bar', 'Buttons', { x: 0.5, y: 0.8 }], ['you', 'Viewer\'s card', { x: 0.14, y: 0.66 }]]) {
            const pt = ctl[key] = { ...def, ...(ctl[key] && typeof ctl[key] === 'object' ? ctl[key] : {}) };
            const pill = el('div', `se-piece is-${key}`, { tabindex: '0', role: 'slider', 'aria-label': `${words}: where they sit`, text: words });
            // Kept whole inside the picture, as the overlay keeps the real ones inside the video.
            const paint = () => {
                const W = box.clientWidth; const H = box.clientHeight;
                const pw = pill.offsetWidth; const ph = pill.offsetHeight;
                if (W && H) Object.assign(pill.style, { left: `${Math.max(4, Math.min(W - pw - 4, pt.x * W - pw / 2))}px`, top: `${Math.max(4, Math.min(H - ph - 4, pt.y * H - ph / 2))}px` });
                pill.setAttribute('aria-valuetext', `${Math.round(pt.x * 100)}% from the left, ${Math.round(pt.y * 100)}% from the top`);
            };
            paints.push(paint);
            let drag = null;
            pill.addEventListener('pointerdown', (ev) => {
                const r = box.getBoundingClientRect();
                drag = { sx: ev.clientX, sy: ev.clientY, p: { ...pt }, w: r.width, h: r.height };
                pill.setPointerCapture(ev.pointerId); ev.preventDefault();
            });
            pill.addEventListener('pointermove', (ev) => {
                if (!drag) return;
                pt.x = snap(clamp(drag.p.x + (ev.clientX - drag.sx) / drag.w), [0, 0.5, 1]);
                pt.y = snap(clamp(drag.p.y + (ev.clientY - drag.sy) / drag.h), [0, 1]);
                paint();
            });
            const end = () => { drag = null; };
            pill.addEventListener('pointerup', end); pill.addEventListener('pointercancel', end);
            pill.addEventListener('keydown', (ev) => {
                const step = ev.shiftKey ? 0.05 : 0.01;
                const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[ev.key];
                if (!mv) return;
                ev.preventDefault();
                pt.x = Math.round(clamp(pt.x + mv[0]) * 1000) / 1000; pt.y = Math.round(clamp(pt.y + mv[1]) * 1000) / 1000; paint();
            });
            box.append(pill);
        }
        const f = el('div', 'se-field');
        f.append(box, el('small', 'se-hint', { text: 'Drag each one; they stay inside the video, for every viewer. Arrow keys move them too.' }));
        return f;
    }

    // ── A game: Rules, Look, Code ────────────────────────────────────────────────────────────────────────────────
    function openGame(e, draft, tab, card, head, bodyBox, err) {
        const p = draft.props;
        p.settings = { max_players: 40, tap_ms: 250, guests: true, tape: true, ...(p.settings || {}) };
        p.styles = p.styles || {};
        const tabs = el('div', 'se-tabs', { role: 'tablist' });
        const panes = {};
        const pick = (name) => { for (const b of tabs.children) b.setAttribute('aria-selected', String(b.dataset.tab === name)); for (const [k, pane] of Object.entries(panes)) pane.hidden = k !== name; };
        for (const [k, w] of [['rules', 'Rules'], ['look', 'Look'], ['sound', 'Sound'], ['code', 'Code'], ...(e.id && state.gallery ? [['share', 'Share']] : [])]) {
            const b = el('button', 'se-tab', { type: 'button', role: 'tab', 'data-tab': k, text: w });
            b.addEventListener('click', () => pick(k));
            tabs.append(b);
            panes[k] = el('div', 'se-pane', { role: 'tabpanel' });
        }
        // Rules
        const players = numInput(p.settings.max_players, 1, 200, 1); players.addEventListener('input', () => { p.settings.max_players = Number(players.value); });
        const pace = numInput(p.settings.tap_ms, 100, 10000, 50); pace.addEventListener('input', () => { p.settings.tap_ms = Number(pace.value); });
        const guests = el('div', 'se-row'); guests.append(el('span', 'se-label', { text: 'Guests play too (signed out; their progress is not kept)' }), toggle(p.settings.guests !== false, 'Guests play too', (v) => { p.settings.guests = v; }));
        // The stage on tape (server/stage/tape.js): the stream's recordings on OpenVibe.Video play the game too.
        const taped = el('div', 'se-row'); taped.append(el('span', 'se-label', { text: 'In your stream\'s recordings too (the game plays over the video)' }), toggle(p.settings.tape !== false, 'In your stream\'s recordings too', (v) => { p.settings.tape = v; }));
        const reset = el('button', 'se-btn is-quiet', { type: 'button', text: 'Start the world again' });
        reset.addEventListener('click', async () => {
            if (!reset.dataset.sure) { reset.dataset.sure = '1'; reset.textContent = 'Everyone leaves the game (progress is kept). Sure?'; return; }
            try { await call('POST', '/reset'); flash('The world starts again.'); reset.textContent = 'Done'; } catch (ex) { flash(ex.message); }
        });
        // Where it plays: the whole video, or one part (a camera of a grid), dragged like any element's place.
        const areaBox = el('div', 'se-field');
        const areaSlot = el('div');
        const AREAS = { whole: { x: 0, y: 0, w: 1, h: 1 }, tl: { x: 0, y: 0, w: 0.5, h: 0.5 }, tr: { x: 0.5, y: 0, w: 0.5, h: 0.5 }, bl: { x: 0, y: 0.5, w: 0.5, h: 0.5 }, br: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 } };
        const now = draft.place && draft.place.overlay;
        const which = !now || (now.w >= 0.999 && now.h >= 0.999) ? 'whole' : (Object.keys(AREAS).find((k) => k !== 'whole' && Math.abs(AREAS[k].x - now.x) < 0.01 && Math.abs(AREAS[k].y - now.y) < 0.01 && Math.abs(AREAS[k].w - now.w) < 0.01 && Math.abs(AREAS[k].h - now.h) < 0.01) || 'own');
        const paintArea = (k) => {
            areaSlot.textContent = '';
            if (k === 'own') { draft.place.overlay = { x: 0.05, y: 0.05, w: 0.6, h: 0.6, ...(draft.place.overlay && draft.place.overlay.w < 1 ? draft.place.overlay : {}) }; areaSlot.append(placeBox(e, draft)); return; }
            draft.place.overlay = { ...AREAS[k] };
        };
        areaBox.append(el('span', 'se-label', { text: 'Plays over' }), chips([['whole', 'The whole video'], ['tl', 'Top left'], ['tr', 'Top right'], ['bl', 'Bottom left'], ['br', 'Bottom right'], ['own', 'A part I drag']], which, paintArea, 'Plays over'),
            el('small', 'se-hint', { text: 'A stream of several cameras in a grid: keep the game to the one with the tank. Taps elsewhere reach the video.' }), areaSlot);
        if (which === 'own') paintArea('own');
        panes.rules.append(areaBox, controlsBox(e, p), el('div', 'se-pair'), guests, taped, reset);
        panes.rules.querySelector('.se-pair').append(field('Players at once', players), field('Fastest taps (ms apart)', pace));
        // The game's own options (its meta.options): drawn from its schema, grouped, each kept as set.
        const meta = state.game_meta || null;
        p.options = p.options && typeof p.options === 'object' ? p.options : {};
        if (meta && meta.options && meta.options.length) panes.rules.append(optionsEditor(meta.options, p.options, () => { lookRefresh(); }));
        // Look: a sprite sheet for each style the game names.
        panes.look.append(el('p', 'se-sub', { text: 'Each character is drawn for you (as the game draws it, a shrimp, a shape, an emoji or your own drawing) in a look you pick, or plays a sprite sheet: one row per moment (idle, swim, settle), frames left to right, all one size. One picture works too: it swims. A pack loads them all at once (Add, A pack).' }));
        // 12-12 (Maticus): how many of the game's looks are used, every look it keeps (a pack's too, even when the game's list
        // does not name it), and a way to rename or delete each.
        const MAX_LOOKS = 48;
        // With no stream under it (the play page, the preview above): the game's own background or one picked here (12-12).
        const BACKDROP_CHOICES = [['', 'The game\'s own'], ['tank', 'Tank'], ['sky', 'Sky'], ['space', 'Space'], ['grass', 'Grass'], ['night', 'Night'], ['plain', 'Plain']];
        panes.look.append(field('Background with no stream under it', chips(BACKDROP_CHOICES, p.backdrop || '', (v) => { if (v) p.backdrop = v; else delete p.backdrop; }, 'Background')));
        const lookCount = el('p', 'se-look-count', { 'aria-live': 'polite' });
        const lookList = el('div', 'se-looks');
        panes.look.append(lookCount, lookList);
        const listField = () => ((state.game_meta || {}).options || []).find((x) => x.type === 'list' && x.styles) || null;
        const listRows = () => { const f = listField(); if (!f) return null; return Array.isArray(p.options[f.key]) ? p.options[f.key] : (f.default || []); };
        const setRows = (rows) => { const f = listField(); if (f) p.options[f.key] = rows; };
        function lookTools(key) {
            const row = el('div', 'se-look-tools');
            const ren = el('button', 'se-btn is-quiet', { type: 'button', text: 'Rename' });
            const del = el('button', 'se-btn is-quiet se-look-del', { type: 'button', text: 'Delete' });
            ren.addEventListener('click', () => {
                const input = textInput(key, { maxlength: '24', 'aria-label': `A new name for ${key}`, spellcheck: 'false' });
                const ok = el('button', 'se-btn', { type: 'button', text: 'Rename' });
                const note = el('small', 'se-hint');
                row.textContent = ''; row.append(input, ok, note);
                input.focus();
                const go = () => {
                    const to = String(input.value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
                    if (!to || to === key) { lookRefresh(); return; }
                    if (p.styles[to]) { note.textContent = 'That name is taken.'; return; }
                    p.styles[to] = p.styles[key]; delete p.styles[key];
                    const rows = listRows(); if (rows) setRows(rows.map((r) => (r && r.key === key ? { ...r, key: to } : r)));
                    lookRefresh();
                };
                ok.addEventListener('click', go);
                input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } if (ev.key === 'Escape') lookRefresh(); });
            });
            del.addEventListener('click', () => {
                // A look the game itself uses says so before it goes (12-12, plan 10m C): its code names it, its list of
                // characters has it, or it has its own art.
                if (!del.dataset.sure) {
                    const where = [];
                    const src = String((typeof code !== 'undefined' && code && code.value) || e.code || '');
                    if (src && new RegExp(`['"\`]${key}['"\`]`).test(src)) where.push('its code names it');
                    const gm = state.game_meta || {};
                    if (Array.isArray(gm.styles) && gm.styles.includes(key)) where.push('it is in its list');
                    if (gm.art && gm.art[key]) where.push('it has its own art');
                    del.dataset.sure = '1';
                    del.textContent = where.length ? `The game uses it (${where.join(', ')}): delete anyway?` : 'Delete it: tap again';
                    return;
                }
                delete p.styles[key];
                const rows = listRows(); if (rows) setRows(rows.filter((r) => !(r && r.key === key)));
                lookRefresh();
            });
            // A copy to tweak (12-12, Maticus: a colour variant in one tap): the same look under the next free name, its row
            // in the game's list beside it.
            const dup = el('button', 'se-btn is-quiet', { type: 'button', text: 'Duplicate' });
            dup.disabled = Object.keys(p.styles).length >= MAX_LOOKS;
            if (dup.disabled) dup.title = `A game keeps at most ${MAX_LOOKS} looks`;
            dup.addEventListener('click', () => {
                if (Object.keys(p.styles).length >= MAX_LOOKS) return;
                const base = key.replace(/\d+$/, '').slice(0, 21) || 'look';
                let n = 2;
                while (p.styles[`${base}${n}`]) n++;
                const to = `${base}${n}`;
                p.styles[to] = JSON.parse(JSON.stringify(p.styles[key] || {}));
                const rows = listRows();
                if (rows) {
                    const r = rows.find((x) => x && x.key === key) || {};
                    setRows([...rows, { ...r, key: to, ...(r.label ? { label: `${String(r.label).replace(/\s+\d+$/, '')} ${n}`.slice(0, 40) } : {}) }]);
                }
                lookRefresh();
            });
            row.append(ren, dup, del);
            return row;
        }
        function lookRefresh() {
            lookList.textContent = '';
            p.styles = p.styles || {};
            const shown = stylesOf(p);
            const keys = new Set(shown.map((s) => s.key));
            const all = [...shown, ...Object.keys(p.styles).filter((k) => !keys.has(k)).map((k) => ({ key: k, label: k }))];
            for (const st of all) { const card = styleCard(st.key, p, st); card.append(lookTools(st.key)); lookList.append(card); }
            const n = Object.keys(p.styles).length;
            lookCount.textContent = `${n} / ${MAX_LOOKS} looks`;
            lookCount.classList.toggle('is-full', n >= MAX_LOOKS);
        }
        lookRefresh();
        // Sound: each event the game says it sends (meta.events), a sound and how loud.
        p.sounds = p.sounds || {};
        const soundBox = el('div', 'se-looks');
        panes.sound.append(el('p', 'se-sub', { text: 'Viewers hear these as they happen, once they tap the stream. The stream has a Sound switch for anyone who wants quiet.' }), soundBox);
        function soundRefresh() {
            soundBox.textContent = '';
            const events = { ...((state.game_meta && state.game_meta.events) || {}) };
            for (const k of Object.keys(p.sounds)) if (!events[k]) events[k] = k;
            if (!Object.keys(events).length) { soundBox.append(el('p', 'se-hint', { text: 'This game says no events. A game lists them in meta.events.' })); return; }
            for (const [ev, words] of Object.entries(events)) {
                const card = el('div', 'se-style se-sound-card');
                card.append(el('strong', 'se-style-name is-plain', { text: words }), el('small', 'se-hint', { text: ev }));
                const cur = p.sounds[ev] || null;
                const opts = [['', 'None'], ...sounds().map((a) => [a.id, a.name])];
                card.append(field('Sound', chips(opts, cur ? cur.asset : '', (id) => {
                    if (!id) delete p.sounds[ev];
                    else { const a = sounds().find((x) => x.id === id); p.sounds[ev] = { asset: id, ext: extOf(a), volume: (p.sounds[ev] && p.sounds[ev].volume) ?? 0.8 }; playSound(a.url, p.sounds[ev].volume); }
                    soundRefresh();
                }, `${words}: sound`)));
                if (cur) {
                    card.append(field('How loud', chips([[0.3, 'Quiet'], [0.6, 'Medium'], [0.9, 'Loud']], [0.3, 0.6, 0.9].reduce((b, v) => (Math.abs(v - cur.volume) < Math.abs(b - cur.volume) ? v : b), 0.6), (v) => {
                        cur.volume = v; const a = sounds().find((x) => x.id === cur.asset); if (a) playSound(a.url, v);
                    }, `${words}: how loud`)));
                }
                soundBox.append(card);
            }
            if (!sounds().length) soundBox.append(el('p', 'se-hint', { text: 'Upload a short sound first (MP3, OGG or WAV, up to 512 KB).' }));
            soundBox.append(uploadButton('Upload a sound', async () => { await load(); soundRefresh(); }));
        }
        soundRefresh();
        // Code
        const code = el('textarea', 'se-input se-code', { rows: '18', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'The game\'s code' });
        code.value = e.code || '';
        // What the box held when it opened (its own code, or the template's): only a change from that is saved as code.
        let base = e.code || '';
        const codeNote = el('p', 'se-sub', { role: 'status' });
        if (!e.code) {
            codeNote.textContent = 'This game runs its template. Make it yours: change the code below and save.';
            call('GET', `/templates/${encodeURIComponent(p.template || 'shrimp-quest')}`).then((t) => { if (!code.value) { code.value = t.code; base = t.code; } }).catch(() => {});
        }
        const tryIt = el('button', 'se-btn', { type: 'button', text: 'Try it' });
        // Try it: pretend viewers play the code in the sandbox for ten seconds; the recording plays here, and nothing
        // reaches the stream until Save.
        const replay = el('div', 'se-replay');
        replay.hidden = true;
        // Try with 20: a stream-sized crowd (dev mode, 12-10), to see the game hold up and how long a step takes.
        const tryCrowd = el('button', 'se-btn is-quiet', { type: 'button', text: 'Try with 20' });
        const tryWith = async (players) => {
            codeNote.textContent = players > 3 ? `${players} pretend viewers are playing it in the sandbox…` : 'Pretend viewers are playing it in the sandbox…';
            tryIt.disabled = true; tryCrowd.disabled = true;
            try {
                const r = await call('POST', '/play', { code: code.value, players });
                codeNote.textContent = playedText(r);
                if (r.frames && r.frames.length) showReplay(replay, r);
            } catch (ex) { codeNote.textContent = ex.message; } finally { tryIt.disabled = false; tryCrowd.disabled = false; }
        };
        tryIt.addEventListener('click', () => tryWith(3));
        tryCrowd.addEventListener('click', () => tryWith(20));
        const back = el('button', 'se-btn is-quiet', { type: 'button', text: 'Back to the template' });
        back.addEventListener('click', async () => { try { await call('PATCH', `/elements/${e.id}`, { code: null }); closeSheet(); await load(); reloadPreview(); flash('Back to the template.'); } catch (ex) { flash(ex.message); } });
        const codeActions = el('div', 'se-actions is-left'); codeActions.append(tryIt, tryCrowd, ...(e.code ? [back] : []));
        // Earlier versions: what each change replaced (the last 20); Look puts one in the box, Restore makes it the game.
        const hist = el('details', 'se-more se-history');
        hist.append(el('summary', '', { text: 'Earlier versions' }));
        const hbody = el('div', 'se-more-body');
        hist.append(hbody);
        hist.addEventListener('toggle', async () => {
            if (!hist.open || hbody.dataset.loaded) return;
            hbody.dataset.loaded = '1';
            hbody.textContent = '';
            try {
                const r = await call('GET', `/elements/${e.id}/versions`);
                if (!r.versions.length) { hbody.append(el('p', 'se-hint', { text: 'None yet: each time you save new code, the code it replaces is kept here.' })); return; }
                for (const v of r.versions) {
                    const row = el('div', 'se-version');
                    row.append(el('span', 'se-version-words', { text: `Version ${v.revision} · ${Math.max(1, Math.round(v.size / 1024))} KB · ${new Date(v.saved_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` }));
                    const look = el('button', 'se-btn is-quiet', { type: 'button', text: 'Look' });
                    look.addEventListener('click', async () => { try { const x = await call('GET', `/elements/${e.id}/versions/${v.revision}`); code.value = x.code; codeNote.textContent = `Version ${v.revision} is in the box: Try it, then Save to use it.`; code.focus(); } catch (ex) { flash(ex.message); } });
                    const restore = el('button', 'se-btn', { type: 'button', text: 'Restore' });
                    restore.addEventListener('click', async () => {
                        if (!restore.dataset.sure) { restore.dataset.sure = '1'; restore.textContent = 'Restore it? A new world'; return; }
                        try { await call('POST', `/elements/${e.id}/versions/${v.revision}/restore`); closeSheet(); await load(); reloadPreview(); flash(`Version ${v.revision} is your game again.`); } catch (ex) { flash(ex.message); }
                    });
                    row.append(look, restore);
                    hbody.append(row);
                }
            } catch (ex) { hbody.append(el('p', 'se-error', { text: ex.message })); }
        });
        // The recording, what happened and Try sit together above the code (UI note #467, 12-10: on a phone the result was
        // under a tall editor, below the fold after a try).
        if (e.firstSave && !codeNote.textContent) codeNote.textContent = 'Not on your stream yet: Try it, then Save to put it on.';
        const uses = usesText(e.modules);
        panes.code.append(replay, codeNote, codeActions, code, ...(e.id ? [hist] : []), ...(uses ? [el('p', 'se-sub se-uses', { text: uses })] : []), robotCodeHelp(), el('p', 'se-sub', { text: 'The game API, the view and sprite sheets: openvibe.bot/docs/stage. Saving new code starts a new world.' }));
        // Share: the saved game on OpenVibe.Design's gallery, as you; pretend viewers play it first.
        if (panes.share) {
            const listingUrl = (id) => `${state.gallery.listing_base}${encodeURIComponent(id)}`;
            const sName = textInput(e.name || '', { maxlength: '80', 'aria-label': 'Its name on the gallery' });
            const sLine = el('textarea', 'se-input', { rows: '3', maxlength: '500', 'aria-label': 'What it is' });
            const sNote = el('p', 'se-sub', { role: 'status' });
            const sBtn = el('button', 'se-btn is-primary', { type: 'button', text: 'Share it' });
            const linkTo = (id) => { const a = el('a', '', { href: listingUrl(id), rel: 'noopener', target: '_blank', text: 'See it on the gallery' }); sNote.append(' ', a); };
            if (e.gallery_listing_id) { sBtn.textContent = 'Shared'; sBtn.disabled = true; sNote.textContent = 'This version is on the gallery. Save new code to share a new version.'; linkTo(e.gallery_listing_id); }
            sBtn.addEventListener('click', async () => {
                sBtn.disabled = true;
                sNote.textContent = 'Pretend viewers are playing it first…';
                try {
                    const r = await call('POST', '/share', { name: sName.value, description: sLine.value });
                    sBtn.textContent = 'Shared';
                    sNote.textContent = 'Shared, free, crediting you.';
                    linkTo(r.listing.id);
                    e.gallery_listing_id = r.listing.id;
                } catch (ex) { sNote.textContent = ex.message; sBtn.disabled = false; }
            });
            const sActs = el('div', 'se-actions is-left');
            sActs.append(sBtn);
            panes.share.append(
                el('p', 'se-sub', { text: 'Put this game on OpenVibe.Design\'s gallery, free, with its characters, pictures and sounds. Anyone can watch it played and use it on their stream; what they change and share back credits you. It shares the saved game: save your changes first.' }),
                field('Name', sName), field('What it is', sLine, 'A line or two: what viewers do, what you do.'), sNote, sActs,
                ...(e.remix_of ? [el('p', 'se-hint', { text: 'It came from the gallery: sharing it names the game it came from.' })] : []),
            );
        }
        bodyBox.append(tabs, ...Object.values(panes));
        pick(tab || 'rules');
        const actions = el('div', 'se-actions');
        const go = el('button', 'se-btn is-primary', { type: 'button', text: 'Save' });
        go.addEventListener('click', async () => {
            go.disabled = true; err.hidden = true;
            const body = { name: draft.name, props: p, visible: draft.visible, place: draft.place, ...(e.firstSave ? { enabled: true } : {}) };
            const changedCode = !!code.value.trim() && code.value !== base;
            if (changedCode) body.code = code.value;
            try { await call('PATCH', `/elements/${e.id}`, body); closeSheet(); await load(); reloadPreview(); flash(e.firstSave ? 'Saved: your game is on your stream.' : changedCode ? 'Saved: the new code is running.' : 'Saved.'); } catch (ex) { err.textContent = ex.message; err.hidden = false; go.disabled = false; }
        });
        actions.append(removeButton(e), go);
        card.append(head, bodyBox, err, actions);
        show(card);
    }
    /** The game's characters: its list option marked styles (as edited now), else its meta's styles, else the old three. */
    function stylesOf(p) {
        const meta = state.game_meta || {};
        const f = (meta.options || []).find((x) => x.type === 'list' && x.styles);
        if (f) {
            const rows = Array.isArray(p.options && p.options[f.key]) ? p.options[f.key] : f.default || [];
            const out = rows.filter((r) => r && r.key).map((r) => ({ key: String(r.key).toLowerCase().replace(/[^a-z0-9_-]/g, ''), label: r.label || r.key, color: r.color }));
            if (out.length) return out;
        }
        const names = (meta.styles && meta.styles.length ? meta.styles : Object.keys(p.styles || {}));
        return (names.length ? names : ['red', 'blue', 'gold']).map((k) => ({ key: k, label: k }));
    }

    // ── A game's options, from its schema (server/stage/catalog.js cleanOptionSchema) ────────────────────────────
    const SWATCHES = ['#e0533f', '#e0843f', '#e0b43f', '#4fbf6a', '#3fbfb0', '#3f7fe0', '#9a6fe0', '#e06fae', '#e8e4dc', '#c98a4b', '#3a3a40', '#ffffff'];
    function optionInput(f, get, set) {
        const v = get();
        if (f.type === 'number' || f.type === 'integer') {
            const i = numInput(v ?? f.default ?? f.min, f.min, f.max, f.step || (f.type === 'integer' ? 1 : 0.01));
            i.addEventListener('input', () => { const n = Number(i.value); if (Number.isFinite(n)) set(f.type === 'integer' ? Math.round(n) : n); });
            if (!f.unit) return i;
            const w = el('span', 'se-unit'); w.append(i, el('small', '', { text: f.unit })); return w;
        }
        if (f.type === 'boolean') return toggle(v ?? f.default ?? false, f.label, (on) => { set(on); });
        if (f.type === 'text') { const i = textInput(v ?? f.default ?? '', { maxlength: String(f.max_length || 40) }); i.addEventListener('input', () => set(i.value)); return i; }
        if (f.type === 'choice') return chips(f.choices.map((c) => [c.value, c.label]), v ?? f.default, (x) => set(x), f.label);
        if (f.type === 'color') {
            const w = el('div', 'se-colors');
            const hex = textInput(v ?? f.default ?? '#ffffff', { maxlength: '7', spellcheck: 'false', 'aria-label': `${f.label}: hex` });
            const dot = el('span', 'se-color-now', { 'aria-hidden': 'true' });
            const paint = (c) => { dot.style.background = /^#[0-9a-fA-F]{6}$/.test(c) ? c : 'transparent'; };
            paint(hex.value);
            hex.addEventListener('input', () => { if (/^#[0-9a-fA-F]{6}$/.test(hex.value)) { set(hex.value); paint(hex.value); } });
            const row = el('div', 'se-swatches', { role: 'radiogroup', 'aria-label': f.label });
            for (const c of SWATCHES) {
                const b = el('button', 'se-swatch', { type: 'button', role: 'radio', 'aria-checked': String(c === hex.value), 'aria-label': c });
                b.style.background = c;
                b.addEventListener('click', () => { hex.value = c; set(c); paint(c); for (const x of row.children) x.setAttribute('aria-checked', String(x === b)); });
                row.append(b);
            }
            w.append(row, dot, hex);
            return w;
        }
        return el('span');
    }
    function optionsEditor(schema, values, changed) {
        const box = el('div', 'se-options');
        box.append(el('h3', 'se-options-title', { text: 'Game options' }));
        const groups = new Map();
        for (const f of schema) { const g = f.group || 'Options'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(f); }
        for (const [gname, fields] of groups) {
            const sec = el('fieldset', 'se-group');
            sec.append(el('legend', '', { text: gname }));
            for (const f of fields) {
                if (f.type === 'list') { sec.append(listEditor(f, values, changed)); continue; }
                const input = optionInput(f, () => values[f.key], (v) => { values[f.key] = v; changed(); });
                if (f.type === 'boolean') { const r = el('div', 'se-row'); r.append(el('span', 'se-label', { text: f.label }), input); sec.append(r); if (f.help) sec.append(el('small', 'se-hint', { text: f.help })); }
                else sec.append(field(f.label, input, f.help));
            }
            box.append(sec);
        }
        const reset = el('button', 'se-btn is-quiet', { type: 'button', text: 'Back to the game\'s defaults' });
        reset.addEventListener('click', () => {
            if (!reset.dataset.sure) { reset.dataset.sure = '1'; reset.textContent = 'Every option back to its default. Sure?'; return; }
            for (const k of Object.keys(values)) delete values[k];
            const fresh = optionsEditor(schema, values, changed);
            box.replaceWith(fresh); changed();
        });
        box.append(reset);
        return box;
    }
    function listEditor(f, values, changed) {
        const wrap = el('div', 'se-field');
        wrap.append(el('span', 'se-label', { text: f.label }));
        if (f.help) wrap.append(el('small', 'se-hint', { text: f.help }));
        if (!Array.isArray(values[f.key])) values[f.key] = JSON.parse(JSON.stringify(f.default || []));
        const rows = values[f.key];
        const list = el('div', 'se-list-rows');
        const add = el('button', 'se-btn', { type: 'button', text: 'Add one' });
        const paint = () => {
            list.textContent = '';
            rows.forEach((row, i) => {
                const card = el('div', 'se-list-row');
                for (const x of f.fields) {
                    const input = optionInput(x, () => row[x.key], (v) => { row[x.key] = v; changed(); });
                    card.append(x.type === 'boolean' ? (() => { const r = el('div', 'se-row'); r.append(el('span', 'se-label', { text: x.label }), input); return r; })() : field(x.label, input));
                }
                const rm = el('button', 'se-btn is-quiet', { type: 'button', text: 'Remove', 'aria-label': `Remove ${row.label || row.key || i + 1}` });
                rm.disabled = rows.length <= (f.min_items || 0);
                rm.addEventListener('click', () => { rows.splice(i, 1); paint(); changed(); });
                card.append(rm);
                list.append(card);
            });
            add.disabled = rows.length >= (f.max_items || 6);
        };
        add.addEventListener('click', () => {
            const row = {};
            for (const x of f.fields) row[x.key] = x.default !== undefined ? x.default : (x.type === 'number' || x.type === 'integer' ? x.min : x.type === 'boolean' ? false : '');
            if (f.styles) { row.key = `style${rows.length + 1}`; if ('label' in row) row.label = `Shrimp ${rows.length + 1}`; }
            rows.push(row); paint(); changed();
        });
        paint();
        wrap.append(list, add);
        return wrap;
    }

    function styleCard(name, p, st = null) {
        const s = p.styles[name] = { frame_w: 64, frame_h: 64, faces: 'right', anims: { idle: { row: 0, frames: 1, fps: 6 }, swim: { row: 1, frames: 1, fps: 10 } }, ...(p.styles[name] || {}) };
        s.anims = { idle: { row: 0, frames: 1, fps: 6 }, swim: { row: 1, frames: 1, fps: 10 }, ...(s.anims || {}) };
        const card = el('div', 'se-style');
        card.append(el('strong', 'se-style-name', { text: (st && st.label) || name }));
        const prev = el('canvas', 'se-style-prev', { width: '160', height: '120', 'aria-hidden': 'true' });
        const sheetPick = el('div', 'se-pics is-pick is-small', { role: 'radiogroup', 'aria-label': `${name}: sprite sheet` });
        // Drawn (no sheet): a look, its colours and markings, every one drawn live by each viewer's browser.
        const drawn = el('div', 'se-drawn', { role: 'group', 'aria-label': `${name}: how it is drawn` });
        const art = (state.game_meta && state.game_meta.art && state.game_meta.art[name]) || null;
        const drawnFill = () => {
            drawn.textContent = '';
            const V = window.OVStage || {};
            // What it is: the game's own drawing (meta.art), the shrimp, a shape, letters or an emoji, or parts (vector art).
            const bodies = [...(art ? [['', 'The game\'s']] : []), ['shrimp', 'Shrimp'], ['shape', 'Shape'], ['glyph', 'Emoji or letters'], ['parts', 'Drawing']];
            const body = s.body || (art ? '' : 'shrimp');
            drawn.append(field('What it is', chips(bodies, body, (v) => { if (v) s.body = v; else delete s.body; drawnFill(); }, 'What it is')));
            if (s.body === 'shape') {
                drawn.append(field('Shape', chips((V.SHAPES || ['circle']).map((k) => [k, k[0].toUpperCase() + k.slice(1)]), s.shape || 'circle', (v) => { s.shape = v; }, 'Shape')));
                const eyes = el('div', 'se-row');
                eyes.append(el('span', 'se-label', { text: 'Eyes' }), toggle(s.eyes !== false, 'Eyes', (on) => { s.eyes = on; }));
                drawn.append(eyes);
            }
            if (s.body === 'glyph') {
                const gi = textInput(s.glyph || '', { maxlength: '8', placeholder: 'An emoji or a letter or two', 'aria-label': 'Emoji or letters' });
                gi.addEventListener('input', () => { s.glyph = gi.value.trim() || undefined; });
                drawn.append(field('Emoji or letters', gi));
            }
            if (s.body === 'parts') {
                // Vector parts, as JSON (your agent writes them: openvibe.bot/docs/stage.md#parts-vector-art).
                const ta = el('textarea', 'se-input se-code', { rows: '8', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Parts' });
                ta.value = JSON.stringify(s.parts || (art && art.parts) || [{ p: 'ellipse', x: 0, y: 0, w: 1.8, h: 1.2, c: 'body', line: 0.05, lc: 'dark' }, { p: 'circle', x: 0.55, y: -0.15, r: 0.18, c: 'white', blink: true }, { p: 'circle', x: 0.6, y: -0.12, r: 0.09, c: 'eye', blink: true }], null, 1);
                const note = el('small', 'se-hint', { role: 'status', text: 'Ellipses, circles, boxes, triangles, polygons, lines and arcs in a box from -1 to 1, facing right. Ask your agent for one: the guide is openvibe.bot/docs/stage.md.' });
                ta.addEventListener('input', () => {
                    try { const v = JSON.parse(ta.value); if (!Array.isArray(v)) throw new Error('a list'); s.parts = v; note.textContent = `${v.length} part${v.length === 1 ? '' : 's'}.`; } catch { note.textContent = 'Not JSON yet: a list of parts, [{ "p": "ellipse", … }].'; }
                });
                drawn.append(field('Parts', ta), note);
            }
            const looks = (V.LOOKS || ['plain']).map((k) => [k, LOOK_WORDS[k] || k]);
            drawn.append(field('Look', chips(looks, s.look || 'plain', (v) => { s.look = v; }, 'Look')));
            drawn.append(colorField('Colour', () => s.color || (st && st.color) || (art && art.color) || '#e0533f', (v) => { s.color = v; }));
            drawn.append(colorField('Accent', () => s.accent || '', (v) => { s.accent = v; }, { clear: 'Its own' }));
            drawn.append(field('Markings', chips((V.PATTERNS || ['none']).map((k) => [k, PATTERN_WORDS[k] || k]), s.pattern || 'none', (v) => { s.pattern = v; }, 'Markings')));
            const dice = el('button', 'se-btn is-quiet', { type: 'button', text: 'Surprise me' });
            dice.addEventListener('click', () => { Object.assign(s, surprise(V)); drawnFill(); });
            drawn.append(dice);
        };
        const fill = () => {
            sheetPick.textContent = '';
            drawn.hidden = !!s.asset;
            const none = el('button', 'se-chip is-small', { type: 'button', role: 'radio', 'aria-checked': String(!s.asset), text: 'Drawn for you' });
            none.addEventListener('click', () => { s.asset = null; fill(); });
            sheetPick.append(none);
            for (const a of pictures()) {
                const b = el('button', 'se-pic-pick', { type: 'button', role: 'radio', 'aria-checked': String(a.id === s.asset), 'aria-label': a.name });
                b.append(el('img', a.width / a.height > 3 ? 'is-strip' : '', { src: a.url, alt: '' }));
                b.addEventListener('click', () => { s.asset = a.id; if (!s.frame_w || s.frame_w === 64) { s.frame_w = a.width; s.frame_h = a.height; } fill(); fields(); });
                sheetPick.append(b);
            }
        };
        const nums = el('div', 'se-style-nums');
        const fields = () => {
            nums.textContent = '';
            const n = (label, get, set, min, max) => { const i = numInput(get(), min, max, 1); i.addEventListener('input', () => set(Number(i.value))); return field(label, i); };
            nums.append(n('Frame width', () => s.frame_w, (v) => { s.frame_w = v; }, 1, 4096), n('Frame height', () => s.frame_h, (v) => { s.frame_h = v; }, 1, 4096));
            // settle (slowing and sinking at its point) plays idle's row until it has its own; turn (a quarter second,
            // from the way the art faces to the other) is drawn by squeezing it through edge-on until it has its own.
            for (const a of ['idle', 'swim', 'settle', 'turn']) {
                const row = () => s.anims[a] || s.anims.idle;
                const own = () => { if (!s.anims[a]) s.anims[a] = { ...s.anims.idle }; return s.anims[a]; };
                nums.append(n(`${a}: row`, () => row().row, (v) => { own().row = v; }, 0, 63), n(`${a}: frames`, () => row().frames, (v) => { own().frames = v; }, 1, 64), n(`${a}: per second`, () => row().fps, (v) => { own().fps = v; }, 0, 60));
            }
            nums.append(field('Faces', chips([['right', 'Right'], ['left', 'Left']], s.faces || 'right', (v) => { s.faces = v; }, 'Faces')));
        };
        drawnFill(); fill(); fields();
        const makeRow = el('div', 'se-chips');
        const makeBtn = el('button', 'se-btn', { type: 'button', text: 'From a video or GIF', 'aria-expanded': 'false' });
        let maker = null;
        makeBtn.addEventListener('click', () => {
            if (maker) { maker.remove(); maker = null; makeBtn.setAttribute('aria-expanded', 'false'); return; }
            maker = sheetMaker(name, (made) => {
                s.asset = made.asset.id; s.frame_w = made.frame_w; s.frame_h = made.frame_h;
                s.anims = { idle: { row: 0, frames: made.frames, fps: made.fps }, swim: { row: 0, frames: made.frames, fps: Math.min(60, Math.round(made.fps * 1.5)) } };
                fill(); fields();
                maker.remove(); maker = null; makeBtn.setAttribute('aria-expanded', 'false');
                flash(`${(st && st.label) || name} has its sheet. Save to put it on your stream.`);
            });
            makeRow.after(maker);
            makeBtn.setAttribute('aria-expanded', 'true');
        });
        makeRow.append(uploadButton('Upload a sheet', async (a) => { await load(); s.asset = a.id; s.frame_w = a.width; s.frame_h = a.height; fill(); fields(); }), makeBtn);
        card.append(prev, sheetPick, drawn, makeRow, nums);
        animate(prev, s, name, st, art);
        return card;
    }
    const LOOK_WORDS = { plain: 'Plain', glass: 'Glass', robot: 'Robot', paper: 'Paper', neon: 'Neon', pixel: 'Pixel' };
    const PATTERN_WORDS = { none: 'None', stripes: 'Stripes', spots: 'Spots', band: 'Back stripe' };
    /** A drawn character nobody has made before: a look, a colour and an accent that go together, some markings. */
    function surprise(V) {
        const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
        const hue = Math.floor(Math.random() * 360);
        const hsl = (h, s2, l) => {
            const a = s2 * Math.min(l, 1 - l);
            const f = (n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0'); };
            return `#${f(0)}${f(8)}${f(4)}`;
        };
        const look = pick(V.LOOKS || ['plain']);
        return { look, color: hsl(hue, 0.75, look === 'neon' ? 0.6 : 0.55), accent: hsl((hue + pick([150, 180, 210, 40])) % 360, 0.85, 0.6), pattern: pick(V.PATTERNS || ['none']) };
    }
    /**
     * A sheet from a video or GIF (public/stage-sprites.js, in this browser): pick the clip, see it keyed and cropped,
     * change frames, size, screen and edges and see it again, then Use it (uploaded as a picture, set as this sheet).
     */
    function sheetMaker(name, done) {
        const S = window.OVSprites;
        const box = el('div', 'se-maker', { role: 'group', 'aria-label': `${name}: a sheet from a video or GIF` });
        if (!S) { box.append(el('p', 'se-hint', { text: 'This page did not load its sheet maker: reload it.' })); return box; }
        const opts = { frames: 12, height: 128, key: 'auto', tolerance: 0.14, spill: true, steady: true, part: 'all' };
        let file = null; let made = null; let run = 0; let timer = 0;
        const pick = el('label', 'se-btn se-upload is-primary');
        const input = el('input', '', { type: 'file', accept: 'video/mp4,video/webm,video/quicktime,image/gif', 'data-ov-native': '' });
        pick.append(input, el('span', '', { text: 'Pick a video or GIF' }));
        const status = el('p', 'se-hint', { role: 'status', text: 'A short loop on a green or blue screen works best: MP4, WebM or GIF.' });
        const stageBox = el('div', 'se-maker-preview');
        const c = el('canvas', 'se-maker-canvas', { width: '240', height: '160', 'aria-hidden': 'true' });
        stageBox.append(c);
        stageBox.hidden = true;
        const use = el('button', 'se-btn is-primary', { type: 'button', text: 'Use it' });
        use.hidden = true;
        const again = () => { clearTimeout(timer); if (file) timer = setTimeout(make, 250); };
        const row = (label, key, options) => box.append(field(label, chips(options, opts[key], (v) => { opts[key] = v; again(); }, label)));
        box.append(pick, status);
        row('Frames', 'frames', [[8, '8'], [12, '12'], [16, '16'], [24, '24'], [32, '32']]);
        row('Height', 'height', [[64, 'Small'], [96, 'Medium'], [128, 'Large'], [192, 'Huge']]);
        row('Screen', 'key', [['auto', 'Find it'], ['green', 'Green'], ['blue', 'Blue'], ['none', 'None (it has transparency)']]);
        row('Edges', 'tolerance', [[0.08, 'Tight'], [0.14, 'Normal'], [0.24, 'Loose']]);
        const sp = el('div', 'se-row');
        sp.append(el('span', 'se-label', { text: 'Take the screen\'s colour off the edges' }), toggle(true, 'Take the screen\'s colour off the edges', (on) => { opts.spill = on; again(); }));
        const sd = el('div', 'se-row');
        sd.append(el('span', 'se-label', { text: 'Keep it in place (centre each frame on it)' }), toggle(true, 'Keep it in place', (on) => { opts.steady = on; again(); }));
        // A part of the clip: a loop that rests, perks up, swims and settles gives a row for each.
        row('Part', 'part', [['all', 'All of it'], ['1', 'First third'], ['2', 'Middle third'], ['3', 'Last third']]);
        box.append(sp, sd, stageBox, use);
        input.addEventListener('change', () => { file = input.files && input.files[0]; if (file) make(); });
        async function make() {
            const mine = ++run;
            use.hidden = true;
            status.textContent = `Making ${opts.frames} frames…`;
            try {
                const r = await S.fromFile(file, opts);
                if (mine !== run) return;
                made = r;
                stageBox.hidden = false;
                const blob = await S.toUpload(r.canvas);
                if (mine !== run) return;
                made.blob = blob;
                const kb = blob ? Math.ceil(blob.size / 1024) : 0;
                status.textContent = blob ? `${r.frames} frames, ${r.frame_w}×${r.frame_h}, ${r.fps} a second · ${kb} KB${r.key ? ` · screen ${r.key.map((x) => x.toString(16).padStart(2, '0')).join('')}` : ''}` : 'Over 1 MB even as WebP: fewer frames or a smaller height.';
                use.hidden = !blob;
            } catch (e) { if (mine === run) { status.textContent = e.message; stageBox.hidden = true; } }
        }
        // The sheet playing over the tank, while the maker is open.
        const g = c.getContext('2d');
        const tick = (t) => {
            if (!box.isConnected) return;
            g.clearRect(0, 0, c.width, c.height);
            if (made) {
                const f = Math.floor(t / 1000 * made.fps) % made.frames;
                const k = Math.min(c.width / made.frame_w, c.height / made.frame_h) * 0.9;
                g.drawImage(made.canvas, f * made.frame_w, 0, made.frame_w, made.frame_h, (c.width - made.frame_w * k) / 2, (c.height - made.frame_h * k) / 2, made.frame_w * k, made.frame_h * k);
            }
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        use.addEventListener('click', async () => {
            if (!made || !made.blob) return;
            use.disabled = true;
            try {
                const base = String((file && file.name) || name).replace(/\.[a-z0-9]+$/i, '').slice(0, 60);
                const r = await call('POST', `/assets?name=${encodeURIComponent(`${base} sheet`)}`, undefined, made.blob);
                await load();
                done({ asset: r.asset, frame_w: made.frame_w, frame_h: made.frame_h, frames: made.frames, fps: made.fps });
            } catch (e) { status.textContent = e.message; use.disabled = false; }
        });
        return box;
    }

    /** The style's idle animation, from its sheet, while the sheet is open. */
    /**
     * A character as the game plays it (public/stage-view.js draws it, sheet or drawn): it swims, slows and settles,
     * hovers, then turns and does it again the other way. Motion Off: one still picture.
     */
    function animate(c, s, name, st = null, art = null) {
        const V = window.OVStage;
        const calm = () => document.documentElement.getAttribute('data-ov-motion') === 'off' || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        const tick = (t) => {
            if (!c.isConnected) return;
            if (!V || !V.preview) return;
            // The game's own drawing under the owner's choices, as the stage merges them.
            const base = art && V.mergeStyle ? V.mergeStyle(art, s) : s;
            const look = { ...base, color: s.color || (st && st.color) || base.artColor || undefined, ...(s.asset ? { url: undefined } : {}) };
            if (calm()) { V.preview(c, name, look, { secs: 0.4 }); requestAnimationFrame(tick); return; }
            // 6 s a lap: swim 2 s, settle 1.5 s, hover 2 s, turn 0.5 s; every other lap faces the other way.
            const lap = 6000; const k = (t % lap) / 1000; const flip = Math.floor(t / lap) % 2 === 1;
            let anim = 'idle'; let pace = 0; let sx = 1; let edge = 0; let bob = 0;
            if (k < 2) { anim = 'swim'; pace = 1; } else if (k < 3.5) { anim = 'settle'; pace = Math.max(0, 1 - (k - 2) / 1.5); bob = (k - 2) / 1.5 * 4; } else if (k < 5.5) { bob = 4 + Math.sin((k - 3.5) * 1.7) * 2.5; } else {
                const e = (k - 5.5) / 0.5; const cos = Math.cos(Math.PI * e);
                sx = Math.sign(cos || 1) * Math.max(0.16, Math.abs(cos)); edge = 1 - Math.abs(cos); bob = 4;
            }
            V.preview(c, name, look, { secs: t / 1000, pace, anim, flip: sx < 0 ? !flip : flip, sx: Math.abs(sx), edge, bob });
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    }

    function codesBrief() {
        return `Make a game for my OpenVibe stream's stage (robot ${ID}): it runs over my live video and every viewer plays it together. `
            + 'Read the whole guide first: https://openvibe.bot/docs/stage.md (the game API, characters drawn from parts, shapes, effects, tools, keys, the kit). Start from the Star Catch template (stage_template star-catch). '
            + 'Try it with stage_game_check, then save it with stage_element_save. My idea: ';
    }
    let flashTimer = 0;
    function flash(text) {
        let t = document.querySelector('.se-flash');
        if (!t) { t = el('p', 'se-flash', { role: 'status' }); document.body.append(t); }
        t.textContent = text;
        clearTimeout(flashTimer);
        flashTimer = setTimeout(() => t.remove(), 3500);
    }

    const modulesNew = $('[data-se-modules-new]');
    if (modulesNew && YOU) { modulesNew.hidden = false; modulesNew.addEventListener('click', openPublishModule); }
    const modulesBrowse = $('[data-se-modules-browse]');
    if (modulesBrowse) modulesBrowse.addEventListener('click', openModulesSheet);

    load();
})();

// The OBS link's Copy (12-10): the link to the clipboard, or selected where the clipboard is refused.
(function () {
    document.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-se-obs-copy]') : null;
        if (!btn) return;
        // The link in the button's own row (the OBS link, the play page's link).
        const row = btn.closest('.se-obs-row');
        const input = (row && row.querySelector('[data-se-obs]')) || document.querySelector('[data-se-obs]');
        if (!input) return;
        const said = (word) => { btn.textContent = word; setTimeout(() => { btn.textContent = 'Copy'; }, 1600); };
        const select = () => { input.focus(); input.select(); said('Selected'); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(input.value).then(() => said('Copied'), select);
        else select();
    });
})();
