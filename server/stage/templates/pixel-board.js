// Pixel Board (the stage, 12-03): a board of lights over the stream that everyone paints together, one dot at a time,
// with a short wait between dots. The owner picks the colours, the board's size, the wait, and whether old dots fade.
// A stage game for OpenVibe.Bot: Bot runs this file in a sandbox, keeps one board for everyone, and every viewer's
// browser draws what view() answers. Copy it, change it, make your own (openvibe.bot/docs/stage).
//
// Coordinates are shares of the video: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom).

const AREA = { left: 0.05, right: 0.95, top: 0.08, bottom: 0.9 };
const MAX_CELLS = 576;   // a view carries at most 600 dots
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const META = {
  name: 'Pixel Board',
  description: 'Viewers paint a shared board of lights over the stream, one dot at a time.',
  tick_hz: 2,
  join: 'Pick your colour',
  tap: 'Tap to paint a dot',
  picker: 'swatch',
  actions: 'Colours',
  you: { painted: 'Painted', wait: 'Next dot in' },
  events: { paint: 'A dot is painted', clear: 'The board is cleared' },
  effects: {
    paint: { fx: 'ring', size: 0.6 },
    clear: [{ fx: 'flash' }, { fx: 'word', size: 1.5 }],
  },
  tools: [
    { name: 'clear', label: 'Clear the board', words: 'Every dot goes dark', confirm: 'Clear the whole board?' },
  ],
  options: [
    { key: 'colors', type: 'list', styles: true, label: 'Colours to paint with', group: 'Colours', min_items: 2, max_items: 8,
      fields: [
        { key: 'key', type: 'text', label: 'Id', max_length: 32 },
        { key: 'label', type: 'text', label: 'Name', max_length: 24 },
        { key: 'color', type: 'color', label: 'Colour', default: '#e0533f' },
      ],
      default: [
        { key: 'red', label: 'Red', color: '#e0533f' }, { key: 'orange', label: 'Orange', color: '#e0843f' },
        { key: 'yellow', label: 'Yellow', color: '#e0b43f' }, { key: 'green', label: 'Green', color: '#4fbf6a' },
        { key: 'blue', label: 'Blue', color: '#3f7fe0' }, { key: 'purple', label: 'Purple', color: '#9a6fe0' },
        { key: 'white', label: 'White', color: '#e8e4dc' }, { key: 'black', label: 'Black', color: '#1a1a1e' },
      ] },
    { key: 'cols', type: 'integer', label: 'Columns', group: 'Board', min: 8, max: 48, default: 32 },
    { key: 'rows', type: 'integer', label: 'Rows', group: 'Board', min: 4, max: 27, default: 18, help: 'At most 576 dots in all: a wide board has fewer rows.' },
    { key: 'size', type: 'number', label: 'Dot size', group: 'Board', min: 0.3, max: 1, step: 0.05, default: 0.8, help: 'A share of each dot\'s cell.' },
    { key: 'grid', type: 'boolean', label: 'Show the empty dots', group: 'Board', default: true },
    { key: 'cooldown_s', type: 'integer', label: 'Wait between dots', group: 'Painting', min: 0, max: 600, default: 5, unit: 's' },
    { key: 'fade_min', type: 'integer', label: 'Dots fade after', group: 'Painting', min: 0, max: 1440, default: 0, unit: 'min', help: '0: a dot stays until it is painted over or the board is cleared.' },
  ],
};

function colorsOf(ctx) { return (ctx.options.colors || []).length ? ctx.options.colors : META.options[0].default; }
function dims(ctx) {
  const cols = clamp(Math.round(ctx.options.cols || 32), 8, 48);
  const rows = clamp(Math.round(ctx.options.rows || 18), 4, Math.max(4, Math.floor(MAX_CELLS / cols)));
  return { cols, rows };
}
function cellAt(ctx, x, y) {
  const { cols, rows } = dims(ctx);
  const c = Math.floor((x - AREA.left) / ((AREA.right - AREA.left) / cols));
  const r = Math.floor((y - AREA.top) / ((AREA.bottom - AREA.top) / rows));
  if (c < 0 || r < 0 || c >= cols || r >= rows) return null;
  return { c, r, key: c + ',' + r };
}
function centre(ctx, c, r) {
  const { cols, rows } = dims(ctx);
  return { x: AREA.left + (c + 0.5) * ((AREA.right - AREA.left) / cols), y: AREA.top + (r + 0.5) * ((AREA.bottom - AREA.top) / rows) };
}
// Every dot's place, worked out once for a board size and kept to 4 places (as Bot's tape keeps them): a full board's
// view is 576 dots, and a step has 20 ms in all, its view and the words it is sent as included.
const round4 = (v) => Math.round(v * 1e4) / 1e4;
let grid = null;
function gridOf(cols, rows, size) {
  const key = cols + 'x' + rows + 'x' + size;
  if (grid && grid.key === key) return grid;
  const w = (AREA.right - AREA.left) / cols;
  const h = (AREA.bottom - AREA.top) / rows;
  const r = round4(h * 0.5 * size);
  const faint = round4(h * 0.5 * size * 0.3);
  const empty = [];
  for (let row = 0; row < rows; row++) {
    for (let c = 0; c < cols; c++) empty.push(Object.freeze({ id: c + ',' + row, x: round4(AREA.left + (c + 0.5) * w), y: round4(AREA.top + (row + 0.5) * h), r: faint, color: '#8a96a0' }));
  }
  grid = { key, r, empty };
  return grid;
}

