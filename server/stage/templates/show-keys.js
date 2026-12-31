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

module.exports = {
  meta: {
    name: 'Show keys',
    join: 'Play',
    picker: 'none', // no character to choose: Play joins at once
    tap: 'Arrow keys or WASD steer. A harvests, B waters.',
    input: { tap: false, aim: false, keys: KEYS, a: 'Harvest', b: 'Water', buttons: BUTTONS },
    controls: { bar: 'bottom' },
  },
  init(world) { world.n = 0; world.log = []; world.held = {}; world.p = {}; },
  join(world, player) { world.p[player.id] = true; },
  leave(world, player) { delete world.p[player.id]; delete world.held[player.id]; },
  input(world, player, input) {
    if (input.type !== 'key' && input.type !== 'button') return;
    const mine = world.held[player.id] || (world.held[player.id] = {});
    if (input.down === false) { delete mine[input.key]; return; }
    if (mine[input.key]) return; // still held: one press, not many
    mine[input.key] = true;
    world.n += 1;
    // One line: no bar (it splits the fields) and no control character or line break (a name with one was lost).
    const name = String(player.name || 'anon').replace(/[|\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, 24);
    world.log.push(`${world.n}|${input.key}|${name}`);
    if (world.log.length > SLOTS) world.log.shift();
  },
  owner(world, action, args) {
    if (action === 'reset') module.exports.init(world);
    else if (action === 'remove') { delete world.p[args.player]; delete world.held[args.player]; }
  },
  tick() {},
  view(world) {
    // n: presses so far. p1 to p12: "number|key|name". h_up …: how many people hold that key now.
    const hud = { n: world.n };
    world.log.forEach((line, i) => { hud[`p${i + 1}`] = line; });
    KEYS.forEach((k) => { hud[`h_${k}`] = Object.values(world.held).filter((m) => m[k]).length; });
    return { sprites: [], shapes: [], hud, events: [] };
  },
};
