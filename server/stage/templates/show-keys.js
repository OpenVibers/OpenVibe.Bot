// Show keys: a gamepad for a stream. Viewers press arrows, A, B and up to six buttons; the show reads them live.
// It draws nothing over the video. Change A, B and BUTTONS to rename what a press means; the show gets the key's name.
// The show reads the presses with https://openvibe.bot/docs/stage/keys.js (docs/stage.md: Keys for a show that runs elsewhere).
const BUTTONS = [
  { key: 'map', label: 'Map' },
  { key: 'inventory', label: 'Inventory' },
  { key: 'exit', label: 'Leave room' },
];
const KEYS = ['up', 'down', 'left', 'right', 'a', 'b'];
const SLOTS = 12; // the last presses, for a reader that missed a moment
// A new mark for each run of numbers: after a reset the numbers start again at 1, and a reader that was away sees
// the new mark and plays every press kept under it, even when its last look held only higher numbers.
const token = (ctx) => Math.floor((ctx && typeof ctx.random === 'function' ? ctx.random : Math.random)() * 2 ** 32).toString(36);
const mark = (ctx) => `${Math.floor((ctx && ctx.now) || 0).toString(36)}.${token(ctx)}`;

module.exports = {
  meta: {
    name: 'Show keys',
    join: 'Play',
    picker: 'none', // no character to choose: Play joins at once
    tap: 'Arrow keys or WASD steer. A harvests, B waters.',
    input: { tap: false, aim: false, keys: KEYS, a: 'Harvest', b: 'Water', buttons: BUTTONS },
    controls: { bar: 'bottom' },
  },
  // g stays empty until the first press when there is no clock yet (Bot's first start): no press is kept under it.
  init(world, ctx) { world.n = 0; world.log = []; world.held = {}; world.p = {}; world.g = ctx && ctx.now ? mark(ctx) : ''; },
  join(world, player) { world.p[player.id] = true; },
  leave(world, player) { delete world.p[player.id]; delete world.held[player.id]; },
  input(world, player, input, ctx) {
    if (input.type !== 'key' && input.type !== 'button') return;
    const mine = world.held[player.id] || (world.held[player.id] = {});
    if (input.down === false) { delete mine[input.key]; return; }
    if (mine[input.key]) return; // still held: one press, not many
    mine[input.key] = true;
    if (!world.g) world.g = mark(ctx);
    world.n += 1;
    // One line: no bar (it splits the fields) and no control character or line break (a name with one was lost).
    const name = String(player.name || 'anon').replace(/[|\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, 24);
    // Each press its own id, kept in the world (so in Bot's copies of it): after Bot starts again from an older copy, a
    // new press under a number it had already used, by the same viewer with the same key, still reads as new. The
    // name gives way so the line fits a hud text (60 characters) whole.
    const head = `${world.n}.${token(ctx)}|${input.key}|`;
    world.log.push(head + name.slice(0, Math.max(0, 60 - head.length)));
    if (world.log.length > SLOTS) world.log.shift();
  },
  owner(world, action, args, ctx) {
    if (action === 'reset') { module.exports.init(world, ctx); if (!world.g) world.g = mark(ctx); }
    else if (action === 'remove') { delete world.p[args.player]; delete world.held[args.player]; }
  },
  tick() {},
  view(world) {
    // g: this run of numbers (new after a reset). n: presses so far. p1 to p12: "number.id|key|name".
    // h_up …: how many people hold that key now.
    const hud = { n: world.n };
    if (typeof world.g === 'string') hud.g = world.g;
    world.log.forEach((line, i) => { hud[`p${i + 1}`] = line; });
    KEYS.forEach((k) => { hud[`h_${k}`] = Object.values(world.held).filter((m) => m[k]).length; });
    return { sprites: [], shapes: [], hud, events: [] };
  },
};
