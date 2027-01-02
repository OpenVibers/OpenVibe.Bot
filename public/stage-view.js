'use strict';
/**
 * The stage (design ~/openvibe/research-2026-12-03/stage.md): what a robot's owner put on their stream, drawn the same way
 * over the video on Live (the overlay frame) and over the camera in Bot's panel. Plain ES, no build step, canvas and DOM
 * only (every word is textContent), so the page's CSP is untouched.
 *
 * panel.js hands it the socket (OVStage.connect(send)), every frame (OVStage.onFrame(m)) and the socket's close (OVStage.closed()):
 *   stage         { elements, game, you, tools, owner }   what is on the stage for this viewer
 *   stage_view    { element, n, view }                    the game's world, about ten times a second
 *   stage_result  { id, ok, error }                       the answer to a move or a tool
 *   robot_state   { state }                               the robot's telemetry, for robot.* bindings
 *   stage_poll    { element, counts, total, closed, mine, can_vote }   a poll's count, live
 * and it sends stage_input { input: { type: 'join', style } | { type: 'tap', x, y } | { type, args } }, stage_owner
 * { action, args }, stage_vote { element, choice } and stage_poll { element, action }. Bot decides everything; this
 * only draws and asks.
 *
 * Every element but the game takes a style (font, size, colours, backing, border, corners, shadow, opacity, how it
 * moves), may sit elsewhere on a phone (place.phone, a video under 560 px wide) and may show only while a live value
 * says so (place.when).
 *
 * The game is eased between views (each sprite from where it was toward where the last view put it over one tick), so ten
 * views a second move smoothly at the screen's own rate. A style with an uploaded sprite sheet draws its frames; one
 * without is drawn: the shrimp, or any body of the art kit (public/stage-art.js: shapes, glyphs, vector parts), from the
 * owner's Look or the game's own meta.art.
 *
 * The stage kit (12-03): nothing here belongs to one game. A game's frame names its tools (meta.tools: the owner's
 * buttons, some placed by a tap), its effects (meta.effects: what each event looks like) and how it is played
 * (meta.input: taps, aiming by holding and dragging, keys with a pad on touch screens). Shrimp Quest declares its food
 * and bubbles like any other game.
 */
