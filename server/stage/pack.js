'use strict';
/**
 * Stage packs (ov-stage-pack@1, the owner 12-03: "make sure that the system is modular … he can just upload his own
 * assets … his AI or other agents are able to put this in themselves"): one .zip with a pack.json and the files it
 * names. Importing one uploads every file (each checked by its bytes, as any upload) and sets them on the stage's game:
 * its characters (sheets, frame sizes, which way they face, their rows), its sounds. Exporting a stage writes the same
 * format, so a stage made once can be shared, copied to another account, or remixed.
 *
 *   pack.json  { "format": "ov-stage-pack@1", "name": "…", "by": "…", "template": "shrimp-quest",
 *                "game": "game.js",                       (its own code: the whole game, else the template's)
 *                "options": { "speed": 0.3, … },            (the game's options, as the owner would set them)
 *                "characters": [{ "key", "label", "color", "sheet": "sheets/mecha.webp", "frame_w", "frame_h",
 *                                 "faces": "left" | "right", "anims": { "idle": { "row", "frames", "fps" }, … },
 *                                 or drawn: "body": "parts", "parts": [ … ], "look", "accent", "shape", "glyph" … }],
 *                "sounds": { "eat": { "file": "sounds/plop.wav", "volume": 0.6 } },
 *                "pictures": [{ "file": "art/sign.png", "name": "Sign" }] }
 *
 * The stage kit (12-03): a pack with game.js is a whole game anyone can share: code, art, sounds and settings.
 *
 * A small zip reader and writer (stored and deflate; no zip64), with limits: 64 files, 24 MB in all, 4 MB a file, no
 * path that climbs out. No dependency.
 */
const zlib = require('zlib');
const { BotError } = require('../util');
const { cleanCharacter } = require('./catalog');
const { MAX_CODE } = require('./store');

const FORMAT = 'ov-stage-pack@1';
const LIMITS = Object.freeze({ files: 64, total: 24 * 1024 * 1024, file: 4 * 1024 * 1024, zip: 16 * 1024 * 1024 });
const bad = (msg) => new BotError(422, 'bot.invalid_pack', msg);
const KEY = /^[A-Za-z0-9_-]{1,32}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;

// ── Zip ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }

/** The files of a zip: [{ name, data }] (directories and the Mac's __MACOSX skipped). Throws in words. */
function readZip(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 22) throw bad('that is not a zip file');
    if (buf.length > LIMITS.zip) throw bad(`a pack is at most ${LIMITS.zip / 1024 / 1024} MB`);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw bad('that is not a zip file');
    const count = buf.readUInt16LE(eocd + 10);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (count > LIMITS.files * 2) throw bad(`a pack holds at most ${LIMITS.files} files`);
    if (cdOffset === 0xffffffff) throw bad('zip64 is not supported: make a plain zip');
    const out = [];
    let p = cdOffset; let total = 0;
    for (let i = 0; i < count; i++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad('the zip is damaged');
        const method = buf.readUInt16LE(p + 10);
        const csize = buf.readUInt32LE(p + 20); const usize = buf.readUInt32LE(p + 24);
        const nlen = buf.readUInt16LE(p + 28); const xlen = buf.readUInt16LE(p + 30); const clen = buf.readUInt16LE(p + 32);
        const local = buf.readUInt32LE(p + 42);
        const raw = buf.toString('utf8', p + 46, p + 46 + nlen);
        p += 46 + nlen + xlen + clen;
        const name = raw.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!name || name.endsWith('/') || name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue;
        if (name.startsWith('/') || name.split('/').includes('..') || name.length > 200) throw bad(`a file's path is not allowed: ${name.slice(0, 60)}`);
        if (out.length >= LIMITS.files) throw bad(`a pack holds at most ${LIMITS.files} files`);
        if (usize > LIMITS.file) throw bad(`${name} is over ${LIMITS.file / 1024 / 1024} MB`);
        total += usize;
        if (total > LIMITS.total) throw bad(`a pack is at most ${LIMITS.total / 1024 / 1024} MB unpacked`);
        if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad('the zip is damaged');
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const body = buf.subarray(start, start + csize);
        let data;
        if (method === 0) data = Buffer.from(body);
        else if (method === 8) {
            try { data = zlib.inflateRawSync(body, { maxOutputLength: usize + 1 }); } catch { throw bad(`${name} would not unpack`); }
        } else throw bad(`${name} is packed in a way this does not read (method ${method}): use a plain zip`);
        if (data.length !== usize) throw bad(`${name} is not the size the zip says`);
        out.push({ name, data });
    }
    return out;
}

