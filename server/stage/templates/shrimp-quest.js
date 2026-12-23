// Shrimp Quest (Maticus, 12-03): every viewer spawns a shrimp in the tank, taps where it should swim, and grows by eating
// the food the owner drops (or the tank feeds itself on a timer). Eaten pellets buy upgrades: a faster tail, a better
// nose, a glow. A stage game for OpenVibe.Bot: Bot runs this file in a sandbox, keeps one world for everyone, and every
// viewer's browser draws what view() answers. Copy it, change it, make your own (openvibe.bot/docs/stage).
//
// Coordinates are shares of the video: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom).
// ctx.options holds what the owner set on the Stage page (meta.options says what can be set).

// The whole video (Maticus, 12-03: shrimp near the bottom "go behind an invisible wall"): the edges, less a shrimp's
// half-width.
const TANK = { left: 0.02, right: 0.98, top: 0.06, floor: 0.97 };
const SINK = 0.014;          // how far a shrimp sinks once it reaches its point, as a share of the video
const SETTLE_S = 1.6;        // how long it settles (slows, sinks) before it only hovers
const ACCEL = 0.5;
// One arrow press (or !left in chat) swims the shrimp this far from where it was headed, as a share of the video.
const STEP = 0.12;
const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const UPGRADES = {
  speed: { label: 'Faster tail', words: 'Swim 10 % faster a level', max: 5, cost: (lvl) => 5 * (lvl + 1) },
  nose: { label: 'Better nose', words: 'Smell food from further away', max: 5, cost: (lvl) => 4 * (lvl + 1) },
  glow: { label: 'Glow', words: 'A shine everyone sees', max: 1, cost: () => 15 },
};

const META = {
  name: 'Shrimp Quest',
  description: 'Viewers spawn a shrimp, tap where it swims, and grow by eating the food you drop. Eaten pellets buy upgrades.',
  tick_hz: 10,
  join: 'Pick your shrimp',
  tap: 'Tap to swim there',
  // Taps for the screen; the arrows for a keyboard and for chat (!up, !down, !left, !right), where a viewer has no tap.
  // A phone keeps tapping: Bot shows no arrow pad when a game takes taps.
  input: { tap: true, keys: ['up', 'down', 'left', 'right'] },
  actions: 'Upgrades',
  backdrop: 'tank',
  events: { eat: 'A shrimp eats a pellet', food: 'Food drops in', upgrade: 'A shrimp gets an upgrade' },
  // What each event looks like on every screen, and the owner's tools (the stage kit: any game declares its own).
  effects: {
    eat: [{ fx: 'bubbles', count: 5 }, { fx: 'word', text: '+1' }],
    food: { fx: 'ring', color: '#ffdca0' },
    upgrade: [{ fx: 'ring', color: '#a0dcff' }, { fx: 'word' }],
  },
  tools: [
    { name: 'food', label: 'Food here', words: 'Tap the water where it should fall', tap: true },
    { name: 'food', label: 'Food', words: 'A handful, anywhere' },
    { name: 'shuffle', label: 'Stir the tank', words: 'Every shrimp swims somewhere new' },
    { name: 'clear_food', label: 'Clear food', words: 'Every pellet goes', confirm: 'Clear every pellet?' },
  ],
  you: { size: 'Size', pellets: 'Pellets', eaten: 'Eaten' },
  options: [
    { key: 'characters', type: 'list', styles: true, label: 'Shrimp to pick from', group: 'Shrimp', min_items: 1, max_items: 8,
      help: 'Each one is a style: give it a sprite sheet in Look, or it is drawn in its colour.',
      fields: [
        { key: 'key', type: 'text', label: 'Id', max_length: 32 },
        { key: 'label', type: 'text', label: 'Name viewers see', max_length: 24 },
        { key: 'color', type: 'color', label: 'Colour', default: '#e0533f' },
      ],
      default: [{ key: 'red', label: 'Red', color: '#e0533f' }, { key: 'blue', label: 'Blue', color: '#3f7fe0' }, { key: 'gold', label: 'Gold', color: '#e0b43f' }] },
    { key: 'speed', type: 'number', label: 'Swim speed', group: 'Shrimp', min: 0.04, max: 0.6, step: 0.01, default: 0.16, unit: 'tank/s', help: 'How far a new shrimp swims in a second, as a share of the video.' },
    { key: 'grow', type: 'number', label: 'Growth per pellet', group: 'Shrimp', min: 0, max: 0.5, step: 0.01, default: 0.04 },
    { key: 'max_size', type: 'number', label: 'Biggest size', group: 'Shrimp', min: 1, max: 6, step: 0.1, default: 2.5, unit: '×' },
    { key: 'away_min', type: 'integer', label: 'Stays after its viewer leaves', group: 'Shrimp', min: 0, max: 240, default: 10, unit: 'min' },
    { key: 'names', type: 'boolean', label: 'Show names', group: 'Shrimp', default: true },
    { key: 'pellets', type: 'integer', label: 'Pellets per drop', group: 'Food', min: 1, max: 30, default: 4 },
    { key: 'sink', type: 'number', label: 'Sinking speed', group: 'Food', min: 0.005, max: 0.3, step: 0.005, default: 0.035, unit: 'tank/s' },
    { key: 'food_life_s', type: 'integer', label: 'Lies on the floor', group: 'Food', min: 10, max: 3600, default: 180, unit: 's' },
    { key: 'sniff', type: 'number', label: 'Idle shrimp smell food within', group: 'Food', min: 0, max: 0.6, step: 0.01, default: 0.1, unit: 'tank' },
    { key: 'food_color', type: 'color', label: 'Food colour', group: 'Food', default: '#c98a4b' },
    { key: 'auto_feed_min', type: 'integer', label: 'Feed by itself every', group: 'Food', min: 0, max: 240, default: 0, unit: 'min', help: '0: only when you drop food. For a 24/7 tank, try 10.' },
    { key: 'auto_feed_pellets', type: 'integer', label: 'Pellets when it feeds itself', group: 'Food', min: 1, max: 30, default: 3 },
    { key: 'upgrades', type: 'boolean', label: 'Upgrades', group: 'Upgrades', default: true, help: 'Viewers spend eaten pellets on a faster tail, a better nose and a glow.' },
    { key: 'upgrade_cost', type: 'number', label: 'Upgrade prices', group: 'Upgrades', min: 0.2, max: 5, step: 0.1, default: 1, unit: '×' },
  ],
};

