'use strict';
/**
 * The stage's art kit (the owner, 12-03: "anyone can make completely custom stuff using the same system as Shrimp
 * Quest"): every drawn character and world shape a game can ask for, drawn by each viewer's browser from plain data (no
 * code from a game ever runs here). public/stage-view.js draws the stage with it; the Stage page's Look tab previews
 * with it. Plain ES, canvas only.
 *
 *   OVStageArt.bodies[name](g, o)   a character at the origin, facing right, about o.L long:
 *                                   shape (o.st.shape: circle, square, triangle, diamond, star, hex, blob, heart, ring),
 *                                   glyph (o.st.glyph: letters or an emoji), parts (o.st.parts: vector art)
 *                                   o: { L, color, accent, secs, pace, st, still }
 *   OVStageArt.withLook(g, look, o, paint)   a look over any body: glass, neon, paper (plain and robot as drawn)
 *   OVStageArt.shape(g, s, area)    one of a view's shapes (rect, circle, ring, line, poly, star, text) in the play area
 *   OVStageArt.palette(color, accent) → { body, accent, dark, light, eye, white, black }
 *   OVStageArt.path(g, kind, r, secs)   a shape's outline round the origin (radius r)
 */
(function () {
    const win = window;
    if (win.OVStageArt) return;
    const TAU = Math.PI * 2;
    const HEX = /^#[0-9a-f]{6}$/i;

    function shade(hex, k) {
        if (!HEX.test(String(hex))) return hex;
        const n = parseInt(hex.slice(1), 16);
        const ch = (c) => Math.round(k >= 0 ? c + (255 - c) * k : c * (1 + k));
        const r = ch(n >> 16); const gr = ch((n >> 8) & 255); const b = ch(n & 255);
        return `#${((1 << 24) | (r << 16) | (gr << 8) | b).toString(16).slice(1)}`;
    }
    function palette(color, accent) {
        const body = HEX.test(String(color)) ? color : '#e0533f';
        return { body, accent: HEX.test(String(accent || '')) ? accent : shade(body, 0.55), dark: shade(body, -0.5), light: shade(body, 0.5), eye: '#15171f', white: '#ffffff', black: '#000000' };
    }
    const colorIn = (pal, c) => (HEX.test(String(c)) ? c : (pal[c] || pal.body));

    /** A rounded box path (g.roundRect is not in every browser a viewer has). */
    function box(g, x, y, w, h, r) {
        const k = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
        g.moveTo(x + k, y); g.lineTo(x + w - k, y); g.quadraticCurveTo(x + w, y, x + w, y + k);
        g.lineTo(x + w, y + h - k); g.quadraticCurveTo(x + w, y + h, x + w - k, y + h);
        g.lineTo(x + k, y + h); g.quadraticCurveTo(x, y + h, x, y + h - k);
        g.lineTo(x, y + k); g.quadraticCurveTo(x, y, x + k, y); g.closePath();
    }
    function starPath(g, r, points = 5, inner = 0.45) {
        for (let i = 0; i < points * 2; i++) {
            const a = -Math.PI / 2 + (i * Math.PI) / points;
            const rr = i % 2 ? r * inner : r;
            if (i) g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); else g.moveTo(Math.cos(a) * rr, Math.sin(a) * rr);
        }
        g.closePath();
    }
    /** A shape's outline round the origin, radius r (a blob wobbles with secs). */
    function path(g, kind, r, secs = 0) {
        g.beginPath();
        if (kind === 'square') box(g, -r, -r, 2 * r, 2 * r, r * 0.3);
        else if (kind === 'triangle') { g.moveTo(0, -r); g.lineTo(r * 0.95, r * 0.75); g.lineTo(-r * 0.95, r * 0.75); g.closePath(); }
        else if (kind === 'diamond') { g.moveTo(0, -r); g.lineTo(r * 0.8, 0); g.lineTo(0, r); g.lineTo(-r * 0.8, 0); g.closePath(); }
        else if (kind === 'star') starPath(g, r * 1.1);
        else if (kind === 'hex') { for (let i = 0; i < 6; i++) { const a = (i * TAU) / 6; if (i) g.lineTo(Math.cos(a) * r, Math.sin(a) * r); else g.moveTo(Math.cos(a) * r, Math.sin(a) * r); } g.closePath(); }
        else if (kind === 'heart') {
            g.moveTo(0, r * 0.85);
            g.bezierCurveTo(-r * 1.3, -r * 0.05, -r * 0.6, -r * 1.05, 0, -r * 0.45);
            g.bezierCurveTo(r * 0.6, -r * 1.05, r * 1.3, -r * 0.05, 0, r * 0.85); g.closePath();
        } else if (kind === 'blob') {
            const n = 9; const pts = [];
            for (let i = 0; i < n; i++) { const a = (i * TAU) / n; const rr = r * (0.92 + 0.08 * Math.sin(secs * 2.2 + i * 1.7)); pts.push([Math.cos(a) * rr, Math.sin(a) * rr * 0.9]); }
            const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
            const m0 = mid(pts[n - 1], pts[0]); g.moveTo(m0[0], m0[1]);
            for (let i = 0; i < n; i++) { const p = pts[i]; const m = mid(p, pts[(i + 1) % n]); g.quadraticCurveTo(p[0], p[1], m[0], m[1]); }
            g.closePath();
        } else g.arc(0, 0, r, 0, TAU);   // circle, ring
    }

    // ── Bodies ──────────────────────────────────────────────────────────────────────────────────────────────────
    /** Two eyes looking the way it faces (right), blinking now and then. */
    function eyes(g, r, secs, still) {
        const shut = !still && (secs % 3.4) < 0.12;
        for (const [ex, er] of [[r * 0.18, r * 0.24], [r * 0.58, r * 0.2]]) {
            g.save(); g.translate(ex, -r * 0.18); if (shut) g.scale(1, 0.12);
            g.fillStyle = '#ffffff'; g.beginPath(); g.arc(0, 0, er, 0, TAU); g.fill();
            g.fillStyle = '#15171f'; g.beginPath(); g.arc(er * 0.3, er * 0.1, er * 0.5, 0, TAU); g.fill();
            g.restore();
        }
    }
    const bodies = {
        /** A shape with a gradient, an outline and a shine; it squashes as it moves and breathes at rest. */
        shape(g, o) {
            const { L, st, secs, pace, still } = o;
            const pal = palette(o.color, o.accent);
            const kind = (st && st.shape) || 'circle';
            const r = L * 0.4;
            const breathe = still ? 0 : Math.sin(secs * 2.4) * 0.03 * (1 - pace);
            g.save(); g.scale(1 + 0.14 * pace + breathe, 1 - 0.1 * pace - breathe);
            path(g, kind, r, still ? 0 : secs);
            if (kind === 'ring') { g.strokeStyle = pal.body; g.lineWidth = r * 0.35; g.stroke(); g.restore(); return; }
            const grad = g.createLinearGradient(0, -r, 0, r);
            grad.addColorStop(0, pal.light); grad.addColorStop(0.45, pal.body); grad.addColorStop(1, pal.dark);
            g.fillStyle = grad; g.fill();
            g.strokeStyle = pal.dark; g.lineWidth = Math.max(1, r * 0.08); g.lineJoin = 'round'; g.stroke();
            g.fillStyle = 'rgba(255, 255, 255, 0.45)'; g.beginPath(); g.ellipse(-r * 0.3, -r * 0.45, r * 0.32, r * 0.14, -0.4, 0, TAU); g.fill();
            if (st && st.pattern === 'spots') { g.fillStyle = pal.accent; for (const [sx, sy, sr] of [[-0.35, 0.2, 0.14], [0.1, 0.45, 0.1], [-0.05, -0.05, 0.08]]) { g.beginPath(); g.arc(sx * r, sy * r, sr * r, 0, TAU); g.fill(); } }
            if (st && st.pattern === 'stripes') { g.save(); path(g, kind, r, still ? 0 : secs); g.clip(); g.fillStyle = pal.accent; g.globalAlpha = 0.6; for (let i = -2; i <= 2; i++) g.fillRect(i * r * 0.45 - r * 0.08, -r, r * 0.16, 2 * r); g.restore(); }
            if (st && st.pattern === 'band') { g.save(); path(g, kind, r, still ? 0 : secs); g.clip(); g.fillStyle = pal.accent; g.globalAlpha = 0.75; g.fillRect(-r, r * 0.05, 2 * r, r * 0.3); g.restore(); }
            if (!st || st.eyes !== false) eyes(g, r, secs, still);
            g.restore();
        },
        /** Letters or an emoji, big, with a dark edge so it reads over any video; it rocks as it moves. */
        glyph(g, o) {
            const { L, st, secs, pace, still } = o;
            const text = (st && st.glyph) || '?';
            const size = L * (([...text].length > 2) ? 0.55 : 0.9);
            g.save();
            if (!still) g.rotate(Math.sin(secs * (2 + 8 * pace)) * (0.04 + 0.1 * pace));
            g.font = `700 ${Math.round(size)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", system-ui, sans-serif`;
            g.textAlign = 'center'; g.textBaseline = 'middle';
            g.lineWidth = Math.max(2, size * 0.08); g.strokeStyle = 'rgba(0, 0, 0, 0.55)'; g.lineJoin = 'round';
            g.strokeText(text, 0, 0);
            g.fillStyle = palette(o.color, o.accent).body; g.fillText(text, 0, 0);
            if (st && st.eyes === true) eyes(g, size * 0.45, secs, still);
            g.restore();
        },
        /**
         * Vector parts in a box from -1 to 1 (facing right), each in its own colour or one of the character's, able to
         * swing about a point (by how hard it moves: when 'move'), bob, blink, or show only while moving or still.
         */
        parts(g, o) {
            const { L, st, secs, pace, still } = o;
            const pal = palette(o.color, o.accent);
            const u = L / 2;
            const moving = pace >= 0.25;
            for (const p of (st && st.parts) || []) {
                if ((p.show === 'move' && !moving) || (p.show === 'still' && moving)) continue;
                g.save();
                if (p.bob && !still) g.translate(0, Math.sin((secs * p.bob.hz + p.bob.phase) * TAU) * p.bob.dy * u);
                if (p.swing && !still) {
                    const s = p.swing;
                    const amp = s.deg * (s.when === 'move' ? 0.25 + 0.75 * pace : s.when === 'still' ? 1 - pace : 1);
                    const hz = s.hz * (s.when === 'move' ? 0.6 + 0.9 * pace : 1);
                    const a = Math.sin((secs * hz + s.phase) * TAU) * amp * Math.PI / 180;
                    g.translate(s.at[0] * u, s.at[1] * u); g.rotate(a); g.translate(-s.at[0] * u, -s.at[1] * u);
                }
                g.translate((p.x || 0) * u, (p.y || 0) * u);
                if (p.blink && !still && (secs % 3.4) < 0.12) g.scale(1, 0.12);
                if (p.rot) g.rotate(p.rot * Math.PI / 180);
                g.beginPath();
                const k = p.p;
                if (k === 'ellipse') g.ellipse(0, 0, Math.max(0.01, (p.w / 2) * u), Math.max(0.01, (p.h / 2) * u), 0, 0, TAU);
                else if (k === 'circle') g.arc(0, 0, Math.max(0.01, p.r * u), 0, TAU);
                else if (k === 'rect') box(g, (-p.w / 2) * u, (-p.h / 2) * u, p.w * u, p.h * u, (p.round || 0) * Math.min(p.w, p.h) * u / 2);
                else if (k === 'tri') { g.moveTo((p.w / 2) * u, 0); g.lineTo((-p.w / 2) * u, (-p.h / 2) * u); g.lineTo((-p.w / 2) * u, (p.h / 2) * u); g.closePath(); }
                else if (k === 'arc') g.ellipse(0, 0, Math.max(0.01, (p.w / 2) * u), Math.max(0.01, (p.h / 2) * u), 0, (p.from * Math.PI) / 180, (p.to * Math.PI) / 180);
                else if (k === 'poly' || k === 'line') { (p.pts || []).forEach(([px, py], i) => (i ? g.lineTo(px * u, py * u) : g.moveTo(px * u, py * u))); if (k === 'poly') g.closePath(); }
                g.globalAlpha *= p.a == null ? 1 : p.a;
                const stroked = k === 'line' || k === 'arc';
                if (!stroked) { g.fillStyle = colorIn(pal, p.c); g.fill(); }
                if (stroked || p.line) {
                    g.strokeStyle = colorIn(pal, stroked ? p.c : (p.lc || 'dark'));
                    g.lineWidth = Math.max(0.8, (p.line || 0.06) * u); g.lineCap = 'round'; g.lineJoin = 'round';
                    g.stroke();
                }
                g.restore();
            }
        },
    };

    /** A look over any drawn body: glass (see-through, a shine), neon (it glows), paper (a cut-out's shadow). */
    function withLook(g, look, o, paint) {
        g.save();
        if (look === 'glass') g.globalAlpha *= 0.55;
        if (look === 'neon' && !o.still) { g.shadowColor = palette(o.color).body; g.shadowBlur = o.L * 0.35; }
        if (look === 'paper') { g.shadowColor = 'rgba(0, 0, 0, 0.32)'; g.shadowOffsetX = o.L * 0.03; g.shadowOffsetY = o.L * 0.04; g.shadowBlur = 0; }
        try { paint(); } finally { g.restore(); }
        if (look === 'glass') {
            g.save(); g.globalAlpha *= 0.6; g.strokeStyle = '#ffffff'; g.lineWidth = Math.max(1, o.L * 0.03); g.lineCap = 'round';
            g.beginPath(); g.arc(0, 0, o.L * 0.32, -2.6, -1.9); g.stroke(); g.restore();
        }
    }

    // ── The world's shapes ─────────────────────────────────────────────────────────────────────────────────────
    /** One of a view's shapes in the play area A ({ x, y, w, h } in px): positions are shares, sizes shares of A.h. */
    function shape(g, s, A) {
        const X = (v) => A.x + v * A.w; const Y = (v) => A.y + v * A.h;
        g.save();
        g.globalAlpha *= s.alpha == null ? 1 : s.alpha;
        if (s.glow) { g.shadowColor = s.glow; g.shadowBlur = Math.max(6, (s.r || 0.03) * A.h * 0.8); }
        const lw = Math.max(1, (s.width || 0.004) * A.h);
        g.lineWidth = lw; g.strokeStyle = s.color; g.fillStyle = s.color; g.lineCap = 'round'; g.lineJoin = 'round';
        const turn = (cx, cy) => { if (s.angle) { g.translate(cx, cy); g.rotate(s.angle * Math.PI / 180); g.translate(-cx, -cy); } };
        if (s.kind === 'rect') {
            const x = X(s.x); const y = Y(s.y); const w = s.w * A.w; const h = s.h * A.h;
            turn(x + w / 2, y + h / 2);
            g.beginPath(); box(g, x, y, w, h, (s.round || 0) * A.h);
            if (s.fill === false) g.stroke(); else g.fill();
        } else if (s.kind === 'circle' || s.kind === 'ring' || s.kind === 'star') {
            g.translate(X(s.x), Y(s.y)); if (s.angle) g.rotate(s.angle * Math.PI / 180);
            g.beginPath();
            if (s.kind === 'star') starPath(g, s.r * A.h); else g.arc(0, 0, s.r * A.h, 0, TAU);
            if (s.kind === 'ring' || s.fill === false) g.stroke(); else g.fill();
        } else if (s.kind === 'line') {
            g.beginPath(); g.moveTo(X(s.x), Y(s.y)); g.lineTo(X(s.x2), Y(s.y2)); g.stroke();
        } else if (s.kind === 'poly') {
            const cx = X(s.x); const cy = Y(s.y);
            turn(cx, cy);
            g.beginPath(); s.points.forEach(([px, py], i) => (i ? g.lineTo(X(px), Y(py)) : g.moveTo(X(px), Y(py)))); g.closePath();
            if (s.fill === false) g.stroke(); else g.fill();
        } else if (s.kind === 'text') {
            const px = Math.max(9, s.size * A.h);
            g.translate(X(s.x), Y(s.y)); if (s.angle) g.rotate(s.angle * Math.PI / 180);
            g.font = `700 ${Math.round(px)}px system-ui, sans-serif`; g.textAlign = s.align || 'center'; g.textBaseline = 'middle';
            g.shadowBlur = 0; g.lineWidth = Math.max(2, px * 0.16); g.strokeStyle = 'rgba(0, 0, 0, 0.6)'; g.strokeText(s.text, 0, 0);
            if (s.glow) { g.shadowColor = s.glow; g.shadowBlur = px * 0.5; }
            g.fillStyle = s.color; g.fillText(s.text, 0, 0);
        }
        g.restore();
    }

    win.OVStageArt = { bodies, withLook, shape, palette, path, shade, starPath, box };
}());
