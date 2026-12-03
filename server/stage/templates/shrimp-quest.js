// Shrimp Quest (Maticus, 12-03): every viewer spawns a shrimp in the tank, taps where it should swim, and grows by
// eating the food the owner drops. A stage game for OpenVibe.Bot: Bot runs this file in a sandbox, keeps one world for
// everyone, and every viewer's browser draws what view() answers. Copy it, change it, make your own.
//
// Coordinates are shares of the video: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom).

const TANK = { left: 0.03, right: 0.97, top: 0.1, floor: 0.93 };
const SPEED = 0.16;          // how far a small shrimp swims in a second, at most
const ACCEL = 0.5;           // how quickly it gets up to speed
const GROW = 0.04;           // how much one pellet grows a shrimp
const MAX_SIZE = 2.5;
const SINK = 0.035;          // how fast food sinks
const FOOD_LIFE_S = 180;     // how long food lies on the floor
const AWAY_S = 600;          // a shrimp whose viewer left stays this long
const SNIFF = 0.1;           // an idle shrimp notices food this close
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const META = { name: 'Shrimp Quest', tick_hz: 10, styles: ['red', 'blue', 'gold'], join: 'Pick your shrimp', tap: 'Tap to swim there' };

module.exports = {
  meta: META,

  init(world) {
    world.shrimp = {};
    world.food = [];
    world.seq = 0;
    world.t = 0;
    world.events = [];
  },

  join(world, player, args, save, ctx) {
    const had = world.shrimp[player.id];
    if (had) { had.away = 0; had.name = player.name; if (args.style && META.styles.includes(args.style)) had.style = args.style; return; }
    const here = Object.values(world.shrimp).filter((s) => !s.away).length;
    if (here >= ctx.settings.max_players) return 'The tank is full right now.';
    const style = META.styles.includes(args.style) ? args.style : META.styles[0];
    const x = TANK.left + 0.1 + ctx.random() * (TANK.right - TANK.left - 0.2);
    world.shrimp[player.id] = {
      id: player.id, name: player.name, guest: !!player.guest, style,
      x, y: TANK.floor - 0.02, tx: x, ty: TANK.floor - 0.02, vx: 0, vy: 0,
      size: clamp(Number(save && save.size) || 1, 1, MAX_SIZE), eaten: Number(save && save.eaten) || 0,
      still: 0, away: 0, flip: ctx.random() < 0.5,
    };
  },

  leave(world, player) {
    const s = world.shrimp[player.id];
    if (s) s.away = world.t || 0.001;
  },

  input(world, player, input) {
    const s = world.shrimp[player.id];
    if (!s) return 'Spawn your shrimp first.';
    if (input.type !== 'tap') return;
    s.tx = clamp(Number(input.x), TANK.left, TANK.right);
    s.ty = clamp(Number(input.y), TANK.top, TANK.floor);
    s.still = 0;
    s.away = 0;
  },

  owner(world, action, args, ctx) {
    if (action === 'food') {
      const n = clamp(Math.round(Number(args.count) || 4), 1, 20);
      const random = args.x == null || args.y == null;
      const cx = random ? TANK.left + 0.05 + ctx.random() * (TANK.right - TANK.left - 0.1) : clamp(Number(args.x), TANK.left, TANK.right);
      const cy = random ? TANK.top : clamp(Number(args.y), TANK.top, TANK.floor);
      for (let i = 0; i < n; i++) {
        world.food.push({ id: 'f' + (++world.seq), x: clamp(cx + (ctx.random() - 0.5) * 0.06, TANK.left, TANK.right), y: cy + ctx.random() * 0.02, rest: 0 });
      }
      world.events.push({ type: 'food', x: cx, y: cy });
      if (world.food.length > 200) world.food.splice(0, world.food.length - 200);
      return;
    }
    if (action === 'clear_food') { world.food = []; return; }
    if (action === 'remove') { delete world.shrimp[String(args.player || '')]; return; }
    if (action === 'reset') { world.shrimp = {}; world.food = []; return; }
    return 'This game has no tool called ' + action + '.';
  },

  tick(world, dt) {
    world.t += dt;
    // Food sinks, then lies on the floor a while.
    for (const f of world.food) {
      if (f.y < TANK.floor) f.y = Math.min(TANK.floor, f.y + SINK * dt);
      else f.rest += dt;
    }
    world.food = world.food.filter((f) => f.rest < FOOD_LIFE_S);
    for (const s of Object.values(world.shrimp)) {
      if (s.away && world.t - s.away > AWAY_S) { delete world.shrimp[s.id]; continue; }
      s.still += dt;
      // An idle shrimp drifts toward food it can smell; one told where to go goes there.
      if (s.still > 4 && world.food.length) {
        let best = null; let bd = SNIFF;
        for (const f of world.food) { const d = Math.hypot(f.x - s.x, f.y - s.y); if (d < bd) { bd = d; best = f; } }
        if (best) { s.tx = best.x; s.ty = best.y; }
      }
      const dx = s.tx - s.x; const dy = s.ty - s.y;
      const dist = Math.hypot(dx, dy);
      const top = SPEED / (0.7 + 0.3 * s.size) * (s.still > 4 ? 0.5 : 1);
      // Slows as it arrives: no overshoot, no jitter at the spot.
      const want = dist > 0.002 ? Math.min(top, dist * 2.2) : 0;
      const wx = dist > 0 ? dx / dist * want : 0; const wy = dist > 0 ? dy / dist * want : 0;
      const k = Math.min(1, ACCEL * dt / Math.max(0.001, top));
      s.vx += (wx - s.vx) * k; s.vy += (wy - s.vy) * k;
      s.x = clamp(s.x + s.vx * dt, TANK.left, TANK.right);
      s.y = clamp(s.y + s.vy * dt, TANK.top, TANK.floor);
      if (Math.abs(s.vx) > 0.01) s.flip = s.vx < 0;
    }
    // Whoever reaches a pellet first eats it.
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
        who.size = Math.min(MAX_SIZE, who.size + GROW);
        who.eaten += 1;
        world.events.push({ type: 'eat', x: f.x, y: f.y, text: who.name });
      }
    }
    if (eaten.size) world.food = world.food.filter((f) => !eaten.has(f.id));
  },

  view(world) {
    const all = Object.values(world.shrimp);
    let biggest = null;
    for (const s of all) if (!biggest || s.size > biggest.size) biggest = s;
    const events = world.events.splice(0, world.events.length);
    return {
      sprites: all.map((s) => ({
        id: s.id, player: s.id, style: s.style, x: s.x, y: s.y, size: s.size, flip: s.flip,
        anim: Math.hypot(s.vx, s.vy) > 0.015 ? 'swim' : 'idle', label: s.away ? s.name + ' (away)' : s.name,
      })),
      dots: world.food.map((f) => ({ id: f.id, x: f.x, y: f.y, r: 0.006, color: '#c98a4b' })),
      hud: { shrimp: all.filter((s) => !s.away).length, food: world.food.length, biggest: biggest ? biggest.name : '' },
      events,
    };
  },

  saves(world) {
    const out = {};
    for (const s of Object.values(world.shrimp)) if (!s.guest) out[s.id] = { size: Math.round(s.size * 1000) / 1000, eaten: s.eaten };
    return out;
  },
};