function chars(ctx) { return (ctx.options.characters || []).length ? ctx.options.characters : META.options[0].default; }
function lvl(s, k) { return (s.up && s.up[k]) || 0; }
function pellets(s) { return Math.max(0, (s.eaten || 0) - (s.spent || 0)); }
function price(ctx, k, s) { return Math.max(1, Math.round(UPGRADES[k].cost(lvl(s, k)) * (ctx.options.upgrade_cost || 1))); }
function dropFood(world, ctx, x, y, n) {
  const random = x == null || y == null;
  const cx = random ? TANK.left + 0.05 + ctx.random() * (TANK.right - TANK.left - 0.1) : clamp(Number(x), TANK.left, TANK.right);
  const cy = random ? TANK.top : clamp(Number(y), TANK.top, TANK.floor);
  for (let i = 0; i < n; i++) world.food.push({ id: 'f' + (++world.seq), x: clamp(cx + (ctx.random() - 0.5) * 0.06, TANK.left, TANK.right), y: cy + ctx.random() * 0.02, rest: 0 });
  world.events.push({ type: 'food', x: cx, y: cy });
  if (world.food.length > 300) world.food.splice(0, world.food.length - 300);
}

module.exports = {
  meta: META,

  init(world) {
    world.shrimp = {};
    world.food = [];
    world.seq = 0;
    world.t = 0;
    world.events = [];
    world.best = {};
    world.nextFeed = 0;
  },

  join(world, player, args, save, ctx) {
    const list = chars(ctx);
    const pick = list.find((c) => c.key === args.style) ? args.style : list[0].key;
    const had = world.shrimp[player.id];
    if (had) { had.away = 0; had.name = player.name; if (args.style) had.style = pick; return; }
    const here = Object.values(world.shrimp).filter((s) => !s.away).length;
    if (here >= ctx.settings.max_players) return 'The tank is full right now.';
    const x = TANK.left + 0.1 + ctx.random() * (TANK.right - TANK.left - 0.2);
    world.shrimp[player.id] = {
      id: player.id, name: player.name, guest: !!player.guest, style: pick,
      x, y: TANK.floor - 0.02, tx: x, ty: TANK.floor - 0.02, vx: 0, vy: 0,
      size: clamp(Number(save && save.size) || 1, 1, ctx.options.max_size || 2.5),
      eaten: Number(save && save.eaten) || 0, spent: Number(save && save.spent) || 0,
      up: (save && save.up && typeof save.up === 'object') ? save.up : {},
      still: 0, away: 0, flip: ctx.random() < 0.5,
    };
  },

  leave(world, player) {
    const s = world.shrimp[player.id];
    if (s) s.away = world.t || 0.001;
  },

  input(world, player, input, ctx) {
    const s = world.shrimp[player.id];
    if (!s) return 'Spawn your shrimp first.';
    if (input.type === 'tap') {
      s.tx = clamp(Number(input.x), TANK.left, TANK.right);
      s.ty = clamp(Number(input.y), TANK.top, TANK.floor);
      s.still = 0;
      s.arrived = false;
      s.away = 0;
      return;
    }
    if (input.type === 'key') {
      const d = DIRS[input.key];
      if (!d || !input.down) return;
      s.tx = clamp(s.tx + d[0] * STEP, TANK.left, TANK.right);
      s.ty = clamp(s.ty + d[1] * STEP, TANK.top, TANK.floor);
      if (d[0]) s.flip = d[0] < 0;
      s.still = 0;
      s.arrived = false;
      s.away = 0;
      return;
    }
    if (input.type === 'upgrade') {
      if (!ctx.options.upgrades) return 'Upgrades are off in this tank.';
      const k = input.args && input.args.kind;
      if (!UPGRADES[k]) return 'There is no such upgrade.';
      if (lvl(s, k) >= UPGRADES[k].max) return 'That is as good as it gets.';
      const cost = price(ctx, k, s);
      if (pellets(s) < cost) return 'You need ' + cost + ' pellets for that (you have ' + pellets(s) + ').';
      s.spent = (s.spent || 0) + cost;
      s.up = Object.assign({}, s.up, { [k]: lvl(s, k) + 1 });
      world.events.push({ type: 'upgrade', x: s.x, y: s.y, text: UPGRADES[k].label });
      return;
    }
    if (input.type === 'style') {
      const list = chars(ctx);
      if (!list.find((c) => c.key === input.args && input.args.style)) return 'There is no such shrimp.';
      s.style = input.args.style;
    }
  },

  owner(world, action, args, ctx) {
    if (action === 'food') { dropFood(world, ctx, args.x, args.y, clamp(Math.round(Number(args.count) || ctx.options.pellets || 4), 1, 30)); return; }
    if (action === 'clear_food') { world.food = []; return; }
    if (action === 'remove') { delete world.shrimp[String(args.player || '')]; return; }
    if (action === 'reset') { world.shrimp = {}; world.food = []; return; }
    if (action === 'shuffle') { for (const s of Object.values(world.shrimp)) { s.tx = TANK.left + ctx.random() * (TANK.right - TANK.left); s.ty = TANK.top + ctx.random() * (TANK.floor - TANK.top); s.still = 0; } return; }
    return 'This game has no tool called ' + action + '.';
  },

  tick(world, dt, ctx) {
    const o = ctx.options;
    world.t += dt;
    world.best = world.best || {};
    // Feeding itself (a 24/7 tank): every auto_feed_min minutes, a few pellets at a random spot.
    if (o.auto_feed_min > 0) {
      if (!world.nextFeed) world.nextFeed = world.t + o.auto_feed_min * 60;
      if (world.t >= world.nextFeed) { dropFood(world, ctx, null, null, o.auto_feed_pellets || 3); world.nextFeed = world.t + o.auto_feed_min * 60; }
    } else world.nextFeed = 0;
    for (const f of world.food) {
      if (f.y < TANK.floor) f.y = Math.min(TANK.floor, f.y + (o.sink || 0.035) * dt);
      else f.rest += dt;
    }
    world.food = world.food.filter((f) => f.rest < (o.food_life_s || 180));
    for (const s of Object.values(world.shrimp)) {
      if (s.away && world.t - s.away > (o.away_min || 0) * 60) { delete world.shrimp[s.id]; continue; }
      s.still += dt;
      const sniff = (o.sniff || 0) + 0.03 * lvl(s, 'nose');
      if (s.still > 4 && world.food.length && sniff > 0) {
        let best = null; let bd = sniff;
        for (const f of world.food) { const d = Math.hypot(f.x - s.x, f.y - s.y); if (d < bd) { bd = d; best = f; } }
        if (best && (best.x !== s.tx || best.y !== s.ty)) { s.tx = best.x; s.ty = best.y; s.arrived = false; }
      }
      const dx = s.tx - s.x; const dy = s.ty - s.y;
      const dist = Math.hypot(dx, dy);
      const top = (o.speed || 0.16) * (1 + 0.1 * lvl(s, 'speed')) / (0.7 + 0.3 * s.size) * (s.still > 4 ? 0.5 : 1);
      const want = dist > 0.002 ? Math.min(top, dist * 2.2) : 0;
      const wx = dist > 0 ? dx / dist * want : 0; const wy = dist > 0 ? dy / dist * want : 0;
      const k = Math.min(1, ACCEL * dt / Math.max(0.001, top));
      s.vx += (wx - s.vx) * k; s.vy += (wy - s.vy) * k;
      s.x = clamp(s.x + s.vx * dt, TANK.left, TANK.right);
      s.y = clamp(s.y + s.vy * dt, TANK.top, TANK.floor);
      if (Math.abs(s.vx) > 0.01) s.flip = s.vx < 0;
      // Arriving: it slows (the pull above shrinks near the point), stops, and sinks a little under its own weight,
      // then hovers there (the bob is drawn by each viewer's browser, so a still tank sends nothing new).
      s.pace = Math.min(1, Math.hypot(s.vx, s.vy) / Math.max(0.001, top));
      if (!s.arrived && dist < 0.006) {
        s.arrived = true;
        s.settleAt = world.t;
        s.ty = clamp(s.ty + SINK, TANK.top, TANK.floor);
      }
    }
    const eaten = new Set();
    for (const f of world.food) {
      let who = null; let bd = Infinity;
      for (const s of Object.values(world.shrimp)) {
        if (s.away) continue;
        const d = Math.hypot(f.x - s.x, f.y - s.y);
        if (d < 0.02 + 0.012 * s.size && d < bd) { bd = d; who = s; }
      }
      if (who) {
        eaten.add(f.id);
        who.size = Math.min(o.max_size || 2.5, who.size + (o.grow == null ? 0.04 : o.grow));
        who.eaten += 1;
        world.events.push({ type: 'eat', x: f.x, y: f.y, text: who.name });
        // The biggest ever, by name (signed-in shrimp only: a guest's progress is not kept).
        if (!who.guest) {
          const b = world.best[who.id];
          if (!b || who.size > b.size) world.best[who.id] = { name: who.name, size: Math.round(who.size * 100) / 100, eaten: who.eaten };
          else b.eaten = who.eaten;
        }
      }
    }
    if (eaten.size) world.food = world.food.filter((f) => !eaten.has(f.id));
    // The record keeps its top 50.
    const ids = Object.keys(world.best);
    if (ids.length > 60) {
      ids.sort((a, b) => world.best[b].size - world.best[a].size);
      for (const id of ids.slice(50)) delete world.best[id];
    }
  },

  view(world, ctx) {
    const o = ctx.options;
    const all = Object.values(world.shrimp);
    const colors = {};
    for (const c of chars(ctx)) colors[c.key] = c.color;
    let biggest = null;
    for (const s of all) if (!biggest || s.size > biggest.size) biggest = s;
    const events = world.events.splice(0, world.events.length);
    const players = {};
    for (const s of all) {
      const actions = [];
      if (o.upgrades) {
        for (const k of Object.keys(UPGRADES)) {
          const l = lvl(s, k);
          if (l >= UPGRADES[k].max) continue;
          const cost = price(ctx, k, s);
          actions.push({ name: 'upgrade', args: { kind: k }, label: UPGRADES[k].label + ' (' + cost + ')', words: UPGRADES[k].words + (UPGRADES[k].max > 1 ? ' · level ' + (l + 1) + ' of ' + UPGRADES[k].max : ''), enabled: pellets(s) >= cost });
        }
      }
      players[s.id] = { hud: { size: Math.round(s.size * 100) / 100, eaten: s.eaten, pellets: pellets(s), speed: lvl(s, 'speed'), nose: lvl(s, 'nose') }, actions };
    }
    const best = Object.entries(world.best || {}).map(([id, b]) => ({ player: id, name: b.name, value: b.size }))
      .sort((a, b) => b.value - a.value).slice(0, 10);
    const hungry = all.filter((s) => !s.away).sort((a, b) => b.eaten - a.eaten).slice(0, 10).map((s) => ({ player: s.id, name: s.name, value: s.eaten }));
    return {
      sprites: all.map((s) => ({
        id: s.id, player: s.id, style: s.style, x: s.x, y: s.y, size: s.size, flip: s.flip,
        // swim while it moves with purpose, settle while it slows and sinks at its point, idle (hovering) after.
        anim: (s.pace || 0) > 0.35 ? 'swim' : (world.t - (s.settleAt == null ? -99 : s.settleAt) < SETTLE_S ? 'settle' : 'idle'),
        pace: Math.round((s.pace || 0) * 100) / 100,
        label: o.names === false ? '' : s.name,
        ...(s.away ? { dim: true } : {}),   // its viewer left: drawn faded until it goes
        ...(colors[s.style] ? { tint: colors[s.style] } : {}),
        ...(lvl(s, 'glow') ? { glow: colors[s.style] || '#ffffff' } : {}),
      })),
      dots: world.food.map((f) => ({ id: f.id, x: f.x, y: f.y, r: 0.006, color: o.food_color || '#c98a4b' })),
      hud: { shrimp: all.filter((s) => !s.away).length, food: world.food.length, biggest: biggest ? biggest.name : '', biggest_size: biggest ? Math.round(biggest.size * 100) / 100 : 0 },
      boards: { biggest: best, hungry },
      players,
      events,
    };
  },

  saves(world) {
    const out = {};
    for (const s of Object.values(world.shrimp)) {
      if (!s.guest) out[s.id] = { size: Math.round(s.size * 1000) / 1000, eaten: s.eaten, spent: s.spent || 0, up: s.up || {} };
    }
    return out;
  },
};
