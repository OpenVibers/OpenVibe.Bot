// Star Catch: the stage kit's example game (openvibe.bot/docs/stage). Every viewer picks a critter, steers it by tapping
// (or holding and dragging) where it should go, or with the arrow keys, and catches the stars the owner drops. Copy it
// and make it yours: everything a game can do is in here, in a few lines each.
//
//   meta.art      the critters, drawn from parts (no picture needed; the owner can still give one a sprite sheet)
//   meta.tools    the owner's tools: a star where they tap, a shower, clear
//   meta.effects  what each event looks like on every screen (sparkles, a +1, confetti)
//   meta.input    taps, aiming (hold and drag), and keys (arrows and A; a pad on a phone)
//   view()        sprites (the critters), shapes (the stars), the HUD, a leaderboard, each player's own line
//
// Coordinates are shares of the play area: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom).
const kit = require('stage/kit');

// The critters, in the parts format: a box from -1 to 1, facing right. body, accent, light, dark and eye are the
// character's own colours (its colour is the one the owner picks for it below).
const ART = {
  blob: {
    body: 'parts', color: '#5fd38a', accent: '#ff7ab6', parts: [
      { p: 'line', pts: [[0.05, -0.55], [0.18, -0.95]], c: 'accent', line: 0.08, swing: { deg: 14, hz: 1.8, at: [0.05, -0.55] } },
      { p: 'circle', x: 0.18, y: -0.98, r: 0.12, c: 'accent', swing: { deg: 14, hz: 1.8, at: [0.05, -0.55] } },
      { p: 'ellipse', x: 0, y: 0.15, w: 1.9, h: 1.5, c: 'body', line: 0.05, lc: 'dark', bob: { dy: 0.03, hz: 1.6 } },
      { p: 'ellipse', x: -0.32, y: -0.25, w: 0.62, h: 0.26, rot: -20, c: 'light', a: 0.6 },
      { p: 'circle', x: 0.38, y: -0.02, r: 0.25, c: 'white', blink: true },
      { p: 'circle', x: 0.8, y: 0.0, r: 0.19, c: 'white', blink: true },
      { p: 'circle', x: 0.45, y: 0.01, r: 0.12, c: 'eye', blink: true },
      { p: 'circle', x: 0.85, y: 0.03, r: 0.09, c: 'eye', blink: true },
      { p: 'arc', x: 0.62, y: 0.3, w: 0.32, h: 0.18, from: 20, to: 160, c: 'dark', line: 0.06 },
    ],
  },
  fish: {
    body: 'parts', color: '#ff8a3d', accent: '#ffd84a', parts: [
      { p: 'tri', x: -0.82, y: 0, w: 0.55, h: 0.95, c: 'accent', swing: { deg: 24, hz: 3, at: [-0.55, 0], when: 'move' } },
      { p: 'poly', pts: [[-0.25, -0.42], [0.3, -0.46], [-0.4, -0.85]], c: 'accent', swing: { deg: 8, hz: 2, at: [0, -0.45] } },
      { p: 'ellipse', x: 0.1, y: 0, w: 1.5, h: 1.0, c: 'body', line: 0.05, lc: 'dark' },
      { p: 'ellipse', x: 0.15, y: 0.22, w: 1.1, h: 0.4, c: 'light', a: 0.55 },
      { p: 'ellipse', x: -0.18, y: 0, w: 0.16, h: 0.86, c: 'accent', a: 0.85 },
      { p: 'tri', x: 0.08, y: 0.24, w: 0.32, h: 0.26, rot: 180, c: 'accent', swing: { deg: 28, hz: 4, at: [0.22, 0.2] } },
      { p: 'circle', x: 0.55, y: -0.12, r: 0.16, c: 'white', blink: true },
      { p: 'circle', x: 0.59, y: -0.1, r: 0.08, c: 'eye', blink: true },
      { p: 'line', pts: [[0.74, 0.14], [0.84, 0.1]], c: 'dark', line: 0.05 },
    ],
  },
  bot: {
    body: 'parts', color: '#7aa6ff', accent: '#5ff2ff', parts: [
      { p: 'tri', x: -0.9, y: 0.05, w: 0.5, h: 0.36, rot: 180, c: 'accent', a: 0.9, show: 'move', bob: { dy: 0.02, hz: 11 } },
      { p: 'line', pts: [[0, -0.55], [0, -0.9]], c: 'dark', line: 0.07, swing: { deg: 16, hz: 1.4, at: [0, -0.55] } },
      { p: 'circle', x: 0, y: -0.95, r: 0.11, c: 'accent', swing: { deg: 16, hz: 1.4, at: [0, -0.55] } },
      { p: 'rect', x: 0, y: 0, w: 1.4, h: 1.1, round: 0.35, c: 'body', line: 0.05, lc: 'dark' },
      { p: 'rect', x: 0.2, y: -0.1, w: 0.86, h: 0.42, round: 0.5, c: 'dark' },
      { p: 'rect', x: 0.06, y: -0.1, w: 0.14, h: 0.22, round: 0.5, c: 'accent', blink: true },
      { p: 'rect', x: 0.4, y: -0.1, w: 0.14, h: 0.22, round: 0.5, c: 'accent', blink: true },
      { p: 'circle', x: -0.45, y: 0.28, r: 0.08, c: 'light' },
    ],
  },
};