module.exports = {
  meta: META,

  init(world) {
    world.cells = {};      // "c,r" → { color, by, at }
    world.painters = {};   // player id → { name, guest, style, painted, last }
    world.t = 0;
    world.events = [];
    world.best = {};       // player id → { name, painted } (signed-in), the board
  },

  join(world, player, args, save, ctx) {
    const list = colorsOf(ctx);
    const pick = list.find((c) => c.key === args.style) ? args.style : list[0].key;
    const had = world.painters[player.id];
    if (had) { had.name = player.name; had.style = pick; had.away = 0; return; }
    if (Object.keys(world.painters).length >= ctx.settings.max_players * 4) return 'The board is busy right now.';
    const painted = Number(save && save.painted) || 0;
    world.painters[player.id] = { id: player.id, name: player.name, guest: !!player.guest, style: pick, painted, last: -1e9, away: 0 };
    if (!player.guest && painted) world.best[player.id] = { name: player.name, painted };
  },

  leave(world, player) {
    const p = world.painters[player.id];
    if (p) p.away = world.t || 0.001;
  },

  input(world, player, input, ctx) {
    const p = world.painters[player.id];
    if (!p) return 'Pick your colour first.';
    if (input.type === 'style' || input.type === 'color') {
      const key = input.args && (input.args.style || input.args.color);
      if (!colorsOf(ctx).find((c) => c.key === key)) return 'There is no such colour.';
      p.style = key;
      return;
    }
    if (input.type !== 'tap') return;
    const wait = (ctx.options.cooldown_s == null ? 5 : ctx.options.cooldown_s) - (world.t - p.last);
    if (wait > 0) return 'Your next dot in ' + Math.ceil(wait) + ' s.';
    const cell = cellAt(ctx, Number(input.x), Number(input.y));
    if (!cell) return 'Tap on the board.';
    const color = (colorsOf(ctx).find((c) => c.key === p.style) || colorsOf(ctx)[0]).color;
    world.cells[cell.key] = { color, by: p.id, at: world.t };
    p.last = world.t;
    p.painted += 1;
    if (!p.guest) world.best[p.id] = { name: p.name, painted: p.painted };
    const at = centre(ctx, cell.c, cell.r);
    world.events.push({ type: 'paint', x: at.x, y: at.y });
  },

  owner(world, action, args, ctx) {
    if (action === 'clear') { world.cells = {}; world.events.push({ type: 'clear', x: 0.5, y: 0.5, text: 'Cleared' }); return; }
    if (action === 'clear_player') {
      const who = String(args.player || '');
      for (const [k, v] of Object.entries(world.cells)) if (v.by === who) delete world.cells[k];
      return;
    }
    if (action === 'fill') {
      const c = colorsOf(ctx).find((x) => x.key === (args && args.color)) || colorsOf(ctx)[0];
      const { cols, rows } = dims(ctx);
      for (let r = 0; r < rows; r++) for (let col = 0; col < cols; col++) world.cells[col + ',' + r] = { color: c.color, by: '', at: world.t };
      return;
    }
    if (action === 'remove') { delete world.painters[String(args.player || '')]; return; }
    return 'This game has no tool called ' + action + '.';
  },

  tick(world, dt, ctx) {
    world.t += dt;
    const fade = (ctx.options.fade_min || 0) * 60;
    if (fade > 0) for (const [k, v] of Object.entries(world.cells)) if (world.t - v.at > fade) delete world.cells[k];
    for (const p of Object.values(world.painters)) if (p.away && world.t - p.away > 600) delete world.painters[p.id];
    // A board resized smaller drops what no longer fits.
    const { cols, rows } = dims(ctx);
    for (const k of Object.keys(world.cells)) { const [c, r] = k.split(',').map(Number); if (c >= cols || r >= rows) delete world.cells[k]; }
  },

  view(world, ctx) {
    const o = ctx.options;
    const { cols, rows } = dims(ctx);
    const g = gridOf(cols, rows, o.size || 0.8);
    const faint = o.grid !== false;
    const dots = [];
    for (const d of g.empty) {
      const cell = world.cells[d.id];
      if (cell) dots.push({ id: d.id, x: d.x, y: d.y, r: g.r, color: cell.color });
      else if (faint) dots.push(d);
    }
    const events = world.events.splice(0, world.events.length);
    const players = {};
    for (const p of Object.values(world.painters)) {
      const wait = Math.max(0, Math.ceil((o.cooldown_s == null ? 5 : o.cooldown_s) - (world.t - p.last)));
      players[p.id] = { hud: { painted: p.painted, wait }, actions: colorsOf(ctx).map((c) => ({ name: 'color', args: { color: c.key }, label: c.label + (p.style === c.key ? ' ✓' : ''), words: c.color, enabled: p.style !== c.key })) };
    }
    return {
      sprites: [],
      dots,
      hud: { painted: Object.keys(world.cells).length, painters: Object.values(world.painters).filter((p) => !p.away).length, size: cols + '×' + rows },
      boards: { painted: Object.entries(world.best).map(([id, b]) => ({ player: id, name: b.name, value: b.painted })).sort((a, b) => b.value - a.value).slice(0, 10) },
      players,
      events,
    };
  },

  saves(world) {
    const out = {};
    for (const p of Object.values(world.painters)) if (!p.guest) out[p.id] = { painted: p.painted };
    return out;
  },
};
