'use strict';
/**
 * A sprite sheet from a video or a GIF, made in the owner's own browser (Maticus, 12-03: "I have green-screen MP4 loops
 * of the shrimp"): frames sampled evenly through the clip, the screen colour keyed out (found in the corners, or green,
 * blue, or none for art that already has transparency), the spill taken off the edges, every frame cropped to what all
 * of them show, scaled to the height asked for, and packed in one row: a PNG (WebP when PNG is over 1 MB) the Stage page
 * uploads as a picture and sets as the character's sheet. Nothing is sent anywhere but that upload; the server does no
 * video work.
 *
 * OVSprites.fromFile(file, { frames, height, key, tolerance, spill, maxSeconds }) → { canvas, frame_w, frame_h, frames,
 * fps, key } and OVSprites.toUpload(canvas) → Blob under 1 MB. keyPixels(data, key, opts) is the keying itself, on RGBA
 * bytes, so it is tested without a browser.
 */
(function (root) {
    const MAX_BYTES = 1024 * 1024;
    const MAX_SIDE = 4096;

    // ── The keying, on RGBA bytes ────────────────────────────────────────────────────────────────────────────────
    const chroma = (r, g, b) => [-0.168736 * r - 0.331264 * g + 0.5 * b, 0.5 * r - 0.418688 * g - 0.081312 * b];
    const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
    /**
     * key: [r, g, b] (the screen's colour) or null (keep the art's own alpha). tolerance: how far from the screen's
     * chroma still counts as screen (0.05 tight … 0.3 loose, as a share of the chroma range); spill: take the screen's
     * colour off the edges. Works in place; answers how many pixels it made fully clear.
     */
    function keyPixels(data, key, { tolerance = 0.14, softness = 0.08, spill = true } = {}) {
        if (!key) return 0;
        const [kb, kr] = chroma(key[0], key[1], key[2]);
        const lo = tolerance * 255; const hi = (tolerance + softness) * 255;
        const dom = key[1] >= key[0] && key[1] >= key[2] ? 1 : key[2] >= key[0] ? 2 : 0;   // the screen's strongest channel
        let clear = 0;
        for (let i = 0; i < data.length; i += 4) {
            const [cb, cr] = chroma(data[i], data[i + 1], data[i + 2]);
            const d = Math.hypot(cb - kb, cr - kr);
            const a = smooth(lo, hi, d);
            if (a <= 0) { data[i + 3] = 0; clear += 1; continue; }
            data[i + 3] = Math.round(data[i + 3] * a);
            if (spill && d < hi * 2.5) {
                // The screen's light on the subject's edges: its channel pulled down toward the other two, fully at the
                // key's edge, not at all for colours far from the screen (a green shrimp on blue stays green).
                const k = 1 - smooth(hi, hi * 2.5, d);
                const cap = Math.max(data[i + ((dom + 1) % 3)], data[i + ((dom + 2) % 3)]);
                if (data[i + dom] > cap) data[i + dom] = Math.round(data[i + dom] - (data[i + dom] - cap) * k);
            }
        }
        return clear;
    }
    /** The screen's colour from the frame's corners (a little square in each): the median of them. */
    function cornerColor(data, w, h, size = 6) {
        const px = [];
        for (const [x0, y0] of [[0, 0], [w - size, 0], [0, h - size], [w - size, h - size]]) {
            for (let y = Math.max(0, y0); y < Math.min(h, y0 + size); y++) {
                for (let x = Math.max(0, x0); x < Math.min(w, x0 + size); x++) { const i = (y * w + x) * 4; if (data[i + 3] > 200) px.push([data[i], data[i + 1], data[i + 2]]); }
            }
        }
        if (!px.length) return null;
        const med = (k) => px.map((p) => p[k]).sort((a, b) => a - b)[px.length >> 1];
        return [med(0), med(1), med(2)];
    }
    /** What every frame shows (alpha over 12), as one box: { x, y, w, h } or null when nothing is left. */
    function boundsOf(frames, w, h) {
        let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
        for (const data of frames) {
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    if (data[(y * w + x) * 4 + 3] > 12) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
                }
            }
        }
        if (x1 < 0) return null;
        const pad = 2;
        x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
        return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    }

    /**
     * Keep it in place (Maticus's loops: the shrimp swims up and settles back inside the video): each frame's box centred
     * on what that frame shows (its alpha's centre), every box the same size (the widest reach from a centre, padded).
     * → [{ x, y }] the top-left of each frame's box, and { w, h } its size; null when nothing is left.
     */
    function steadyBoxes(frames, w, h) {
        const cs = [];
        let hw = 0; let hh = 0;
        for (const data of frames) {
            let sx = 0; let sy = 0; let sa = 0; let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const a = data[(y * w + x) * 4 + 3];
                    if (a > 12) { sx += x * a; sy += y * a; sa += a; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
                }
            }
            if (!sa) { cs.push(null); continue; }
            const cx = sx / sa; const cy = sy / sa;
            cs.push({ cx, cy });
            hw = Math.max(hw, cx - x0, x1 - cx); hh = Math.max(hh, cy - y0, y1 - cy);
        }
        const any = cs.find(Boolean);
        if (!any) return null;
        hw = Math.ceil(hw) + 3; hh = Math.ceil(hh) + 3;
        return { size: { w: 2 * hw, h: 2 * hh }, at: cs.map((c) => { const k = c || any; return { x: Math.round(k.cx - hw), y: Math.round(k.cy - hh) }; }) };
    }

    // ── Frames from a file (browser only) ────────────────────────────────────────────────────────────────────────
    const once = (el, ev) => new Promise((ok, fail) => {
        const done = () => { el.removeEventListener(ev, done); el.removeEventListener('error', bad); ok(); };
        const bad = () => { el.removeEventListener(ev, done); el.removeEventListener('error', bad); fail(new Error('That video would not open here: try an MP4 or WebM.')); };
        el.addEventListener(ev, done); el.addEventListener('error', bad);
    });
    async function videoFrames(file, n, maxSeconds, from = 0, to = 0, part = 'all') {
        const url = URL.createObjectURL(file);
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
        try {
            await once(v, 'loadeddata');
            const w = v.videoWidth; const h = v.videoHeight;
            if (!w || !h) throw new Error('That video has no picture.');
            const length = Number.isFinite(v.duration) ? v.duration : maxSeconds;
            // A part of the clip (from/to seconds), else its start: at most maxSeconds of it.
            // …or a third of it (part 1, 2, 3: the Stage page's Part).
            const third = ['1', '2', '3'].includes(String(part)) ? Number(part) : 0;
            const start = third ? length * (third - 1) / 3 : Math.max(0, Math.min(length - 0.05, Number(from) || 0));
            const end = third ? length * third / 3 : Number(to) > start ? Math.min(length, Number(to)) : length;
            const span = Math.min(end - start, maxSeconds);
            const c = document.createElement('canvas'); c.width = w; c.height = h;
            const g = c.getContext('2d', { willReadFrequently: true });
            const out = [];
            for (let i = 0; i < n; i++) {
                const t = start + Math.min(span - 0.001, (i + 0.5) * (span / n));
                v.currentTime = Math.max(0, t);
                await once(v, 'seeked');
                g.clearRect(0, 0, w, h); g.drawImage(v, 0, 0, w, h);
                out.push(g.getImageData(0, 0, w, h).data);
            }
            return { frames: out, w, h, fps: Math.max(2, Math.min(30, Math.round(n / span))) };
        } finally { URL.revokeObjectURL(url); v.removeAttribute('src'); }
    }
    async function gifFrames(file, n) {
        if (typeof root.ImageDecoder !== 'function') throw new Error('This browser does not open GIF frames: try Chrome, or an MP4.');
        const dec = new root.ImageDecoder({ data: await file.arrayBuffer(), type: file.type || 'image/gif' });
        await dec.tracks.ready;
        const count = Math.max(1, dec.tracks.selectedTrack.frameCount);
        const first = (await dec.decode({ frameIndex: 0 })).image;
        const w = first.displayWidth; const h = first.displayHeight;
        let total = 0;
        first.close();
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        const out = [];
        const take = Math.min(n, count);
        for (let i = 0; i < take; i++) {
            const idx = Math.floor((i + 0.5) * (count / take));
            const { image } = await dec.decode({ frameIndex: idx });
            total += (image.duration || 100000) / 1e6 * (count / take);
            g.clearRect(0, 0, w, h); g.drawImage(image, 0, 0, w, h);
            out.push(g.getImageData(0, 0, w, h).data);
            image.close();
        }
        dec.close();
        return { frames: out, w, h, fps: Math.max(2, Math.min(30, Math.round(take / Math.max(0.2, total)))) };
    }

    const KEYS = { green: [0, 177, 64], blue: [0, 71, 187] };
    /** The whole way: frames → keyed → cropped to what they show → scaled → one row on a canvas. */
    async function fromFile(file, { frames = 12, height = 128, key = 'auto', tolerance = 0.14, spill = true, maxSeconds = 10, steady = true, from = 0, to = 0, part = 'all' } = {}) {
        if (!file) throw new Error('Pick a video or a GIF.');
        const isGif = /gif$/i.test(file.type) || /\.gif$/i.test(file.name || '');
        const isImage = /^image\//.test(file.type) && !isGif;
        if (!isGif && !isImage && !/^video\//.test(file.type) && !/\.(mp4|webm|mov|m4v)$/i.test(file.name || '')) throw new Error('A video (MP4, WebM) or a GIF.');
        const n = Math.max(1, Math.min(64, Math.round(frames)));
        const src = isGif ? await gifFrames(file, n) : await videoFrames(file, n, maxSeconds, from, to, part);
        const keyRgb = key === 'none' ? null : key === 'auto' ? cornerColor(src.frames[0], src.w, src.h) : (KEYS[key] || (Array.isArray(key) ? key : null));
        let clear = 0;
        for (const data of src.frames) clear += keyPixels(data, keyRgb, { tolerance, spill });
        // In place: one box per frame around what it shows. Else: the one box that holds every frame (the character moves
        // inside it as it moved in the clip).
        const st = steady ? steadyBoxes(src.frames, src.w, src.h) : null;
        const b = st ? { x: 0, y: 0, w: st.size.w, h: st.size.h } : boundsOf(src.frames, src.w, src.h);
        if (!b) throw new Error('Nothing was left after taking the screen out: try a tighter key, or None.');
        // Scale so a frame is the height asked for (never wider than the sheet allows).
        let fh = Math.max(16, Math.min(512, Math.round(height)));
        let fw = Math.max(1, Math.round(b.w * (fh / b.h)));
        if (fw * src.frames.length > MAX_SIDE) { fw = Math.floor(MAX_SIDE / src.frames.length); fh = Math.max(1, Math.round(b.h * (fw / b.w))); }
        // The frame on a canvas with room around it, so a box that reaches past the clip's edge reads transparent.
        const padX = st ? b.w : 0; const padY = st ? b.h : 0;
        const one = document.createElement('canvas'); one.width = src.w + 2 * padX; one.height = src.h + 2 * padY;
        const og = one.getContext('2d');
        const sheet = document.createElement('canvas'); sheet.width = fw * src.frames.length; sheet.height = fh;
        const sg = sheet.getContext('2d');
        sg.imageSmoothingQuality = 'high';
        src.frames.forEach((data, i) => {
            og.clearRect(0, 0, one.width, one.height);
            og.putImageData(new ImageData(data, src.w, src.h), padX, padY);
            const at = st ? st.at[i] : b;
            sg.drawImage(one, at.x + padX, at.y + padY, b.w, b.h, i * fw, 0, fw, fh);
        });
        return { canvas: sheet, frame_w: fw, frame_h: fh, frames: src.frames.length, fps: src.fps, key: keyRgb, cleared: clear / (src.frames.length * src.w * src.h), steady: !!st };
    }
    const blobOf = (canvas, type, q) => new Promise((ok) => canvas.toBlob((b) => ok(b), type, q));
    /** A PNG when it fits in 1 MB, else WebP (it keeps transparency) at falling quality; null when nothing fits. */
    async function toUpload(canvas) {
        const png = await blobOf(canvas, 'image/png');
        if (png && png.size <= MAX_BYTES) return png;
        for (const q of [0.92, 0.82, 0.7]) {
            const webp = await blobOf(canvas, 'image/webp', q);
            if (webp && webp.type === 'image/webp' && webp.size <= MAX_BYTES) return webp;
        }
        return null;
    }

    const api = { keyPixels, cornerColor, boundsOf, steadyBoxes, fromFile, toUpload, KEYS, MAX_BYTES };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OVSprites = api;
})(typeof window !== 'undefined' ? window : globalThis);
