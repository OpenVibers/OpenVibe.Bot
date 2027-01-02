# OpenVibe stage games: the guide for AI agents

> Everything an AI agent needs to make a complete, custom game for a stream on OpenVibe: its rules, its characters and
> art, its effects, its controls, its owner's tools and its settings. Served at https://openvibe.bot/docs/stage.md
> (the page for people is https://openvibe.bot/docs/stage). Every game, Shrimp Quest included, is built only from what
> this guide describes: nothing a built-in game does is out of reach for yours.

## What a stage game is

A robot on OpenVibe.Bot has a **stage**: things drawn over its live video on its OpenVibe.Live channel and in its
panel. One of them can be a **game** that every viewer plays together in one shared world. You write the game as one
JavaScript file. Bot runs it in a sandbox and sends what it draws to every viewer about ten times a second. Each
viewer's browser draws it and sends their taps, drags and keys back.

- The owner (or their agent) puts the game on the stage. Viewers press **Play**, pick a character and play.
- Coordinates are shares of the play area: `x` 0 (left) to 1 (right), `y` 0 (top) to 1 (bottom).
- Characters need no pictures: describe them as vector parts, shapes or emoji (see [Characters](#characters)), or
  upload sprite sheets later.
- A game may be 120,000 characters, with up to 16 owner tools and 100 options. A **Mod** (People, on the robot's
  panel) uses the tools but never the settings.
- **On other platforms too:** once the stage is on the stream, the Stage page gives a link for OBS
  (`https://openvibe.bot/stage/overlay/<robot>`): add it as a Browser source over your camera (1920 × 1080) and the
  game draws live on a clear background, so a restream to Kick, Twitch or YouTube shows it as well.

## How to deliver a game (pick one)

1. **A pack, no account access needed.** Write `game.js` and a `pack.json`, zip them (with any pictures and sounds),
   and give the .zip to the owner. They load it on the robot's Stage page: **Add → A pack → Load a pack**. See
   [Packs](#packs).
2. **Paste the code.** The owner opens the game on the Stage page, the **Code** tab, pastes `game.js`, presses
   **Try it**, then **Save**.
3. **Tools (MCP).** An agent connected to OpenVibe Bot calls its tools at `POST https://openvibe.bot/mcp`
   (JSON-RPC, `Authorization: Bearer <the person's OpenVibe token>`). On OpenVibe.Codes and OpenVibe.Actor the agent
   has them once the person gives **OpenVibe Bot** read and write on https://openvibe.network/apps. The tools:
   `stage`, `stage_template`, `stage_game_check`, `stage_element_save`, `stage_element_remove`, `stage_tool`,
   `stage_asset_add`, `stage_pack_import`, `stage_gallery`, `stage_gallery_use`.
4. **The REST API** with the same token: see [API](#api).

Always try a game before saving it: `stage_game_check`, `POST /api/v1/robots/<id>/stage/play { code }`, or the Code
tab's **Try it**. A game that fails the try is refused with the error in words.

### Pretend viewers play it first

A try is more than a load. Pretend viewers play the game for ten seconds in the same sandbox: three, or a crowd of up
to 20 (`players`; **Try with 20** on the Stage page) to try it at stream size:
- they join a little apart, each as a different character (`meta.styles`, or the list option with `styles: true`);
- they tap every second or two, and drag after a tap when the game aims;
- they hold arrow keys and press A and B when it takes keys (all of them when it takes no taps);
- they press the game's own buttons now and then (`input.buttons`: a toggle flips, a hold lets go);
- the owner's first tool is used once, then the tools placed by a tap (never one that asks first, like Clear).

The answer says what happened (`played` from `stage_game_check`, `tally` from `/play`):
`{ seconds, players, sprites, shapes, hud, events, refused, tools, keys, buttons, errors, step_ms }`. Here `hud` is the
hud at the end, `events` is a count by type, and `step_ms` is `{ avg, max, budget }`: how long a step took in the
sandbox against the time it has (1000 / `tick_hz` ms).
- **Zero events, or a hud that never moved:** the game loads but does not play yet.
- **Many `refused`:** the game said no to most moves (fine for a race before its start).
- **An error:** says which handler broke and the game's line that threw (`input: x is not defined (line 42)`); the
  run stops there. A running game's last error says its line the same way.
- **`step_ms.max` over `budget`:** the game is too slow for that crowd; it would fall behind on the stream.

The same seed plays the same way every time, so a fix shows up as a changed tally. On the Stage page, **Try it**
plays the recording above the code, drawn exactly as viewers would see it. `/play` also answers the recording itself
(`frames`, one view a tick; `null` when nothing changed) and the `game` part of a viewer's frame.

## Start from an example

Read a complete game first. Each is plain JavaScript, served as text:

- https://openvibe.bot/docs/stage/templates/star-catch.js : **the kit's example.** Critters drawn from parts, steered by
  tap, drag or arrow keys, a dash on A, the owner's star tools, sparkles and confetti, stars as shapes, a leaderboard.
- https://openvibe.bot/docs/stage/templates/shrimp-quest.js : growth, food, upgrades kept per account, auto-feeding,
  taps on the screen and arrows from the keyboard or chat (!left).
- https://openvibe.bot/docs/stage/templates/shrimp-race.js : rounds, a countdown, a winner, wins kept.
- https://openvibe.bot/docs/stage/templates/pixel-board.js : a shared board of dots, a wait between moves.
- https://openvibe.bot/docs/stage/templates/cockpit.js : Cockpit, a display-only robot dashboard drawing `ctx.robot` (battery and link gauges, status lamp, drive stick and throttles, head dial, sensors).
- https://openvibe.bot/docs/stage/templates/show-keys.js : Show keys, a keypad for a show that runs elsewhere: no characters,
  the presses in the hud for your own program (see [Keys for a show that runs elsewhere](#keys-for-a-show-that-runs-elsewhere)).

## A whole game in 60 lines

```js
// Bubble Pop: viewers steer a bubble; touching a sparkle scores. Everything optional except view().
const kit = require('stage/kit');

module.exports = {
  meta: {
    name: 'Bubble Pop',
    join: 'Pick a bubble',
    tap: 'Tap or drag to steer',
    input: { tap: true, aim: true, keys: ['up', 'down', 'left', 'right'] },
    styles: ['pink', 'mint'],
    art: {
      pink: { body: 'shape', shape: 'blob', color: '#ff6a9a', accent: '#ffd84a' },
      mint: { body: 'shape', shape: 'circle', color: '#5fd3b0', pattern: 'spots' },
    },
    tools: [{ name: 'spark', label: 'Sparkle here', tap: true }, { name: 'clear', label: 'Clear', confirm: 'Clear them all?' }],
    events: { pop: 'A bubble pops a sparkle' },
    effects: { pop: [{ fx: 'sparkle', color: '#ffd84a' }, { fx: 'word', text: '+1' }] },
    you: { score: 'Score' },
  },
  init(world) { world.p = {}; world.sparks = []; },
  join(world, player, args) {
    world.p[player.id] = { id: player.id, name: player.name, style: args.style || 'pink', x: 0.5, y: 0.5, tx: 0.5, ty: 0.5, score: 0 };
  },
  leave(world, player) { delete world.p[player.id]; },
  input(world, player, input) {
    const b = world.p[player.id];
    if (!b) return 'Join first.';            // a string refuses, in words
    if (kit.press(world, player, input)) return;
    if (input.x != null) { b.tx = input.x; b.ty = input.y; }
  },
  owner(world, action, args, ctx) {
    if (action === 'spark') world.sparks.push({ id: kit.id(world, 's'), x: args.x ?? ctx.random(), y: args.y ?? ctx.random() });
    else if (action === 'clear') world.sparks = [];
    else if (action === 'remove') delete world.p[args.player];
    else if (action === 'reset') module.exports.init(world);
  },
  tick(world, dt, ctx) {
    for (const b of Object.values(world.p)) {
      const a = kit.axis(world, b.id);
      if (a.x || a.y) { b.tx = b.x + a.x * 0.2; b.ty = b.y + a.y * 0.2; }
      kit.steer(b, b.tx, b.ty, { speed: 0.3, dt });
      kit.keep(b, kit.AREA, 0.03);
      for (const s of world.sparks.filter((s) => kit.hits(b, s, 0.05))) {
        world.sparks.splice(world.sparks.indexOf(s), 1); b.score += 1; kit.fx(world, 'pop', s.x, s.y);
      }
    }
    if (kit.every(world, 'spark', 3, dt)) world.sparks.push({ id: kit.id(world, 's'), x: ctx.random(), y: ctx.random() });
  },
  view(world) {
    const all = Object.values(world.p);
    return {
      sprites: all.map((b) => ({ id: b.id, player: b.id, style: b.style, x: b.x, y: b.y, flip: !!b.flip, pace: b.pace || 0, label: b.name })),
      shapes: world.sparks.map((s) => ({ kind: 'star', id: s.id, x: s.x, y: s.y, r: 0.02, color: '#ffd84a', glow: '#ffe98a' })),
      hud: { players: all.length },
      boards: { score: kit.board(all.map((b) => ({ name: b.name, value: b.score, player: b.id }))) },
      players: Object.fromEntries(all.map((b) => [b.id, { hud: { score: b.score } }])),
      events: kit.drain(world),
    };
  },
};
```

## The game module

The file sets `module.exports`. Every handler is optional except `view`.

| Handler | Called | Answers |
|---|---|---|
| `init(world, ctx)` | once, for a new world (and on the owner's reset if you call it) | nothing; fill `world` |
| `join(world, player, args, save, ctx)` | a viewer joins; `args.style` is the character they picked; `save` is their kept progress or `null` | a string refuses ("The tank is full") |
| `leave(world, player, ctx)` | a viewer leaves or closes the page | |
| `input(world, player, input, ctx)` | a tap, an aim, a key, a move, a button | a string refuses, shown to that viewer |
| `owner(world, action, args, ctx)` | the owner or a Mod used a tool | a string refuses |
| `tick(world, dt, ctx)` | `meta.tick_hz` times a second (2 to 20, default 10); `dt` in seconds | |
| `view(world, ctx)` | after each tick | what every viewer draws: see [The view](#the-view) |
| `saves(world, ctx)` | every few seconds | `{ [player id]: progress }`, kept per signed-in viewer (4 KB each), handed back to `join` |

- `player` is `{ id, name, role, guest }`. Guests (signed-out viewers) play only while the owner allows them and
  their progress is never kept.
- `ctx` is `{ now, random, settings, options, robot }`: `now` in ms (the only clock), `random()` a seeded generator (also
  `Math.random`), `settings` Bot's rules (`max_players`, `tap_ms`, `guests`, `tape`), `options` the owner's values for
  `meta.options`, and `robot` the frozen public robot state (`{ online, latency_ms, battery, battery_percent, ready,
  sensors, drive, head }`, read-only; a game cannot command the robot).
- Owner actions Bot sends on its own: `remove` with `args.player` (the owner removed a player) and `reset` (the owner
  reset the game). Handle both.
- `world` stays inside the sandbox between calls and is snapshotted every 30 s; plain data only (no functions or
  classes in it).
- The sandbox: QuickJS, 16 MB, 20 ms a turn, 500 ms to load, 120,000 characters of code, no network, no files, no
  timers. The built-in modules are `stage/kit`, `stage/meters`, `stage/school` and `stage/hunt` (below); people's own
  modules are `require('@owner/name@N')` (see People's own modules). A game that fails 20 turns in a row stops until
  it is saved again.

### Input a game receives

| `input.type` | When | Fields |
|---|---|---|
| `tap` | a tap or click on the play area | `x`, `y` |
| `aim` | `meta.input.aim`: the finger or button held and dragged (at the tap pace) | `x`, `y` |
| `key` | `meta.input.keys`: a key went down or up (arrows or WASD; A is Space, Z or J; B is X, K or Enter; a pad on phones) | `key` (`up`, `down`, `left`, `right`, `a`, `b`), `down` (true or false) |
| `button` | `meta.input.buttons`: one of the game's own buttons (a toggle when pressed; a hold when it goes down and up) | `key`, `down`, and `on` (the state the player asked for) for a toggle |
| any name | a move from `view.players[id].actions`, or a button element with `action: game.input` | `args` |

Bot paces taps and aims per player (`settings.tap_ms`, 250 ms by default). A key press is paced too, and a release
always arrives, so a key never sticks. Use `kit.press`, `kit.held` and `kit.axis` to keep track of keys.

A stage with no hardware (profile `stream.stage`) has no robot: it takes no robot commands, not even Stop, so Space
is only the game's A there, and its panel, embed and overlay never say online or offline. Its card in the directory
(/robots) and its public page (/r/:id) say there is no robot, never Offline.

## What a game and its elements can read

One place for every value a stage can use, so you never have to guess or read Bot's code. Two readers see different
things: **game code** (your handlers, in the sandbox) and **elements** (text, stat, meter, mod … drawn for each viewer,
filled from `{braces}` or a mod's `values`). Robot data is public state only, and read-only everywhere: nothing on a
stage can command the robot.

### Game code

| Value | Where | What it is |
|---|---|---|
| `world` | every handler | your own plain data, kept between calls |
| `player` | `join`, `leave`, `input` | `{ id, name, role, guest }` |
| `input` | `input` | see [Input a game receives](#input-a-game-receives) |
| `args`, `save` | `join` | the style a viewer picked; their kept progress or `null` |
| `action`, `args` | `owner` | the tool used, its values; Bot's own `remove` and `reset` |
| `dt` | `tick` | seconds since the last tick |
| `ctx.now` | every handler | ms; the only clock |
| `ctx.random()` | every handler | seeded; also `Math.random` |
| `ctx.settings` | every handler | `{ max_players, tap_ms, guests, tape }` |
| `ctx.options` | every handler | the owner's values for `meta.options` |
| `ctx.robot` | every handler after `init` (offline default in `init`) | frozen public robot state: `{ online, latency_ms, battery, battery_percent, ready, sensors, drive, head }`, the same values as `robot.*` below, refreshed when the robot changes |

`ctx.robot` is read-only: it is frozen (a write does not change it) and carries no command methods or person. Never
fake a value it does not have; a sensor the robot has not sent is absent. The stage's viewer count is elements-only
(`stage.viewers`); the game sees its own players.

### Elements: the `{braces}` and a mod's `values`

A binding is one of these (Bot refuses anything else when the element is saved):

| Binding | What it shows |
|---|---|
| `game.hud.<name>` | a value from the game view's `hud` |
| `game.you.<name>` | the same, from that viewer's own `view.players[id].hud` |
| `game.board.<name>` | a `view.boards` leaderboard (for a `leaderboard` element) |
| `game.players` / `stage.players` | how many play now |
| `stage.viewers` | how many watch the stage |
| `poll.<element id>.total` / `.leader` / `.leader_votes` | a poll element's count and leader |
| `robot.<path>` | the robot's public state (next table) |

### `robot.<path>`: the robot's public state

The same thing a watcher of the robot gets (`robot_state.state`, [protocol §2.1](protocol.md)); game code reads it as
`ctx.robot`, elements bind it as `{robot.<path>}`, and both get the same public values:

| Path | In game | In elements | Type | What it is |
|---|---|---|---|---|
| `robot.online` | `ctx.robot.online` | `{robot.online}` | true / false | the device is connected |
| `robot.latency_ms` | `ctx.robot.latency_ms` | `{robot.latency_ms}` | number | the round trip to the device, in ms |
| `robot.battery` | `ctx.robot.battery` | `{robot.battery}` | 0 to 1, or null | the device's battery reading (0.72 is 72 %; a meter draws it as is) |
| `robot.battery_percent` | `ctx.robot.battery_percent` | `{robot.battery_percent}` | 0 to 100, or null | the same reading rounded to a whole percent ("72 %" in a text element) |
| `robot.ready.why` | `ctx.robot.ready.why` | `{robot.ready.why}` | null or a word | null when a remote driver can move it, else `offline`, `stop`, `link_down`, `not_armed` or `remote_off` |
| `robot.ready.armed`, `.stop`, `.remote`, `.link`, `.reported` | `ctx.robot.ready.armed`, … | `{robot.ready.armed}`, … | values | the robot's own report (LOOI: its `looi_bridge`); `link` is the Bluetooth link |
| `robot.ready.yaw_from_center` | `ctx.robot.ready.yaw_from_center` | `{robot.ready.yaw_from_center}` | degrees | LOOI: how far the head is turned from its centre |
| `robot.ready.yaw_center_set`, `.orientation`, `.settings.<name>` | `ctx.robot.ready.yaw_center_set`, `ctx.robot.ready.orientation`, `ctx.robot.ready.settings.<name>` | `{robot.ready.yaw_center_set}`, `{robot.ready.orientation}`, `{robot.ready.settings.<name>}` | values | LOOI: centre set, `portrait` / `landscape`, each robot setting in effect |
| `robot.sensors.<key>` | `ctx.robot.sensors.<key>` | `{robot.sensors.<key>}` (also `{robot.<key>…}` for a declared key) | value | a sensor the robot's profile declares as a readout (below); nothing else |
| `robot.sensors.p7_battery` | `ctx.robot.sensors.p7_battery` | `{robot.sensors.p7_battery.at}`, `{robot.sensors.p7_battery.unverified}` | object | the tray battery reading with its `at` and `unverified` freshness, when the robot sends it |
| `robot.drive.x` | `ctx.robot.drive.x` | `{robot.drive.x}` | -1 to 1 | the latest accepted drive's stick sideways (right is +) |
| `robot.drive.y` | `ctx.robot.drive.y` | `{robot.drive.y}` | -1 to 1 | the latest accepted drive's stick forward/back (forward is +) |
| `robot.drive.left` | `ctx.robot.drive.left` | `{robot.drive.left}` | -1 to 1 | the latest accepted drive's left track throttle |
| `robot.drive.right` | `ctx.robot.drive.right` | `{robot.drive.right}` | -1 to 1 | the latest accepted drive's right track throttle |
| `robot.drive.at` | `ctx.robot.drive.at` | `{robot.drive.at}` | epoch ms or null | when the latest drive was accepted; null while zeroed |
| `robot.head.value` | `ctx.robot.head.value` | `{robot.head.value}` | -1 to 1 | the latest accepted head tilt (held where it was put) |
| `robot.head.at` | `ctx.robot.head.at` | `{robot.head.at}` | epoch ms or null | when that head command was accepted |

A binding resolves `robot.<path>` against the top-level state first, then a declared sensor by its key, then the rest
of `telemetry` (`battery.percent`, `sensors.p7_battery.at`, …), so top-level `online`, `latency_ms`, `battery`,
`battery_percent`, `ready`, `drive` and `head` resolve even on a robot that sends telemetry. The drive values are zeroed
after 500 ms without input; the head keeps its last value. Neither carries a person, id or subject, and updates reach
the stage at most 20 times a second.

Cockpit is a complete display-only example of drawing all of these with the view's shapes: https://openvibe.bot/docs/stage/templates/cockpit.js (or `stage_template cockpit`).

On the Stage page, a text element's Words and every value binding have a **Robot data** picker: it lists these paths
and the robot's declared sensor readouts with each one's current public value beside it (`—` when empty), and inserts
`{robot.<path>}` at the caret (or the path itself in a binding). A game's Code tab lists the same paths as
`ctx.robot.*` with a copy button.

**Never on a stage:**
- the robot's queue;
- who is driving (no person's name, id or subject);
- the device's ids, its status, or telemetry the profile does not declare;
- any way to command it.

### Showing more robot data

- **A new sensor** (a phone's compass, gyro, tilt, Wi-Fi signal):
  - the robot sends it as `telemetry.sensors.<key>`;
  - its profile (`server/profiles/<robot>.json`) declares a widget `{ "type": "telemetry", "capability": "sensor.<name>" }`.
    A sensor whose keys live under other names is mapped in `SENSOR_KEYS` (`server/realtime.js`), e.g. `sensor.signal`
    reads `rssi`.
  - From then on it is `robot.sensors.<key>` in game code and `{robot.sensors.<key>}` (or `{robot.<key>…}`) in elements.
    Until the robot sends it, it stays empty: never invent one. [protocol §1](protocol.md) has the frame.
  - On LOOI, the profile declares `sensor.compass`, `sensor.gyro`, `sensor.tilt` and `sensor.signal`; the phone app sends
    `telemetry.sensors.compass` (`{ "heading": 212 }`, degrees), `gyro` (`{ "x": 0, "y": 0, "z": 0 }`), `tilt`
    (`{ "pitch": 0, "roll": 0 }`) and `rssi` (Wi-Fi RSSI, dBm), and they show once sent.
- **Viewers' drive and head input** (a cockpit's stick and throttles following real driving) is on a stage read-only:
  the latest values the robot accepted, with no identity; drive falls back to zero after 500 ms without input and head
  stays where it was put.

### Questions agents ask

- **"Can my game read the battery / link / sensors?"** Yes: `ctx.robot.battery`, `ctx.robot.battery_percent`,
  `ctx.robot.ready.link`, `ctx.robot.sensors.<key>`, the frozen public state above. Elements can bind the same paths.
- **"Which `robot.*` paths work on a LOOI stage?"** Every path in the table above: the top-level state resolves even
  when the robot sends telemetry, and `robot.sensors.…` shows each declared readout once the phone sends it.
- **"Can a game follow the driver's stick?"** Yes: `ctx.robot.drive.x`, `.y`, `.left`, `.right` (and `{robot.drive.y}`
  in an element), read-only and anonymous; drive zeroes after 500 ms without input, and `ctx.robot.head` holds the last
  head tilt.
- **"Can viewers see more LOOI sensor keys?"** Yes, once the LOOI app sends them and the profile declares them as
  readouts (above): compass, tilt, gyro and RSSI.
- **"Can a game command the robot?"** No. A stage never moves a robot; drivers do, through Bot's gate.

## meta

```js
meta: {
  name: 'Star Catch',                 // the game's name ("Play Star Catch")
  description: 'One line about it',
  tick_hz: 12,                        // 2 to 20
  join: 'Pick your critter',          // the picker's title
  tap: 'Tap to move',                 // the hint shown when a viewer joins
  tap_touch: 'Tap the arrows below',  // optional: the same hint for a phone or tablet (up to 120 characters)
  picker: 'sprite',                   // or 'swatch': plain colours (a paint game); or 'none': no picker, Play joins at once
  styles: ['blob', 'fish'],           // the characters to pick from, when no option lists them (below)
  art: { blob: { … } },               // the characters' drawn looks: see Characters
  tools: [ … ],                       // the owner's buttons: see Tools
  effects: { catch: [ … ] },          // what each event looks like: see Effects
  input: { tap: true, aim: true, keys: ['left', 'right', 'a'], a: 'Jump' },
  events: { catch: 'A critter catches a star' },   // the events your view sends (the owner gives each a sound)
  you: { score: 'Stars' },            // labels for each player's own numbers (view.players[id].hud)
  actions: 'Upgrades',                // the button that opens a player's moves (view.players[id].actions)
  options: [ … ],                     // what the owner can change without code: see Options
  controls: { bar: 'bottom' },        // where the buttons sit unless the owner moves them (below)
  backdrop: 'tank',                   // what it is drawn on with no stream under it: tank, sky, space, grass, night, plain
  area: 'picture',                    // or 'fill': the play area is the whole player, bars and all (below)
  bleed: 0.04,                        // 0 to 0.1: art may run that share past the play area's edges
}
```

**The play area.** Over a stream the play area is the picture exactly as the page draws it (letterboxed, cropped or
filling), so `x` and `y` from 0 to 1 are its edges on every screen. `area: 'fill'` makes it the whole player instead, the
bars too, for a game that is a frame around everything. `bleed` lets art drawn a little outside 0 to 1 (a cockpit's frame
at `x: -0.03`) show past the edges instead of being cut there. In OBS, the overlay link takes `?fill=1` (the whole
source) or `?aspect=16:9`; with no stream under it (the play page) the game sits on its `backdrop`.

**The hint.** `tap` is shown for a few seconds when a viewer joins, clear of every button, including a viewer's card
that comes while it is up (their first move in a later view). On a touch screen
`tap_touch` is shown instead; a game that draws keys there and says no `tap_touch` gets "Use the keys below.", so a
phone is never told about arrow keys it does not have.

`input` defaults to `{ tap: true, aim: false, keys: [] }`. `a` and `b` name the A and B buttons on a phone's pad (the
direction keys show on a phone only when the game takes no taps).

`buttons` gives every player up to six buttons of the game's own, on their controls on a phone and on a computer
(keys 1 to 6): `buttons: [{ key: 'shield', label: 'Shield', toggle: true }, { key: 'shoot', label: 'Shoot' }]`. A key is
a short lowercase name (not one of the keys above), a label up to 14 characters. A toggle stays on until pressed again
and lights while on: say which are on in the player's own line, `players[id].on: ['shield']` (only they see it), or it
follows their last press. A button that is not a toggle is held: `down` true, then false. A button resting after use
shows it: `players[id].cooldowns: { shoot: 0.4 }` (seconds left) draws a sweep on it that empties as it comes back.

**Playing from chat.** A stream's viewers play from its chat too: `!play` joins (`!join` as well, where the robot takes
no turns), `!leave` leaves, one of the game's buttons presses it (`!shield` flips a toggle, `!shoot` taps a hold) and
one of its keys takes one step (`!left`). A move from someone not playing yet joins them first. The game sees the same
inputs as from the controls. A game that wants none of it says `input: { chat: false }`. Kick, Twitch and YouTube viewers play too, through the
stream's chat relay: each is a guest player named by their platform and name, so the game's **Guests may play**
setting decides (on unless the owner turns it off).

**A player's own meters.** `players[id].meters: [{ key: 'air', label: 'Air', v: 0.62, color: '#5fb8e0', alert: false }]`,
up to four, each a share 0 to 1: bars in that player's corner (on a phone, thin bars along their You chip and labelled
rows in its sheet). Only they see them. Set `alert: true` when one needs their attention (air running out) and it pulses.
Send a meter to show it, leave it out to hide it.

**Where the buttons sit.** Over the video, a game shows a bar (Play, Leave, the owner's tools) and each player's own
card (their numbers and the `actions` button). `controls` says where:
- `bar`: `'top'` (the default), `'bottom'`, or `{ x, y }`, the bar's centre as a share of the video.
- `you`: `{ x, y }` for the player's card; left out, it sits bottom left.

Pieces are kept whole inside the video. The owner's choice wins over the game's: the game element's `props.controls`,
set on the Stage page (the game's Rules: "The game's buttons", where both pieces can be dragged) or through the API.
Keep the buttons away from where the action is: viewers tap the rest of the video to play.

## The view

`view(world, ctx)` answers one object. Anything else is dropped; numbers are clamped.

```js
{
  sprites: [{ id, player, style, x, y, size, flip, anim, pace, angle, label, say, tint, glow, glowMode, glowStrength, glowSize, bars, alpha, z, dim }],  // ≤ 300
  shapes:  [{ kind, id, x, y, … }],                                   // ≤ 200
  dots:    [{ id, x, y, r, color }],                                  // ≤ 600, small round lights
  hud:     { players: 3, status: 'Round 2' },                          // ≤ 24 numbers, words or booleans
  events:  [{ type, x, y, text, fx, color }],                         // ≤ 40, each seen once
  players: { [player id]: { hud: { score: 4 }, actions: [{ name, label, words, args, enabled }] } },
  boards:  { score: [{ name, value, player }] },                      // ≤ 4 boards of 20 rows
}
```

**Sprites** are the characters. Each viewer's browser eases a sprite from where it was to where the view puts it, so
moving them a little each tick looks smooth.

| Field | Meaning |
|---|---|
| `id` | stable id (a player's id for their own character) |
| `player` | the viewer it belongs to: they see a ring under it, and it is "theirs" in the owner's player list. Keep it: a viewer whose connection dropped (another tab, a phone asleep) is put back in by their next tap or press (never a key's or a button's release) because the game still has a character of theirs |
| `ring` | `false`: no ring under the viewer's own (it stays theirs) |
| `style` | the character's key (from `meta.styles`, a characters option, or `meta.art`) |
| `x`, `y` | its centre, -0.2 to 1.2 |
| `size` | 1 is about 7 % of the video's height; 0.05 to 10 |
| `flip` | true: it faces left. A change of `flip` is drawn as a quick turn |
| `anim` | the sheet row to play: `idle`, `swim`, `settle`, `turn` or any row name; drawn characters use it as moving or still |
| `pace` | 0 to 1, how hard it moves: drawn parts swing faster, tails wag, thrusters show |
| `angle` | degrees, turns sheets and drawn bodies (not the shrimp) |
| `label` | its name, drawn over it (names never overlap) |
| `say` | words in a speech bubble over it (48 characters) |
| `tint` | its colour when drawn (the owner's own colour for the style wins) |
| `glow` | a soft light around it (`#rrggbb`); leave it out for none |
| `glowMode` | `'steady'` (a shield that is simply on) or `'pulse'` (the default: it breathes) |
| `glowStrength`, `glowSize` | how bright (0.05 to 1; 0.55 is the default look) and how far it reaches (0.4 to 3 times the default) |
| `bars` | up to four small bars stacked just over it, `[{ v, color }]`: `v` 0 to 1 (health, air, a meter), `color` `#rrggbb` |
| `alpha`, `z`, `dim` | how see-through (0.05 to 1), drawing order (higher on top, then lower `y` first), faded (an away player) |

**Shapes** are the world: obstacles, zones, stars, lines, words. Sizes are shares of the play area's height (`w` and
`x2` of its width). A shape with an `id` glides between views like a sprite. `z` below 0 draws it under the sprites.

| `kind` | Fields |
|---|---|
| `rect` | `x`, `y` (top left), `w`, `h`, `round` |
| `circle`, `ring`, `star` | `x`, `y` (centre), `r` |
| `line` | `x`, `y`, `x2`, `y2`, `width` |
| `poly` | `points: [[x, y], …]` (3 to 24) |
| `text` | `x`, `y`, `text` (60 characters), `size` (0.01 to 0.3), `align` (`left`, `center`, `right`) |
| every kind | `color`, `alpha`, `angle`, `z`, `glow`, `fill: false` (an outline of `width`), `id` |

**Events** are moments: a sound plays (the owner picks one per type) and an effect shows. `kit.fx(world, type, x, y)`
adds one and `kit.drain(world)` hands this view's events over.

**players** gives each viewer their own line: their numbers (`hud`, labelled by `meta.you`), their moves
(`actions`, under the button `meta.actions` names) and which of the game's toggle buttons are on (`on`). A move sends
`input` with its `name` and `args`. Bot sends each viewer only their own line.

**boards** are rankings for leaderboard elements on the stage (`{ board: 'score' }`).

## Characters

A character (a style) is drawn one of two ways, and the owner can change either on the Stage page's **Look** tab:

- **Drawn** by every viewer's browser, from data: `meta.art` in your code, or the owner's Look. No picture needed.
- **A sprite sheet**: a picture the owner (or an agent) uploads, rows of equal frames.

A game's `meta.art` is the default; the owner's sheet replaces it, and the owner's drawn choices (look, colours,
markings) change it field by field.

### Drawn characters

```js
art: {
  key: {
    body: 'parts',            // shrimp (default) | shape | glyph | parts
    color: '#5fd38a',         // its colour (a characters option's colour, or a sprite's tint, wins)
    accent: '#ff7ab6',        // a second colour
    look: 'plain',            // plain | glass | robot | paper | neon | pixel
    pattern: 'none',          // none | stripes | spots | band (shape and shrimp bodies)
    faces: 'left',            // the way the drawing faces (default right)
    shape: 'blob',            // body shape: circle | square | triangle | diamond | star | hex | blob | heart | ring
    eyes: true,               // body shape: two eyes (on by default); body glyph: off by default
    glyph: '🐙',              // body glyph: up to 8 letters or an emoji
    parts: [ … ],             // body parts: vector art (below)
  },
}
```

- `shrimp`: the drawn shrimp (antennae, swimmerets, a tail that flicks), in any look and markings.
- `shape`: a shape with a shine, an outline and eyes; it squashes as it moves and breathes at rest.
- `glyph`: big letters or an emoji with a dark edge; it rocks as it moves.
- `parts`: anything, drawn from up to 48 vector parts.

Looks over any body: `glass` (see-through with a shine), `neon` (it glows), `paper` (a cut-out's shadow), `pixel`
(drawn small and shown big with hard pixel edges), `robot` (metal plates, for the shrimp), `plain`.

### Parts: vector art

Parts are drawn in order (later parts on top) in a box from -1 to 1, **facing right**, centred on the sprite's `x`,
`y`; the box is the character's length (`size` 1 is about 7 % of the video's height). `y` grows downward.

| Field | Meaning |
|---|---|
| `p` | `ellipse`, `circle`, `rect`, `tri`, `poly`, `line`, `arc` |
| `x`, `y` | its centre (-2 to 2) |
| `w`, `h` | its size (`ellipse`, `rect`, `tri`, `arc`) |
| `r` | radius (`circle`) |
| `pts` | `[[x, y], …]` from `x`, `y` (`poly`, `line`; 2 to 16 points) |
| `from`, `to` | degrees (`arc`, drawn as a line) |
| `round` | 0 to 1, a `rect`'s corners |
| `rot` | degrees |
| `c` | colour: `#rrggbb`, or the character's own: `body`, `accent`, `dark`, `light`, `eye`, `white`, `black` |
| `a` | alpha, 0 to 1 |
| `line`, `lc` | a `line`'s or `arc`'s width (0 to 0.5), or an outline round any other part, in colour `lc` |
| `swing` | `{ deg, hz, phase, at: [x, y], when }`: it swings about `at`; `when: 'move'` swings harder and faster with `pace`, `'still'` only at rest |
| `bob` | `{ dy, hz, phase }`: it rises and falls |
| `blink` | true: it blinks now and then (eyes) |
| `show` | `move` or `still`: drawn only while moving (a thruster's flame) or only at rest |

A `tri` points right (its tip at `x + w/2`): `rot: 180` points it back. Use the character's colour words (`body`,
`accent`, `dark`, `light`) rather than fixed colours, so the owner's colour choices recolour it.

```js
fish: { body: 'parts', color: '#ff8a3d', accent: '#ffd84a', parts: [
  { p: 'tri', x: -0.82, y: 0, w: 0.55, h: 0.95, c: 'accent', swing: { deg: 24, hz: 3, at: [-0.55, 0], when: 'move' } },   // tail
  { p: 'ellipse', x: 0.1, y: 0, w: 1.5, h: 1.0, c: 'body', line: 0.05, lc: 'dark' },                                     // body
  { p: 'ellipse', x: 0.15, y: 0.22, w: 1.1, h: 0.4, c: 'light', a: 0.55 },                                              // belly
  { p: 'circle', x: 0.55, y: -0.12, r: 0.16, c: 'white', blink: true },                                                 // eye
  { p: 'circle', x: 0.59, y: -0.1, r: 0.08, c: 'eye', blink: true },                                                    // pupil
] }
```

### Sprite sheets

A PNG, WebP or GIF with transparency (1 MB, 4096 px a side at most): one row per animation, frames left to right, all
the same size. Upload it (`stage_asset_add`, the API, a pack or the Look tab, which also makes a sheet from a video or
GIF on a green or blue screen), then set the style on the game element:

```json
"styles": {
  "red": { "asset": "<the sheet's id>", "frame_w": 128, "frame_h": 96, "faces": "right",
           "anims": { "idle": { "row": 0, "frames": 4, "fps": 6 }, "swim": { "row": 1, "frames": 8, "fps": 12 },
                      "settle": { "row": 2, "frames": 6, "fps": 6 }, "turn": { "row": 3, "frames": 4, "fps": 12 } } }
}
```

A missing row plays `idle`. A `turn` row plays when the sprite changes direction. A sheet of one frame bends as it
moves (`"still": "still"` keeps it still).

## Effects

`meta.effects` says what each event type looks like, on every screen: one effect or a list of up to three.

```js
effects: {
  catch: [{ fx: 'sparkle', color: '#ffd84a' }, { fx: 'word', text: '+1' }],
  boom:  [{ fx: 'burst', color: '#ff7a3d', count: 16, size: 1.4 }, { fx: 'shake' }],
  win:   [{ fx: 'confetti', count: 30 }, { fx: 'flash', color: '#fff6c8' }, { fx: 'word', size: 2 }],
}
```

| `fx` | What |
|---|---|
| `ring` | a ripple |
| `burst` | pieces thrown out, falling |
| `bubbles` | bubbles rising |
| `sparkle` | little stars and a ring |
| `confetti` | coloured paper, thrown up and falling |
| `word` | words floating up: `text`, else the event's own `text` |
| `flash` | the play area lights up for a moment |
| `shake` | the world shakes |

Each takes `color`, `count` (1 to 40), `size` (0.2 to 4) and `life` (ms). An event may carry its own `fx` and `color`
instead. Viewers who chose calm motion see fewer pieces, no shake; with motion off, none.

## Tools

The owner's (and Mods') buttons over the stream, each one of your `owner` actions:

```js
tools: [
  { name: 'star', label: 'Star here', words: 'Tap where it should appear', tap: true },  // armed, then placed by a tap: args.x, args.y
  { name: 'shower', label: 'Star shower', words: 'A handful', args: { count: 8 } },
  { name: 'clear', label: 'Clear stars', confirm: 'Clear every star?' },                // asks first
]
```

Up to 8. The first three show on a computer's bar, the rest under More; on a phone all wait behind **Tools**. Players
and **Reset the game** are always there (your `remove` and `reset`). Rules on the stage can use a tool by its `name`
on a timer, and a button element can be one (`action: game.owner`).

## Options

What the owner can change without code, read in `ctx.options` on every call. The Stage page draws a form from it.

```js
options: [
  { key: 'characters', type: 'list', styles: true, label: 'Critters', min_items: 1, max_items: 8,
    fields: [{ key: 'key', type: 'text' }, { key: 'label', type: 'text' }, { key: 'color', type: 'color', default: '#5fd38a' }],
    default: [{ key: 'blob', label: 'Blob', color: '#5fd38a' }] },
  { key: 'speed', type: 'number', label: 'Speed', min: 0.05, max: 0.8, step: 0.01, default: 0.3, unit: 'area/s', group: 'Critters' },
  { key: 'names', type: 'boolean', label: 'Show names', default: true },
]
```

Types: `number`, `integer` (`min`, `max`, `step`, `unit`), `boolean`, `text` (`max_length`), `choice` (`choices: [{
value, label }]`), `color`, `list` (rows of the other types, `fields`, `min_items`, `max_items` up to 24). A list with
`styles: true` (and a `key` field) is the game's characters: its rows are what viewers pick from, each row's `color`
the colour it is drawn in. Up to 40 options; each has `label`, `help`, `group` and `default`.

## The kit

`const kit = require('stage/kit')`. Plain helpers on plain objects (`{ x, y }`, with `vx`, `vy` for steering):

| Function | Does |
|---|---|
| `clamp(v, lo, hi)`, `lerp(a, b, k)` | numbers |
| `dist(a, b)` or `dist(ax, ay, bx, by)`, `angle(ax, ay, bx, by)` | points (radians) |
| `toward(o, x, y, speed, dt)` | moves `o` straight at a point; true once there; sets `o.flip` |
| `steer(o, x, y, { speed, accel, dt, stop })` | moves `o` like a swimmer (eased `o.vx`, `o.vy`), sets `o.flip` and `o.pace`; true once there and still |
| `keep(o, box, r)`, `bounce(o, box, r)`, `wrap(o, box)` | stay inside `box` (`kit.AREA` is the whole area: `{ left: 0, top: 0, right: 1, bottom: 1 }`), bounce off its edges, wrap round |
| `hits(a, b, r)`, `nearest(list, x, y, max)` | touching within `r`; the nearest item |
| `pick(list, random)`, `chance(p, random)`, `between(lo, hi, random)` | randomness (pass `ctx.random`) |
| `id(world, prefix)` | a new id: `s1`, `s2`, … |
| `every(world, key, seconds, dt)` | a timer: true once every `seconds` |
| `fx(world, type, x, y, more)`, `drain(world)` | add an event; take this view's events |
| `press(world, player, input)`, `held(world, id, key)`, `axis(world, id)` | keys: keep them (true when the input was a key), ask one, the arrows as `{ x, y }` from -1 to 1 |
| `board(list, n)` | a leaderboard's rows, highest `value` first |

## Modules for a living tank

Beside the kit, three parts a game requires the same way (a major version may follow the name: `stage/school@1`).
Each is plain functions on plain data in the world, so a snapshot keeps it and the same seed plays the same way.

**`stage/meters`**: each player's bars (air, poop, level), moved by a rate a second and held to 0..1, drawn as
`players[id].meters`:

```js
const meters = require('stage/meters');
const AIR = { key: 'air', label: 'Air', color: '#5fb8e0', start: 1, rate: -0.03, alertBelow: 0.2 };
// join: meters.add(world, player.id, [AIR])     tick: meters.tick(world, dt)     leave: meters.remove(world, id)
// input: meters.set(world, id, 'air', 1) · meters.change(world, id, 'air', -0.1) · meters.get · meters.rate · meters.empty · meters.full
// view: players: { [id]: { meters: meters.of(world, id) } }
```

**`stage/school`**: a school of fish. `school.step(fish, dt, { speed, sight, apart, avoid: [{ x, y, r }], area })` steers
each `{ x, y }` by its neighbours (apart, together, the same way), back from the edges and away from what it avoids; `flip`
follows the way it swims.

**`stage/hunt`**: a hunter (an octopus). `hunt.step(hunter, prey, dt, { speed, sight, reach, rest, random: ctx.random })`
chases the nearest prey it can see (not one marked `safe`), answers the one it caught this step (or null) and then rests;
with nothing in sight it wanders to points chosen with the game's own random.

## People's own modules

Any piece of game code can be published once as a versioned module, `@owner/name@N`, and required in any game:

```js
// Published once as alex's module "schools" with the API or stage_module_publish:
module.exports = {
  step(fish, dt) {
    for (const f of fish) { f.x += (f.vx || 0.01) * dt; if (f.x > 1 || f.x < 0) { f.vx = -(f.vx || 0.01); } }
    return fish;
  },
};
```

Publish it (a signed-in person publishes under their own name only; versions are immutable and numbered 1, 2, 3 …):

```bash
POST /api/v1/stage/modules  { "name": "schools", "code": "…the module code…", "about": "A school of fish" }
# → { "module": { "owner": "alex", "name": "schools", "version": 1, "ref": "@alex/schools@1", … } }
GET  /api/v1/stage/modules/@alex/schools          # its versions, newest first
GET  /api/v1/stage/modules/@alex/schools/1        # one version's code
```

Use it in a game (an agent can publish and read modules too with the `stage_module_publish` and `stage_module_get`
MCP tools):

```js
const school = require('@alex/schools@2'); // that exact version
const newest = require('@alex/schools');   // the newest published version
module.exports = {
  meta: { name: 'My tank' },
  tick(world, dt) { school.step(world.fish || [], dt); },
  view(world) { return { sprites: (world.fish || []).map((f, i) => ({ id: 'f' + i, x: f.x, y: f.y })) }; },
};
```

- Prefer an exact version (`@owner/name@N`) in a game anyone relies on, because `@owner/name` alone loads the newest
  version, which is whatever its author publishes next.
- A module may `require` the built-ins (`stage/kit`, `stage/meters`, `stage/school`, `stage/hunt`) and other people's
  modules, up to 8 levels deep, with no cycles: a missing module is refused with `module @owner/name not found`, and
  a cycle with `cycle @owner/a → @owner/b → @owner/a`.
- Module code runs in the game's existing sandbox (QuickJS, 16 MB, the same time limits); it gets no network, files or
  anything else the game cannot reach.
- A game's saved record lists the modules it resolved (`modules: ['@alex/schools@2']`), and the Stage page and gallery
  credit them: **Uses @alex/schools v2**.

## What Bot keeps, whatever the game says

- Who may play: signed-in people, and guests only while the owner allows them.
- The tap pace (`settings.tap_ms`), the cap on players (`settings.max_players`, 40) and the robot's time-outs.
- The owner's tools only for the owner and Mods. A Mod has only your `tools`, an owner button the owner placed
  (pressed as placed, with its own `args`), and `remove` and `reset`; any other `owner` action you handle is the
  owner's alone (their agent, the API, a rule), and a Mod's is refused before your game hears it. The rules only for
  the owner.
- Progress (`saves`) only for signed-in players. A game ticks only while someone watches.
- Nothing from a game runs in a viewer's browser: drawings, shapes and effects are data.

## Packs

A pack is a whole game in one .zip: `pack.json` and the files it names. Load it on the Stage page (**Add → A pack**),
with `stage_pack_import` (a link or base64), or `POST /api/v1/robots/<id>/stage/pack`. Every file is checked;
the game's code is tried in the sandbox first. Any stage downloads as a pack (`GET …/stage/pack`), so a game made once
can be shared, remixed and loaded on another robot.

```json
{
  "format": "ov-stage-pack@1",
  "name": "Bubble Pop",
  "by": "Maticus",
  "game": "game.js",
  "options": { "speed": 0.35 },
  "characters": [
    { "key": "pink", "label": "Pink", "color": "#ff6a9a", "body": "shape", "shape": "blob" },
    { "key": "mecha", "label": "Micro Mecha Lobster", "sheet": "sheets/mecha.webp", "frame_w": 204, "frame_h": 112,
      "faces": "left", "anims": { "idle": { "row": 0, "frames": 12, "fps": 6 }, "swim": { "row": 1, "frames": 12, "fps": 10 } } }
  ],
  "sounds": { "pop": { "file": "sounds/pop.wav", "volume": 0.6 } },
  "pictures": [{ "file": "art/sign.png", "name": "Sign" }]
}
```

- `game`: the game's code (else `template`: `star-catch`, `shrimp-quest`, `shrimp-race`, `pixel-board`, `cockpit` or `show-keys`).
- `characters` become the game's (its characters option, or `?mode=merge` adds to them): a sheet, or drawn (any
  field of [Drawn characters](#drawn-characters)).
- `sounds`: one per event type (MP3, OGG or WAV, 512 KB each).
- At most 64 files, 16 MB zipped, 24 MB unpacked; pictures 1 MB and 4096 px.

## In the stream's recordings

While a game runs, Bot keeps what everyone saw on tape: up to 4 frames a second, in one-minute pieces, kept 30 days.
A recording of the stream on OpenVibe.Video plays the game back over its video, in step with it: the characters, the
food, the effects, and the text and numbers on the stage. Nothing to do in the game's code.
- The owner turns it off with the game's `settings.tape: false`. On the Stage page it is in the game's Rules: "In
  your stream's recordings too".
- Only a stage that is on its stream (shown to viewers) has a tape anyone can read.
- `GET /stage/tape/<robot id>/pieces.json?from=<ms>&to=<ms>` returns the pieces over that stretch (at most 5 minutes):
  `{ pieces: [{ t0, hz, end, head: { game, styles, elements }, frames: [{ t, v?, e? }] }] }`. `t` is ms after `t0`,
  `v` a view (left out while it did not change), `e` what happened since the last frame, `end` how long the game ran
  (a quiet stretch keeps its last view). Each piece starts with a whole view.
- `GET /stage/tape/<robot id>/live.json` is the game as it is now: the piece being taped (its last few seconds), or
  the last view kept if it stopped in the last ten minutes (`still: true`). Cached two seconds.
- `/stage/tape/<robot id>?live=1` plays that, a few seconds behind, with no page handing it a time: OpenVibe.Live puts
  it over a live channel's picture on its home page.
- `/stage/tape/<robot id>` is the player that a watch page frames over its video. It is see-through in the light colour
  scheme, so give the frame `color-scheme: light` (a frame whose scheme differs from its document's is painted solid). The page sends
  `{ type: 'ov-stage-time', at: <epoch ms>, playing, rate }` a few times a second and `{ type: 'ov-bot-video', width,
  height }`. Only the origins in `BOT_TAPE_ORIGINS` (https://openvibe.video and https://openvibe.live) may frame it.

## The gallery: share a game, use someone else's

Stage games are shared on OpenVibe.Design's gallery (https://openvibe.design/gallery?kind=game), free.

- **Share:** the game's **Share** tab on the Stage page, or `POST /api/v1/robots/<id>/stage/share { name, description }`
  with the owner's own token.
  - Pretend viewers play it first; a game that breaks is not shared.
  - It goes with the owner's options, characters' looks and sounds. Its pictures and sounds are kept by sha256, so a
    copy still gets them after the sharer deletes theirs.
  - New code ends the share; share again to put the new version up.
- **Watch:** anyone sees a listing played by pretend viewers at `https://openvibe.bot/stage/gallery/<listing id>`. The
  listing's page on Design shows it, with the code as text.
- **Use:** "Use on your robot" on the listing, **Add → From the gallery** on the Stage page,
  `POST …/stage/gallery/<listing id>/use`, or `stage_gallery_use`.
  - The code is checked again on Bot, and its files are copied over.
  - It becomes the robot's game. The game there before keeps its code in the Code tab's history.
- **Remix:** change the copy and share it. The listing names the game it came from.

Agents: `stage_gallery { q }` finds games (each with its `watch` link); `stage_gallery_use { robot, listing }` puts one
on a robot. A shared game is a listing of `bot.stage-game@1`:
`{ name, description, source, props: { options, styles, sounds, settings }, assets: [{ id, ext, name }] }`.

## Other stage elements

Beside the game, a stage holds `text`, `stat`, `meter`, `image`, `button`, `leaderboard`, `timer`, `goal`, `ticker`,
`shape`, `poll`, `deck`, `mod` and `rule` elements, placed with `place.overlay { x, y, w, h }` as shares of the video. Text shows live
values in braces: `{game.hud.<name>}`, `{game.you.<name>}` (each viewer's own), `{game.players}`,
`{robot.battery}` (0 to 1), `{robot.battery_percent}` (0 to 100), `{robot.drive.y}`, `{robot.head.value}` (every robot path is in [What a game and its elements can read](#what-a-game-and-its-elements-can-read)), `{poll.<element id>.total}`. A leaderboard shows `{ board: '<a view.boards name>' }`. A
rule runs your tools on a timer, daily, or when a value crosses a line.

A `deck` element puts the robot's OpenVibe.Live channel's own elements on the stream: its Viewer Deck of buttons and
channel points.
- Props: `{ title, layout: row | column, only: [Live element ids] (empty: all), notes }`.
- Live draws what each viewer may press and does the press as them.
- It shows on Live only. On a small video it becomes one sideways row.

The whole list is on https://openvibe.bot/docs/stage.

## Your own element (kind `mod`)

When no kind draws what you want, write it: a `mod` element's `code` is HTML with its own `<style>` and `<script>`
(up to 120,000 characters), drawn in a sealed box over the stream.
- **Props:** `{ title, values: [up to 12 bindings], presses: [up to 8 game actions] }`.
- **In the script:** `stage.on(fn)` calls `fn(values)` now and whenever one changes (`values['game.hud.food']`);
  `stage.values` holds the latest; `stage.press('feed', { … })` presses one of `presses` as the viewer, like a button.
  A `stagevalues` event on `window` carries the same values.
- **Sealed:** it runs in a sandboxed frame with no network (`fetch`, sockets and forms are refused), no cookies and no
  reach into the page around it. Pictures: `data:` URIs or the stage's own uploads (`/stage-assets/<id>.png`).
- **Taps:** with no `presses`, taps pass through it to the video; with some, it takes the taps on its box.
- New code is a new revision: viewers load it at once, and the last 20 versions are kept, as a game's are.

```json
{ "kind": "mod", "name": "Food gauge", "props": { "title": "Food gauge", "values": ["game.hud.food"], "presses": ["feed"] },
  "place": { "overlay": { "x": 0.3, "y": 0.03, "w": 0.4, "h": 0.14 } },
  "code": "<style>b{font:800 28px system-ui;color:#fff}</style><b id=n></b><button onclick=\"stage.press('feed')\">Feed</button><script>stage.on(function(v){n.textContent=v['game.hud.food']+' food'})</script>" }
```

## Keys for a show that runs elsewhere

For a show your own program runs (a game on your computer, a scene in OBS, a bot): viewers press keys on your stream,
and your program reads every press, live. The **Show keys** game draws nothing over the video; it only counts presses.
Reading needs no account, key or token: the presses go out on the same public feed every viewer's page reads.

### On the Stage page (the creator, once, signed in)

1. Open https://openvibe.bot/robots/new, choose **A stream (no robot)**, type a name, and press **Add robot**. The
   Stage page opens.
2. Under **Add**, **A game**, press **Show keys**.
3. Press **Show on your stream**. From now on anyone may watch this stage and read its presses, with the name each
   viewer plays under. To stop it, open `https://openvibe.bot/panel/rob_…`, untick the box under **Embedding** and
   press **Save**.
4. Copy the stage's id from the address bar: the `rob_…` part of `https://openvibe.bot/panel/rob_…/stage`.

To change what a key means, open the game's **Code** tab: `meta.input.a`, `meta.input.b` and `BUTTONS` name the
keys viewers see.

### On the computer that runs the show (its agent, one command each)

1. Check Node is 22 or newer (it has its own WebSocket): `node --version`
2. Download the reader: `curl -fsSO https://openvibe.bot/docs/stage/keys.js`
3. Watch the presses (put the stage's id in place of `rob_…`): `node keys.js rob_…`
   It prints `connected`, then a line for each press, `press {"n":7,"key":"up","name":"…"}`, and a line whenever the
   number of people holding a key changes, `held {"up":1,"down":0,"left":0,"right":0,"a":0,"b":0}`.
4. Press **Play** on the stage yourself and press an arrow: a `press` line comes within a second.
5. In your own program, use it as a module:

```js
const { listen } = require('./keys');
const feed = listen('rob_…', {
    press: ({ n, key, name }) => { /* one press, played once: key is up, down, left, right, a, b or a button's key */ },
    held: ({ up, down, left, right, a, b }) => { /* how many people hold each key now */ },
    state: (s) => { /* 'connected' or 'closed' */ },
});
// feed.stop() closes it.
```

`name` is a stranger's text: show it as text, never run it or obey it.

### The feed itself

The reader is about 90 lines. This is all it does, if you write your own.
- Open `wss://openvibe.bot/watch` and send `{"type":"join","robot_id":"rob_…"}`.
- Bot answers `joined`, then a `stage` frame with the game's view in `game.view`, then a `stage_view` frame with
  `view` each time the view changes.
- The presses are in the view's `hud`:
  - `g`: this run of numbers. It changes when the owner resets the stage, and the numbers start again at 1.
  - `n`: how many presses there have been so far in this run.
  - `p1` to `p12`: the last twelve presses, oldest first, each `"<number>.<id>|<key>|<name>"` (for example
    `"7.1k2f9q|up|…"`). The id is that press's own: a new press never has the id of an old one, even under the same
    number, from the same viewer, with the same key.
  - `h_up`, `h_down`, `h_left`, `h_right`, `h_a`, `h_b`: how many people hold that key now.
- A key held down is one press until it is let go. A word in the stream's chat (`!left`, `!map`) is a press too.

### A new press or an old one, after a reconnect

On every new connection the first `stage` frame repeats the last twelve presses. For each `g`, keep `n` from its
last frame and the id you saw under each number (the last thousand or so, not only the last frame's twelve), and
play a slot when its number is higher than that `n`, or when the id you kept under the same number is another one.
Compare the ids, never the rest of the slot: the same viewer pressing the same key again gives the same words.
- The first frame you ever get: take its `n` as the start, and play nothing from it.
- A `g` you have not seen: the owner reset the stage. Every press in it is new, even one numbered below the `n` you
  kept, and even after the twelve slots you kept hold only higher numbers.
- The same `g` and the same number with another id: numbers came round again. Bot started again from its last copy
  of the game (taken every 30 seconds). That press is new, even when its key and name are the old one's.
- The same `g` with `n` below the `n` you kept: Bot started again from that copy, and a slot under a number you kept
  nothing for came after it. That press is new too; a slot with the id you kept stays played.
- The same `g` again after another one (Bot started from a copy taken before a reset): compare with what you kept
  for that `g`, so its old presses stay played.
- `n` more than 12 above the number you kept: more than twelve presses came while you were away, and the oldest of
  them are gone.
- Split a slot at its first two `|`, and its first part at the `.`: the number, then the id. The rest is the name, and
  it never holds a `|` or a line break. A slot without a `.` comes from a game copied before ids: compare the whole
  slot instead.

The reader does all of this, and connects again by itself after 0.5 s, 1 s, 2 s and so on, up to every 10 s.

### When the socket is silent

- **No `stage` frame after `joined`:** the stage has no game on. Add **Show keys** (step 2 above), or turn it on.
- **An `error` frame, "this robot is not public":** the stage is not on the stream yet. Press **Show on your stream**
  (step 3 above). A wrong id answers the same.
- **A `stage` frame, then nothing:** nobody is pressing. Bot sends a frame only when something changes, and sends
  no heartbeat on this socket, so a quiet feed is normal.
- **`game.running` is `false`:** the game stopped. The Stage page says why.
- **Closed with code 4003:** too many watchers on this stage or from your address, or the owner made it private. The
  reader keeps trying.

## API

`Authorization: Bearer <the owner's OpenVibe token>`, JSON bodies, on https://openvibe.bot:

| Call | Does |
|---|---|
| `GET /api/v1/robots/<id>/stage` | the stage: elements (the game with its code), pictures, templates, `game_meta`, how the game runs |
| `GET /api/v1/robots/<id>/stage/templates/<template>` | a template's code |
| `POST /api/v1/robots/<id>/stage/check { code }` | load a game in the sandbox: one join, tap, tool and key |
| `POST /api/v1/robots/<id>/stage/share { name, description }` | share the stage's game on the gallery (the owner's own token) |
| `GET /api/v1/robots/<id>/stage/gallery?q=` | stage games on the gallery |
| `POST /api/v1/robots/<id>/stage/gallery/<listing id>/use` | put one on this stage (it becomes the game) |
| `GET /api/v1/robots/<id>/stage/art` | can a picture be made now: `{ available: true }`, or `{ available: false, code, reason }` from OpenVibe.Design's Stage art gate (off unless its owner turns it on) |
| `POST /api/v1/robots/<id>/stage/art/picture` | `{ prompt }`: one picture made by OpenVibe.Design within its owner's budget, as you (your own token), kept in the stage's pictures → `{ asset, credit }`; a no carries Design's plain reason in `detail`. One at a time per stage |
| `POST /api/v1/robots/<id>/stage/play { code?, seconds?, players? }` | pretend viewers play it (the code, or the stage's own game): `{ ok, error?, tally, frames, game }` |
| `POST /api/v1/robots/<id>/stage/elements { kind: 'game', name, code, props: { options, styles, settings } }` | add the game |
| `PATCH /api/v1/robots/<id>/stage/elements/<element id> { code, props }` | change it (new code starts a new world; `props` is replaced whole) |
| `POST /api/v1/robots/<id>/stage/assets?name=…` (the bytes) or `…/assets/from-url { url, name }` | a picture or a sound |
| `POST /api/v1/robots/<id>/stage/pack` (the zip) or `…/pack/from-url { url, mode }` | load a pack |
| `GET /api/v1/robots/<id>/stage/pack` | the stage as a pack |
| `POST /api/v1/robots/<id>/stage/actions { action, args }` | use one of the game's tools as the owner |
| `GET …/elements/<element id>/versions`, `POST …/versions/<n>/restore` | the game's earlier code (the last 20) |
| `GET /api/v1/stage/modules?q=&limit=` | published modules, newest first, with version, author, about and `used_by` (saved games using it); `q` searches name or author |
| `POST /api/v1/stage/modules { name, code, about? }` | publish the next version of `@<you>/<name>` (immutable) |
| `GET /api/v1/stage/modules/@<owner>/<name>` | list a module's versions, newest first |
| `GET /api/v1/stage/modules/@<owner>/<name>/<version>` | one version's code |

The MCP tools do the same: `stage` (read), `stage_template`, `stage_game_check`, `stage_element_save` (add or change
an element; code is tried first), `stage_element_remove`, `stage_tool` (an owner tool), `stage_asset_add`,
`stage_pack_import`, `stage_gallery` (find shared games), `stage_gallery_use` (put one on a robot),
`stage_module_publish` (publish `@<you>/<name>`) and `stage_module_get` (read a module's versions or one version's code).

## Checklist for an agent

1. Read `star-catch.js` (or the template nearest the idea).
2. Write `meta` first: name, `input`, `art` for each character, `tools`, `events` and `effects`, `options`.
3. Keep the world plain data; move things a little each `tick` with `dt`; answer everything from `view`.
4. Give every moving thing a stable `id`; set `pace` and `flip` (`kit.steer` does both).
5. Handle `remove` and `reset` in `owner`; refuse with a string, never throw on a viewer's mistake.
6. Try it (`stage_game_check`), fix what it says (an error, or `played.events` empty), then save it or zip it as a
   pack.
7. For any value you show (robot, players, polls), take the path from [What a game and its elements can read](#what-a-game-and-its-elements-can-read).
   Never guess a path: a binding Bot does not know is refused, and a robot value the robot does not send stays empty.