(function () {
    const doc = document;
    const win = window;
    if (win.OVStage) return;
    const overlayMode = !!doc.querySelector('[data-bot-overlay]');
    const compact = !!doc.querySelector('[data-bot-compact]');
    let send = null;
    let frame = null;            // the last `stage` frame
    let layer = null; let canvas = null; let g = null; let hit = null; let chrome = null; let elsBox = null;
    let box = { x: 0, y: 0, w: 0, h: 0 };   // the video's rectangle inside the layer, in CSS px
    let dpr = 1;
    const sprites = new Map();   // id → { from, to, at, s }
    let leftHere = false;   // this page pressed Leave: a character left behind does not count as playing
    const hasMine = () => sprites.has(frame.you) || [...sprites.values()].some((r) => r.s && r.s.player === frame.you);
    let dots = [];
    const shapeRecs = new Map(); // a shape with an id → { from, to, at, s } (eased like a sprite)
    let shapes = [];             // this view's shapes, in order
    let hud = {};
    let boards = {};
    let lastViewAt = 0;
    let interval = 100;
    let playing = false;
    let armed = null;            // the owner's tool placed by a tap (meta.tools: tap), while it is armed
    let raf = 0;
    let robotState = null;
    let you = null;              // this viewer's own line of the view: { hud, actions }
    let pageAspect = null;       // the stream's own shape, from the page around the overlay (Live's player)
    let pageRect = null;         // where the page draws the picture in this frame ({ x, y, w, h }), when it says (12-12)
    // An OBS browser source or any page can ask for the play area (12-12, Maticus's cockpit for OBS): ?fill=1 is the whole
    // source; ?aspect=16:9 (or 9:16, 4:3, 1.6) is that shape, fitted. Without either, the stream's own shape as before.
    const askedQ = (() => { try { return new URLSearchParams(win.location.search || ''); } catch { return new URLSearchParams(''); } })();
    const fillAll = askedQ.get('fill') === '1';
    // ?backdrop=1: no stream under this stage (the play page, the Stage page's preview): the game's backdrop is drawn
    // under it, the whole play area takes taps and the Overlay look (for a stream) is not offered (12-12).
    const backdropOn = askedQ.get('backdrop') === '1';
    const askedAspect = (() => {
        const m = /^(\d+(?:\.\d+)?)(?:[:x/](\d+(?:\.\d+)?))?$/.exec(String(askedQ.get('aspect') || '').trim());
        const v = m ? Number(m[1]) / (m[2] ? Number(m[2]) : 1) : NaN;
        return Number.isFinite(v) && v > 0 ? Math.min(4, Math.max(0.25, v)) : null;
    })();
    let polls = {};              // poll element id → { counts, total, closed, mine, can_vote }
    let skew = 0;                // Bot's clock minus this one (timers count to Bot's moment)
    let clockTimer = 0;
    const shownOnce = new Set(); // elements whose entrance already played
    const images = new Map();    // asset id → HTMLImageElement
    const effects = [];          // bubbles, rings and words that fade
    const pending = new Map();   // request id → what it was
    let joinSent = null;         // the last join Play sent with nothing to pick: { id, at }
    const JOIN_WAIT_MS = 5000;
    let leaving = null;          // the Leave this page sent, until it settles (isLeaving): { id }
    let seq = 0;

    const motion = () => doc.documentElement.getAttribute('data-ov-motion') || 'full';
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const el = (tag, cls, attrs = {}) => { const e = doc.createElement(tag); if (cls) e.className = cls; for (const [k, v] of Object.entries(attrs)) { if (k === 'text') e.textContent = v; else e.setAttribute(k, v); } return e; };
    const PALETTE = { red: '#e0533f', blue: '#3f7fe0', gold: '#e0b43f', green: '#4fbf6a', pink: '#e06fae', purple: '#9a6fe0', white: '#e8e4dc', black: '#3a3a40', orange: '#e0843f' };
    const colorOf = (style, st) => (st && st.color) || PALETTE[style] || `hsl(${[...String(style)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7)} 65% 55%)`;
    function shade(hex, k) {
        const m = /^#([0-9a-f]{6})$/i.exec(hex);
        if (!m) return hex;
        const n = parseInt(m[1], 16);
        const f = (c) => clamp(Math.round(k < 0 ? c * (1 + k) : c + (255 - c) * k), 0, 255);
        return `rgb(${f(n >> 16)}, ${f((n >> 8) & 255)}, ${f(n & 255)})`;
    }

    // ── Where it draws ───────────────────────────────────────────────────────────────────────────────────────────
    function host() {
        if (overlayMode) return doc.body;
        const screen = doc.querySelector('figure.camera [data-camera-screen]');
        if (screen) return screen.parentElement;
        let own = doc.querySelector('[data-stage-box]');
        if (!own) {
            const panel = doc.querySelector('#panel') || doc.body;
            own = el('figure', 'camera stage-box', { 'data-stage-box': '' });
            panel.insertBefore(own, panel.firstElementChild ? panel.firstElementChild.nextSibling : null);
        }
        return own;
    }
    function build() {
        if (layer || compact) return;
        const h = host();
        if (!overlayMode && getComputedStyle(h).position === 'static') h.style.position = 'relative';
        layer = el('div', 'stage-layer' + (overlayMode ? ' is-overlay' : ''));
        canvas = el('canvas', 'stage-canvas', { 'aria-hidden': 'true' });
        hit = el('div', 'stage-hit', { 'data-bot-hit': '' });
        hit.hidden = true;
        elsBox = el('div', 'stage-elements');
        chrome = el('div', 'stage-chrome');
        layer.append(canvas, hit, elsBox, chrome);
        if (overlayMode) h.insertBefore(layer, h.firstChild); else h.append(layer);
        keepAbove();   // the page may have said it before there was a layer
        g = canvas.getContext('2d');
        canvas.addEventListener('pointerdown', onTap);
        canvas.addEventListener('pointermove', onAim);
        canvas.addEventListener('pointerup', endAim);
        canvas.addEventListener('pointercancel', endAim);
        if (typeof ResizeObserver === 'function') new ResizeObserver(size).observe(layer);
        win.addEventListener('resize', size);
        if (overlayMode) { readLook(); layer.dataset.look = look; }
        if (overlayMode) {
            // Any touch, move or key anywhere in the panel (the robot's controls too) keeps the chips up.
            for (const ev of ['pointerdown', 'pointermove', 'wheel']) doc.addEventListener(ev, wake, { passive: true, capture: true });
            doc.addEventListener('keydown', wake, true);
            doc.addEventListener('focusin', wake, true);
            wake();
        }
        size();
    }
    /** The video's rectangle in the layer: its own shape when a <video> shows it, else 16:9, fitted inside. */
    function size() {
        if (!layer) return;
        const r = layer.getBoundingClientRect();
        const video = overlayMode ? null : layer.parentElement && layer.parentElement.querySelector('video');
        const aspect = askedAspect || pageAspect || (video && video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9);
        let w = r.width; let h = w / aspect;
        if (h > r.height) { h = r.height; w = h * aspect; }
        box = { x: (r.width - w) / 2, y: (r.height - h) / 2, w, h };
        // The page's own measure of the drawn picture wins over the guess (12-12, Maticus: on a PC the cockpit stopped short
        // of the sides and the foot): the play area is exactly the picture, whatever its fit, letterbox or crop.
        // The game's own choice (meta.area 'fill', 12-12): the whole player, bars and all.
        const gameFills = !!(overlayMode && frame && frame.game && frame.game.area === 'fill');
        if (fillAll || gameFills) box = { x: 0, y: 0, w: r.width, h: r.height };
        else if (overlayMode && pageRect && !askedAspect) {
            const x = Math.max(0, Math.min(r.width - 8, pageRect.x)), y = Math.max(0, Math.min(r.height - 8, pageRect.y));
            box = { x, y, w: Math.max(8, Math.min(r.width - x, pageRect.w)), h: Math.max(8, Math.min(r.height - y, pageRect.h)) };
        }
        dpr = Math.min(2, win.devicePixelRatio || 1);
        canvas.width = Math.max(1, Math.round(r.width * dpr));
        canvas.height = Math.max(1, Math.round(r.height * dpr));
        canvas.style.width = `${r.width}px`;
        canvas.style.height = `${r.height}px`;
        // The overlay takes taps over the video while there is a game to play (Live clips its frame to [data-bot-hit]),
        // but never the bottom strip, where the player keeps its own controls.
        // Taps are the game's only over its play area (elsewhere they reach the video, as without a game).
        const A = playArea();
        // Live sends the video's shape and keeps its own bar above this layer (it takes its presses): the whole picture
        // is the game's. Any other page: the bottom strip stays the player's.
        const bottom = overlayMode && !pageAspect && !backdropOn ? Math.min(A.y + A.h, box.y + box.h * 0.86) : A.y + A.h;
        Object.assign(hit.style, { left: `${A.x}px`, top: `${A.y}px`, width: `${A.w}px`, height: `${Math.max(0, bottom - A.y)}px` });
        placeElements();
        if (elsBox) for (const d of elsBox.querySelectorAll('.stage-deck')) d.classList.toggle('is-compact', box.w > 0 && box.w < 560);
        if (frame && frame.game && isNarrow() !== narrowNow) renderChrome();   // turned: the phone's way or the computer's
        else placeChrome();
        draw();
    }

    // ── Frames ───────────────────────────────────────────────────────────────────────────────────────────────────
    function onFrame(m) {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'robot_state') { robotState = m.state || null; paintBindings(); return; }
        if (m.type === 'stage') return applyStage(m);
        if (m.type === 'stage_view') return applyView(m);
        if (m.type === 'stage_result') return applyResult(m);
        if (m.type === 'stage_poll' && m.element) { polls[m.element] = m; paintPoll(m.element); return paintBindings(); }
    }
    function applyStage(m) {
        if (frame?.game?.element !== m.game?.element) { btnLocal.clear(); btnPending.clear(); }
        frame = m;
        polls = m.polls || {};
        if (typeof m.now === 'number') skew = m.now - Date.now();
        if (!m.game && !(m.elements || []).length) { if (layer) layer.hidden = true; tellKeys(); return; }   // the game stopped: its keys went
        build();
        if (!layer) return;
        layer.hidden = false;
        layer.classList.toggle('has-game', !!m.game);
        { const fills = !!(m.game && m.game.area === 'fill'); if (fills !== layer.__ovsFills) { layer.__ovsFills = fills; size(); } }
        if (backdropOn) layer.dataset.backdrop = (m.game && m.game.backdrop) || 'plain';
        if (overlayMode && m.game) { readLook(); layer.dataset.look = look; }   // the owner's phone default may have changed
        // The page hears of the game in either mode (12-12): only the panel told it, and on a phone the frame is the overlay
        // from the start, so Live kept the layer above its 83 px bar and the game's box was squeezed into the top of the
        // picture (Maticus's cockpit on a phone, a small box mid-video).
        if (m.game && win.parent !== win) tellParent();
        if (m.game) {
            interval = 1000 / (m.game.tick_hz || 10);
            playing = !!m.game.playing;
            // Bot takes a Leave out of its players the moment it reads it: a frame that says "not playing" is after it.
            // So is the first frame on a new socket (the old one's answers are lost: closed()).
            if (leaving && (!playing || leaving.lost)) settleLeave();
            if (m.game.view) applyView({ view: m.game.view, n: m.game.n, you: m.game.you || null });
            for (const st of Object.values(gameStyles())) if (st.asset) image(st.asset);
        } else { sprites.clear(); dots = []; shapes = []; shapeRecs.clear(); if (leaving) settleLeave(); }
        renderElements();
        renderChrome();
        renderYou();
        hitOn();
        size();
        loop();
    }
    // Immersion (12-12, plan 10j; the owner on Maticus's cockpit over his stream: "real immersion breaker"): over a
    // stream, while you play, the game's chips and your card fade after a few seconds with no touch, move or key (the
    // robot's own controls already dim on their own, panel.js botWake). The next touch brings them back. The page is
    // told (ov-bot-idle) so its own bar can fade with them, and its pointer wakes the stage (ov-bot-activity, as for the
    // panel). Never while a sheet is open, a tool is armed or the keyboard is in the chips, nor for someone not playing
    // (the Play chip stays).
    const IDLE_MS = 3500;
    // A phone or tablet (a finger, not a mouse): its keys stay up while playing, and are drawn large (renderPad).
    const coarse = () => !!(win.matchMedia && win.matchMedia('(pointer: coarse)').matches);
    const keysOnly = () => { const i = inputOf(); return i.tap === false && !i.aim; };
    let idleTimer = 0;
    let idleNow = false;
    function setIdle(on) {
        if (on === idleNow || !layer) return;
        idleNow = on;
        layer.classList.toggle('is-idle', on);
        doc.documentElement.classList.toggle('stage-idle', on);
        const main = doc.querySelector('#panel');
        const origins = (main && main.dataset.parentOrigins ? main.dataset.parentOrigins.split(' ') : []).filter(Boolean);
        // With the robot's id: the page drops a message without it (Live's bot-embed.js).
        if (win.parent !== win) for (const origin of origins) { try { win.parent.postMessage({ type: 'ov-bot-idle', robot_id: main && main.dataset.robotId, idle: on }, origin); } catch { /* not that origin */ } }
    }
    function idleCheck() {
        idleTimer = 0;
        // On a phone the keys stay up in a game played with nothing else: the first touch of a faded key would only bring it
        // back (12-31). A game that also takes taps on its picture fades as it always did.
        if (!playing || sheet || armed || (chrome && chrome.contains(doc.activeElement)) || (coarse() && keysOnly() && chrome && chrome.querySelector('.stage-pad'))) { idleTimer = win.setTimeout(idleCheck, IDLE_MS); return; }
        setIdle(true);
    }
    function wake() {
        if (!overlayMode || !layer) return;
        setIdle(false);
        if (idleTimer) win.clearTimeout(idleTimer);
        idleTimer = win.setTimeout(idleCheck, IDLE_MS);
    }
    let told = false;
    let frameKeys = false;
    let frameKeysH = 0;
    /**
     * The page around the frame hears whether this viewer's keys are up (ov-bot-keys, OpenVibe.Live #2216): on a phone
     * held upright it then gives them a strip of their own under the picture, as high as `height` says (what the keys need
     * and 8 px on each side: a narrow phone wraps A and B onto a row of their own, taller than Live's 190 px). Said once
     * when they come, again only when that height changes (the phone turned), and once when they go (the game changed or
     * stopped, the viewer left it), only to the pages allowed to frame this panel.
     */
    function tellKeys(measured) {
        const pad = chrome && chrome.querySelector('.stage-pad');
        const on = !!(overlayMode && frame && frame.game && playing && pad && pad.querySelector('[data-k]'));
        const need = on ? (typeof measured === 'number' ? measured : keysNeed(pad)) : 0;
        const height = need > 0 ? need + 16 : 0;
        if (win.parent === win || (on === frameKeys && (!on || height === frameKeysH))) return;
        frameKeys = on; frameKeysH = height;
        toParent(on ? { type: 'ov-bot-keys', keys: true, ...(height ? { height } : {}) } : { type: 'ov-bot-keys', keys: false });
    }
    /** Once a page: a panel framed under a stream tells the page that its stage has a game (it plays over the video). */
    function tellParent() {
        if (told) return;
        told = true;
        const main = doc.querySelector('#panel');
        const robot = main && main.dataset.robotId;
        const origins = (main && main.dataset.parentOrigins ? main.dataset.parentOrigins.split(' ') : []).filter(Boolean);
        for (const origin of origins) {
            try { win.parent.postMessage({ type: 'ov-bot-stage', robot_id: robot, game: true }, origin); } catch { /* not that origin */ }
        }
    }
    /**
     * Each character's look: the game's own art (meta.art) under the owner's (the Look tab, a pack). An owner's sheet
     * wins whole; without one, the owner's drawn choices (body, look, colours, markings, parts) win field by field.
     * color is the owner's alone (it beats the game's tint); artColor is the game's default.
     */
    const DRAWN = ['body', 'look', 'accent', 'pattern', 'shape', 'glyph', 'parts', 'eyes', 'still'];
    function mergeStyle(a, o) {
        if (!a) return o;
        if (!o) return { ...a, color: null, artColor: a.color || null };
        if (o.asset) return { ...a, ...o, artColor: a.color || null };
        const m = { ...a, color: o.color || null, artColor: a.color || null };
        for (const k of DRAWN) if (o[k] != null) m[k] = o[k];
        return m;
    }
    function gameStyles() {
        const ge = frame && frame.game ? (frame.elements || []).find((e) => e.id === frame.game.element) : null;
        const own = (ge && ge.props && ge.props.styles) || {};
        const art = (frame && frame.game && frame.game.art) || {};
        if (!Object.keys(art).length) return own;
        const out = {};
        for (const k of new Set([...Object.keys(art), ...Object.keys(own)])) out[k] = mergeStyle(art[k], own[k]);
        return out;
    }
    function applyView(m) {
        const v = m.view || {};
        const t = performance.now();
        const seen = new Set();
        for (const s of v.sprites || []) {
            seen.add(s.id);
            const had = sprites.get(s.id);
            const now = had ? current(had, t) : { x: s.x, y: s.y, size: s.size };
            // A change of direction is a turn of a quarter second, not a flip (Maticus: "a 3-4 frame turn").
            const turn = had && !!had.s.flip !== !!s.flip ? { from: !!had.s.flip, at: t } : (had && had.turn && t - had.turn.at < TURN_MS ? had.turn : null);
            sprites.set(s.id, { from: now, to: { x: s.x, y: s.y, size: s.size }, at: t, s, turn });
        }
        for (const id of [...sprites.keys()]) if (!seen.has(id)) sprites.delete(id);
        // Shapes with an id glide from where they were, like sprites; the rest are drawn where they are.
        const kept = new Set();
        shapes = (v.shapes || []).map((s) => {
            if (s.id == null) return { s };
            kept.add(s.id);
            const had = shapeRecs.get(s.id);
            const rec = { from: had ? shapeAt(had, t) : { x: s.x, y: s.y }, to: { x: s.x, y: s.y }, at: t, s };
            shapeRecs.set(s.id, rec);
            return rec;
        });
        for (const id of [...shapeRecs.keys()]) if (!kept.has(id)) shapeRecs.delete(id);
        dots = v.dots || [];
        hud = v.hud || {};
        boards = v.boards || {};
        if (m.you !== undefined || m.view) { const was = JSON.stringify(you); you = m.you || null; if (JSON.stringify(you) !== was) { renderYou(); syncButtons(); } }
        lastViewAt = t;
        // A character of yours is in the game (this page reloaded, or came back to a dropped connection): you are
        // playing, and your next move puts you back in (Bot joins you again). Not after you pressed Leave here.
        if (frame && frame.you && !playing && !leftHere && hasMine()) { playing = true; renderChrome(); }
        if (motion() !== 'off') for (const e of v.events || []) effect(e);
        for (const e of v.events || []) sound(e.type);
        paintBindings();
        loop();
    }
    function applyResult(m) {
        const was = pending.get(m.id);
        pending.delete(m.id);
        if (was === 'button') settleToggle(m.id, m.ok);
        // Leave answered: a yes says "out" below, a no (busy, timed out) keeps them playing and their moves go again.
        if (leaving && m.id === leaving.id) leaving = null;
        if (was === 'leave' && m.ok) { down.clear(); btnDown.clear(); holders.clear(); pressAt.clear(); paintKeys(); }
        if (!m.ok) {
            // Not in the game after all: show the picker, as a tap does before you join.
            if (m.error === 'Join first.' && ['tap', 'aim', 'key', 'move', 'button'].includes(was)) { playing = false; leftHere = true; renderChrome(); openPicker(); return; }
            if (was === 'key' || was === 'button') { refused(m.id, m.error); return; }
            if (m.error) toast(m.error); if (was === 'join') playing = false; renderChrome(); return;
        }
        if (was === 'join') { playing = true; leftHere = false; closeSheet(); renderChrome(); const words = hintOf(frame.game); if (words) toast(words); }
        if (was === 'leave') { playing = false; leftHere = true; renderChrome(); }
        if (was === 'move') toast('Done');
        if (was === 'vote') toast('Voted');
    }
    /**
     * Leave (the bar's chip, the You sheet's button): the keys and buttons still held are let go first, so the game hears
     * their release while the player is in (a release after Leave came too late), and a join still waiting is forgotten:
     * its late yes no longer says "playing" after this Leave (12-31). Until Leave is answered the page sends no new move
     * (isLeaving): a key pressed then reached Bot after the Leave and joined them again, while the answer showed Play and
     * the key's release was dropped (left:down held in the game, 12-31). No clock ends that wait (a press 5 s on, before a
     * slow answer, joined them again: 12-31); it ends with the answer, a frame that says they are out (settleLeave), or
     * the socket closing and the next frame saying where they are.
     */
    function leaveGame() {
        if (isLeaving()) return;
        for (const k of [...down]) key(k, false);
        for (const k of [...btnDown]) pressButton(buttonsOf().find((b) => b.key === k), false);
        aiming = null;
        for (const [id, was] of [...pending]) if (was === 'join') pending.delete(id);
        const id = ask('stage_input', { input: { type: 'leave' } }, 'leave', true);
        leaving = id ? { id } : null;
    }
    /** This page's Leave is on its way and not settled yet. */
    function isLeaving() { return !!leaving; }
    /**
     * Bot's frame says where they are, so the Leave is settled without its answer: its late answer is forgotten (retired
     * from pending) and nothing is held any more.
     */
    function settleLeave() {
        pending.delete(leaving.id);
        leaving = null;
        if (!playing) { leftHere = true; down.clear(); btnDown.clear(); holders.clear(); }
    }
    /** The socket closed: every answer still awaited is lost; the next stage frame (a new socket's) settles a Leave. */
    function closed() {
        pending.clear();
        btnPending.clear();
        syncButtons();
        if (leaving) leaving.lost = true;
    }
    /**
     * Send a stage message; its answer comes as stage_result. → what send returned, or its id when byId. While this
     * page's Leave waits, a move (anything but a release) is not sent.
     */
    function ask(type, body, what, byId) {
        if (!send) return false;
        if (type === 'stage_input' && isLeaving() && !(body.input && body.input.down === false)) return byId ? null : false;
        const id = `st${++seq}`;
        pending.set(id, what || type);
        if (pending.size > 50) {
            const oldest = pending.keys().next().value;
            pending.delete(oldest);
            if (btnPending.delete(oldest)) syncButtons();
        }
        const sent = send({ type, id, ...body });
        return byId ? (sent === false ? null : id) : sent;
    }

    // ── Sounds: the owner's sound for a game event, played here (Web Audio, after this viewer taps; Sound mutes) ───
    let audio = null;
    let soundOn = true;
    try { soundOn = win.localStorage.getItem('ov-stage-sound') !== 'off'; } catch { /* storage refused: on */ }
    const buffers = new Map();   // asset id → Promise<AudioBuffer|null>
    const lastSound = new Map(); // event type → when it last played (a burst of eats is one plop, not twenty)
    let playingNow = 0;
    const soundsOf = () => { const ge = frame && frame.game ? (frame.elements || []).find((x) => x.id === frame.game.element) : null; return (ge && ge.props && ge.props.sounds) || {}; };
    function unlockAudio() {
        if (!soundOn || !Object.keys(soundsOf()).length) return;
        const C = win.AudioContext || win.webkitAudioContext;
        if (!C) return;
        if (!audio) { try { audio = new C(); } catch { return; } }
        if (audio.state === 'suspended') audio.resume().catch(() => {});
    }
    doc.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
    doc.addEventListener('keydown', unlockAudio, { capture: true });
    function bufferOf(s) {
        if (!buffers.has(s.asset)) {
            buffers.set(s.asset, fetch(`/stage-assets/${s.asset}.${s.ext || 'mp3'}`).then((r) => (r.ok ? r.arrayBuffer() : null))
                .then((b) => (b && audio ? audio.decodeAudioData(b) : null)).catch(() => null));
        }
        return buffers.get(s.asset);
    }
    function sound(type) {
        const s = soundsOf()[type];
        if (!soundOn || !s || !audio || audio.state !== 'running' || playingNow >= 6) return;
        const t = performance.now();
        if (t - (lastSound.get(type) || 0) < 120) return;
        lastSound.set(type, t);
        bufferOf(s).then((buf) => {
            if (!buf || !audio) return;
            const src = audio.createBufferSource(); src.buffer = buf;
            const gain = audio.createGain(); gain.gain.value = Math.max(0, Math.min(1, s.volume ?? 0.8));
            src.connect(gain); gain.connect(audio.destination);
            playingNow += 1; src.onended = () => { playingNow = Math.max(0, playingNow - 1); };
            src.start();
        });
    }
    // How strongly the stage draws over the stream, each viewer's own choice per robot (12-12, plan 10j; the owner on
    // Maticus's cockpit: "configurability and customization"): full, faint (the stream shows through) or off (only the
    // chips stay, to turn it back on, and presses go to the video). Kept in this browser; only over a stream.
    const OVERLAY_LOOKS = [['full', 'Overlay: full'], ['faint', 'Overlay: faint'], ['off', 'Overlay: off']];
    let look = 'full';
    const lookKey = () => { const m = doc.querySelector('#panel'); return `ov-stage-look:${(m && m.dataset.robotId) || ''}`; };
    function readLook() {
        let v = null;
        try { v = win.localStorage.getItem(lookKey()); } catch { /* storage refused: the default */ }
        if (v === 'full' || v === 'faint' || v === 'off') { look = v; return; }
        // Nothing chosen in this browser: on a phone, the stage owner's choice for phones (controls.phone, 12-12).
        const phone = controls().phone;
        look = isNarrow() && (phone === 'faint' || phone === 'off') ? phone : 'full';
    }
    function applyLook() { if (layer) layer.dataset.look = look; hitOn(); }
    function lookChip() {
        const i = Math.max(0, OVERLAY_LOOKS.findIndex(([k]) => k === look));
        const b = el('button', 'stage-chip stage-look' + (look !== 'full' ? ' is-on' : ''), { type: 'button', title: 'How strongly the game draws over the stream (tap to change)', text: OVERLAY_LOOKS[i][1] });
        b.addEventListener('click', () => {
            look = OVERLAY_LOOKS[(i + 1) % OVERLAY_LOOKS.length][0];
            try { win.localStorage.setItem(lookKey(), look); } catch { /* not kept */ }
            applyLook();
            renderChrome();
        });
        return b;
    }
    function soundChip() {
        const b = el('button', 'stage-chip' + (soundOn ? ' is-on' : ''), { type: 'button', 'aria-pressed': String(soundOn), text: soundOn ? 'Sound on' : 'Sound off' });
        b.addEventListener('click', () => {
            soundOn = !soundOn;
            try { win.localStorage.setItem('ov-stage-sound', soundOn ? 'on' : 'off'); } catch { /* not kept */ }
            if (soundOn) unlockAudio();
            renderChrome();
        });
        return b;
    }

    // ── Drawing ──────────────────────────────────────────────────────────────────────────────────────────────────
    const TURN_MS = 260;
    /** Where a sprite faces now: its old way, turning through edge-on, its new way. → { flip, sx, edge } */
    function facing(rec, t) {
        if (!rec.turn || motion() === 'off') return { flip: !!rec.s.flip, sx: 1, edge: 0 };
        const k = clamp((t - rec.turn.at) / TURN_MS, 0, 1);
        if (k >= 1) { rec.turn = null; return { flip: !!rec.s.flip, sx: 1, edge: 0 }; }
        // A sheet with its own turn row plays it instead (drawSheet): how far through, and which way it started.
        const turning = { k, from: rec.turn.from };
        const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);   // eased in and out
        const c = Math.cos(Math.PI * e);
        // Edge-on it is never nothing: a narrow body seen from the front.
        const sx = Math.sign(c || 1) * Math.max(0.16, Math.abs(c));
        return { flip: rec.turn.from, sx, edge: 1 - Math.abs(c), turning };
    }
    function shapeAt(rec, t) {
        if (!rec.from) return { x: rec.s.x, y: rec.s.y };
        const k = clamp((t - rec.at) / interval, 0, 1);
        return { x: rec.from.x + (rec.to.x - rec.from.x) * k, y: rec.from.y + (rec.to.y - rec.from.y) * k };
    }
    /** The view's shapes on one side of the sprites: under them (z below 0) or over them. */
    function drawShapes(A, t, over) {
        const art = win.OVStageArt;
        if (!art || !shapes.length) return;
        for (const rec of shapes) {
            const s = rec.s;
            if (((s.z || 0) >= 0) !== over) continue;
            const at = shapeAt(rec, t);
            const dx = at.x - s.x; const dy = at.y - s.y;
            const moved = dx || dy ? { ...s, x: at.x, y: at.y, ...(s.kind === 'line' ? { x2: s.x2 + dx, y2: s.y2 + dy } : {}), ...(s.kind === 'poly' ? { points: s.points.map(([px, py]) => [px + dx, py + dy]) } : {}) } : s;
            art.shape(g, moved, A);
        }
    }
    function current(rec, t) {
        const k = clamp((t - rec.at) / interval, 0, 1);
        return { x: rec.from.x + (rec.to.x - rec.from.x) * k, y: rec.from.y + (rec.to.y - rec.from.y) * k, size: rec.from.size + (rec.to.size - rec.from.size) * k };
    }
    function image(asset) {
        if (images.has(asset)) return images.get(asset);
        const img = new Image();
        img.decoding = 'async';
        img.src = `/stage-assets/${asset}.png`;
        img.onload = () => loop();
        images.set(asset, img);
        return img;
    }
    function loop() {
        if (raf || !layer || layer.hidden) return;
        raf = win.requestAnimationFrame(() => { raf = 0; draw(); if (sprites.size || effects.length || (frame && frame.game)) loop(); });
    }
    /**
     * The game's play area in the layer: the whole video, or the part its owner keeps it to (place.overlay of the game
     * element: one camera of a grid). The world's 0..1 coordinates are shares of this.
     */
    function playArea() {
        const ge = frame && frame.game ? (frame.elements || []).find((x) => x.id === frame.game.element) : null;
        const o = ge && ge.place && ge.place.overlay;
        if (!o || (!(o.w < 0.999) && !(o.h < 0.999))) return box;
        return { x: box.x + o.x * box.w, y: box.y + o.y * box.h, w: o.w * box.w, h: o.h * box.h };
    }
    function draw() {
        if (!g || !layer || layer.hidden) return;
        const t = performance.now();
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
        if (!frame || !frame.game) return;
        const area = playArea();   // the game draws in its own area (the whole video unless its owner chose a part)
        g.save();
        // meta.bleed (0 to 0.1, 12-12): art may run that share past the area's edges, inside the layer.
        const bl = Math.max(0, Math.min(0.1, Number(frame.game.bleed) || 0));
        g.beginPath(); g.rect(area.x - bl * area.w, area.y - bl * area.h, area.w * (1 + 2 * bl), area.h * (1 + 2 * bl)); g.clip();
        // A shake (an effect) moves the whole world a little for a moment.
        const sh = shakeAt(t);
        const box = sh ? { ...area, x: area.x + sh.x * area.h, y: area.y + sh.y * area.h } : area;
        const X = (x) => box.x + x * box.w; const Y = (y) => box.y + y * box.h;
        drawShapes(box, t, false);
        for (const d of dots) {
            const r = Math.max(2, d.r * box.h);
            g.fillStyle = d.color; g.beginPath(); g.arc(X(d.x), Y(d.y), r, 0, Math.PI * 2); g.fill();
            g.fillStyle = 'rgba(255,255,255,0.35)'; g.beginPath(); g.arc(X(d.x) - r * 0.3, Y(d.y) - r * 0.3, r * 0.35, 0, Math.PI * 2); g.fill();
        }
        const styles = gameStyles();
        const list = [...sprites.values()].map((rec) => ({ rec, p: current(rec, t) })).sort((a, b) => ((a.rec.s.z || 0) - (b.rec.s.z || 0)) || (a.p.y - b.p.y));
        const secs = t / 1000;
        const names = [];
        for (const { rec, p } of list) {
            const s = rec.s;
            // A shrimp is about 7 % of the video's height at size 1, and never under 24 px (a phone's small video).
            const L = Math.max(24, 0.07 * box.h) * p.size;
            const mine = frame.you && (s.player === frame.you || s.id === frame.you);
            if (mine && s.ring !== false) {
                g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = 2;
                g.beginPath(); g.ellipse(X(p.x), Y(p.y) + L * 0.18, L * 0.55, L * 0.16, 0, 0, Math.PI * 2); g.stroke();
            }
            const st = styles[s.style];
            // The glow is the game's (12-10, Maticus: a shield): steady or pulsing, how strong (glowStrength, 0.55 the
            // old look) and how wide (glowSize). Unset, it pulses as it always did; with motion off it never pulses.
            const steadyGlow = s.glowMode === 'steady';
            if (s.glow && (motion() !== 'off' || steadyGlow)) {
                const wide = s.glowSize || 1;
                const r = L * wide * (0.75 + (steadyGlow || motion() === 'off' ? 0 : 0.08 * Math.sin(secs * 3 + hash(s.id))));
                const a = Math.max(0, Math.min(255, Math.round(0x88 * ((s.glowStrength == null ? 0.55 : s.glowStrength) / 0.55))));
                const grad = g.createRadialGradient(X(p.x), Y(p.y), L * 0.1, X(p.x), Y(p.y), r);
                grad.addColorStop(0, `${s.glow}${a.toString(16).padStart(2, '0')}`); grad.addColorStop(1, `${s.glow}00`);
                g.fillStyle = grad; g.beginPath(); g.arc(X(p.x), Y(p.y), r, 0, Math.PI * 2); g.fill();
            } else if (s.glow) { g.strokeStyle = s.glow; g.lineWidth = 2; g.beginPath(); g.arc(X(p.x), Y(p.y), L * 0.6 * (s.glowSize || 1), 0, Math.PI * 2); g.stroke(); }
            g.globalAlpha = (s.alpha == null ? 1 : s.alpha) * (s.dim ? 0.4 : 1);   // dim: its viewer is away: faded, not labelled "(away)"
            const face = facing(rec, t);
            // Hovering, it rises and falls a little (drawn here: the world stays still).
            const bob = s.anim === 'idle' && motion() !== 'off' ? Math.sin(secs * 1.7 + hash(s.id) * 3) * L * 0.035 : 0;
            const pace = typeof s.pace === 'number' ? s.pace : (s.anim === 'swim' ? 1 : 0);
            const color = (st && st.color) || s.tint || (st && st.artColor) || colorOf(s.style, st);
            drawCharacter(X(p.x), Y(p.y) + bob, L, st, color, { secs: secs + hash(s.id), anim: s.anim, pace, face, angle: s.angle || 0 });
            g.globalAlpha = 1;
            // Its bars (12-10: health, air, poop…), stacked just over it, each a thin track and its share in colour.
            let barTop = Y(p.y) - L * 0.62;
            if (Array.isArray(s.bars) && s.bars.length) {
                const bw = Math.max(18, L * 0.9), bh = Math.max(3, Math.round(L * 0.075)), gap = Math.max(1, Math.round(bh * 0.45));
                for (let i = s.bars.length - 1; i >= 0; i--) {
                    const b = s.bars[i];
                    const y = barTop - bh;
                    const x0 = X(p.x) - bw / 2;
                    g.fillStyle = 'rgba(8, 12, 22, 0.62)'; g.fillRect(x0 - 1, y - 1, bw + 2, bh + 2);
                    g.fillStyle = b.color || '#5fd38a'; g.fillRect(x0, y, bw * b.v, bh);
                    barTop = y - gap - 1;
                }
            }
            if (s.label || s.say) names.push({ text: s.label || '', say: s.say || '', x: X(p.x), y: Math.min(Y(p.y) - L * 0.55, barTop), mine, dim: !!s.dim });
        }
        drawShapes(box, t, true);
        // Names last, above every shrimp, and never on top of each other (each one that would overlap moves up).
        const px = clamp(Math.round(box.h * 0.026), 10, 15);
        g.font = `600 ${px}px system-ui, sans-serif`;
        const placed = [];
        for (const n of names.sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0))) {
            const w = g.measureText(n.text).width + 6;
            let y = n.y;
            for (let i = 0; i < 6; i++) {
                const hitRect = placed.find((r) => Math.abs(r.x - n.x) < (r.w + w) / 2 && Math.abs(r.y - y) < px + 2);
                if (!hitRect) break;
                y = hitRect.y - px - 2;
            }
            // Inside the picture: a name by the edge slides in rather than being cut off.
            const x = clamp(n.x, box.x + w / 2 + 2, box.x + box.w - w / 2 - 2);
            y = Math.max(box.y + px + 4, y);
            placed.push({ x, y, w });
            if (n.dim) g.globalAlpha = 0.55;
            if (n.text) label(n.text, x, y, n.mine);
            if (n.say) bubble(n.say, x, (n.text ? y - px - 4 : y), px);
            g.globalAlpha = 1;
        }
        for (let i = effects.length - 1; i >= 0; i--) {
            const e = effects[i];
            const k = (t - e.at) / e.life;
            if (k >= 1) { effects.splice(i, 1); continue; }
            if (k < 0) continue;   // a burst's later pieces wait their turn
            g.globalAlpha = 1 - k;
            const S = e.size || 1;
            if (e.kind === 'ring') { g.strokeStyle = e.color; g.lineWidth = 2; g.beginPath(); g.arc(X(e.x), Y(e.y), (6 + k * 26) * S, 0, Math.PI * 2); g.stroke(); }
            if (e.kind === 'bubble') { g.strokeStyle = 'rgba(220,240,255,0.9)'; g.lineWidth = 1.2; g.beginPath(); g.arc(X(e.x) + e.dx * k * 30, Y(e.y) - k * 40 * e.v, 2 + e.r, 0, Math.PI * 2); g.stroke(); }
            if (e.kind === 'word') wordAt(e.text, X(e.x), Y(e.y) - 16 - k * 22, S);
            if (e.kind === 'bit') {
                // A piece of a burst, sparkle or confetti: thrown out, falling as it goes, turning.
                const s2 = (t - e.at) / 1000;
                const bx = X(e.x) + e.vx * s2 * box.h; const by = Y(e.y) + (e.vy * s2 + 0.5 * e.fall * s2 * s2) * box.h;
                const r = Math.max(1.5, e.r * box.h);
                g.fillStyle = e.color; g.save(); g.translate(bx, by); g.rotate(e.spin * s2);
                if (e.form === 'rect') g.fillRect(-r, -r * 0.5, r * 2, r);
                else if (e.form === 'star' && win.OVStageArt) { g.beginPath(); win.OVStageArt.starPath(g, r * 1.4); g.fill(); }
                else { g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill(); }
                g.restore();
            }
            if (e.kind === 'flash') { g.globalAlpha = (1 - k) * (motion() === 'calm' ? 0.15 : 0.35); g.fillStyle = e.color; g.fillRect(area.x, area.y, area.w, area.h); }
            g.globalAlpha = 1;
        }
        g.restore();
    }
    const hash = (id) => [...String(id)].reduce((a, c) => (a * 33 + c.charCodeAt(0)) % 1000, 5) / 97;
    function label(text, x, y, strong) {
        const px = clamp(Math.round(box.h * 0.026), 10, 15);
        g.font = `${strong ? 700 : 600} ${px}px system-ui, sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'bottom';
        g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,0.65)'; g.strokeText(text, x, y);
        g.fillStyle = strong ? '#ffffff' : 'rgba(255,255,255,0.9)'; g.fillText(text, x, y);
    }
    function drawSheet(img, st, anim, secs, x, y, L, flip, face = { sx: 1, edge: 0 }) {
        const anims = st.anims || {};
        // A sheet without the moment's own row plays its nearest: settle → idle, turn → idle.
        const a = anims[anim] || (anim === 'settle' && anims.swim && !anims.idle ? anims.swim : null) || anims.idle || { row: 0, frames: 1, fps: 0 };
        const f = a.frames > 1 && a.fps > 0 && motion() !== 'off' ? Math.floor(secs * a.fps) % a.frames : 0;
        const w = L; const h = L * st.frame_h / st.frame_w;
        if (face.turning && anims.turn && anims.turn.frames > 1) {
            // Its own turn: the row starts facing the way the art faces and ends facing the other; mirrored when the
            // turn starts the other way.
            const tr = anims.turn;
            const tf = Math.min(tr.frames - 1, Math.floor(face.turning.k * tr.frames));
            const turnMirror = !!face.turning.from !== (st.faces === 'left');
            g.save(); g.translate(x, y); if (turnMirror) g.scale(-1, 1);
            g.drawImage(img, tf * st.frame_w, tr.row * st.frame_h, st.frame_w, st.frame_h, -w / 2, -h / 2, w, h);
            g.restore();
            return;
        }
        const mirror = st.faces === 'left' ? !flip : flip;
        g.save(); g.translate(x, y); if (face.angle) g.rotate(face.angle * Math.PI / 180); g.scale((mirror ? -1 : 1) * face.sx, 1 + 0.06 * face.edge);
        if (face.edge > 0.5) g.filter = `brightness(${1 - 0.25 * (face.edge - 0.5)})`;
        const pace = typeof face.pace === 'number' ? face.pace : anim === 'swim' ? 1 : 0;
        if (a.frames <= 1 && st.still !== 'still' && motion() !== 'off') {
            // One picture, no frames: it swims anyway. Its body bends in strips, the tail end most, faster as it swims.
            const n = 14; const sw = st.frame_w / n; const dw = w / n;
            const rate = 2.2 + 9 * pace; const amp = h * (0.025 + 0.06 * pace);
            for (let i = 0; i < n; i++) {
                const u = (i + 0.5) / n;
                const tail = st.faces === 'left' ? u : 1 - u;   // 0 at its head, 1 at its tail, whichever way the art faces
                const dy = Math.sin(secs * rate - tail * 3.2) * amp * tail * tail;
                g.drawImage(img, f * st.frame_w + i * sw, a.row * st.frame_h, sw + 0.6, st.frame_h, -w / 2 + i * dw, -h / 2 + dy, dw + 0.6, h);
            }
        } else g.drawImage(img, f * st.frame_w, a.row * st.frame_h, st.frame_w, st.frame_h, -w / 2, -h / 2, w, h);
        g.restore();
    }
    // A character with no sprite sheet is drawn, in a look: its style's { look, color, accent, pattern }.
    const LOOKS = ['plain', 'glass', 'robot', 'paper', 'neon', 'pixel'];
    const PATTERNS = ['none', 'stripes', 'spots', 'band'];
    let pixelCanvas = null;
    /**
     * A small shrimp (an opae ula), facing right unless flipped. Its legs flutter, its tail flicks to swim; its antennae
     * reach forward at rest and sweep back as it swims (pace); face turns it through edge-on. st: its style (the look).
     */
    function drawShrimp(x, y, L, color, secs, swim, flip, pace = swim ? 1 : 0, face = { sx: 1, edge: 0 }, st = null) {
        const look = st && LOOKS.includes(st.look) ? st.look : 'plain';
        if (look === 'pixel') return drawPixel(x, y, L, color, secs, swim, flip, pace, face, st);
        const accent = st && /^#[0-9a-f]{6}$/i.test(String(st.accent || '')) ? st.accent : shade(color, 0.55);
        const pattern = st && PATTERNS.includes(st.pattern) ? st.pattern : 'none';
        const still = motion() === 'off';
        g.save(); g.translate(x, y); g.scale((flip ? -1 : 1) * face.sx, 1 + 0.06 * face.edge);
        const bend = still ? 0 : swim ? Math.sin(secs * 14) * 0.2 : Math.sin(secs * 2) * 0.04;
        const N = 7; const pts = [];
        for (let i = 0; i <= N; i++) {
            const u = i / N;
            pts.push([(u - 0.5) * L, -Math.sin(u * Math.PI) * 0.12 * L + (1 - u) * (1 - u) * bend * L * 0.6, (0.05 + 0.11 * Math.sin(Math.min(1, u * 1.2) * Math.PI * 0.85)) * L]);
        }
        const body = () => {
            g.beginPath();
            pts.forEach(([px, py, w], i) => (i ? g.lineTo(px, py - w) : g.moveTo(px, py - w)));
            for (let i = N; i >= 0; i--) { const [px, py, w] = pts[i]; g.lineTo(px, py + w * 0.75); }
            g.closePath();
        };
        const glow = (c, k) => { if (!still || look === 'neon') { g.shadowColor = c; g.shadowBlur = k * L; } };
        const noGlow = () => { g.shadowBlur = 0; };
        // Paper: the cut-out's shadow on the water behind it.
        if (look === 'paper') { g.save(); g.translate(0.03 * L, 0.035 * L); body(); g.fillStyle = 'rgba(0, 0, 0, 0.28)'; g.fill(); g.restore(); }
        // Swimmerets: they flutter fast while it swims (ghosts behind each one make the blur) and paddle slowly at rest.
        const legColor = { plain: shade(color, -0.3), glass: shade(color, 0.25), robot: shade(color, -0.55), paper: shade(color, -0.12), neon: color }[look];
        g.strokeStyle = legColor; g.lineWidth = Math.max(1, L * (look === 'paper' ? 0.034 : look === 'robot' ? 0.026 : 0.022)); g.lineCap = look === 'paper' ? 'butt' : 'round';
        if (look === 'neon') glow(color, 0.12);
        const rate = 6 + 26 * pace;
        const ghosts = still ? 1 : pace > 0.3 ? 3 : 1;
        const legAlpha = look === 'glass' ? 0.55 : 1;
        for (let i = 2; i <= 5; i++) {
            const [px, py, w] = pts[i];
            for (let gh = 0; gh < ghosts; gh++) {
                const k = still ? 0 : Math.sin(secs * rate + i - gh * 0.55) * (0.03 + 0.02 * pace) * L;
                g.globalAlpha = legAlpha * (gh ? 0.28 / gh : 1);
                g.beginPath(); g.moveTo(px, py + w * 0.6); g.lineTo(px + k - 0.02 * L, py + w * 0.6 + 0.08 * L); g.stroke();
            }
        }
        g.globalAlpha = 1; noGlow();
        // The body, by its look.
        body();
        if (look === 'glass') {
            g.fillStyle = color; g.globalAlpha = 0.3; g.fill(); g.globalAlpha = 1;
        } else if (look === 'robot') {
            const m = g.createLinearGradient(0, -0.2 * L, 0, 0.12 * L);
            m.addColorStop(0, shade(color, 0.6)); m.addColorStop(0.3, color); m.addColorStop(0.5, shade(color, -0.4)); m.addColorStop(0.68, shade(color, 0.12)); m.addColorStop(1, shade(color, -0.55));
            g.fillStyle = m; g.fill();
        } else if (look === 'paper') {
            g.fillStyle = color; g.fill();
        } else if (look === 'neon') {
            g.fillStyle = 'rgba(8, 10, 24, 0.86)'; g.fill();
        } else {
            const grad = g.createLinearGradient(0, -0.2 * L, 0, 0.12 * L);
            grad.addColorStop(0, shade(color, 0.25)); grad.addColorStop(1, shade(color, -0.25));
            g.fillStyle = grad; g.globalAlpha = 0.93; g.fill(); g.globalAlpha = 1;
        }
        // Its markings, inside the body.
        if (pattern !== 'none') {
            g.save(); body(); g.clip();
            g.globalAlpha = look === 'glass' ? 0.45 : 0.7; g.fillStyle = accent; g.strokeStyle = accent;
            if (pattern === 'stripes') {
                for (let i = 2; i < N; i += 1) { const [px, py, w] = pts[i]; g.fillRect(px - 0.035 * L, py - w - 0.02 * L, 0.04 * L, w * 2); }
            } else if (pattern === 'spots') {
                for (let i = 1; i < N; i++) { const [px, py, w] = pts[i]; g.beginPath(); g.arc(px + ((i * 37) % 7 - 3) * 0.006 * L, py - w * (0.25 + ((i * 53) % 5) * 0.08), Math.max(0.8, 0.022 * L), 0, Math.PI * 2); g.fill(); }
            } else if (pattern === 'band') {
                g.lineWidth = Math.max(1, 0.035 * L); g.lineCap = 'round'; g.beginPath();
                pts.slice(1, N).forEach(([px, py, w], i) => (i ? g.lineTo(px, py - w * 0.62) : g.moveTo(px, py - w * 0.62)));
                g.stroke();
            }
            g.restore(); g.globalAlpha = 1;
        }
        // Outline and segments.
        if (look === 'glass') {
            // Its gut, a thin line through the clear body, and the light on its back.
            g.strokeStyle = accent; g.globalAlpha = 0.65; g.lineWidth = Math.max(0.6, L * 0.014); g.beginPath();
            pts.slice(1, N).forEach(([px, py], i) => (i ? g.lineTo(px, py - 0.01 * L) : g.moveTo(px, py - 0.01 * L))); g.stroke();
            g.strokeStyle = '#ffffff'; g.globalAlpha = 0.55; g.lineWidth = Math.max(0.8, L * 0.018); g.beginPath();
            pts.slice(2, N - 1).forEach(([px, py, w], i) => (i ? g.lineTo(px, py - w * 0.78) : g.moveTo(px, py - w * 0.78))); g.stroke();
            g.globalAlpha = 0.85; body(); g.strokeStyle = shade(color, 0.35); g.lineWidth = Math.max(0.6, L * 0.012); g.stroke(); g.globalAlpha = 1;
        } else if (look === 'neon') {
            glow(color, 0.25); body(); g.strokeStyle = color; g.lineWidth = Math.max(1, L * 0.02); g.stroke(); noGlow();
        } else if (look === 'paper') {
            body(); g.strokeStyle = shade(color, -0.25); g.lineWidth = Math.max(0.6, L * 0.008); g.stroke();
        }
        const seam = { plain: shade(color, -0.35), glass: shade(color, 0.4), robot: shade(color, -0.65), paper: shade(color, 0.28), neon: color }[look];
        // Glass: faint segment lines (a clear shell shows its joints, not a grid).
        g.strokeStyle = seam; g.lineWidth = Math.max(0.6, L * (look === 'robot' ? 0.016 : 0.01)); g.globalAlpha = look === 'neon' ? 0.55 : look === 'glass' ? 0.3 : 1;
        for (let i = 2; i < N - 1; i++) { const [px, py, w] = pts[i]; g.beginPath(); g.moveTo(px, py - w); g.lineTo(px - 0.015 * L, py + w * 0.7); g.stroke(); }
        g.globalAlpha = 1;
        if (look === 'robot') {
            // Rivets on each plate, in the accent.
            g.fillStyle = accent;
            for (let i = 2; i < N - 1; i++) { const [px, py, w] = pts[i]; g.beginPath(); g.arc(px + 0.035 * L, py - w * 0.55, Math.max(0.7, 0.012 * L), 0, Math.PI * 2); g.fill(); }
        }
        // The tail fan.
        const [tx, ty] = pts[0];
        g.beginPath(); g.moveTo(tx + 0.02 * L, ty); g.lineTo(tx - 0.15 * L, ty - 0.09 * L - bend * 0.12 * L); g.lineTo(tx - 0.1 * L, ty); g.lineTo(tx - 0.15 * L, ty + 0.08 * L - bend * 0.12 * L); g.closePath();
        if (look === 'neon') { g.fillStyle = 'rgba(8, 10, 24, 0.86)'; g.fill(); glow(color, 0.2); g.strokeStyle = color; g.lineWidth = Math.max(1, L * 0.016); g.stroke(); noGlow(); }
        else if (look === 'glass') { g.fillStyle = color; g.globalAlpha = 0.3; g.fill(); g.globalAlpha = 0.8; g.strokeStyle = shade(color, 0.35); g.lineWidth = Math.max(0.6, L * 0.01); g.stroke(); g.globalAlpha = 1; }
        else { g.fillStyle = look === 'robot' ? shade(color, -0.25) : look === 'paper' ? shade(color, -0.06) : shade(color, -0.1); g.fill(); if (look === 'robot') { g.strokeStyle = accent; g.lineWidth = Math.max(0.6, L * 0.01); g.stroke(); } }
        // The head's point, the eye.
        const [hx, hy, hw] = pts[N];
        g.beginPath(); g.moveTo(hx, hy - hw * 0.4); g.lineTo(hx + 0.12 * L, hy - hw * 0.9); g.lineTo(hx, hy); g.closePath();
        if (look === 'neon') { glow(color, 0.15); g.strokeStyle = color; g.lineWidth = Math.max(1, L * 0.014); g.stroke(); noGlow(); }
        else { g.fillStyle = look === 'glass' ? shade(color, 0.3) : shade(color, 0.1); g.globalAlpha = look === 'glass' ? 0.6 : 1; g.fill(); g.globalAlpha = 1; }
        const eyeR = Math.max(1.2, 0.028 * L);
        if (look === 'robot' || look === 'neon') {
            glow(look === 'robot' ? accent : '#ffffff', 0.18);
            g.fillStyle = look === 'robot' ? accent : '#ffffff'; g.beginPath(); g.arc(hx - 0.05 * L, hy - hw * 0.55, eyeR, 0, Math.PI * 2); g.fill(); noGlow();
        } else {
            g.fillStyle = '#121212'; g.beginPath(); g.arc(hx - 0.05 * L, hy - hw * 0.55, eyeR, 0, Math.PI * 2); g.fill();
            if (look !== 'paper' && L > 40) { g.fillStyle = 'rgba(255, 255, 255, 0.8)'; g.beginPath(); g.arc(hx - 0.058 * L, hy - hw * 0.62, eyeR * 0.35, 0, Math.PI * 2); g.fill(); }
        }
        // Antennae: reaching forward while it hovers, swept back over its body while it swims (by its pace).
        g.strokeStyle = { plain: shade(color, -0.15), glass: shade(color, 0.35), robot: shade(color, -0.5), paper: shade(color, -0.2), neon: color }[look];
        g.lineWidth = Math.max(0.6, L * (look === 'paper' ? 0.016 : 0.011)); g.globalAlpha = look === 'glass' ? 0.75 : 1;
        if (look === 'neon') glow(color, 0.1);
        const back = still ? 0 : pace;
        for (const k of [0, 1]) {
            const wave = still ? 0 : Math.sin(secs * (3 + 4 * back) + k * 1.7) * (0.08 - 0.05 * back) * L;
            const cx = hx + (0.3 - 0.45 * back) * L; const cy = hy - (0.28 + 0.06 * back) * L + wave;
            const ex = hx + (0.62 - 1.25 * back) * L; const ey = hy - (0.08 + 0.2 * back) * L + wave * 1.4 + k * 0.08 * L;
            g.beginPath(); g.moveTo(hx - 0.02 * L, hy - hw * 0.3);
            g.quadraticCurveTo(cx, cy, ex, ey); g.stroke();
            if (look === 'robot') { g.fillStyle = accent; g.beginPath(); g.arc(ex, ey, Math.max(0.8, 0.014 * L), 0, Math.PI * 2); g.fill(); }
        }
        g.globalAlpha = 1; noGlow();
        g.restore();
        return undefined;
    }
    /**
     * Any character where it is: its sheet when it has one (loaded), else drawn: the shrimp, or a body of the art kit
     * (shape, glyph, parts) in its look. o: { secs, anim, pace, face, angle }.
     */
    function drawCharacter(x, y, L, st, color, o) {
        const face = o.face || { flip: false, sx: 1, edge: 0 };
        const img = st && st.asset ? images.get(st.asset) || image(st.asset) : null;
        if (img && img.complete && img.naturalWidth) return drawSheet(img, st, o.anim, o.secs, x, y, L, face.flip, { ...face, pace: o.pace, angle: o.angle });
        const art = win.OVStageArt;
        const body = st && st.body;
        if (!body || body === 'shrimp' || !art || !art.bodies[body]) return drawShrimp(x, y, L, color, o.secs, o.anim === 'swim', face.flip, o.pace, face, st);
        const look = st.look || 'plain';
        const paint = (px, py, PL) => {
            const mirror = st.faces === 'left' ? !face.flip : face.flip;
            g.save(); g.translate(px, py); if (o.angle) g.rotate(o.angle * Math.PI / 180);
            g.scale((mirror ? -1 : 1) * (face.sx == null ? 1 : face.sx), 1 + 0.06 * (face.edge || 0));
            const args = { L: PL, color, accent: st.accent, secs: o.secs, pace: o.pace || 0, st, still: motion() === 'off' };
            try { art.withLook(g, look === 'pixel' ? 'plain' : look, args, () => art.bodies[body](g, args)); } finally { g.restore(); }
        };
        if (look === 'pixel') return pixelate(x, y, L, paint);
        paint(x, y, L);
        return undefined;
    }
    /** Pixel art of anything: drawn small on its own canvas, then shown big with hard edges. paint(x, y, L) draws it. */
    function pixelate(x, y, L, paint) {
        const k = Math.max(2, Math.round(L / 30));
        const W = Math.ceil(L * 2.2); const H = Math.ceil(L * 1.8);
        const w = Math.max(4, Math.ceil(W / k)); const h = Math.max(4, Math.ceil(H / k));
        if (!pixelCanvas) pixelCanvas = document.createElement('canvas');
        if (pixelCanvas.width < w || pixelCanvas.height < h) { pixelCanvas.width = Math.max(w, pixelCanvas.width); pixelCanvas.height = Math.max(h, pixelCanvas.height); }
        const keep = g; const pg = pixelCanvas.getContext('2d');
        pg.clearRect(0, 0, pixelCanvas.width, pixelCanvas.height);
        g = pg;
        try { paint(w / 2, h / 2, L / k); } finally { g = keep; }
        const smooth = g.imageSmoothingEnabled;
        g.imageSmoothingEnabled = false;
        g.drawImage(pixelCanvas, 0, 0, w, h, Math.round(x - (w * k) / 2), Math.round(y - (h * k) / 2), w * k, h * k);
        g.imageSmoothingEnabled = smooth;
    }
    /** Words in a bubble over a sprite (its say). */
    function bubble(text, x, y, px) {
        g.font = `600 ${px}px system-ui, sans-serif`;
        const w = g.measureText(text).width + px; const h = px * 1.6;
        const bx = clamp(x - w / 2, box.x + 2, box.x + box.w - w - 2); const by = y - h - 6;
        g.fillStyle = 'rgba(255, 255, 255, 0.94)'; g.strokeStyle = 'rgba(0, 0, 0, 0.25)'; g.lineWidth = 1;
        g.beginPath();
        if (win.OVStageArt) win.OVStageArt.box(g, bx, by, w, h, h / 2); else g.rect(bx, by, w, h);
        g.moveTo(x - 5, by + h); g.lineTo(x, by + h + 6); g.lineTo(x + 5, by + h);
        g.fill(); g.stroke();
        g.fillStyle = '#15171f'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(text, bx + w / 2, by + h / 2 + 0.5);
    }
    /** A word an effect throws up (its size: 1 as a name, 2 twice that). */
    function wordAt(text, x, y, size) {
        const px = clamp(Math.round(box.h * 0.026 * size), 10, 64);
        g.font = `800 ${px}px system-ui, sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'bottom';
        g.lineWidth = Math.max(3, px * 0.18); g.strokeStyle = 'rgba(0,0,0,0.65)'; g.strokeText(text, x, y);
        g.fillStyle = '#ffffff'; g.fillText(text, x, y);
    }
    /** Pixel art: the plain shrimp drawn small, then shown big with hard pixel edges. */
    function drawPixel(x, y, L, color, secs, swim, flip, pace, face, st) {
        const k = Math.max(2, Math.round(L / 30));   // about 30 pixels nose to tail, whatever its size
        const W = Math.ceil(L * 2.2); const H = Math.ceil(L * 1.5);
        const w = Math.max(4, Math.ceil(W / k)); const h = Math.max(4, Math.ceil(H / k));
        if (!pixelCanvas) pixelCanvas = document.createElement('canvas');
        if (pixelCanvas.width < w || pixelCanvas.height < h) { pixelCanvas.width = Math.max(w, pixelCanvas.width); pixelCanvas.height = Math.max(h, pixelCanvas.height); }
        const keep = g; const pg = pixelCanvas.getContext('2d');
        pg.clearRect(0, 0, pixelCanvas.width, pixelCanvas.height);
        g = pg;
        try { drawShrimp(w / 2, h / 2, L / k, color, secs, swim, flip, pace, face, { ...st, look: 'plain' }); } finally { g = keep; }
        const smooth = g.imageSmoothingEnabled;
        g.imageSmoothingEnabled = false;
        g.drawImage(pixelCanvas, 0, 0, w, h, Math.round(x - (w * k) / 2), Math.round(y - (h * k) / 2), w * k, h * k);
        g.imageSmoothingEnabled = smooth;
    }
    /**
     * The keys a game takes (meta.input.keys) as a pad on a touch screen: A and B on the right, and the directions on
     * the left only when the game takes no taps (a phone's video is small: a game played by tapping keeps its picture).
     */
    // The game's own buttons (meta.input.buttons, 12-10): on every player's controls, a phone's and a computer's (with
    // 1 to 6 on the keyboard). A toggle lights while it is on: as the game says in the player's own line (players[id].on)
    // when it says, else as this player last set it.
    const btnLocal = new Map(); const btnDown = new Set();
    const btnPending = new Map(); // request id → the local toggle display until its reply
    // Who holds a key or a button now: the keyboard (by its key's code) and each finger or the mouse. The game hears the
    // first press and the last release, so letting go of a drawn key never stops the one still held on the keyboard.
    const holders = new Map();
    function held(id, who, isDown) {
        const by = holders.get(id) || new Set();
        if (isDown) by.add(who); else by.delete(who);
        if (by.size) holders.set(id, by); else holders.delete(id);
        return by.size > 0;
    }
    const keyBy = (name, who, isDown) => key(name, held(`k:${name}`, who, isDown));
    const buttonBy = (bt, who, isDown) => pressButton(bt, bt.toggle ? isDown : held(`b:${bt.key}`, who, isDown));   // a toggle turns at every press
    const buttonsOf = () => { const b = inputOf().buttons; return Array.isArray(b) ? b : []; };
    function btnOn(key) {
        if (you && Array.isArray(you.on)) return you.on.includes(key);
        let on = !!btnLocal.get(key);
        for (const [id, choice] of btnPending) if (choice.key === key && pending.has(id)) on = choice.on;
        return on;
    }
    /** Only the fallback light is optimistic. Keep an earlier pending choice if a later one is refused. */
    function settleToggle(id, ok) {
        const choice = btnPending.get(id);
        if (!choice) return;
        if (ok) {
            btnLocal.set(choice.key, choice.on);
            // A newer accepted choice supersedes older outstanding choices for the same light.
            for (const [at, earlier] of btnPending) {
                if (earlier.key === choice.key) btnPending.delete(at);
                if (at === id) break;
            }
        } else btnPending.delete(id);
        syncButtons();
    }
    function pressButton(bt, isDown) {
        if (!playing || !bt) return false;
        if (isDown && isLeaving()) return true;   // Leave waits: no new press (leaveGame)
        if (bt.toggle) {
            if (!isDown) return true;
            const on = !btnOn(bt.key);
            const id = ask('stage_input', { input: { type: 'button', key: bt.key, down: true, on } }, 'button', true);
            if (id) btnPending.set(id, { key: bt.key, on });
            syncButtons();
            return true;
        }
        if (isDown === btnDown.has(bt.key)) return true;
        if (isDown) btnDown.add(bt.key); else btnDown.delete(bt.key);
        const id = ask('stage_input', { input: { type: 'button', key: bt.key, down: isDown } }, 'button', true);
        if (isDown && id) pressAt.set(`b:${bt.key}`, id); else pressAt.delete(`b:${bt.key}`);
        paintKeys();
        return true;
    }
    // A button resting after use (players[id].cooldowns, seconds left): a sweep that empties as it comes back. The
    // longest left seen in one rest is its length.
    const coolOf = new Map();
    function syncButtons() {
        if (!chrome) return;
        for (const b of chrome.querySelectorAll('.stage-pad-key.is-toggle')) {
            const on = btnOn(b.getAttribute('data-btn'));
            b.classList.toggle('is-on', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        const cools = you && you.cooldowns && typeof you.cooldowns === 'object' ? you.cooldowns : {};
        for (const b of chrome.querySelectorAll('.stage-pad-key.is-btn')) {
            const k = b.getAttribute('data-btn');
            const left = Number(cools[k]) || 0;
            if (left > 0) {
                const of = Math.max(left, coolOf.get(k) || 0);
                coolOf.set(k, of);
                b.classList.add('is-cool');
                b.style.setProperty('--cd', String(Math.min(1, left / of)));
            } else if (b.classList.contains('is-cool')) {
                coolOf.delete(k);
                b.classList.remove('is-cool');
                b.style.removeProperty('--cd');
            }
        }
    }
    /**
     * The keys a viewer can press (12-31, the owner: "nobody knows that Space is A"). A phone gets a direction pad and A
     * and B with the game's names for them (input.a: "Harvest"), 48 px each; a computer gets the same keys small, each
     * named with the key that presses it (A Harvest, Space). Only the keys the game takes, never its buttons twice. Each
     * finger holds its own key (pointer events per finger); lifting it, pointercancel or leaving the page lets go. A key
     * is lit while held (aria-pressed), by the keyboard too, and a press Bot refuses is unlit and said once in the pad's
     * own line. The keys never take the focus from the game.
     */
    const DIR_NAMES = { up: 'Up', down: 'Down', left: 'Left', right: 'Right' };
    const KEY_HINT = { a: 'Space', b: 'X' };
    const padHeld = new Map();   // pointer id → { k } or { bt }: the key each finger or the mouse holds
    const pressAt = new Map();   // 'k:up' or 'b:map' → the id of the press still held (a refusal names it)
    function glyphOf(dir) {
        // Shared's arrows, drawn once in the panel's page (server/web/render.js stageGlyphs); a page without them keeps
        // the pad's drawn triangles.
        if (!doc.getElementById(`ovs-g-${dir}`)) return null;
        const NS = 'http://www.w3.org/2000/svg';
        const s = doc.createElementNS(NS, 'svg');
        s.setAttribute('class', 'stage-pad-glyph'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('focusable', 'false');
        const u = doc.createElementNS(NS, 'use');
        u.setAttribute('href', `#ovs-g-${dir}`);
        s.append(u);
        return s;
    }
    function padPress(e, what) {
        e.preventDefault();   // no focus, no text selection, no long-press menu
        if (padHeld.has(e.pointerId)) return;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* fine */ }
        padHeld.set(e.pointerId, what);
        if (what.k) keyBy(what.k, e.pointerId, true); else buttonBy(what.bt, e.pointerId, true);
    }
    function padLet(e) {
        const what = padHeld.get(e.pointerId);
        if (!what) return;
        padHeld.delete(e.pointerId);
        if (what.k) keyBy(what.k, e.pointerId, false); else buttonBy(what.bt, e.pointerId, false);
    }
    // A finger lifted anywhere lets its key go, even when the pad was drawn again under it.
    win.addEventListener('pointerup', padLet, true);
    win.addEventListener('pointercancel', padLet, true);
    /** Light the keys held now: by a finger, the mouse or the keyboard. */
    function paintKeys() {
        if (!chrome) return;
        for (const b of chrome.querySelectorAll('.stage-pad-key[data-k], .stage-pad-key.is-btn:not(.is-toggle)')) {
            const k = b.getAttribute('data-k');
            const on = k ? down.has(k) : btnDown.has(b.getAttribute('data-btn'));
            b.classList.toggle('is-down', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
    }
    /** A refused press, said once in the pad's own line (the toast when there is no pad). */
    let lineTimer = 0;
    function padLine(text) {
        const line = chrome && chrome.querySelector('.stage-pad-line');
        if (!line) { toast(text); return; }
        if (line.textContent !== text) line.firstChild.textContent = text;   // the same words again are not said again
        line.hidden = false;
        placePad();
        clearTimeout(lineTimer);
        lineTimer = setTimeout(() => { line.hidden = true; line.firstChild.textContent = ''; placePad(); }, 3200);
    }
    /** A key or button press was refused: if it is still held it is let go, so it is not lit as if it worked. */
    function refused(id, error) {
        for (const [k, at] of pressAt) {
            if (at !== id) continue;
            pressAt.delete(k);
            (k[0] === 'k' ? down : btnDown).delete(k.slice(2));
            holders.delete(k);
            paintKeys();
        }
        padLine(error || 'That press did not count.');
    }
    function letAllGo() {
        padHeld.clear(); holders.clear();
        for (const k of [...down]) key(k, false);
        for (const k of [...btnDown]) pressButton(buttonsOf().find((b) => b.key === k), false);
    }
    /** The keys the pad draws, for renderPad and the join hint alike. */
    function padKeys(touch) {
        const input = inputOf();
        // A phone draws the directions only for a game played without taps on the picture; a computer every key it takes.
        const keys = (input.keys || []).filter((k) => !touch || k === 'a' || k === 'b' || keysOnly());
        return keys;
    }
    /**
     * The hint on joining (12-31: "Arrow keys or WASD steer" on a phone): a touch screen gets the game's words for touch
     * (meta.tap_touch), else "Use the keys below." when it draws keys there, else its one hint (meta.tap).
     */
    function hintOf(game) {
        if (!game) return '';
        if (coarse()) {
            if (game.tap_touch) return game.tap_touch;
            if (padKeys(true).length || buttonsOf().length) return 'Use the keys below.';
        }
        return game.tap || '';
    }
    function renderPad() {
        if (!chrome) return;
        let pad = chrome.querySelector('.stage-pad');
        const input = inputOf();
        const touch = coarse();
        const keys = padKeys(touch);
        const buttons = buttonsOf();
        if (!(frame && frame.game && playing && (keys.length || buttons.length))) { if (pad) pad.remove(); if (layer) layer.classList.remove('has-pad', 'has-keys-room'); btnLocal.clear(); btnPending.clear(); btnDown.clear(); tellKeys(); return; }
        if (pad) { syncButtons(); paintKeys(); placePad(); return; }   // placePad tells the page
        pad = el('div', `stage-pad${touch ? '' : ' is-desk'}`, { 'data-bot-hit': '' });
        const line = el('p', 'stage-pad-line', { role: 'status' });
        line.append(el('span'));
        line.hidden = true;
        const dirs = el('div', 'stage-pad-group stage-pad-dirs'); const acts = el('div', 'stage-pad-group stage-pad-acts'); const btns = el('div', 'stage-pad-group stage-pad-btns');
        const hold = (b, what) => {
            b.addEventListener('pointerdown', (e) => padPress(e, what));
            b.addEventListener('lostpointercapture', padLet);
            b.addEventListener('contextmenu', (e) => e.preventDefault());
        };
        for (const k of keys) {
            const act = k === 'a' || k === 'b';
            const name = act ? (input[k] || '') : DIR_NAMES[k];
            const b = el('button', `stage-pad-key${act ? ' is-act' : ''}`, { type: 'button', tabindex: '-1', 'data-k': k, 'aria-pressed': 'false', 'aria-label': act ? (name ? `${k.toUpperCase()}: ${name}` : k.toUpperCase()) : name });
            if (act) {
                b.append(el('span', 'stage-pad-letter', { text: k.toUpperCase(), 'aria-hidden': 'true' }));
                if (name) b.append(el('span', 'stage-pad-name', { text: name, 'aria-hidden': 'true' }));
                if (!touch) b.append(el('kbd', 'stage-pad-hint', { text: KEY_HINT[k], 'aria-hidden': 'true' }));
            } else { const gl = glyphOf(k); if (gl) b.append(gl); }
            hold(b, { k });
            (act ? acts : dirs).append(b);
        }
        buttons.forEach((bt, i) => {
            const b = el('button', `stage-pad-key is-act is-btn${bt.toggle ? ' is-toggle' : ''}`, { type: 'button', tabindex: '-1', 'data-btn': bt.key, 'aria-label': bt.label, text: bt.label, 'aria-pressed': 'false' });
            // Only 1–6 have a keyboard shortcut (onKey), even if a frame carries extra buttons.
            if (!touch && i < 6) b.append(el('kbd', 'stage-pad-hint', { text: String(i + 1), 'aria-hidden': 'true' }));
            hold(b, { bt });
            btns.append(b);
        });
        // A screen reader's press (a click with no pointer behind it): down and up at once.
        pad.addEventListener('click', (e) => {
            const b = e.detail === 0 && e.target.closest && e.target.closest('.stage-pad-key');
            if (!b) return;
            const k = b.getAttribute('data-k'); const bt = buttons.find((x) => x.key === b.getAttribute('data-btn'));
            if (k) { key(k, true); setTimeout(() => key(k, false), 120); } else if (bt) { pressButton(bt, true); if (!bt.toggle) setTimeout(() => pressButton(bt, false), 120); }
        });
        dirs.classList.toggle('is-row', !keys.includes('up') && !keys.includes('down'));
        pad.append(line, ...[dirs, acts, btns].filter((g) => g.childNodes.length));
        pad.classList.toggle('has-dirs', dirs.childNodes.length > 0);
        chrome.append(pad);
        if (layer) layer.classList.add('has-pad');
        syncButtons();
        paintKeys();
        placePad();   // and tells the page
    }
    /**
     * The bar and your chip keep above the pad: the layer says how far up from its foot the pad reaches. When the frame runs
     * on below the picture (ov-bot-video's rect) by the pad's height at least, the page gave the keys a strip of their own:
     * the pad stands in it, 8 px from its foot (panel.css .has-keys-room), and never over the picture.
     */
    function placePad() {
        const pad = chrome && chrome.querySelector('.stage-pad');
        if (!pad) return;   // the chrome is being drawn again: renderPad says whether the keys stay
        if (!layer) { tellKeys(); return; }
        // The keys' own height, not the pad's: a refused press's line (padLine, a row above the keys) made the pad taller
        // than the strip for 3.2 s, and the keys leapt up over the picture from under the thumb. Measured first: it may
        // choose the pad's compact layout.
        const need = keysNeed(pad);
        let L = layer.getBoundingClientRect(); let P = pad.getBoundingClientRect();
        const room = overlayMode && pageRect ? L.height - (pageRect.y + pageRect.h) : 0;
        const inRoom = need > 0 && room >= need + 8;
        if (inRoom !== layer.classList.contains('has-keys-room')) { layer.classList.toggle('has-keys-room', inRoom); L = layer.getBoundingClientRect(); P = pad.getBoundingClientRect(); }
        if (L.height && P.height) layer.style.setProperty('--stage-pad-top', `${Math.round(L.bottom - P.top)}px`);
        placeToast();
        tellKeys(need);   // the phone turned: the keys may need another height
    }
    // The highest strip Live gives the keys (OpenVibe.Live bot-embed.js KEYS_MAX): a taller ask is cut to it.
    const KEYS_STRIP_MAX = 320;
    /**
     * How high the keys stand, in px: the pad's groups without its line, the taller of its two layouts. A short frame
     * (is-short) lays the directions in a row, and the strip Live gives makes the frame tall enough for the cross: the
     * same keys then stand higher (the cross) or, on a narrow phone where the row no longer fits beside A and B, wrap
     * lower than it. Keys that, with 8 px on each side, would not fit the highest strip Live gives (six buttons with long
     * labels on a 320 px phone: three rows of them over the cross) take the pad's compact layout (is-tight, panel.css):
     * the buttons in at most two rows, the directions a thumb's least. Keys that fit keep the pad as it is.
     */
    function keysNeed(pad) {
        if (!layer) return 0;
        const short = layer.classList.contains('is-short');
        const measure = () => {
            const P = pad.getBoundingClientRect();
            let top = P.bottom;
            for (const g of pad.children) if (!g.classList.contains('stage-pad-line')) top = Math.min(top, g.getBoundingClientRect().top);
            return P.height > 0 ? Math.ceil(P.bottom - top) : 0;
        };
        const both = () => {
            layer.classList.toggle('is-short', !short);
            const other = measure();
            layer.classList.toggle('is-short', short);
            return Math.max(measure(), other);
        };
        if (!overlayMode || pad.classList.contains('is-desk')) return both();
        pad.classList.remove('is-tight');
        const need = both();
        if (need + 16 <= KEYS_STRIP_MAX) return need;
        pad.classList.add('is-tight');
        return both();
    }
    // An event's look when its game declares none (games written before meta.effects keep theirs).
    const OLD_FX = {
        eat: [{ fx: 'bubbles', count: 5 }, { fx: 'word', text: '+1' }],
        food: [{ fx: 'ring', color: '#ffdca0' }],
        upgrade: [{ fx: 'ring', color: '#a0dcff' }, { fx: 'word' }],
    };
    const CONFETTI = ['#ff5a5f', '#ffd84a', '#5fd38a', '#5ab0ff', '#c77dff', '#ff9f43'];
    let shake = null;
    function shakeAt(t) {
        if (!shake) return null;
        const k = (t - shake.at) / shake.life;
        if (k >= 1) { shake = null; return null; }
        const a = shake.amp * (1 - k);
        return { x: Math.sin(t * 0.09) * a, y: Math.cos(t * 0.11) * a };
    }
    /** An event on every screen: its own fx, else its game's meta.effects for its type, else the old defaults, else a ring. */
    function effect(e) {
        const t = performance.now();
        const few = motion() === 'calm';
        const fxs = (frame && frame.game && frame.game.effects) || {};
        const list = e.fx ? [{ fx: e.fx, ...(e.color ? { color: e.color } : {}) }] : (fxs[e.type] || OLD_FX[e.type] || [{ fx: 'ring', color: '#ffffff' }]);
        const R = Math.random;
        for (const r of list) {
            const color = r.color || e.color || '#ffffff';
            const n = Math.max(1, Math.round((r.count || 0) * (few ? 0.4 : 1)));
            const life = r.life || 0;
            const size = r.size || 1;
            if (r.fx === 'ring') effects.push({ kind: 'ring', x: e.x, y: e.y, color, size, at: t, life: life || 700 });
            else if (r.fx === 'bubbles') {
                for (let i = 0; i < (r.count ? n : (few ? 2 : 5)); i++) effects.push({ kind: 'bubble', x: e.x, y: e.y, dx: (R() - 0.5), v: 0.6 + R() * 0.8, r: R() * 2 * size, at: t + i * 40, life: life || 900 });
            } else if (r.fx === 'word') {
                const text = r.text || e.text;
                // One word at a spot at a time: a shoal eating together shows one +1, not a pile.
                if (text && !effects.some((w) => w.kind === 'word' && w.text === text && t - w.at < 500 && Math.abs(w.x - e.x) < 0.04 && Math.abs(w.y - e.y) < 0.04)) {
                    effects.push({ kind: 'word', text, x: e.x, y: e.y, size, at: t, life: life || (text.length > 3 ? 1400 : 1000) });
                }
            } else if (r.fx === 'burst' || r.fx === 'sparkle') {
                const count = r.count ? n : (few ? 4 : (r.fx === 'burst' ? 10 : 8));
                for (let i = 0; i < count; i++) {
                    const a = (i / count) * Math.PI * 2 + R() * 0.5; const v = (r.fx === 'burst' ? 0.25 : 0.12) * size * (0.6 + R() * 0.6);
                    effects.push({ kind: 'bit', form: r.fx === 'sparkle' ? 'star' : 'dot', x: e.x, y: e.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, fall: r.fx === 'burst' ? 0.15 : 0, r: (r.fx === 'sparkle' ? 0.008 : 0.006) * size, spin: 3, color, at: t, life: life || 700 });
                }
                if (r.fx === 'sparkle') effects.push({ kind: 'ring', x: e.x, y: e.y, color, size: size * 0.7, at: t, life: 500 });
            } else if (r.fx === 'confetti') {
                const count = r.count ? n : (few ? 10 : 24);
                for (let i = 0; i < count; i++) {
                    const a = -Math.PI / 2 + (R() - 0.5) * 2.2; const v = (0.35 + R() * 0.35) * size;
                    effects.push({ kind: 'bit', form: 'rect', x: e.x, y: e.y, vx: Math.cos(a) * v * 0.6, vy: Math.sin(a) * v, fall: 0.9, r: 0.006 * size, spin: (R() - 0.5) * 14, color: r.color || CONFETTI[i % CONFETTI.length], at: t, life: life || 1600 });
                }
            } else if (r.fx === 'flash') effects.push({ kind: 'flash', x: 0.5, y: 0.5, color, at: t, life: life || 350 });
            else if (r.fx === 'shake' && !few) shake = { at: t, life: life || 400, amp: 0.012 * size };
        }
        if (effects.length > 240) effects.splice(0, effects.length - 240);
    }

    // ── Taps ─────────────────────────────────────────────────────────────────────────────────────────────────────
    function onTap(e) {
        if (!frame || !frame.game) return;
        const r = canvas.getBoundingClientRect();
        const A = playArea();
        const x = (e.clientX - r.left - A.x) / A.w; const y = (e.clientY - r.top - A.y) / A.h;
        if (x < 0 || x > 1 || y < 0 || y > 1) return;
        e.preventDefault();
        if (armed && frame.tools) {
            ask('stage_owner', { action: armed.name, args: { ...(armed.args || {}), x, y } });
            if (motion() !== 'off') effect({ type: armed.name, x, y });
            return;
        }
        // Not playing: a tap opens the picker. A game with nothing to pick joins only on Play: a stray tap on the picture
        // put the viewer in (one that says input.tap: false too, 12-31).
        if (!playing) { if (frame.game.picker !== 'none' || !frame.game.can_play) openPicker(); return; }
        if (isLeaving()) return;   // Leave waits: no new move (leaveGame)
        const input = inputOf();
        if (input.tap === false && !input.aim) return;
        ask('stage_input', { input: { type: 'tap', x, y } }, 'tap');
        if (motion() !== 'off') effect({ type: 'tap', x, y });
        // Aiming: while the finger or the button stays down, where it moves goes to the game (at the tap pace).
        if (input.aim) { aiming = { id: e.pointerId, last: performance.now() }; try { canvas.setPointerCapture(e.pointerId); } catch { /* fine */ } }
        loop();
    }
    const inputOf = () => (frame && frame.game && frame.game.input) || { tap: true, aim: false, keys: [] };
    let aiming = null;
    function onAim(e) {
        if (!aiming || e.pointerId !== aiming.id || !playing || isLeaving()) return;
        const t = performance.now();
        if (t - aiming.last < Math.max(100, (frame.game.settings && frame.game.settings.tap_ms) || 250)) return;
        const r = canvas.getBoundingClientRect(); const A = playArea();
        const x = clamp((e.clientX - r.left - A.x) / A.w, 0, 1); const y = clamp((e.clientY - r.top - A.y) / A.h, 0, 1);
        aiming.last = t;
        ask('stage_input', { input: { type: 'aim', x, y } }, 'aim');
    }
    const endAim = (e) => { if (aiming && (!e || e.pointerId === aiming.id)) aiming = null; };
    // Keys (meta.input.keys): arrows or WASD, A on Space, Z or J, B on X, K or Enter. A press and its release, never a repeat.
    const KEYMAP = { ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down', ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right', Space: 'a', KeyZ: 'a', KeyJ: 'a', KeyX: 'b', KeyK: 'b', Enter: 'b' };
    const down = new Set();
    function key(name, isDown) {
        if (!playing || !(inputOf().keys || []).includes(name)) return false;
        if (isDown && isLeaving()) return true;   // Leave waits: no new press, and so no release to lose (leaveGame)
        if (isDown === down.has(name)) return true;
        if (isDown) down.add(name); else down.delete(name);
        const id = ask('stage_input', { input: { type: 'key', key: name, down: isDown } }, 'key', true);
        if (isDown && id) pressAt.set(`k:${name}`, id); else pressAt.delete(`k:${name}`);
        paintKeys();
        return true;
    }
    function onKey(e) {
        const digit = /^Digit([1-6])$/.exec(e.code || '');
        const bt = digit ? buttonsOf()[Number(digit[1]) - 1] : null;
        if (bt && playing && !e.altKey && !e.ctrlKey && !e.metaKey) {
            const tag = e.target && e.target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
            e.preventDefault();
            if (e.repeat) return;
            buttonBy(bt, e.code, e.type === 'keydown');
            return;
        }
        const name = KEYMAP[e.code];
        if (!name || e.altKey || e.ctrlKey || e.metaKey) return;
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
        if (e.repeat) { if (playing && (inputOf().keys || []).includes(name)) e.preventDefault(); return; }
        if (keyBy(name, e.code, e.type === 'keydown')) e.preventDefault();
    }
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('keyup', onKey);
    // Leaving the page (another window, another tab, the phone locked) lets every key go.
    win.addEventListener('blur', letAllGo);
    win.addEventListener('pagehide', letAllGo);
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) letAllGo(); });
    function hitOn() {
        if (!hit) return;
        const want = !(overlayMode && look === 'off') && !!(frame && frame.game && (frame.game.can_play || frame.tools));
        if (hit.hidden === want) hit.hidden = !want;
        canvas.style.pointerEvents = want ? 'auto' : 'none';
    }

    // ── The game's chrome: Play, the picker, the owner's tools ───────────────────────────────────────────────────
    let sheet = null;
    function closeSheet() { if (sheet) { sheet.remove(); sheet = null; } }
    /**
     * Over a stream the stage's buttons share the picture with the robot's own controls (Bot's overlay: the stick, the
     * look pad, their buttons). The bar sits in the widest free stretch beside them, at its own height; on a phone it
     * wrapped into a second row under the joystick. Measured, so any arrangement the owner made is kept clear.
     */
    /** Where the owner put the game's buttons (frame.game.controls): top, bottom, or a point each for the bar and your card. */
    const controls = () => (frame && frame.game && frame.game.controls) || { bar: 'top' };
    function placeChrome() {
        if (!chrome || !layer) return;
        const c = controls();
        layer.classList.toggle('bar-bottom', c.bar === 'bottom');
        const bar = chrome.querySelector('.stage-bar');
        if (bar && c.bar && typeof c.bar === 'object') placeAt(bar, c.bar);
        else if (bar) { bar.classList.remove('is-placed'); Object.assign(bar.style, { top: '', bottom: '', right: '', transform: '' }); fitBar(); }
        for (const mine of chrome.querySelectorAll('.stage-you, .stage-me')) {
            if (c.you) placeAt(mine, c.you);
            else { mine.classList.remove('is-placed'); Object.assign(mine.style, { left: '', top: '', right: '', bottom: '', transform: '' }); }
        }
        placePad();
        placeToast();
    }
    /** A piece of the chrome centred on a point ({ x, y }, shares of the layer), kept whole inside it. */
    let safeB = 0;   // the page's controls at the picture's foot (ov-bot-safe), in px
    /** The page says it once, often before the stage has loaded (a refresh, a change of view): the layer takes it when it is made. */
    function keepAbove() {
        if (!layer) return;
        layer.style.setProperty('--stage-safe-b', `${safeB}px`);
        fitSheet();
    }
    /** A sheet has little height on a phone's player: under 300 px above the page's controls it takes its short layout. */
    function fitSheet() {
        const h = layer ? layer.clientHeight : 0;
        if (h) layer.classList.toggle('is-short', h - (overlayMode ? safeB : 0) < 300);
    }
    function placeAt(node, pt) {
        node.classList.add('is-placed');
        const L = layer.getBoundingClientRect();
        if (!L.width || !L.height) return;
        Object.assign(node.style, { left: '0px', top: '0px', right: 'auto', bottom: 'auto', transform: 'none', width: '', maxWidth: '' });
        const r = node.getBoundingClientRect();
        // Over a stream the bottom strip is the player's bar (Live keeps it above this layer): stop short of it.
        // With the page's own measure (ov-bot-safe, 12-12) the floor is exactly above its controls.
        const floor = overlayMode ? (safeB > 0 ? L.height - safeB : L.height * 0.86) : L.height;
        const left = Math.max(6, Math.min(L.width - r.width - 6, pt.x * L.width - r.width / 2));
        const top = Math.max(6, Math.min(floor - r.height - 6, pt.y * L.height - r.height / 2));
        Object.assign(node.style, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
    }
    function fitBar() {
        if (!overlayMode || !chrome || !layer) return;
        const bar = chrome.querySelector('.stage-bar');
        if (!bar) return;
        bar.classList.remove('is-fitted');
        Object.assign(bar.style, { left: '', width: '', maxWidth: '' });
        const L = layer.getBoundingClientRect();
        if (!L.width) return;
        const others = [...doc.querySelectorAll('[data-bot-hit]')].filter((x) => !layer.contains(x) && !x.hidden && x.getClientRects().length > 0);   // drawn (fixed ones too)
        const fit = () => {
            const b = bar.getBoundingClientRect();
            // A control counts when it reaches 8 px into the bar's band (the top corner's buttons only graze it).
            const blocks = others.map((x) => x.getBoundingClientRect()).filter((r) => r.width && r.height && r.bottom > b.top + 8 && r.top < b.top + Math.max(b.height, 96) - 8 && r.width < L.width * 0.9);
            if (!blocks.some((r) => r.right > b.left && r.left < b.right)) return false;
            // The free stretches across the layer, between the controls at the bar's height; the widest one wins.
            const edges = blocks.map((r) => [Math.max(0, r.left - L.left), Math.min(L.width, r.right - L.left)]).sort((a, c) => a[0] - c[0]);
            let best = [0, 0]; let from = 0;
            for (const [a, c] of [...edges, [L.width, L.width]]) {
                if (a - from > best[1] - best[0]) best = [from, a];
                from = Math.max(from, c);
            }
            const w = best[1] - best[0] - 16;
            if (w < 120) return false;
            bar.classList.add('is-fitted');
            Object.assign(bar.style, { left: `${best[0] + 8}px`, width: `${w}px`, maxWidth: `${w}px` });
            return true;
        };
        // Twice: a narrower bar may wrap taller and meet a control lower down.
        if (fit()) fit();
    }
    function renderChrome() {
        if (!chrome) return;
        if (!playing) setIdle(false);
        chrome.textContent = '';
        const game = frame && frame.game;
        if (!game) { if (layer) layer.classList.remove('has-pad', 'has-keys-room'); tellKeys(); return; }
        if (game.error && frame.tools) chrome.append(el('p', 'stage-error', { text: game.error, role: 'status' }));
        const bar = el('div', 'stage-bar', { 'data-bot-hit': '' });
        if (!playing && game.can_play && game.running) {
            const play = el('button', 'stage-chip is-primary', { type: 'button', text: `Play ${game.name}` });
            play.addEventListener('click', openPicker);
            bar.append(play);
        } else if (!game.can_play && !frame.tools) {
            bar.append(el('span', 'stage-chip', { text: 'Sign in to play' }));
        } else if (playing && isNarrow()) {
            // A phone: Leave, your numbers, the moves and sound wait in the You chip's sheet (renderYou).
        } else if (playing) {
            const leave = el('button', 'stage-chip', { type: 'button', text: 'Leave' });
            leave.addEventListener('click', leaveGame);
            bar.append(leave);
        }
        if (frame.tools) {
            // The game's own tools (meta.tools): a tool placed by a tap is armed until pressed again.
            const list = toolsOf();
            narrowNow = isNarrow();
            const armedChip = () => {
                const b = el('button', 'stage-chip is-on', { type: 'button', 'aria-pressed': 'true', text: `Tap to place: ${armed.label}` });
                b.addEventListener('click', () => { armed = null; renderChrome(); });
                return b;
            };
            if (narrowNow) {
                // A phone's video is small: the tools wait behind one chip, so the bar stays a line.
                if (armed) bar.append(armedChip());
                else {
                    const tools = el('button', 'stage-chip', { type: 'button', text: 'Tools', 'aria-haspopup': 'dialog' });
                    tools.addEventListener('click', openTools);
                    bar.append(tools);
                }
            } else {
                // A computer: the first three on the bar, the rest under More (with the players).
                for (const t of list.slice(0, 3)) bar.append(armed && armed === t ? armedChip() : toolChip(t));
                const people = el('button', 'stage-chip', { type: 'button', text: list.length > 3 ? 'More' : 'Players', 'aria-haspopup': 'dialog' });
                people.addEventListener('click', list.length > 3 ? openTools : openPlayers);
                bar.append(people);
            }
        }
        narrowNow = isNarrow();
        if (layer) layer.classList.toggle('is-narrow', narrowNow);
        fitSheet();
        if (Object.keys(soundsOf()).length && !(playing && narrowNow)) bar.append(soundChip());
        if (overlayMode && !backdropOn && !(playing && narrowNow)) bar.append(lookChip());
        if (bar.childNodes.length) chrome.append(bar);
        renderYou();   // the chrome was rebuilt: this viewer's own card with it
        placeChrome();
        renderPad();
    }
    let narrowNow = false;
    const isNarrow = () => !!(overlayMode && layer && layer.getBoundingClientRect().width < 560);
    const toolsOf = () => (frame && frame.game && Array.isArray(frame.game.tools) ? frame.game.tools : []);
    /** Use one of the game's tools: arm it (placed by a tap), ask first (confirm), or do it now. */
    function useTool(t, b) {
        if (t.tap) { armed = armed === t ? null : t; closeSheet(); renderChrome(); return; }
        if (t.confirm && b && !b.dataset.sure) { b.dataset.sure = '1'; const s = b.querySelector('strong') || b; s.textContent = t.confirm; return; }
        ask('stage_owner', { action: t.name, args: t.args || {} });
        if (b && b.dataset.sure) { delete b.dataset.sure; const s = b.querySelector('strong') || b; s.textContent = t.label; }
        toast(`${t.label}: done`);
    }
    function toolChip(t) {
        const b = el('button', 'stage-chip', { type: 'button', text: t.label, ...(t.words ? { title: t.words } : {}) });
        b.addEventListener('click', () => useTool(t, b));
        return b;
    }
    /** The owner's tools behind one chip (a phone, or more than three): the game's own, then the players. */
    function openTools() {
        closeSheet();
        sheet = el('div', 'stage-sheet', { role: 'dialog', 'aria-label': 'Tools', 'data-bot-hit': '' });
        const head = el('div', 'stage-sheet-head');
        head.append(el('strong', '', { text: 'Tools' }));
        const x = el('button', 'stage-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const list = el('div', 'stage-moves');
        const item = (label, words, fn) => {
            const b = el('button', 'stage-move', { type: 'button' });
            b.append(el('strong', '', { text: label }), el('span', '', { text: words }));
            b.addEventListener('click', fn);
            list.append(b);
        };
        for (const t of toolsOf()) {
            const b = el('button', 'stage-move', { type: 'button' });
            b.append(el('strong', '', { text: t.label }), el('span', '', { text: t.words || (t.tap ? 'Tap where it goes' : '') }));
            b.addEventListener('click', () => { if (!t.tap && !t.confirm) closeSheet(); useTool(t, b); });
            list.append(b);
        }
        item('Players', 'Who is playing; remove or time out', () => { openPlayers(); });
        sheet.append(head, list);
        chrome.append(sheet);
    }
    function openPicker() {
        const game = frame && frame.game;
        if (!game) return;
        closeSheet();
        // Nothing to pick (meta.picker: 'none', a keypad): Play joins at once, and a second Play while that join waits
        // sends nothing (two joins, the Leave between their answers and the late one's yes put the player back, 12-31).
        // An answer lost with a dropped connection or a stopped game holds Play back no longer than JOIN_WAIT_MS.
        if (game.picker === 'none' && game.can_play) {
            if (joinSent && pending.has(joinSent.id) && Date.now() - joinSent.at < JOIN_WAIT_MS) return;
            const id = ask('stage_input', { input: { type: 'join' } }, 'join', true);
            joinSent = id ? { id, at: Date.now() } : null;
            return;
        }
        fitSheet();
        sheet = el('div', 'stage-sheet stage-picker', { role: 'dialog', 'aria-label': game.join || 'Join', 'data-bot-hit': '' });
        const head = el('div', 'stage-sheet-head');
        head.append(el('strong', '', { text: game.join || 'Join' }));
        const x = el('button', 'stage-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        sheet.append(head);
        if (!game.can_play) { sheet.append(el('p', 'stage-note', { text: 'Sign in on this page to play.' })); chrome.append(sheet); return; }
        const styles = (game.styles.length ? game.styles : ['default']).map((s) => (typeof s === 'string' ? { key: s, label: s } : s));
        const row = el('div', 'stage-styles', { role: 'radiogroup', 'aria-label': 'Style' });
        let pick = styles[0].key;
        const tiles = [];
        for (const st of styles) {
            const b = el('button', 'stage-style', { type: 'button', role: 'radio', 'aria-checked': String(st.key === pick), 'aria-label': st.label });
            const c = el('canvas', 'stage-style-pic', { width: '120', height: '80', 'aria-hidden': 'true' });
            b.append(c, el('span', '', { text: String(st.label).replace(/[-_]/g, ' ') }));
            b.addEventListener('click', () => { pick = st.key; for (const tb of tiles) tb.setAttribute('aria-checked', String(tb === b)); });
            tiles.push(b); row.append(b);
            if (game.picker === 'swatch') swatch(c, st.color || colorOf(st.key));
            else previewWith(c, st.key, { ...(gameStyles()[st.key] || {}), ...(st.color && !(gameStyles()[st.key] || {}).color ? { color: st.color } : {}) }, { secs: 0.4 });
        }
        const go = el('button', 'stage-go', { type: 'button', text: 'Join' });
        go.addEventListener('click', () => { go.disabled = true; ask('stage_input', { input: { type: 'join', style: pick } }, 'join'); });
        sheet.append(row, go);
        chrome.append(sheet);
    }
    function preview(c, name) { previewWith(c, name, gameStyles()[name]); }
    /** A style as a plain colour (meta.picker: 'swatch', a paint game): a lit dot, like the board's. */
    function swatch(c, color) {
        const x = c.getContext('2d');
        const r = Math.min(c.width, c.height) * 0.32;
        x.clearRect(0, 0, c.width, c.height);
        x.fillStyle = color; x.beginPath(); x.arc(c.width / 2, c.height / 2, r, 0, Math.PI * 2); x.fill();
        x.fillStyle = 'rgba(255,255,255,0.35)'; x.beginPath(); x.arc(c.width / 2 - r * 0.3, c.height / 2 - r * 0.3, r * 0.35, 0, Math.PI * 2); x.fill();
    }
    function previewWith(c, name, st, o = {}) {
        const pg = c.getContext('2d');
        const img = st && st.asset ? image(st.asset) : null;
        const paint = () => {
            const keep = g; g = pg;
            pg.clearRect(0, 0, c.width, c.height);
            // Fitted to the canvas, whatever its size (the picker's 120 × 80, the Stage page's 160 × 120).
            const drawn = !(img && img.complete && img.naturalWidth) && st && st.body && st.body !== 'shrimp';
            const L = Math.min(c.width * 0.66, c.height * (drawn ? 0.7 : 1.0));
            const face = { flip: !!o.flip, sx: o.sx == null ? 1 : o.sx, edge: o.edge || 0 };
            const color = (st && (st.color || st.artColor)) || colorOf(name, st);
            try {
                const y = (drawn || (img && img.complete && img.naturalWidth) ? c.height / 2 : c.height * 0.55) + (o.bob || 0);
                drawCharacter(c.width / 2, y, L, st, color, { secs: o.secs == null ? 0.4 : o.secs, anim: o.anim || 'idle', pace: o.pace || 0, face, angle: 0 });
            } finally { g = keep; }
        };
        if (img && !img.complete) img.addEventListener('load', paint, { once: true });
        paint();
    }
    function openPlayers() {
        closeSheet();
        sheet = el('div', 'stage-sheet', { role: 'dialog', 'aria-label': 'Players', 'data-bot-hit': '' });
        const head = el('div', 'stage-sheet-head');
        head.append(el('strong', '', { text: `Players (${sprites.size})` }));
        const x = el('button', 'stage-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        const list = el('ul', 'stage-players');
        for (const rec of sprites.values()) {
            const li = el('li');
            li.append(el('span', '', { text: rec.s.label || rec.s.id }));
            const rm = el('button', 'stage-chip', { type: 'button', text: 'Remove' });
            rm.addEventListener('click', () => { ask('stage_owner', { action: 'remove', args: { player: rec.s.player || rec.s.id } }); li.remove(); });
            li.append(rm);
            list.append(li);
        }
        if (!sprites.size) list.append(el('li', 'stage-note', { text: 'Nobody is playing yet.' }));
        const tools = el('div', 'stage-tools');
        const reset = el('button', 'stage-chip is-danger', { type: 'button', text: 'Reset the game' });
        reset.addEventListener('click', () => {
            if (reset.dataset.sure) { ask('stage_owner', { action: 'reset', args: {} }); closeSheet(); return; }
            reset.dataset.sure = '1'; reset.textContent = 'Reset: everyone leaves. Sure?';
        });
        tools.append(reset);
        sheet.append(head, list, tools);
        if (frame.owner && frame.game) sheet.append(settingsForm(frame.game.settings || {}));
        chrome.append(sheet);
    }
    function settingsForm(s) {
        const f = el('form', 'stage-settings');
        const num = (name, label, value, min, max, step) => {
            const l = el('label'); l.append(el('span', '', { text: label }));
            const i = el('input', '', { type: 'number', name, min: String(min), max: String(max), step: String(step) }); i.value = String(value);
            l.append(i); return l;
        };
        const guests = el('label', 'stage-switch');
        const box2 = el('input', '', { type: 'checkbox', name: 'guests', role: 'switch' }); box2.checked = s.guests !== false;
        guests.append(box2, el('span', '', { text: 'Guests may play (signed-out viewers; their progress is not kept)' }));
        f.append(num('max_players', 'Most players at once', s.max_players || 40, 1, 200, 1), num('tap_ms', 'Fastest taps (ms between)', s.tap_ms || 250, 100, 10000, 50), guests);
        const save = el('button', 'stage-go', { type: 'submit', text: 'Save' });
        f.append(save);
        f.addEventListener('submit', (e) => {
            e.preventDefault();
            ask('stage_owner', { action: 'settings', args: { max_players: Number(f.max_players.value), tap_ms: Number(f.tap_ms.value), guests: box2.checked } });
            save.textContent = 'Saved';
        });
        return f;
    }
    // A player's own meters (players[id].meters: air, poop, level…): a bar each. The card and chip keep theirs between
    // frames, so the bars glide instead of jumping ten times a second.
    function syncMeters(host, meters, opts = {}) {
        const list = Array.isArray(meters) ? meters : [];
        let box = [...host.children].find((c) => c.classList.contains('stage-pms'));
        if (!list.length) { if (box) box.remove(); return; }
        if (!box) {
            box = el('span', 'stage-pms', opts.quiet ? { 'aria-hidden': 'true' } : {});
            if (opts.before) host.insertBefore(box, opts.before); else host.append(box);
        }
        const keep = new Set(list.map((m) => m.key));
        for (const c of [...box.children]) if (!keep.has(c.dataset.key)) c.remove();
        list.forEach((m, i) => {
            let row = [...box.children].find((c) => c.dataset.key === m.key);
            if (!row) {
                row = el('span', 'stage-pm', opts.quiet ? {} : { role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100' });
                row.dataset.key = m.key;
                if (!opts.bare) row.append(el('span', 'stage-pm-label'));
                const track = el('span', 'stage-pm-track');
                track.append(el('span', 'stage-pm-fill'));
                row.append(track);
                if (opts.percent) row.append(el('span', 'stage-pm-pct'));
            }
            if (box.children[i] !== row) box.insertBefore(row, box.children[i] || null);
            const pct = Math.round(m.v * 100);
            const label = row.querySelector('.stage-pm-label');
            if (label && label.textContent !== m.label) label.textContent = m.label;
            const p = row.querySelector('.stage-pm-pct');
            if (p) p.textContent = `${pct}%`;
            if (!opts.quiet) { row.setAttribute('aria-label', m.label); row.setAttribute('aria-valuenow', String(pct)); row.title = `${m.label} ${pct}%`; }
            row.style.setProperty('--v', String(m.v));
            if (m.color) row.style.setProperty('--mc', m.color); else row.style.removeProperty('--mc');
            row.classList.toggle('is-alert', !!m.alert);
        });
    }
    // ── This viewer's own line: their numbers, and the moves the game offers them (Shrimp Quest's upgrades) ──────────
    /**
     * Your card or chip, then the hint once more: a card that comes, grows or goes while the hint is up (a stage_view that
     * offers your first move, 12-31) moves it, and the hint keeps clear of it as it does of the rest (placeToast).
     */
    function renderYou() {
        drawYou();
        placeToast();
    }
    function drawYou() {
        if (!chrome) return;
        let card = chrome.querySelector('.stage-you');
        const game = frame && frame.game;
        let me = chrome.querySelector('.stage-me');
        if (game && playing && isNarrow()) {
            // A phone: one small chip, your first number on it; the rest in its sheet.
            if (card) card.remove();
            if (!me) {
                me = el('button', 'stage-chip stage-me', { type: 'button', 'data-bot-hit': '', 'aria-haspopup': 'dialog' });
                me.append(el('span', 'stage-me-text'));
                me.addEventListener('click', openYou);
                chrome.append(me);
            }
            const labels = game.you_labels || {};
            const k = Object.keys(labels).find((x) => you && you.hud && you.hud[x] !== undefined);
            me.querySelector('.stage-me-text').textContent = k ? `You · ${labels[k]} ${you.hud[k]}` : 'You';
            // The meters along the chip's foot, thin and unlabelled (the sheet names them).
            syncMeters(me, you && you.meters, { quiet: true, bare: true });
            me.classList.toggle('has-meters', !!(you && you.meters && you.meters.length));
            if (controls().you) placeAt(me, controls().you);
            if (sheet && sheet.dataset.you) openYou();
            return;
        }
        if (me) me.remove();
        if (!game || !playing || !you || (!Object.keys(you.hud || {}).length && !(you.actions || []).length && !(you.meters || []).length)) { if (card) card.remove(); return; }
        if (!card) { card = el('div', 'stage-you', { 'data-bot-hit': '' }); chrome.append(card); }
        // Kept between frames (the meters glide); each part made once and updated.
        const labels = game.you_labels || {};
        const keys = Object.keys(labels).length ? Object.keys(labels) : Object.keys(you.hud || {}).slice(0, 4);
        let stats = card.querySelector('.stage-you-stats');
        if (!stats) { stats = el('span', 'stage-you-stats'); card.prepend(stats); }
        stats.textContent = keys.filter((k) => you.hud && you.hud[k] !== undefined).map((k) => `${labels[k] || k} ${you.hud[k]}`).join(' · ');
        stats.hidden = !stats.textContent;
        let moves = card.querySelector('.stage-you-moves');
        syncMeters(card, you.meters, { before: moves });
        if ((you.actions || []).length) {
            if (!moves) { moves = el('button', 'stage-chip is-primary stage-you-moves', { type: 'button' }); moves.addEventListener('click', openMoves); card.append(moves); }
            moves.textContent = game.actions_label || 'Your moves';
        } else if (moves) moves.remove();
        if (controls().you) placeAt(card, controls().you);
        if (sheet && sheet.dataset.moves) openMoves();
    }
    /** Your shrimp on a phone: your numbers, the game's moves for you, sound, and Leave. */
    function openYou() {
        const keepScroll = sheet && sheet.dataset.you ? sheet.scrollTop : 0;
        closeSheet();
        const game = frame && frame.game;
        if (!game) return;
        sheet = el('div', 'stage-sheet', { role: 'dialog', 'aria-label': game.name || 'You', 'data-bot-hit': '', 'data-you': '1' });
        const head = el('div', 'stage-sheet-head');
        head.append(el('strong', '', { text: game.name || 'You' }));
        const x = el('button', 'stage-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        sheet.append(head);
        const labels = game.you_labels || {};
        const keys = (Object.keys(labels).length ? Object.keys(labels) : Object.keys((you && you.hud) || {}).slice(0, 4)).filter((k) => you && you.hud && you.hud[k] !== undefined);
        if (keys.length) {
            const tiles = el('div', 'stage-tiles');
            for (const k of keys) {
                const t = el('div', 'stage-tile');
                t.append(el('strong', '', { text: String(you.hud[k]) }), el('span', '', { text: labels[k] || k }));
                tiles.append(t);
            }
            sheet.append(tiles);
        }
        if (you && you.meters && you.meters.length) syncMeters(sheet, you.meters, { percent: true });
        const acts = (you && you.actions) || [];
        if (acts.length) {
            sheet.append(el('p', 'stage-sheet-sub', { text: game.actions_label || 'Your moves' }));
            const list = el('div', 'stage-moves');
            for (const a of acts) {
                const b = el('button', 'stage-move', { type: 'button' });
                if (!a.enabled) b.disabled = true;
                b.append(el('strong', '', { text: a.label }), ...(a.words ? [el('span', '', { text: a.words })] : []));
                b.addEventListener('click', () => { b.disabled = true; ask('stage_input', { input: { type: a.name, args: a.args || {} } }, 'move'); });
                list.append(b);
            }
            sheet.append(list);
        }
        const foot = el('div', 'stage-sheet-foot');
        if (Object.keys(soundsOf()).length) foot.append(soundChip());
        if (overlayMode && !backdropOn) foot.append(lookChip());
        const leave = el('button', 'stage-chip', { type: 'button', text: 'Leave the game' });
        leave.addEventListener('click', () => { closeSheet(); leaveGame(); });
        foot.append(leave);
        sheet.append(foot);
        chrome.append(sheet);
        sheet.scrollTop = keepScroll;
    }
    function openMoves() {
        closeSheet();
        const game = frame && frame.game;
        sheet = el('div', 'stage-sheet', { role: 'dialog', 'aria-label': (game && game.actions_label) || 'Your moves', 'data-bot-hit': '', 'data-moves': '1' });
        const head = el('div', 'stage-sheet-head');
        head.append(el('strong', '', { text: (game && game.actions_label) || 'Your moves' }));
        const x = el('button', 'stage-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        sheet.append(head);
        const list = el('div', 'stage-moves');
        for (const a of (you && you.actions) || []) {
            const b = el('button', 'stage-move', { type: 'button' });
            if (!a.enabled) b.disabled = true;
            b.append(el('strong', '', { text: a.label }), ...(a.words ? [el('span', '', { text: a.words })] : []));
            b.addEventListener('click', () => { b.disabled = true; ask('stage_input', { input: { type: a.name, args: a.args || {} } }, 'move'); });
            list.append(b);
        }
        if (!list.childNodes.length) list.append(el('p', 'stage-note', { text: 'Nothing to do right now.' }));
        sheet.append(list);
        chrome.append(sheet);
    }
    // The stream's own shape, from the page around the overlay (Live sends its video's size): taps then land where the
    // finger is, whatever the stream's shape (a 4:3 tank, a phone held upright).
    if (overlayMode) {
        const main = doc.querySelector('#panel');
        const parents = (main && main.dataset.parentOrigins ? main.dataset.parentOrigins.split(' ') : []).filter(Boolean);
        win.addEventListener('message', (e) => {
            if (e.source !== win.parent || !parents.includes(e.origin)) return;
            const d = e.data || {};
            if (d.type === 'ov-bot-deck') {
                if (d.robot_id != null && d.robot_id !== main.dataset.robotId) return;
                deckSnap = d.deck && typeof d.deck === 'object' ? d.deck : null;
                paintDeck();
                return;
            }
            if (d.type === 'ov-bot-activity') wake();
            // How much of the picture's foot the page's own controls cover (12-12, Maticus: the cockpit's "Climb into the
            // cockpit" Join sat under Live's scrub bar and could not be pressed): sheets, chips and the pad stay above it.
            if (d.type === 'ov-bot-safe') {
                const px = Math.max(0, Math.min(240, Math.round(Number(d.bottom) || 0)));
                if (px !== safeB) { safeB = px; keepAbove(); placeChrome(); }   // placed pieces keep above it too
                return;
            }   // the page's pointer outside the frame's clip (Live's notifyActivity); panel.js hears it too
            if (d.type !== 'ov-bot-video') return;
            const w = Number(d.width); const h = Number(d.height);
            const next = w > 0 && h > 0 ? Math.min(4, Math.max(0.25, w / h)) : null;
            const q = d.rect && typeof d.rect === 'object' ? { x: Number(d.rect.x), y: Number(d.rect.y), w: Number(d.rect.w), h: Number(d.rect.h) } : null;
            const rect = q && [q.x, q.y, q.w, q.h].every(Number.isFinite) && q.w >= 8 && q.h >= 8 ? q : null;
            const moved = JSON.stringify(rect) !== JSON.stringify(pageRect);
            if (next !== pageAspect || moved) { pageAspect = next; pageRect = rect; size(); }
        });
    }
    let toastTimer = 0;
    function toast(text) {
        if (!chrome) return;
        wake();
        let t = chrome.querySelector('.stage-toast');
        if (!t) { t = el('p', 'stage-toast', { role: 'status' }); chrome.append(t); }
        t.textContent = text;
        placeToast();
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { if (t) t.remove(); }, 3200);
    }

    /**
     * The toast keeps clear of everything a viewer presses (12-31: the join hint lay over the page's Drive button): the
     * bar's chips, your card, the keys and their line, the sheet's head and controls, and the page's own controls.
     * It starts at the top and steps down under whatever it meets; with no free place it takes the one it covers least.
     */
    const CLEAR = 'button, a[href], [role="button"], .stage-chip, .stage-pad-line:not([hidden]) > span, .stage-sheet-head, .stage-sheet-head > strong';
    function placeToast() {
        const t = chrome && chrome.querySelector('.stage-toast');
        const box = t && t.offsetParent;
        if (!box) return;
        t.style.top = '';
        const L = box.getBoundingClientRect();
        if (!L.height) return;
        const blocks = [];
        for (const x of doc.querySelectorAll('[data-bot-hit], .stage-error')) {
            if (x === hit || x.hidden || x.getClientRects().length === 0) continue;
            // Strips and sheets count by their visible controls and head, not their empty width. A short picker's head is display:contents, so its title counts too.
            const parts = layer && layer.contains(x) && !x.matches('.stage-you, .stage-me, .stage-error') && x.querySelector(CLEAR) ? x.querySelectorAll(CLEAR) : [x];
            for (const n of parts) {
                const r = n.getBoundingClientRect();
                if (r.width && r.height && !(r.width >= L.width * 0.9 && r.height >= L.height * 0.5)) blocks.push(r);
            }
        }
        const meets = (r) => blocks.filter((b) => b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom);
        const covered = (r) => meets(r).reduce((a, b) => a + (Math.min(b.right, r.right) - Math.max(b.left, r.left)) * (Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top)), 0);
        let top = 10; let best = null;
        for (let i = 0; i < 12; i++) {
            t.style.top = `${top}px`;
            const r = t.getBoundingClientRect();
            if (r.bottom > L.bottom - 4 && i) break;
            const hits = meets(r);
            if (!hits.length) return;
            const c = covered(r);
            if (!best || c < best.c) best = { top, c };
            top = Math.round(Math.max(...hits.map((b) => b.bottom)) - L.top + 8);
        }
        t.style.top = `${best ? best.top : 10}px`;
    }

    // ── The other elements: text, stats, meters, pictures, buttons ───────────────────────────────────────────────
    function valueOf(name) {
        if (name === 'game.players' || name === 'stage.players') return sprites.size;
        if (name.startsWith('poll.')) { const parts = name.split('.'); return pollValue(parts[1], parts[2]); }
        if (name.startsWith('game.hud.')) { const v = hud[name.slice(9)]; return v === undefined ? '' : v; }
        if (name.startsWith('game.you.')) { const v = you && you.hud ? you.hud[name.slice(9)] : undefined; return v === undefined ? '' : v; }
        if (name.startsWith('robot.') && robotState) {
            const parts = name.slice(6).split('.');
            const t = robotState.telemetry && typeof robotState.telemetry === 'object' ? robotState.telemetry : null;
            const sensors = t && t.sensors && typeof t.sensors === 'object' ? t.sensors : null;
            // Top-level public state first (online, latency_ms, battery, ready, drive, head), then a declared
            // sensor by its key, then the rest of telemetry (battery.percent, sensors.p7_battery.at, …).
            for (const root of [robotState, sensors, t]) {
                if (!root) continue;
                let v = root;
                for (const k of parts) v = v && typeof v === 'object' ? v[k] : undefined;
                if (v !== undefined) return v === null || typeof v === 'object' ? '' : v;
            }
            return '';
        }
        return '';
    }
    const fill = (text) => String(text).replace(/\{([^{}]{1,80})\}/g, (_, k) => String(valueOf(k.trim())));
    function pollValue(id, what) {
        const p = polls[id];
        const e = frame && (frame.elements || []).find((x) => x.id === id);
        if (!p || !e) return '';
        if (what === 'total') return p.total || 0;
        if (!p.counts) return '';
        let best = -1; let n = 0;
        p.counts.forEach((c, i) => { if (c > n) { n = c; best = i; } });
        if (what === 'leader_votes') return n;
        return best >= 0 ? e.props.choices[best] : '';
    }

    // ── Any element's look: the owner's style over the kind's own ────────────────────────────────────────────────
    const FONTS = { system: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', rounded: 'ui-rounded, "SF Pro Rounded", Nunito, "Varela Round", system-ui, sans-serif', serif: 'ui-serif, Georgia, "Times New Roman", serif', mono: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace', display: '"Space Grotesk", "Archivo Black", Impact, system-ui, sans-serif' };
    const ENTRANCES = new Set(['fade', 'pop', 'slide']);
    const rgba = (hex, a) => { const n = parseInt(String(hex).slice(1), 16); return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`; };
    function styleNode(node, e) {
        const s = (e.props && e.props.style) || null;
        if (!s) return;
        node.classList.add('has-style');
        const st = node.style;
        if (s.font) st.fontFamily = FONTS[s.font] || '';
        if (s.size) st.setProperty('--stage-size', String(s.size));
        if (s.weight) st.fontWeight = String(s.weight);
        if (s.color) st.color = s.color;
        if (s.bg) st.background = rgba(s.bg, s.bg_opacity ?? 0.45);
        else if (s.bg_opacity !== undefined) st.background = `rgba(0, 0, 0, ${s.bg_opacity})`;
        if (s.border) st.border = `${s.border_width ?? 2}px solid ${s.border}`;
        if (s.radius !== undefined) st.borderRadius = `${s.radius}px`;
        if (s.padding !== undefined) st.padding = `${s.padding}em ${s.padding * 1.4}em`;
        if (s.shadow === true) { st.boxShadow = '0 0.4em 1.2em rgba(0, 0, 0, 0.45)'; }
        if (s.shadow === false) { st.textShadow = 'none'; st.boxShadow = 'none'; }
        if (s.opacity !== undefined) st.opacity = String(s.opacity);
        if (s.align) { st.textAlign = s.align; st.alignItems = { left: 'flex-start', center: 'center', right: 'flex-end' }[s.align]; }
        if (s.animation && s.animation !== 'none') {
            const entrance = ENTRANCES.has(s.animation);
            if (!entrance || !shownOnce.has(e.id)) node.classList.add(`stage-anim-${s.animation}`);
            if (s.color || s.border) st.setProperty('--stage-glow', s.border || s.color);
        }
        shownOnce.add(e.id);
    }
    /** place.when: shown only while a live value says so. */
    function shown(e) {
        const w = e.place && e.place.when;
        if (!w || !w.value) return true;
        const raw = valueOf(w.value);
        const empty = raw === '' || raw === null || raw === undefined || raw === 0 || raw === '0' || raw === false;
        if (w.op === 'set') return !empty;
        if (w.op === 'empty') return empty;
        const a = Number(raw); const b = Number(w.than);
        const nums = raw !== '' && Number.isFinite(a) && Number.isFinite(b);
        if (w.op === '=') return nums ? a === b : String(raw) === String(w.than);
        if (w.op === '!=') return nums ? a !== b : String(raw) !== String(w.than);
        if (!nums) return false;
        return w.op === '>' ? a > b : w.op === '>=' ? a >= b : w.op === '<' ? a < b : a <= b;
    }

    // ── Timers: a countdown to a moment, a stopwatch from one, the clock ─────────────────────────────────────────
    const two = (n) => String(n).padStart(2, '0');
    function span(ms) {
        const s = Math.max(0, Math.floor(ms / 1000));
        const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
        if (d) return `${d}d ${two(h)}:${two(m)}:${two(r)}`;
        return h ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
    }
    function timerText(p) {
        const t = Date.now() + skew;
        if (p.mode === 'clock') return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        if (p.mode === 'stopwatch') return p.since ? span(t - Date.parse(p.since)) : '0:00';
        if (!p.to) return '0:00';
        const left = Date.parse(p.to) - t;
        return left <= 0 ? (p.done || '0:00') : span(left);
    }
    function paintTimers() {
        if (!elsBox) return;
        let any = false;
        for (const node of elsBox.children) {
            const e = node._el;
            if (!e || e.kind !== 'timer') continue;
            any = true;
            const v = node.querySelector('.stage-timer-value');
            const text = timerText(e.props || {});
            if (v && v.textContent !== text) v.textContent = text;
            node.classList.toggle('is-done', e.props.mode === 'countdown' && !!e.props.to && Date.parse(e.props.to) <= Date.now() + skew);
        }
        if (any && !clockTimer) clockTimer = setInterval(paintTimers, 1000);
        if (!any && clockTimer) { clearInterval(clockTimer); clockTimer = 0; }
    }

    // ── Polls ────────────────────────────────────────────────────────────────────────────────────────────────────
    function choicesFor(e) {
        const p = e.props || {};
        const list = el('div', 'stage-poll-choices', { role: 'group', 'aria-label': p.question || 'Poll' });
        (p.choices || []).forEach((c, i) => {
            const b = el('button', 'stage-poll-choice', { type: 'button', 'aria-pressed': 'false' });
            b.append(el('span', 'stage-poll-bar', { 'aria-hidden': 'true' }), el('span', 'stage-poll-label', { text: c }), el('span', 'stage-poll-pct'));
            b.addEventListener('click', () => {
                const now = polls[e.id];
                if (now && now.closed) return toast('The poll is closed.');
                if (now && now.can_vote === false) return toast(now.why || 'Sign in to vote.');
                polls[e.id] = { ...(now || {}), mine: i };
                paintPoll(e.id);
                ask('stage_vote', { element: e.id, choice: i }, 'vote');
            });
            list.append(b);
        });
        return list;
    }
    function footFor(e) {
        const foot = el('div', 'stage-poll-foot');
        foot.append(el('span', 'stage-poll-total'));
        const n = ((e.props && e.props.choices) || []).length;
        if (e.props && e.props.chat !== false && n) foot.append(el('span', 'stage-poll-chat', { text: `In chat: !1${n > 1 ? `–!${n}` : ''}` }));
        if (frame && frame.tools) {
            const close = el('button', 'stage-chip is-small', { type: 'button', 'data-poll-tool': 'close' });
            close.addEventListener('click', () => { const s = polls[e.id]; ask('stage_poll', { element: e.id, action: s && s.closed ? 'open' : 'close' }, 'poll'); });
            const reset = el('button', 'stage-chip is-small', { type: 'button', text: 'Reset' });
            reset.addEventListener('click', () => {
                if (!reset.dataset.sure) { reset.dataset.sure = '1'; reset.textContent = 'Every vote?'; setTimeout(() => { reset.dataset.sure = ''; reset.textContent = 'Reset'; }, 3000); return; }
                ask('stage_poll', { element: e.id, action: 'reset' }, 'poll');
            });
            foot.append(close, reset);
        }
        return foot;
    }
    /** A poll: its answers in place; on a phone, or in a box too small for them, a line and a Vote button that opens them. */
    function buildPoll(node, e) {
        node.setAttribute('data-bot-hit', '');
        node.append(el('span', 'stage-poll-q', { text: (e.props && e.props.question) || '' }), choicesFor(e), footFor(e));
        const compact = el('div', 'stage-poll-compact');
        const open = el('button', 'stage-chip is-primary', { type: 'button', 'data-poll-open': '' });
        open.addEventListener('click', () => openPoll(e));
        compact.append(el('span', 'stage-poll-lead'), open);
        node.append(compact);
    }
    function openPoll(e) {
        closeSheet();
        const q = (e.props && e.props.question) || 'Poll';
        sheet = el('div', 'stage-sheet stage-poll-sheet', { role: 'dialog', 'aria-label': q, 'data-bot-hit': '', 'data-poll': e.id });
        const head = el('div', 'stage-sheet-head');
        head.append(el('strong', '', { text: q }));
        const x = el('button', 'stage-x', { type: 'button', 'aria-label': 'Close', text: '×' });
        x.addEventListener('click', closeSheet);
        head.append(x);
        sheet.append(head, choicesFor(e), footFor(e));
        chrome.append(sheet);
        paintPoll(e.id);
    }
    function paintPoll(id) {
        if (!elsBox) return;
        const node = [...elsBox.children].find((n) => n._el && n._el.id === id);
        if (!node) return;
        const e = node._el;
        const s = polls[id] || {};
        const counts = s.counts || null;
        const total = counts ? counts.reduce((a, b) => a + b, 0) : (s.total || 0);
        const votes = `${total} ${total === 1 ? 'vote' : 'votes'}`;
        node.classList.toggle('is-closed', !!s.closed);
        node.classList.toggle('has-results', !!counts);
        const boxes = [node, ...(sheet && sheet.dataset.poll === id ? [sheet] : [])];
        for (const b0 of boxes) {
            [...b0.querySelectorAll('.stage-poll-choice')].forEach((b, i) => {
                const k = counts && total ? counts[i] / total : 0;
                b.setAttribute('aria-pressed', String(s.mine === i));
                b.style.setProperty('--k', String(k));
                const pct = b.querySelector('.stage-poll-pct');
                if (pct) pct.textContent = counts ? `${Math.round(k * 100)}%` : (s.mine === i ? '✓' : '');
                b.disabled = !!s.closed;
            });
            const t = b0.querySelector('.stage-poll-total');
            if (t) t.textContent = `${s.closed ? 'Closed · ' : ''}${votes}${!counts && !s.closed ? ' · results when it closes' : ''}`;
            const tool = b0.querySelector('[data-poll-tool]');
            if (tool) tool.textContent = s.closed ? 'Open' : 'Close';
        }
        let best = -1; let n = 0;
        if (counts) counts.forEach((c, i) => { if (c > n) { n = c; best = i; } });
        const lead = node.querySelector('.stage-poll-lead');
        if (lead) lead.textContent = s.closed ? `Closed · ${best >= 0 ? `${e.props.choices[best]} won` : votes}` : best >= 0 ? `${e.props.choices[best]} leads · ${votes}` : votes;
        const open = node.querySelector('[data-poll-open]');
        if (open) open.textContent = s.closed ? 'Results' : s.mine !== null && s.mine !== undefined ? 'Change vote' : 'Vote';
    }
    function renderElements() {
        if (!elsBox) return;
        elsBox.textContent = '';
        for (const e of (frame && frame.elements) || []) {
            if (e.kind === 'game' || e.kind === 'rule') continue;   // a rule is never drawn
            if (overlayMode && e.place && e.place.on_stream === false) continue;
            const p = e.props || {};
            const node = el('div', `stage-el stage-${e.kind}`);
            node.dataset.id = e.id;
            if (p.color) node.style.setProperty('--stage-color', p.color);
            styleNode(node, e);
            if (e.kind === 'timer') { if (p.label) node.append(el('span', 'stage-stat-label', { text: p.label })); node.append(el('strong', 'stage-timer-value')); }
            if (e.kind === 'goal') { if (p.label) node.append(el('span', 'stage-stat-label', { text: p.label })); node.append(el('span', 'stage-meter-track'), el('span', 'stage-goal-count')); node.children[node.children.length - 2].append(el('span', 'stage-meter-fill')); }
            if (e.kind === 'ticker') {
                const run = el('span', 'stage-ticker-run');
                run.append(el('span', 'stage-ticker-text'), el('span', 'stage-ticker-text', { 'aria-hidden': 'true' }));
                run.style.setProperty('--stage-ticker-s', `${Math.max(6, String(p.text || '').length * 0.22) / (p.speed || 1)}s`);
                node.append(run);
            }
            if (e.kind === 'shape') { node.style.background = p.fill_to ? `linear-gradient(135deg, ${p.fill}, ${p.fill_to})` : (p.fill || '#000000'); if (!(p.style && p.style.opacity !== undefined)) node.style.opacity = String(p.opacity ?? 0.4); }
            if (e.kind === 'poll') buildPoll(node, e);
            if (e.kind === 'text') { node.dataset.text = p.text; node.style.setProperty('--stage-size', String((p.style && p.style.size) || p.size || 1)); node.style.textAlign = (p.style && p.style.align) || p.align || 'left'; node.classList.toggle('has-bg', p.background !== false); }
            if (e.kind === 'stat') { node.append(el('span', 'stage-stat-label', { text: p.label || '' }), el('strong', 'stage-stat-value'), el('span', 'stage-stat-unit', { text: p.unit || '' })); }
            if (e.kind === 'meter') { node.append(el('span', 'stage-stat-label', { text: p.label || '' }), el('span', 'stage-meter-track')); node.lastChild.append(el('span', 'stage-meter-fill')); }
            if (e.kind === 'leaderboard') { if (p.title) node.append(el('span', 'stage-stat-label', { text: p.title })); node.append(el('ol', 'stage-board')); }
            if (e.kind === 'image') { const img = el('img', '', { alt: p.alt || '', src: `/stage-assets/${p.asset}.png`, decoding: 'async' }); img.style.objectFit = p.fit || 'contain'; node.append(img); }
            if (e.kind === 'deck') node.hidden = true;   // until Live hands over the deck (paintDeck)
            // A custom element (server/stage/mod.js): its own HTML in a sealed frame, fed its live values (paintMod). Taps
            // reach it only when it may press something; otherwise they pass through to the video.
            if (e.kind === 'mod') {
                const main = doc.querySelector('#panel');
                const robot = main && main.dataset.robotId;
                if (!robot) continue;   // a replay with no robot: nothing to frame
                const f = el('iframe', 'stage-mod-frame', { title: p.title || e.name || 'Custom element', sandbox: 'allow-scripts', referrerpolicy: 'no-referrer',
                    src: `/stage/mod/${encodeURIComponent(robot)}/${encodeURIComponent(e.id)}?r=${encodeURIComponent(String(e.revision || 1))}` });
                if ((p.presses || []).length) node.setAttribute('data-bot-hit', ''); else node.classList.add('is-passive');
                node.append(f);
            }
            if (e.kind === 'button') {
                if (p.who === 'owner' && !frame.tools) continue;
                const b = el('button', 'stage-chip is-primary', { type: 'button', text: p.label || p.name, 'data-bot-hit': '' });
                b.addEventListener('click', () => {
                    if (p.action === 'game.owner') ask('stage_owner', { action: p.name, args: p.args || {} });
                    else ask('stage_input', { input: { type: p.name, args: p.args || {} } });
                });
                node.append(b);
            }
            node._el = e;
            elsBox.append(node);
        }
        placeElements();
        paintBindings();
        // On a phone, an element that grows as its values fill in (a leaderboard's rows) is laid out again.
        if (unstackWatch) unstackWatch.disconnect();
        if (typeof ResizeObserver === 'function') {
            unstackWatch = new ResizeObserver(() => { if (box.w > 0 && box.w < 560) placeElements(); });
            for (const node of elsBox.children) unstackWatch.observe(node);
        }
        for (const id of Object.keys(polls)) paintPoll(id);
        paintTimers();
        paintDeck();
        askDeck();
    }

    // ── Live's Viewer Deck (kind deck) ────────────────────────────────────────────────────────────────────────────────
    // OpenVibe.Live's channel page owns the deck (its elements, the viewer's points and cooldowns): asked once
    // (ov-bot-deck-want), it hands this overlay what its own deck shows (ov-bot-deck { deck: { title, live, enabled,
    // items: [{ id, label, meta, disabled, busy, note }] } }) and again on every change, and a press here goes back to it
    // (ov-bot-deck-press { id }), where Live presses as the viewer and checks everything. Off Live nothing answers: hidden.
    let deckSnap = null;
    let deckAsked = false;
    function frameParents() {
        const main = doc.querySelector('#panel');
        return { robot: main && main.dataset.robotId, origins: (main && main.dataset.parentOrigins ? main.dataset.parentOrigins.split(' ') : []).filter(Boolean) };
    }
    function toParent(msg) {
        const { robot, origins } = frameParents();
        for (const origin of origins) {
            try { win.parent.postMessage({ ...msg, robot_id: robot }, origin); } catch { /* not that origin */ }
        }
    }
    function askDeck() {
        if (deckAsked || !overlayMode || win.parent === win) return;
        if (!((frame && frame.elements) || []).some((e) => e.kind === 'deck')) return;
        deckAsked = true;
        toParent({ type: 'ov-bot-deck-want' });
    }
    function paintDeck() {
        if (!elsBox) return;
        for (const node of elsBox.querySelectorAll('.stage-deck')) {
            const p = (node._el && node._el.props) || {};
            const all = deckSnap && deckSnap.enabled !== false && Array.isArray(deckSnap.items) ? deckSnap.items.slice(0, 24) : [];
            const items = p.only && p.only.length ? all.filter((it) => p.only.includes(it.id)) : all;
            node.textContent = '';
            node.hidden = !items.length;
            if (!items.length) continue;
            if (p.title) node.append(el('span', 'stage-stat-label', { text: p.title }));
            // On a small video (a phone) the deck is one row of names that scrolls sideways: the words under each go.
            node.classList.toggle('is-compact', box.w > 0 && box.w < 560);
            const list = el('div', `stage-deck-list is-${p.layout === 'column' ? 'column' : 'row'}`, { 'data-bot-hit': '' });
            for (const it of items) {
                const b = el('button', 'stage-chip is-primary stage-deck-btn', { type: 'button', 'data-bot-hit': '' });
                b.append(el('span', 'stage-deck-label', { text: String(it.label || '').slice(0, 60) }));
                if (it.meta) b.append(el('small', 'stage-deck-meta', { text: String(it.meta).slice(0, 80) }));
                b.disabled = !!(it.disabled || it.busy || deckSnap.live === false);
                b.addEventListener('click', () => { b.disabled = true; toParent({ type: 'ov-bot-deck-press', id: String(it.id) }); });
                list.append(b);
                if (p.notes && it.note) list.append(el('small', 'stage-deck-note', { text: String(it.note).slice(0, 120) }));
            }
            node.append(list);
        }
    }
    function placeElements() {
        if (!elsBox) return;
        const phone = box.w > 0 && box.w < 560;
        for (const node of elsBox.children) {
            const pl = (node._el && node._el.place) || {};
            const o = (phone && pl.phone) || pl.overlay || {};
            // A poll whose answers do not fit its box (a phone's small video) folds to a line and a Vote button.
            if (node._el && node._el.kind === 'poll') node.classList.toggle('is-compact', phone || (o.h || 0.08) * box.h < 64 + 40 * ((node._el.props.choices || []).length));
            Object.assign(node.style, { left: `${box.x + (o.x || 0) * box.w}px`, top: `${box.y + (o.y || 0) * box.h}px`, width: `${(o.w || 0.2) * box.w}px`, minHeight: `${(o.h || 0.08) * box.h}px`, zIndex: String(2 + (o.z || 0)) });
            node.style.setProperty('--stage-h', `${box.h}px`);
        }
        if (phone) unstack();
    }
    /**
     * A phone's video is small and an element's words keep a readable size, so elements placed for a big screen grow
     * past their boxes and land on each other (a count over a leaderboard). Each one the owner gave no phone place of
     * its own steps down below the ones above it that it would cover (shapes and the game are backgrounds: never moved,
     * never in the way).
     */
    let unstackWatch = null;
    function unstack() {
        const nodes = [...elsBox.children].filter((n) => n._el && !n.hidden && n._el.kind !== 'shape');
        const rects = nodes.map((n) => ({ n, r: n.getBoundingClientRect(), own: !!(n._el.place && n._el.place.phone) }))
            .sort((a, c) => a.r.top - c.r.top || a.r.left - c.r.left);
        const done = [];
        for (const it of rects) {
            let top = it.r.top;
            if (!it.own) {
                for (let pass = 0; pass < 4; pass++) {
                    const hit = done.find((d) => d.left < it.r.right - 2 && d.right > it.r.left + 2 && d.top < top + it.r.height - 2 && d.bottom > top + 2);
                    if (!hit) break;
                    top = hit.bottom + 4;
                }
                if (top !== it.r.top) it.n.style.top = `${parseFloat(it.n.style.top) + (top - it.r.top)}px`;
            }
            done.push({ left: it.r.left, right: it.r.right, top, bottom: top + it.r.height });
        }
    }
    // ── Custom elements (kind mod) ──
    // Its frame is sealed (an opaque origin): the values go to it with '*', and they are only what the stage shows anyway.
    function paintMod(node, e) {
        const f = node.querySelector('iframe.stage-mod-frame');
        if (!f || !f.contentWindow) return;
        const values = {};
        for (const name of (e.props && e.props.values) || []) { const v = valueOf(name); values[name] = v === undefined ? null : v; }
        const key = JSON.stringify(values);
        if (node._modSent === key) return;
        node._modSent = key;
        try { f.contentWindow.postMessage({ type: 'ov-stage-mod', values }, '*'); } catch { /* gone */ }
    }
    function modNodeOf(source) {
        if (!elsBox || !source) return null;
        for (const n of elsBox.children) { const f = n._el && n._el.kind === 'mod' ? n.querySelector('iframe.stage-mod-frame') : null; if (f && f.contentWindow === source) return n; }
        return null;
    }
    win.addEventListener('message', (ev) => {
        const d = ev.data;
        if (!d || typeof d !== 'object' || (d.type !== 'ov-stage-mod-ready' && d.type !== 'ov-stage-mod-press')) return;
        const node = modNodeOf(ev.source);
        if (!node) return;
        if (d.type === 'ov-stage-mod-ready') { node._modSent = null; paintMod(node, node._el); return; }
        // A press: only a game action its owner allowed, at most four a second, with small arguments.
        const name = String(d.name || '');
        if (!((node._el.props && node._el.props.presses) || []).includes(name)) return;
        const at = Date.now();
        if (node._modPressAt && at - node._modPressAt < 250) return;
        node._modPressAt = at;
        let args = d.args && typeof d.args === 'object' && !Array.isArray(d.args) ? d.args : {};
        try { if (JSON.stringify(args).length > 1024) args = {}; } catch { args = {}; }
        ask('stage_input', { input: { type: name, args } });
    });

    function paintBindings() {
        if (!elsBox) return;
        for (const node of elsBox.children) {
            const e = node._el; if (!e) continue;
            const p = e.props || {};
            const on = shown(e);
            if (node.hidden === on) node.hidden = !on;
            if (e.kind === 'text') { const t = fill(p.text); if (node.textContent !== t) node.textContent = t; }
            if (e.kind === 'ticker') { const t = fill(p.text); for (const s of node.querySelectorAll('.stage-ticker-text')) if (s.textContent !== t) s.textContent = t; }
            if (e.kind === 'goal') {
                const raw = Number(valueOf(p.value));
                const n = Number.isFinite(raw) ? raw : 0;
                const k = clamp(n / (p.target || 1), 0, 1);
                const f = node.querySelector('.stage-meter-fill'); if (f) f.style.width = `${Math.round(k * 100)}%`;
                const c = node.querySelector('.stage-goal-count');
                const words = `${Math.round(n * 100) / 100} / ${p.target}${p.unit ? ` ${p.unit}` : ''}`;
                if (c && c.textContent !== words) c.textContent = words;
                node.classList.toggle('is-done', n >= p.target);
            }
            if (e.kind === 'stat') { const v = node.querySelector('.stage-stat-value'); if (v) v.textContent = String(valueOf(p.value)); }
            if (e.kind === 'mod') paintMod(node, e);
            if (e.kind === 'leaderboard') {
                const ol = node.querySelector('.stage-board');
                if (ol) {
                    ol.textContent = '';
                    const rows = (boards[p.board] || []).slice(0, p.rows || 5);
                    for (const r of rows) {
                        const li = el('li', frame && frame.you && r.player === frame.you ? 'is-you' : '');
                        li.append(el('span', 'stage-board-name', { text: r.name }), el('span', 'stage-board-value', { text: `${r.value}${p.value_label ? ` ${p.value_label}` : ''}` }));
                        ol.append(li);
                    }
                    if (!rows.length) ol.append(el('li', 'stage-board-empty', { text: 'Nobody yet' }));
                }
            }
            if (e.kind === 'meter') {
                const n = Number(valueOf(p.value));
                const k = Number.isFinite(n) ? clamp((n - p.min) / (p.max - p.min), 0, 1) : 0;
                const f = node.querySelector('.stage-meter-fill'); if (f) f.style.width = `${Math.round(k * 100)}%`;
            }
        }
    }

    // preview(canvas, style name, style): a style as the game draws it (the Stage page's Look tab shows it before a sheet).
    win.OVStage = {
        connect(fn) { send = fn; }, closed, onFrame,
        preview: (c, name, st, o) => { const keep = frame; frame = frame || { game: { element: null } }; try { previewWith(c, name, st, o); } finally { frame = keep; } },
        mergeStyle, LOOKS, PATTERNS, BODIES: ['shrimp', 'shape', 'glyph', 'parts'], SHAPES: ['circle', 'square', 'triangle', 'diamond', 'star', 'hex', 'blob', 'heart', 'ring'],
        _state: () => ({ frame, sprites, playing, box, shapes, effects, armed }),
    };
})();
