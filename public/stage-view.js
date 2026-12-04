'use strict';
/**
 * The stage (design ~/openvibe/research-2026-12-03/stage.md): what a robot's owner put on their stream, drawn the same way
 * over the video on Live (the overlay frame) and over the camera in Bot's panel. Plain ES, no build step, canvas and DOM
 * only (every word is textContent), so the page's CSP is untouched.
 *
 * panel.js hands it the socket (OVStage.connect(send)) and every frame (OVStage.onFrame(m)):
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
 * without draws a shrimp of that colour (Shrimp Quest works before any art is uploaded).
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
    let dots = [];
    let hud = {};
    let boards = {};
    let lastViewAt = 0;
    let interval = 100;
    let playing = false;
    let dropMode = false;
    let raf = 0;
    let robotState = null;
    let you = null;              // this viewer's own line of the view: { hud, actions }
    let pageAspect = null;       // the stream's own shape, from the page around the overlay (Live's player)
    let polls = {};              // poll element id → { counts, total, closed, mine, can_vote }
    let skew = 0;                // Bot's clock minus this one (timers count to Bot's moment)
    let clockTimer = 0;
    const shownOnce = new Set(); // elements whose entrance already played
    const images = new Map();    // asset id → HTMLImageElement
    const effects = [];          // bubbles, rings and words that fade
    const pending = new Map();   // request id → what it was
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
        g = canvas.getContext('2d');
        canvas.addEventListener('pointerdown', onTap);
        if (typeof ResizeObserver === 'function') new ResizeObserver(size).observe(layer);
        win.addEventListener('resize', size);
        size();
    }
    /** The video's rectangle in the layer: its own shape when a <video> shows it, else 16:9, fitted inside. */
    function size() {
        if (!layer) return;
        const r = layer.getBoundingClientRect();
        const video = overlayMode ? null : layer.parentElement && layer.parentElement.querySelector('video');
        const aspect = pageAspect || (video && video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9);
        let w = r.width; let h = w / aspect;
        if (h > r.height) { h = r.height; w = h * aspect; }
        box = { x: (r.width - w) / 2, y: (r.height - h) / 2, w, h };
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
        const bottom = overlayMode && !pageAspect ? Math.min(A.y + A.h, box.y + box.h * 0.86) : A.y + A.h;
        Object.assign(hit.style, { left: `${A.x}px`, top: `${A.y}px`, width: `${A.w}px`, height: `${Math.max(0, bottom - A.y)}px` });
        placeElements();
        if (frame && frame.game && isNarrow() !== narrowNow) renderChrome();   // turned: the phone's way or the computer's
        else fitBar();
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
        frame = m;
        polls = m.polls || {};
        if (typeof m.now === 'number') skew = m.now - Date.now();
        if (!m.game && !(m.elements || []).length) { if (layer) layer.hidden = true; return; }
        build();
        if (!layer) return;
        layer.hidden = false;
        layer.classList.toggle('has-game', !!m.game);
        if (m.game && !overlayMode && win.parent !== win) tellParent();
        if (m.game) {
            interval = 1000 / (m.game.tick_hz || 10);
            playing = !!m.game.playing;
            if (m.game.view) applyView({ view: m.game.view, n: m.game.n, you: m.game.you || null });
            for (const st of Object.values(gameStyles())) if (st.asset) image(st.asset);
        } else { sprites.clear(); dots = []; }
        renderElements();
        renderChrome();
        renderYou();
        hitOn();
        size();
        loop();
    }
    let told = false;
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
    function gameStyles() {
        const ge = frame && frame.game ? (frame.elements || []).find((e) => e.id === frame.game.element) : null;
        return (ge && ge.props && ge.props.styles) || {};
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
        dots = v.dots || [];
        hud = v.hud || {};
        boards = v.boards || {};
        if (m.you !== undefined || m.view) { const was = JSON.stringify(you); you = m.you || null; if (JSON.stringify(you) !== was) renderYou(); }
        lastViewAt = t;
        if (frame && frame.you && !playing && sprites.has(frame.you)) { playing = true; renderChrome(); }
        if (motion() !== 'off') for (const e of v.events || []) effect(e);
        for (const e of v.events || []) sound(e.type);
        paintBindings();
        loop();
    }
    function applyResult(m) {
        const was = pending.get(m.id);
        pending.delete(m.id);
        if (!m.ok) { if (m.error) toast(m.error); if (was === 'join') playing = false; renderChrome(); return; }
        if (was === 'join') { playing = true; closeSheet(); renderChrome(); if (frame.game && frame.game.tap) toast(frame.game.tap); }
        if (was === 'leave') { playing = false; renderChrome(); }
        if (was === 'move') toast('Done');
        if (was === 'vote') toast('Voted');
    }
    function ask(type, body, what) {
        if (!send) return false;
        const id = `st${++seq}`;
        pending.set(id, what || type);
        if (pending.size > 50) pending.delete(pending.keys().next().value);
        return send({ type, id, ...body });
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
        const box = playArea();   // the game draws in its own area (the whole video unless its owner chose a part)
        g.save();
        g.beginPath(); g.rect(box.x, box.y, box.w, box.h); g.clip();
        const X = (x) => box.x + x * box.w; const Y = (y) => box.y + y * box.h;
        for (const d of dots) {
            const r = Math.max(2, d.r * box.h);
            g.fillStyle = d.color; g.beginPath(); g.arc(X(d.x), Y(d.y), r, 0, Math.PI * 2); g.fill();
            g.fillStyle = 'rgba(255,255,255,0.35)'; g.beginPath(); g.arc(X(d.x) - r * 0.3, Y(d.y) - r * 0.3, r * 0.35, 0, Math.PI * 2); g.fill();
        }
        const styles = gameStyles();
        const list = [...sprites.values()].map((rec) => ({ rec, p: current(rec, t) })).sort((a, b) => a.p.y - b.p.y);
        const secs = t / 1000;
        const names = [];
        for (const { rec, p } of list) {
            const s = rec.s;
            // A shrimp is about 7 % of the video's height at size 1, and never under 24 px (a phone's small video).
            const L = Math.max(24, 0.07 * box.h) * p.size;
            const mine = frame.you && (s.player === frame.you || s.id === frame.you);
            if (mine) {
                g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = 2;
                g.beginPath(); g.ellipse(X(p.x), Y(p.y) + L * 0.18, L * 0.55, L * 0.16, 0, 0, Math.PI * 2); g.stroke();
            }
            const st = styles[s.style];
            const img = st && st.asset ? images.get(st.asset) : null;
            if (s.glow && motion() !== 'off') {
                const r = L * (0.75 + 0.08 * Math.sin(secs * 3 + hash(s.id)));
                const grad = g.createRadialGradient(X(p.x), Y(p.y), L * 0.1, X(p.x), Y(p.y), r);
                grad.addColorStop(0, `${s.glow}88`); grad.addColorStop(1, `${s.glow}00`);
                g.fillStyle = grad; g.beginPath(); g.arc(X(p.x), Y(p.y), r, 0, Math.PI * 2); g.fill();
            } else if (s.glow) { g.strokeStyle = s.glow; g.lineWidth = 2; g.beginPath(); g.arc(X(p.x), Y(p.y), L * 0.6, 0, Math.PI * 2); g.stroke(); }
            if (s.dim) g.globalAlpha = 0.4;   // its viewer is away: faded, not labelled "(away)"
            const face = facing(rec, t);
            // Hovering, it rises and falls a little (drawn here: the world stays still).
            const bob = s.anim === 'idle' && motion() !== 'off' ? Math.sin(secs * 1.7 + hash(s.id) * 3) * L * 0.035 : 0;
            const pace = typeof s.pace === 'number' ? s.pace : (s.anim === 'swim' ? 1 : 0);
            if (img && img.complete && img.naturalWidth) drawSheet(img, st, s.anim, secs + hash(s.id), X(p.x), Y(p.y) + bob, L, face.flip, { ...face, pace });
            else drawShrimp(X(p.x), Y(p.y) + bob, L, (st && st.color) || s.tint || colorOf(s.style, st), secs + hash(s.id), s.anim === 'swim', face.flip, pace, face, st);
            g.globalAlpha = 1;
            if (s.label) names.push({ text: s.label, x: X(p.x), y: Y(p.y) - L * 0.55, mine, dim: !!s.dim });
        }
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
            label(n.text, x, y, n.mine);
            g.globalAlpha = 1;
        }
        for (let i = effects.length - 1; i >= 0; i--) {
            const e = effects[i];
            const k = (t - e.at) / e.life;
            if (k >= 1) { effects.splice(i, 1); continue; }
            g.globalAlpha = 1 - k;
            if (e.kind === 'ring') { g.strokeStyle = e.color; g.lineWidth = 2; g.beginPath(); g.arc(X(e.x), Y(e.y), 6 + k * 26, 0, Math.PI * 2); g.stroke(); }
            if (e.kind === 'bubble') { g.strokeStyle = 'rgba(220,240,255,0.9)'; g.lineWidth = 1.2; g.beginPath(); g.arc(X(e.x) + e.dx * k * 30, Y(e.y) - k * 40 * e.v, 2 + e.r, 0, Math.PI * 2); g.stroke(); }
            if (e.kind === 'word') label(e.text, X(e.x), Y(e.y) - 16 - k * 22, true);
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
        g.save(); g.translate(x, y); g.scale((mirror ? -1 : 1) * face.sx, 1 + 0.06 * face.edge);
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
    function effect(e) {
        const t = performance.now();
        const few = motion() === 'calm';
        if (e.type === 'eat') {
            for (let i = 0; i < (few ? 2 : 5); i++) effects.push({ kind: 'bubble', x: e.x, y: e.y, dx: (Math.random() - 0.5), v: 0.6 + Math.random() * 0.8, r: Math.random() * 2, at: t + i * 40, life: 900 });
            // One +1 at a spot at a time: a shoal eating together shows one, not a pile.
            if (!effects.some((w) => w.kind === 'word' && t - w.at < 500 && Math.abs(w.x - e.x) < 0.04 && Math.abs(w.y - e.y) < 0.04)) effects.push({ kind: 'word', text: '+1', x: e.x, y: e.y, at: t, life: 1000 });
        } else if (e.type === 'food') effects.push({ kind: 'ring', x: e.x, y: e.y, color: 'rgba(255,220,160,0.9)', at: t, life: 700 });
        else if (e.type === 'upgrade') { effects.push({ kind: 'ring', x: e.x, y: e.y, color: 'rgba(160,220,255,0.95)', at: t, life: 900 }); if (e.text) effects.push({ kind: 'word', text: e.text, x: e.x, y: e.y, at: t, life: 1400 }); }
        else effects.push({ kind: 'ring', x: e.x, y: e.y, color: 'rgba(255,255,255,0.8)', at: t, life: 600 });
        if (effects.length > 120) effects.splice(0, effects.length - 120);
    }

    // ── Taps ─────────────────────────────────────────────────────────────────────────────────────────────────────
    function onTap(e) {
        if (!frame || !frame.game) return;
        const r = canvas.getBoundingClientRect();
        const A = playArea();
        const x = (e.clientX - r.left - A.x) / A.w; const y = (e.clientY - r.top - A.y) / A.h;
        if (x < 0 || x > 1 || y < 0 || y > 1) return;
        e.preventDefault();
        if (dropMode && frame.tools) {
            ask('stage_owner', { action: 'food', args: { x, y } });
            effect({ type: 'food', x, y });
            return;
        }
        if (!playing) { openPicker(); return; }
        ask('stage_input', { input: { type: 'tap', x, y } }, 'tap');
        if (motion() !== 'off') effect({ type: 'tap', x, y });
        loop();
    }
    function hitOn() {
        if (!hit) return;
        const want = !!(frame && frame.game && (frame.game.can_play || frame.tools));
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
        chrome.textContent = '';
        const game = frame && frame.game;
        if (!game) return;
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
            leave.addEventListener('click', () => ask('stage_input', { input: { type: 'leave' } }, 'leave'));
            bar.append(leave);
        }
        if (frame.tools) {
            const drop = el('button', 'stage-chip' + (dropMode ? ' is-on' : ''), { type: 'button', 'aria-pressed': String(dropMode), text: dropMode ? 'Tap to drop food' : 'Food here' });
            drop.addEventListener('click', () => { dropMode = !dropMode; renderChrome(); });
            narrowNow = isNarrow();
            if (narrowNow && !dropMode) {
                // A phone's video is small: the owner's tools wait behind one chip, so the bar stays a line.
                const tools = el('button', 'stage-chip', { type: 'button', text: 'Tools', 'aria-haspopup': 'dialog' });
                tools.addEventListener('click', openTools);
                bar.append(tools);
            } else if (narrowNow) {
                bar.append(drop);
            } else {
                const rand = el('button', 'stage-chip', { type: 'button', text: 'Food' });
                rand.addEventListener('click', () => ask('stage_owner', { action: 'food', args: {} }));
                const people = el('button', 'stage-chip', { type: 'button', text: 'Players' });
                people.addEventListener('click', openPlayers);
                bar.append(drop, rand, people);
            }
        }
        narrowNow = isNarrow();
        if (layer) layer.classList.toggle('is-narrow', narrowNow);
        if (Object.keys(soundsOf()).length && !(playing && narrowNow)) bar.append(soundChip());
        if (bar.childNodes.length) { chrome.append(bar); fitBar(); }
        renderYou();   // the chrome was rebuilt: this viewer's own card with it
    }
    let narrowNow = false;
    const isNarrow = () => !!(overlayMode && layer && layer.getBoundingClientRect().width < 560);
    /** The owner's tools on a phone: food where they tap, food at random, the players. */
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
        item('Food here', 'Tap the water where it should fall', () => { dropMode = true; closeSheet(); renderChrome(); });
        item('Food', 'A handful, anywhere', () => { closeSheet(); ask('stage_owner', { action: 'food', args: {} }); });
        item('Players', 'Who is playing; remove or time out', () => { openPlayers(); });
        sheet.append(head, list);
        chrome.append(sheet);
    }
    function openPicker() {
        const game = frame && frame.game;
        if (!game) return;
        closeSheet();
        sheet = el('div', 'stage-sheet', { role: 'dialog', 'aria-label': game.join || 'Join', 'data-bot-hit': '' });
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
            else previewWith(c, st.key, { ...(gameStyles()[st.key] || {}), ...(st.color && !(gameStyles()[st.key] || {}).color ? { color: st.color } : {}) });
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
            const L = Math.min(c.width * 0.66, c.height * 1.0);
            const face = { sx: o.sx == null ? 1 : o.sx, edge: o.edge || 0, pace: o.pace || 0 };
            try {
                if (img && img.complete && img.naturalWidth) drawSheet(img, st, o.anim || 'idle', o.secs || 0, c.width / 2, c.height / 2 + (o.bob || 0), L, !!o.flip, face);
                else drawShrimp(c.width / 2, c.height * 0.55 + (o.bob || 0), L, colorOf(name, st), o.secs == null ? 0.4 : o.secs, o.anim === 'swim', !!o.flip, o.pace || 0, face, st);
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
        const clear = el('button', 'stage-chip', { type: 'button', text: 'Clear food' });
        clear.addEventListener('click', () => ask('stage_owner', { action: 'clear_food', args: {} }));
        const reset = el('button', 'stage-chip is-danger', { type: 'button', text: 'Reset the game' });
        reset.addEventListener('click', () => {
            if (reset.dataset.sure) { ask('stage_owner', { action: 'reset', args: {} }); closeSheet(); return; }
            reset.dataset.sure = '1'; reset.textContent = 'Reset: everyone leaves. Sure?';
        });
        tools.append(clear, reset);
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
    // ── This viewer's own line: their numbers, and the moves the game offers them (Shrimp Quest's upgrades) ──────────
    function renderYou() {
        if (!chrome) return;
        let card = chrome.querySelector('.stage-you');
        const game = frame && frame.game;
        let me = chrome.querySelector('.stage-me');
        if (game && playing && isNarrow()) {
            // A phone: one small chip, your first number on it; the rest in its sheet.
            if (card) card.remove();
            if (!me) { me = el('button', 'stage-chip stage-me', { type: 'button', 'data-bot-hit': '', 'aria-haspopup': 'dialog' }); me.addEventListener('click', openYou); chrome.append(me); }
            const labels = game.you_labels || {};
            const k = Object.keys(labels).find((x) => you && you.hud && you.hud[x] !== undefined);
            me.textContent = k ? `You · ${labels[k]} ${you.hud[k]}` : 'You';
            if (sheet && sheet.dataset.you) openYou();
            return;
        }
        if (me) me.remove();
        if (!game || !playing || !you || (!Object.keys(you.hud || {}).length && !(you.actions || []).length)) { if (card) card.remove(); return; }
        if (!card) { card = el('div', 'stage-you', { 'data-bot-hit': '' }); chrome.append(card); }
        card.textContent = '';
        const labels = game.you_labels || {};
        const keys = Object.keys(labels).length ? Object.keys(labels) : Object.keys(you.hud || {}).slice(0, 4);
        const stats = el('span', 'stage-you-stats');
        stats.textContent = keys.filter((k) => you.hud && you.hud[k] !== undefined).map((k) => `${labels[k] || k} ${you.hud[k]}`).join(' · ');
        card.append(stats);
        if ((you.actions || []).length) {
            const b = el('button', 'stage-chip is-primary', { type: 'button', text: game.actions_label || 'Your moves' });
            b.addEventListener('click', openMoves);
            card.append(b);
        }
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
        const leave = el('button', 'stage-chip', { type: 'button', text: 'Leave the game' });
        leave.addEventListener('click', () => { closeSheet(); ask('stage_input', { input: { type: 'leave' } }, 'leave'); });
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
            if (d.type !== 'ov-bot-video') return;
            const w = Number(d.width); const h = Number(d.height);
            const next = w > 0 && h > 0 ? Math.min(4, Math.max(0.25, w / h)) : null;
            if (next !== pageAspect) { pageAspect = next; size(); }
        });
    }
    let toastTimer = 0;
    function toast(text) {
        if (!chrome) return;
        let t = chrome.querySelector('.stage-toast');
        if (!t) { t = el('p', 'stage-toast', { role: 'status' }); chrome.append(t); }
        t.textContent = text;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { if (t) t.remove(); }, 3200);
    }

    // ── The other elements: text, stats, meters, pictures, buttons ───────────────────────────────────────────────
    function valueOf(name) {
        if (name === 'game.players' || name === 'stage.players') return sprites.size;
        if (name.startsWith('poll.')) { const parts = name.split('.'); return pollValue(parts[1], parts[2]); }
        if (name.startsWith('game.hud.')) { const v = hud[name.slice(9)]; return v === undefined ? '' : v; }
        if (name.startsWith('game.you.')) { const v = you && you.hud ? you.hud[name.slice(9)] : undefined; return v === undefined ? '' : v; }
        if (name.startsWith('robot.') && robotState) {
            let v = robotState.telemetry || robotState;
            for (const k of name.slice(6).split('.')) v = v && typeof v === 'object' ? v[k] : undefined;
            return v === undefined || v === null || typeof v === 'object' ? '' : v;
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
    win.OVStage = { connect(fn) { send = fn; }, onFrame, preview: (c, name, st, o) => { const keep = frame; frame = frame || { game: { element: null } }; try { previewWith(c, name, st, o); } finally { frame = keep; } }, LOOKS, PATTERNS, _state: () => ({ frame, sprites, playing, box }) };
})();