const META = {
  name: 'Star Catch',
  description: 'Viewers pick a critter, steer it by tap or arrow keys, and catch the stars you drop. Every tenth star rains confetti.',
  tick_hz: 12,
  join: 'Pick your critter',
  tap: 'Tap or drag to move · arrows and A on a keyboard',
  input: { tap: true, aim: true, keys: ['up', 'down', 'left', 'right', 'a'], a: 'Dash' },
  tools: [
    { name: 'star', label: 'Star here', words: 'Tap where it should appear', tap: true },
    { name: 'shower', label: 'Star shower', words: 'A handful across the sky' },
    { name: 'clear', label: 'Clear stars', words: 'Every star goes', confirm: 'Clear every star?' },
  ],
  events: { catch: 'A critter catches a star', star: 'A star appears', dash: 'A critter dashes', ten: 'A critter catches its tenth star' },
  effects: {
    catch: [{ fx: 'sparkle', color: '#ffd84a' }, { fx: 'word', text: '+1' }],
    star: { fx: 'ring', color: '#fff1a8' },
    dash: { fx: 'burst', color: '#bfe8ff', count: 6, size: 0.6 },
    ten: [{ fx: 'confetti', count: 30 }, { fx: 'flash', color: '#fff6c8' }],
  },
  you: { score: 'Stars', best: 'Best' },
  art: ART,
  options: [
    { key: 'characters', type: 'list', styles: true, label: 'Critters to pick from', group: 'Critters', min_items: 1, max_items: 8,
      help: 'Each one is drawn by the game (blob, fish, bot) in its colour, or give it your own sprite sheet in Look.',
      fields: [
        { key: 'key', type: 'text', label: 'Id', max_length: 32 },
        { key: 'label', type: 'text', label: 'Name viewers see', max_length: 24 },
        { key: 'color', type: 'color', label: 'Colour', default: '#5fd38a' },
      ],
      default: [{ key: 'blob', label: 'Blob', color: '#5fd38a' }, { key: 'fish', label: 'Fish', color: '#ff8a3d' }, { key: 'bot', label: 'Bot', color: '#7aa6ff' }] },
    { key: 'speed', type: 'number', label: 'Speed', group: 'Critters', min: 0.05, max: 0.8, step: 0.01, default: 0.3, unit: 'area/s' },
    { key: 'dash', type: 'boolean', label: 'Dash (A)', group: 'Critters', default: true },
    { key: 'names', type: 'boolean', label: 'Show names', group: 'Critters', default: true },
    { key: 'star_every_s', type: 'integer', label: 'A star by itself every', group: 'Stars', min: 0, max: 600, default: 4, unit: 's', help: '0: only the ones you drop.' },
    { key: 'star_life_s', type: 'integer', label: 'A star stays', group: 'Stars', min: 3, max: 600, default: 25, unit: 's' },
    { key: 'shower', type: 'integer', label: 'Stars in a shower', group: 'Stars', min: 1, max: 30, default: 8 },
  ],
};

const R = 0.045;   // a critter's reach (a share of the area)
const chars = (ctx) => ((ctx.options.characters || []).length ? ctx.options.characters : META.options[0].default);

function addStar(world, ctx, x, y) {
  const star = { id: kit.id(world, 's'), x: x == null ? kit.between(0.06, 0.94, ctx.random) : kit.clamp(x, 0.03, 0.97),
    y: y == null ? kit.between(0.08, 0.9, ctx.random) : kit.clamp(y, 0.05, 0.95), age: 0, phase: ctx.random() };
  world.stars.push(star);
  if (world.stars.length > 60) world.stars.shift();
  kit.fx(world, 'star', star.x, star.y);
}