/** A zip of [{ name, data }] (deflated). */
function writeZip(files) {
    const locals = []; const centrals = []; let offset = 0;
    for (const f of files) {
        const name = Buffer.from(f.name, 'utf8');
        const deflated = zlib.deflateRawSync(f.data);
        const stored = deflated.length >= f.data.length;
        const body = stored ? f.data : deflated;
        const crc = crc32(f.data);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(stored ? 0 : 8, 8);
        lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(f.data.length, 22); lh.writeUInt16LE(name.length, 26);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(stored ? 0 : 8, 10);
        ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
        locals.push(lh, name, body);
        centrals.push(ch, name);
        offset += 30 + name.length + body.length;
    }
    const cd = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
}

// ── The pack ───────────────────────────────────────────────────────────────────────────────────────────────────────
const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** pack.json, checked: { name, by, template, characters, sounds, pictures } with every file it names present. */
function parsePack(files) {
    const byName = new Map(files.map((f) => [f.name, f]));
    const metaFile = byName.get('pack.json') || files.find((f) => /(^|\/)pack\.json$/.test(f.name));
    if (!metaFile) throw bad('a pack has a pack.json (what is in it); none was found');
    let m;
    try { m = JSON.parse(metaFile.data.toString('utf8')); } catch { throw bad('pack.json is not JSON'); }
    if (!m || m.format !== FORMAT) throw bad(`pack.json says its format: "${FORMAT}"`);
    const base = metaFile.name.includes('/') ? metaFile.name.slice(0, metaFile.name.lastIndexOf('/') + 1) : '';
    const fileOf = (ref, what) => {
        const r = str(ref, 200).replace(/^\.\//, '');
        const f = byName.get(base + r) || byName.get(r);
        if (!f) throw bad(`${what}: ${r || 'no file'} is not in the pack`);
        return f;
    };
    const seen = new Set();
    const { MAX_LOOKS } = require('./catalog');
    if (Array.isArray(m.characters) && m.characters.length > MAX_LOOKS) throw bad(`a pack holds at most ${MAX_LOOKS} characters (this has ${m.characters.length})`);
    const characters = (Array.isArray(m.characters) ? m.characters : []).map((c, i) => {
        const key = str(c && c.key, 32).toLowerCase();
        if (!KEY.test(key)) throw bad(`character ${i + 1}: key is a short id (letters, digits, - or _)`);
        if (seen.has(key)) throw bad(`two characters have the key ${key}`);
        seen.add(key);
        const anims = {};
        for (const [a, v] of Object.entries(c.anims && typeof c.anims === 'object' ? c.anims : {}).slice(0, 8)) {
            if (!KEY.test(a)) continue;
            anims[a] = { row: Math.round(num(v && v.row, 0, 63, 0)), frames: Math.round(num(v && v.frames, 1, 64, 1)), fps: num(v && v.fps, 0, 60, 8) };
        }
        // Drawn (no sheet, or under one): its body, look, colours, markings, parts.
        let drawn = {};
        try { const d = cleanCharacter(c, { art: true }); delete d.color; delete d.faces; delete d.label; drawn = d; } catch { drawn = {}; }
        return {
            drawn,
            key, label: str(c.label, 24) || key, color: COLOR.test(String(c.color || '')) ? c.color : '',
            sheet: c.sheet ? fileOf(c.sheet, `character ${key}`) : null,
            frame_w: Math.round(num(c.frame_w, 1, 4096, 64)), frame_h: Math.round(num(c.frame_h, 1, 4096, 64)),
            faces: c.faces === 'left' ? 'left' : 'right', anims: Object.keys(anims).length ? anims : { idle: { row: 0, frames: 1, fps: 0 } },
        };
    });
    const sounds = {};
    for (const [ev, v] of Object.entries(m.sounds && typeof m.sounds === 'object' ? m.sounds : {}).slice(0, 16)) {
        if (!KEY.test(ev) || !v) continue;
        sounds[ev] = { file: fileOf(v.file, `sound ${ev}`), volume: num(v.volume, 0, 1, 0.8) };
    }
    const pictures = (Array.isArray(m.pictures) ? m.pictures : []).slice(0, 32).map((p, i) => ({ file: fileOf(p && p.file, `picture ${i + 1}`), name: str(p && p.name, 80) }));
    // The game's own code, and its options.
    let code = null;
    if (m.game != null) {
        const f = fileOf(m.game, 'the game');
        code = f.data.toString('utf8').replace(/\r\n?/g, '\n');
        if (!code.trim()) throw bad('the game\'s file is empty');
        if (code.length > MAX_CODE) throw bad(`a game is at most ${MAX_CODE} characters`);
    }
    let options = null;
    if (m.options != null) {
        if (typeof m.options !== 'object' || Array.isArray(m.options)) throw bad('options is an object: { "speed": 0.3, … }');
        if (JSON.stringify(m.options).length > 8192) throw bad('a game\'s options are at most 8 KB');
        options = JSON.parse(JSON.stringify(m.options));
    }
    if (!code && !options && !characters.length && !Object.keys(sounds).length && !pictures.length) throw bad('pack.json names no game, characters, sounds or pictures');
    return { name: str(m.name, 80) || 'A pack', by: str(m.by, 80), template: str(m.template, 40), code, options, characters, sounds, pictures };
}

/**
 * Import a pack onto a robot's stage: upload its files, then set its characters and sounds on the game (making the
 * pack's template game when the stage has none). mode replace: the pack's characters become the game's; merge: added
 * to the ones it has (by key). → { name, characters, sounds, pictures, assets, element }
 */
async function importPack({ store, stageGames, templates }, robotId, subject, zip, { mode = 'replace' } = {}) {
    const pack = parsePack(readZip(zip));
    const { keepAsset } = require('./api');
    // A game's code is tried in the sandbox before anything is kept.
    let modules = [];
    if (pack.code && stageGames && stageGames.check) {
        const c = await stageGames.check(pack.code);
        if (!c.ok) throw bad(`the pack's game does not run: ${c.error}`);
        modules = Array.isArray(c.modules) ? c.modules : [];
    }
    // Room for its looks, before anything is uploaded (12-12, Maticus: an import over the game's limit answered 201 and its looks
    // were dropped): a pack that would not fit is refused and nothing changes.
    if (pack.characters.length) {
        const { MAX_LOOKS } = require('./catalog');
        const g0 = (await store.list(robotId)).find((e) => e.kind === 'game');
        const have = Object.keys((g0 && g0.props && g0.props.styles) || {});
        const adds = [...new Set(pack.characters.map((c) => c.key))].filter((k) => !have.includes(k));
        if (have.length + adds.length > MAX_LOOKS) {
            throw bad(`this pack adds ${adds.length} look${adds.length === 1 ? '' : 's'} (${adds.slice(0, 6).join(', ')}${adds.length > 6 ? ', …' : ''}) to the ${have.length} the game has: ${have.length + adds.length} is over ${MAX_LOOKS}. Delete ${have.length + adds.length - MAX_LOOKS} in the Look tab first; nothing was changed.`);
        }
    }
    const uploaded = new Map();
    const put = async (f, label) => {
        if (uploaded.has(f.name)) return uploaded.get(f.name);
        let a;
        try { a = await keepAsset(store, robotId, subject, f.data, label); } catch (e) { throw bad(`${f.name}: ${e.message}`); }
        uploaded.set(f.name, a);
        return a;
    };
    for (const p of pack.pictures) await put(p.file, p.name || p.file.name.split('/').pop());
    const charAssets = [];
    for (const c of pack.characters) charAssets.push(c.sheet ? await put(c.sheet, `${pack.name}: ${c.label}`) : null);
    const soundAssets = {};
    for (const [ev, s] of Object.entries(pack.sounds)) soundAssets[ev] = await put(s.file, `${pack.name}: ${ev}`);

    let list = await store.list(robotId);
    let game = list.find((e) => e.kind === 'game');
    if (!game && (pack.code || pack.options || pack.characters.length || Object.keys(pack.sounds).length)) {
        const template = templates[pack.template] ? pack.template : (pack.code ? '' : 'shrimp-quest');
        await store.create(robotId, subject, { kind: 'game', name: pack.code ? pack.name : templates[template].name, props: { template }, ...(pack.code ? { code: pack.code, modules } : {}) });
        list = await store.list(robotId);
        game = list.find((e) => e.kind === 'game');
    } else if (game && pack.code && pack.code !== game.code) {
        // The pack's game replaces the one running (its world starts again; the old code is kept in its versions).
        game = await store.update(robotId, game.id, { code: pack.code, modules, ...(templates[pack.template] ? { props: { ...(game.props || {}), template: pack.template } } : {}) }, subject);
    }
    if (game) {
        const props = JSON.parse(JSON.stringify(game.props || {}));
        props.styles = props.styles || {};
        props.options = props.options || {};
        if (pack.options) props.options = mode === 'merge' ? { ...props.options, ...pack.options } : { ...pack.options };
        if (pack.characters.length) {
            // The game's own list of characters (its option marked styles), so its picker offers the pack's.
            const meta = stageGames && stageGames.metaFor ? await stageGames.metaFor(game).catch(() => null) : null;
            const listKey = meta && Array.isArray(meta.options) ? (meta.options.find((o) => o.type === 'list' && o.styles) || {}).key : null;
            const rows = pack.characters.map((c) => ({ key: c.key, label: c.label, ...(c.color ? { color: c.color } : {}) }));
            if (listKey) {
                const had = Array.isArray(props.options[listKey]) ? props.options[listKey] : [];
                props.options[listKey] = mode === 'merge' ? [...had.filter((h) => !rows.some((r) => r.key === h.key)), ...rows].slice(0, 32) : rows;
            }
            pack.characters.forEach((c, i) => {
                const a = charAssets[i];
                props.styles[c.key] = { asset: a ? a.id : null, frame_w: c.frame_w, frame_h: c.frame_h, faces: c.faces, anims: c.anims, ...(c.color ? { color: c.color } : {}), ...c.drawn };
            });
        }
        if (Object.keys(soundAssets).length) {
            props.sounds = props.sounds || {};
            for (const [ev, a] of Object.entries(soundAssets)) props.sounds[ev] = { asset: a.id, ext: { 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' }[a.mime] || 'mp3', volume: pack.sounds[ev].volume };
        }
        game = await store.update(robotId, game.id, { props }, subject);
    }
    if (stageGames && stageGames.changed) await stageGames.changed(robotId);
    return { name: pack.name, game: !!pack.code, characters: pack.characters.length, sounds: Object.keys(soundAssets).length, pictures: pack.pictures.length, assets: uploaded.size, element: game ? game.id : null };
}

/** A robot's stage as a pack: its game's characters (sheets and rows) and sounds, and its pictures. → zip bytes */
async function exportPack({ store, stageGames }, robot) {
    const list = await store.list(robot.id);
    const game = list.find((e) => e.kind === 'game');
    const assets = await store.assets(robot.id);
    const files = []; const named = new Map();
    const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };
    const fileFor = async (id, folder) => {
        if (named.has(id)) return named.get(id);
        const a = assets.find((x) => x.id === id);
        const row = a ? await store.asset(id) : null;
        if (!row) return null;
        const name = `${folder}/${String(a.name || id).replace(/[^\w.-]+/g, '-').replace(/\.(png|webp|gif|mp3|ogg|wav)$/i, '').slice(0, 60) || id.slice(0, 12)}-${id.slice(0, 6)}.${ext[a.mime] || 'bin'}`;
        files.push({ name, data: Buffer.from(row.bytes) });
        named.set(id, name);
        return name;
    };
    const manifest = { format: FORMAT, name: `${robot.name}'s stage`, by: robot.name, characters: [], sounds: {}, pictures: [] };
    if (game) {
        const p = game.props || {};
        manifest.template = p.template || '';
        if (game.code) { manifest.game = 'game.js'; files.push({ name: 'game.js', data: Buffer.from(game.code, 'utf8') }); }
        if (p.options && Object.keys(p.options).length) manifest.options = p.options;
        const meta = stageGames && stageGames.metaFor ? await stageGames.metaFor(game).catch(() => null) : null;
        const listKey = meta && Array.isArray(meta.options) ? (meta.options.find((o) => o.type === 'list' && o.styles) || {}).key : null;
        const rows = listKey && Array.isArray((p.options || {})[listKey]) ? p.options[listKey] : Object.keys(p.styles || {}).map((key) => ({ key, label: key }));
        for (const r of rows) {
            const st = (p.styles || {})[r.key] || {};
            manifest.characters.push({ key: r.key, label: r.label || r.key, ...(r.color || st.color ? { color: r.color || st.color } : {}),
                ...(st.asset ? { sheet: await fileFor(st.asset, 'sheets') } : {}), frame_w: st.frame_w || 64, frame_h: st.frame_h || 64, faces: st.faces || 'right', anims: st.anims || { idle: { row: 0, frames: 1, fps: 0 } },
                ...Object.fromEntries(['body', 'look', 'accent', 'pattern', 'shape', 'glyph', 'eyes', 'parts', 'still'].filter((k) => st[k] != null).map((k) => [k, st[k]])) });
        }
        for (const [ev, s] of Object.entries(p.sounds || {})) { const f = await fileFor(s.asset, 'sounds'); if (f) manifest.sounds[ev] = { file: f, volume: s.volume }; }
    }
    for (const a of assets) if (!named.has(a.id) && /^image\//.test(a.mime)) manifest.pictures.push({ file: await fileFor(a.id, 'pictures'), name: a.name });
    files.unshift({ name: 'pack.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
    return writeZip(files);
}

module.exports = { readZip, writeZip, parsePack, importPack, exportPack, crc32, FORMAT, LIMITS };
