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
 * and it sends stage_input { input: { type: 'join', style } | { type: 'tap', x, y } | { type, args } } and stage_owner
 * { action, args }. Bot decides everything; this only draws and asks.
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
        Object.assign(hit.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${Math.max(0, box.h * (overlayMode ? 0.86 : 1))}px` });
        placeElements();
        draw();
    }

    // ── Frames ───────────────────────────────────────────────────────────────────────────────────────────────────
    function onFrame(m) {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'robot_state') { robotState = m.state || null; paintBindings(); return; }
        if (m.type === 'stage') return applyStage(m);
        if (m.type === 'stage_view') return applyView(m);
        if (m.type === 'stage_result') return applyResult(m);
    }
    function applyStage(m) {
        frame = m;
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
            sprites.set(s.id, { from: now, to: { x: s.x, y: s.y, size: s.size }, at: t, s });
        }
        for (const id of [...sprites.keys()]) if (!seen.has(id)) sprites.delete(id);
        dots = v.dots || [];
        hud = v.hud || {};
        boards = v.boards || {};
        if (m.you !== undefined || m.view) { const was = JSON.stringify(you); you = m.you || null; if (JSON.stringify(you) !== was) renderYou(); }
        lastViewAt = t;
        if (frame && frame.you && !playing && sprites.has(frame.you)) { playing = true; renderChrome(); }
        if (motion() !== 'off') for (const e of v.events || []) effect(e);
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
    }
    function ask(type, body, what) {
        if (!send) return false;
        const id = `st${++seq}`;
        pending.set(id, what || type);
        if (pending.size > 50) pending.delete(pending.keys().next().value);
        return send({ type, id, ...body });
    }

    // ── Drawing ──────────────────────────────────────────────────────────────────────────────────────────────────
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
    function draw() {
        if (!g || !layer || layer.hidden) return;
        const t = performance.now();
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
        if (!frame || !frame.game) return;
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
            if (img && img.complete && img.naturalWidth) drawSheet(img, st, s.anim, secs + hash(s.id), X(p.x), Y(p.y), L, s.flip);
            else drawShrimp(X(p.x), Y(p.y), L, (st && st.color) || s.tint || colorOf(s.style, st), secs + hash(s.id), s.anim === 'swim', s.flip);
            if (s.label) names.push({ text: s.label, x: X(p.x), y: Y(p.y) - L * 0.55, mine });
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
            placed.push({ x: n.x, y, w });
            label(n.text, n.x, y, n.mine);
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
    function drawSheet(img, st, anim, secs, x, y, L, flip) {
        const anims = st.anims || {};
        const a = anims[anim] || anims.idle || { row: 0, frames: 1, fps: 0 };
        const f = a.frames > 1 && a.fps > 0 && motion() !== 'off' ? Math.floor(secs * a.fps) % a.frames : 0;
        const w = L; const h = L * st.frame_h / st.frame_w;
        const mirror = st.faces === 'left' ? !flip : flip;
        g.save(); g.translate(x, y); if (mirror) g.scale(-1, 1);
        g.drawImage(img, f * st.frame_w, a.row * st.frame_h, st.frame_w, st.frame_h, -w / 2, -h / 2, w, h);
        g.restore();
    }
    /** A small shrimp (an opae ula) in one colour, facing right unless flipped; its legs flutter, its tail flicks to swim. */
    function drawShrimp(x, y, L, color, secs, swim, flip) {
        const still = motion() === 'off';
        g.save(); g.translate(x, y); if (flip) g.scale(-1, 1);
        const bend = still ? 0 : swim ? Math.sin(secs * 14) * 0.2 : Math.sin(secs * 2) * 0.04;
        const N = 7; const pts = [];
        for (let i = 0; i <= N; i++) {
            const u = i / N;
            pts.push([(u - 0.5) * L, -Math.sin(u * Math.PI) * 0.12 * L + (1 - u) * (1 - u) * bend * L * 0.6, (0.05 + 0.11 * Math.sin(Math.min(1, u * 1.2) * Math.PI * 0.85)) * L]);
        }
        g.strokeStyle = shade(color, -0.3); g.lineWidth = Math.max(1, L * 0.022); g.lineCap = 'round';
        for (let i = 2; i <= 5; i++) {
            const [px, py, w] = pts[i];
            const k = still ? 0 : Math.sin(secs * (swim ? 18 : 6) + i) * 0.035 * L;
            g.beginPath(); g.moveTo(px, py + w * 0.6); g.lineTo(px + k - 0.02 * L, py + w * 0.6 + 0.08 * L); g.stroke();
        }
        g.beginPath();
        pts.forEach(([px, py, w], i) => (i ? g.lineTo(px, py - w) : g.moveTo(px, py - w)));
        for (let i = N; i >= 0; i--) { const [px, py, w] = pts[i]; g.lineTo(px, py + w * 0.75); }
        g.closePath();
        const grad = g.createLinearGradient(0, -0.2 * L, 0, 0.12 * L);
        grad.addColorStop(0, shade(color, 0.25)); grad.addColorStop(1, shade(color, -0.25));
        g.fillStyle = grad; g.globalAlpha = 0.93; g.fill(); g.globalAlpha = 1;
        g.strokeStyle = shade(color, -0.35); g.lineWidth = Math.max(0.6, L * 0.01);
        for (let i = 2; i < N - 1; i++) { const [px, py, w] = pts[i]; g.beginPath(); g.moveTo(px, py - w); g.lineTo(px - 0.015 * L, py + w * 0.7); g.stroke(); }
        const [tx, ty] = pts[0];
        g.fillStyle = shade(color, -0.1);
        g.beginPath(); g.moveTo(tx + 0.02 * L, ty); g.lineTo(tx - 0.15 * L, ty - 0.09 * L - bend * 0.12 * L); g.lineTo(tx - 0.1 * L, ty); g.lineTo(tx - 0.15 * L, ty + 0.08 * L - bend * 0.12 * L); g.closePath(); g.fill();
        const [hx, hy, hw] = pts[N];
        g.fillStyle = shade(color, 0.1);
        g.beginPath(); g.moveTo(hx, hy - hw * 0.4); g.lineTo(hx + 0.12 * L, hy - hw * 0.9); g.lineTo(hx, hy); g.closePath(); g.fill();
        g.fillStyle = '#121212'; g.beginPath(); g.arc(hx - 0.05 * L, hy - hw * 0.55, Math.max(1.2, 0.028 * L), 0, Math.PI * 2); g.fill();
        g.strokeStyle = shade(color, -0.15); g.lineWidth = Math.max(0.6, L * 0.011);
        for (const k of [0, 1]) {
            const wave = still ? 0 : Math.sin(secs * 3 + k * 1.7) * 0.08 * L;
            g.beginPath(); g.moveTo(hx - 0.02 * L, hy - hw * 0.3);
            g.quadraticCurveTo(hx + 0.3 * L, hy - 0.28 * L + wave, hx + 0.62 * L, hy - 0.08 * L + wave * 1.4 + k * 0.08 * L); g.stroke();
        }
        g.restore();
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
        const x = (e.clientX - r.left - box.x) / box.w; const y = (e.clientY - r.top - box.y) / box.h;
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
        } else if (playing) {
            const leave = el('button', 'stage-chip', { type: 'button', text: 'Leave' });
            leave.addEventListener('click', () => ask('stage_input', { input: { type: 'leave' } }, 'leave'));
            bar.append(leave);
        }
        if (frame.tools) {
            const drop = el('button', 'stage-chip' + (dropMode ? ' is-on' : ''), { type: 'button', 'aria-pressed': String(dropMode), text: dropMode ? 'Tap to drop food' : 'Food here' });
            drop.addEventListener('click', () => { dropMode = !dropMode; renderChrome(); });
            const rand = el('button', 'stage-chip', { type: 'button', text: 'Food' });
            rand.addEventListener('click', () => ask('stage_owner', { action: 'food', args: {} }));
            const people = el('button', 'stage-chip', { type: 'button', text: 'Players' });
            people.addEventListener('click', openPlayers);
            bar.append(drop, rand, people);
        }
        if (bar.childNodes.length) chrome.append(bar);
        renderYou();   // the chrome was rebuilt: this viewer's own card with it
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
            previewWith(c, st.key, { ...(gameStyles()[st.key] || {}), ...(st.color && !(gameStyles()[st.key] || {}).color ? { color: st.color } : {}) });
        }
        const go = el('button', 'stage-go', { type: 'button', text: 'Join' });
        go.addEventListener('click', () => { go.disabled = true; ask('stage_input', { input: { type: 'join', style: pick } }, 'join'); });
        sheet.append(row, go);
        chrome.append(sheet);
    }
    function preview(c, name) { previewWith(c, name, gameStyles()[name]); }
    function previewWith(c, name, st) {
        const pg = c.getContext('2d');
        const img = st && st.asset ? image(st.asset) : null;
        const paint = () => {
            const keep = g; g = pg;
            pg.clearRect(0, 0, c.width, c.height);
            // Fitted to the canvas, whatever its size (the picker's 120 × 80, the Stage page's 160 × 120).
            const L = Math.min(c.width * 0.66, c.height * 1.0);
            if (img && img.complete && img.naturalWidth) drawSheet(img, st, 'idle', 0, c.width / 2, c.height / 2, L, false);
            else drawShrimp(c.width / 2, c.height * 0.55, L, colorOf(name, st), 0.4, false, false);
            g = keep;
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
    function renderElements() {
        if (!elsBox) return;
        elsBox.textContent = '';
        for (const e of (frame && frame.elements) || []) {
            if (e.kind === 'game') continue;
            if (overlayMode && e.place && e.place.on_stream === false) continue;
            const p = e.props || {};
            const node = el('div', `stage-el stage-${e.kind}`);
            node.dataset.id = e.id;
            if (p.color) node.style.setProperty('--stage-color', p.color);
            if (e.kind === 'text') { node.dataset.text = p.text; node.style.setProperty('--stage-size', String(p.size || 1)); node.style.textAlign = p.align || 'left'; node.classList.toggle('has-bg', p.background !== false); }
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
    }
    function placeElements() {
        if (!elsBox) return;
        for (const node of elsBox.children) {
            const o = (node._el && node._el.place && node._el.place.overlay) || {};
            Object.assign(node.style, { left: `${box.x + (o.x || 0) * box.w}px`, top: `${box.y + (o.y || 0) * box.h}px`, width: `${(o.w || 0.2) * box.w}px`, minHeight: `${(o.h || 0.08) * box.h}px`, zIndex: String(2 + (o.z || 0)) });
            node.style.setProperty('--stage-h', `${box.h}px`);
        }
    }
    function paintBindings() {
        if (!elsBox) return;
        for (const node of elsBox.children) {
            const e = node._el; if (!e) continue;
            const p = e.props || {};
            if (e.kind === 'text') node.textContent = fill(p.text);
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
    win.OVStage = { connect(fn) { send = fn; }, onFrame, preview: (c, name, st) => { const keep = frame; frame = frame || { game: { element: null } }; try { previewWith(c, name, st); } finally { frame = keep; } }, _state: () => ({ frame, sprites, playing, box }) };
})();
