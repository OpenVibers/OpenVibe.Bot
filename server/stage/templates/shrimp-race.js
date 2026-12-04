// Shrimp Race (the stage, 12-03): viewers pick a racer and tap to swim it across the tank; the first to the far side
// wins the round, and the next round starts by itself after a short break. Wins are kept per account. A stage game for
// OpenVibe.Bot: Bot runs this file in a sandbox, keeps one world for everyone, and every viewer's browser draws what
// view() answers. Copy it, change it, make your own (openvibe.bot/docs/stage).
//
// Coordinates are shares of the video: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom).

const TRACK = { start: 0.07, finish: 0.9, top: 0.2, bottom: 0.86 };
const LANES = 10;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const META = {
  name: 'Shrimp Race',
  description: 'Viewers pick a racer and tap to swim it across the tank; the first across wins the round. Wins are kept.',
  tick_hz: 10,
  join: 'Pick your racer',
  tap: 'Tap anywhere to swim!',
  actions: 'Race',
  you: { wins: 'Wins', place: 'Place' },
  events: { go: 'A race starts', win: 'A racer wins', stroke: 'A racer swims a stroke' },
  effects: {
    go: [{ fx: 'flash', color: '#ffffff' }, { fx: 'word', size: 2 }],
    win: [{ fx: 'confetti', count: 30 }, { fx: 'word', size: 1.5 }],
    stroke: { fx: 'bubbles', count: 2 },
  },
  tools: [
    { name: 'start', label: 'Start a race', words: 'Now, with whoever is in' },
    { name: 'stop', label: 'Stop the race', words: 'Everyone back to the start' },
    { name: 'reset_wins', label: 'Forget the wins', words: 'Every racer back to none', confirm: 'Forget every win?' },
  ],
  options: [
    { key: 'characters', type: 'list', styles: true, label: 'Racers to pick from', group: 'Racers', min_items: 1, max_items: 8,
      fields: [
        { key: 'key', type: 'text', label: 'Id', max_length: 32 },
        { key: 'label', type: 'text', label: 'Name viewers see', max_length: 24 },
        { key: 'color', type: 'color', label: 'Colour', default: '#e0533f' },
      ],
      default: [{ key: 'red', label: 'Red', color: '#e0533f' }, { key: 'blue', label: 'Blue', color: '#3f7fe0' }, { key: 'gold', label: 'Gold', color: '#e0b43f' }, { key: 'green', label: 'Green', color: '#4fbf6a' }] },
    { key: 'taps', type: 'integer', label: 'Taps to cross', group: 'Race', min: 5, max: 300, default: 40, help: 'How many taps a racer needs to reach the far side.' },
    { key: 'countdown_s', type: 'integer', label: 'Countdown', group: 'Race', min: 0, max: 10, default: 3, unit: 's' },
    { key: 'break_s', type: 'integer', label: 'Break between races', group: 'Race', min: 3, max: 300, default: 10, unit: 's' },
    { key: 'min_racers', type: 'integer', label: 'Racers to start', group: 'Race', min: 1, max: 20, default: 2, help: 'A race starts by itself once this many are in.' },
    { key: 'names', type: 'boolean', label: 'Show names', group: 'Race', default: true },
  ],
};

function chars(ctx) { return (ctx.options.characters || []).length ? ctx.options.characters : META.options[0].default; }
function here(world) { return Object.values(world.racers).filter((r) => !r.away); }
function laneY(lane) { return TRACK.top + ((lane % LANES) + 0.5) * ((TRACK.bottom - TRACK.top) / LANES); }