module.exports = {
  meta: META,

  init(world) {
    world.critters = {};
    world.stars = [];
    world.events = [];
    world.t = 0;
  },

  join(world, player, args, save, ctx) {
    const list = chars(ctx);
    const style = list.some((c) => c.key === args.style) ? args.style : list[0].key;
    const had = world.critters[player.id];
    if (had) { had.away = 0; had.style = style; had.name = player.name; return; }
    if (Object.keys(world.critters).length >= ctx.settings.max_players) return 'The sky is full: try again soon.';
    const x = kit.between(0.15, 0.85, ctx.random); const y = kit.between(0.25, 0.8, ctx.random);
    world.critters[player.id] = { id: player.id, name: player.name, style, x, y, tx: x, ty: y, vx: 0, vy: 0, score: 0,
      best: (save && save.best) || 0, dashCd: 0, saved: !player.guest, away: 0 };
  },

  leave(world, player) {
    delete world.critters[player.id];
  },

  input(world, player, input, ctx) {
    const c = world.critters[player.id];
    if (!c) return 'Join first.';
    if (kit.press(world, player, input)) {
      if (input.key === 'a' && input.down && ctx.options.dash !== false && c.dashCd <= 0) {
        const a = kit.axis(world, player.id);
        const dx = a.x || (c.flip ? -1 : 1); const dy = a.y;
        c.vx += dx * ctx.options.speed * 2.2; c.vy += dy * ctx.options.speed * 2.2;
        c.tx = kit.clamp(c.x + dx * 0.25, 0.03, 0.97); c.ty = kit.clamp(c.y + dy * 0.25, 0.05, 0.95);
        c.dashCd = 1.5;
        kit.fx(world, 'dash', c.x, c.y);
      }
      return;
    }
    if ((input.type === 'tap' || input.type === 'aim') && input.x != null) { c.tx = input.x; c.ty = input.y; }
  },

  owner(world, action, args, ctx) {
    if (action === 'star') addStar(world, ctx, args.x, args.y);
    else if (action === 'shower') { for (let i = 0; i < (ctx.options.shower || 8); i++) addStar(world, ctx); }
    else if (action === 'clear') world.stars = [];
    else if (action === 'remove') delete world.critters[args.player];
    else if (action === 'reset') module.exports.init(world);
    else return 'Star Catch has no tool ' + action;
  },

  tick(world, dt, ctx) {
    world.t += dt;
    const speed = ctx.options.speed || 0.3;
    for (const c of Object.values(world.critters)) {
      c.dashCd = Math.max(0, c.dashCd - dt);
      // Keys held: the point it heads for runs ahead of it, the way they point.
      const a = kit.axis(world, c.id);
      if (a.x || a.y) { c.tx = kit.clamp(c.x + a.x * 0.2, 0.03, 0.97); c.ty = kit.clamp(c.y + a.y * 0.2, 0.05, 0.95); }
      kit.steer(c, c.tx, c.ty, { speed: c.dashCd > 1.2 ? speed * 2.4 : speed, accel: 4, dt });
      kit.keep(c, { left: 0.03, top: 0.05, right: 0.97, bottom: 0.95 });
      for (let i = world.stars.length - 1; i >= 0; i--) {
        const s = world.stars[i];
        if (!kit.hits(c, s, R)) continue;
        world.stars.splice(i, 1);
        c.score += 1; c.best = Math.max(c.best, c.score);
        kit.fx(world, 'catch', s.x, s.y);
        if (c.score % 10 === 0) { kit.fx(world, 'ten', c.x, c.y); c.say = c.score + '!'; c.sayFor = 2; }
      }
      if (c.sayFor > 0) c.sayFor -= dt; else c.say = '';
    }
    for (let i = world.stars.length - 1; i >= 0; i--) {
      const s = world.stars[i];
      s.age += dt;
      s.y += Math.sin((world.t + s.phase * 6) * 0.9) * 0.004 * dt;
      if (s.age > (ctx.options.star_life_s || 25)) world.stars.splice(i, 1);
    }
    if (ctx.options.star_every_s > 0 && Object.keys(world.critters).length && kit.every(world, 'star', ctx.options.star_every_s, dt)) addStar(world, ctx);
  },

  view(world, ctx) {
    const list = chars(ctx);
    const colour = Object.fromEntries(list.map((c) => [c.key, c.color]));
    const critters = Object.values(world.critters);
    const players = {};
    for (const c of critters) {
      players[c.id] = { hud: { score: c.score, best: c.best }, actions: [] };
    }
    return {
      sprites: critters.map((c) => ({
        id: c.id, player: c.id, style: c.style, tint: colour[c.style], x: c.x, y: c.y, size: 1, flip: !!c.flip, pace: c.pace || 0,
        anim: (c.pace || 0) > 0.3 ? 'swim' : 'idle', label: ctx.options.names === false ? '' : c.name, say: c.say || undefined,
      })),
      shapes: world.stars.map((s) => {
        const life = ctx.options.star_life_s || 25;
        // A star twinkles, and fades in its last three seconds.
        const tw = 0.75 + 0.25 * Math.sin((world.t + s.phase * 7) * 4);
        return { kind: 'star', id: s.id, x: s.x, y: s.y, r: 0.022, color: '#ffd84a', glow: '#ffe98a', alpha: Math.min(1, (life - s.age) / 3) * tw };
      }),
      hud: { stars: world.stars.length, players: critters.length },
      boards: { score: kit.board(critters.map((c) => ({ name: c.name, value: c.score, player: c.id })), 10) },
      events: kit.drain(world),
      players,
    };
  },

  saves(world) {
    const out = {};
    for (const c of Object.values(world.critters)) if (c.saved) out[c.id] = { best: c.best };
    return out;
  },
};