module.exports = {
  meta: META,

  init(world) {
    world.racers = {};
    world.phase = 'waiting';   // waiting → countdown → racing → done → countdown …
    world.timer = 0;
    world.round = 0;
    world.winner = null;
    world.t = 0;
    world.events = [];
    world.wins = {};           // player id → { name, wins } (signed-in), the board
  },

  join(world, player, args, save, ctx) {
    const list = chars(ctx);
    const pick = list.find((c) => c.key === args.style) ? args.style : list[0].key;
    const had = world.racers[player.id];
    if (had) { had.away = 0; had.name = player.name; had.style = pick; return; }
    if (here(world).length >= ctx.settings.max_players) return 'The race is full right now.';
    const used = new Set(here(world).map((r) => r.lane));
    let lane = 0;
    while (used.has(lane) && lane < 999) lane += 1;
    const wins = Number(save && save.wins) || 0;
    world.racers[player.id] = { id: player.id, name: player.name, guest: !!player.guest, style: pick, lane, pos: 0, last: -9, wins, away: 0 };
    if (!player.guest && wins) world.wins[player.id] = { name: player.name, wins };
  },

  leave(world, player) {
    const r = world.racers[player.id];
    if (r) r.away = world.t || 0.001;
  },

  input(world, player, input, ctx) {
    const r = world.racers[player.id];
    if (!r) return 'Pick your racer first.';
    if (input.type === 'tap') {
      if (world.phase === 'countdown') return 'Wait for Go!';
      if (world.phase !== 'racing') return;
      // Whole strokes, counted: ten steps of 0.1 add up to 0.9999999999999999, never quite across the line.
      const need = Math.max(1, Math.round(ctx.options.taps || 40));
      r.strokes = Math.min(need, (r.strokes || 0) + 1);
      r.pos = r.strokes / need;
      r.last = world.t;
      world.events.push({ type: 'stroke', x: TRACK.start + r.pos * (TRACK.finish - TRACK.start), y: laneY(r.lane) });
      if (r.strokes >= need && !world.winner) {
        world.winner = r.id;
        r.wins += 1;
        if (!r.guest) world.wins[r.id] = { name: r.name, wins: r.wins };
        world.phase = 'done';
        world.timer = ctx.options.break_s || 10;
        world.events.push({ type: 'win', x: TRACK.finish, y: laneY(r.lane), text: r.name + ' wins!' });
      }
      return;
    }
    if (input.type === 'style') {
      if (!chars(ctx).find((c) => c.key === (input.args && input.args.style))) return 'There is no such racer.';
      r.style = input.args.style;
    }
  },

  owner(world, action, args, ctx) {
    if (action === 'start') { if (!here(world).length) return 'Nobody is racing yet.'; startCountdown(world, ctx); return; }
    if (action === 'stop') { world.phase = 'waiting'; world.winner = null; for (const r of Object.values(world.racers)) { r.pos = 0; r.strokes = 0; } return; }
    if (action === 'remove') { delete world.racers[String(args.player || '')]; return; }
    if (action === 'reset') { world.racers = {}; world.phase = 'waiting'; world.winner = null; return; }
    if (action === 'reset_wins') { world.wins = {}; for (const r of Object.values(world.racers)) r.wins = 0; return; }
    return 'This game has no tool called ' + action + '.';
  },

  tick(world, dt, ctx) {
    world.t += dt;
    // Racers whose viewer left more than two minutes ago go.
    for (const r of Object.values(world.racers)) if (r.away && world.t - r.away > 120) delete world.racers[r.id];
    if (world.phase === 'waiting') {
      if (here(world).length >= (ctx.options.min_racers || 2)) startCountdown(world, ctx);
    } else if (world.phase === 'countdown') {
      world.timer -= dt;
      if (world.timer <= 0) { world.phase = 'racing'; world.events.push({ type: 'go', x: 0.5, y: 0.12, text: 'Go!' }); }
    } else if (world.phase === 'done') {
      world.timer -= dt;
      if (world.timer <= 0) {
        world.winner = null;
        for (const r of Object.values(world.racers)) { r.pos = 0; r.strokes = 0; }
        world.phase = 'waiting';
      }
    }
  },

  view(world, ctx) {
    const o = ctx.options;
    const colors = {};
    for (const c of chars(ctx)) colors[c.key] = c.color;
    const all = Object.values(world.racers);
    const order = here(world).slice().sort((a, b) => b.pos - a.pos);
    const place = {};
    order.forEach((r, i) => { place[r.id] = i + 1; });
    const leader = order.length && order[0].pos > 0 ? order[0] : null;
    const events = world.events.splice(0, world.events.length);
    const players = {};
    for (const r of all) players[r.id] = { hud: { wins: r.wins, place: place[r.id] || 0 }, actions: [] };
    const status = world.phase === 'waiting' ? 'Waiting for racers (' + here(world).length + ' of ' + (o.min_racers || 2) + ')'
      : world.phase === 'countdown' ? 'Get ready… ' + Math.max(1, Math.ceil(world.timer))
      : world.phase === 'racing' ? 'Go! Tap to swim'
      : (world.racers[world.winner] ? world.racers[world.winner].name + ' wins!' : 'Round over');
    const finish = [];
    for (let i = 0; i <= 12; i++) finish.push({ id: 'f' + i, x: TRACK.finish + 0.02, y: TRACK.top + i * ((TRACK.bottom - TRACK.top) / 12), r: 0.006, color: i % 2 ? '#ffffff' : '#1a1a1a' });
    return {
      sprites: all.map((r) => ({
        id: r.id, player: r.id, style: r.style, size: 0.9,
        x: TRACK.start + r.pos * (TRACK.finish - TRACK.start), y: laneY(r.lane), flip: false,
        anim: world.t - r.last < 0.4 ? 'swim' : 'idle',
        label: o.names === false ? '' : r.name,
        ...(r.away ? { dim: true } : {}),
        ...(colors[r.style] ? { tint: colors[r.style] } : {}),
        ...((world.winner === r.id || (leader && leader.id === r.id && world.phase === 'racing')) ? { glow: colors[r.style] || '#ffffff' } : {}),
      })),
      dots: finish,
      hud: { status, racers: here(world).length, round: world.round, leader: leader ? leader.name : '', winner: world.racers[world.winner] ? world.racers[world.winner].name : '' },
      boards: { wins: Object.entries(world.wins).map(([id, w]) => ({ player: id, name: w.name, value: w.wins })).sort((a, b) => b.value - a.value).slice(0, 10) },
      players,
      events,
    };
  },

  saves(world) {
    const out = {};
    for (const r of Object.values(world.racers)) if (!r.guest) out[r.id] = { wins: r.wins };
    return out;
  },
};

function startCountdown(world, ctx) {
  world.round += 1;
  world.winner = null;
  for (const r of Object.values(world.racers)) { r.pos = 0; r.strokes = 0; }
  world.phase = 'countdown';
  world.timer = ctx.options.countdown_s == null ? 3 : ctx.options.countdown_s;
}
