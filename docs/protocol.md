# OpenVibe.Bot — the device and control protocol

Everything here is exactly what `server/realtime.js` implements today; the device agent job builds
against this document. Three WebSockets share one hub:

- `wss://openvibe.bot/device` — one **outbound** connection per device (ADR-043 decision 4). It works
  behind any home router and on an ESP32; video goes separately over WHIP to OpenRestream.
- `wss://openvibe.bot/control` — operators (a signed-in person, or a service acting for one).
- `wss://openvibe.bot/watch` — anyone, read-only: the public state of a robot whose owner allows embedding
  (§2.1, the embeddable panel).

Every frame is JSON with three envelope fields on **every** message:

```json
{ "v": 1, "seq": 7, "ts": 1738065600000, "type": "…" }
```

`seq` is a per-connection monotonic counter (each side numbers its own frames); `ts` is epoch
milliseconds. Unknown `type`s are answered with an `error` and otherwise ignored.

---

## 1. `/device` — the device WebSocket

### Authentication

The upgrade carries `Authorization: Bearer <device credential>` — **never** a query string (a
credential in `?credential=` is ignored and the socket stays unpaired). A bad or revoked credential
closes the socket with code **4002**. A device that has no credential yet connects **without** the
header; such a socket may only send `pair` until it is answered (anything else → `error`
`bot.not_paired`). One socket per device: a second connection replaces the first (close code **4000**),
so a reconnecting agent cannot be shadowed by a stale socket. When Bot restarts (a deploy: it is back within about a
second) it closes every socket with **1012** (Service Restart, reason `restarting: reconnect now`). A device or panel
reconnects at once on 1012, 1001, 1006 and any other close it did not ask for, then backs off (0.5 s, 1 s, 2 s … at most
30 s) and keeps trying for as long as it runs; only **4000** (replaced by a newer socket) and an auth refusal stop it.

**Pairing authority** (`BOT_PAIRING_AUTHORITY`, `bot` by default, or `network`). With `network` the
pairing code is minted by OpenVibe.Network (Bot calls `POST /internal/link-pairings` with its own service
token, `{owner: {kind: 'user', subject}, ref: <robot id>}`) and Bot stores none; the installer command
carries `--network <Network URL> --pairing pair_… --code XXXX-XXXX` (plus `--driver <kind>`, as below), and the machine pairs on Network and
connects with a node token (below). The `pair` frame is then answered `error` `bot.pairing_moved` (its
`detail` names the Network URL) and the socket stays unpaired. Devices that already hold a Bot credential
keep connecting with it either way.

**The installer command** is `curl -fsSL <BOT_INSTALLER_URL> | sh -s -- --robot rob_… --code XXXX-XXXX` (or the
Network form above), plus `--driver adeept`, `adeept-mecanum` or `cozmo` for the `adeept.adr036`,
`adeept.adr036.mecanum` and `cozmo` profiles; any other profile gets no `--driver` (the installer's dry-run
`none`). `GET /install` answers a 302 to `BOT_INSTALLER_SOURCE_URL` (OpenVibe Link's `install/install.sh`).

**A Network-paired machine** (a node principal `lnk_…`, paired on OpenVibe.Network for one of its
owner's robots) carries `Authorization: Bearer <node token>` instead: a Network JWT with `actor_type`
`node`, `sub` `link:lnk_…` and audience `openvibe.bot`. Bot binds it to a device on first use (from
Network's record: the robot the machine was paired for, which must be one of the principal's owner's
robots, and the principal must be `active`), then speaks first exactly as for a credential — `hello`,
`config` — with **no** `paired` frame. A refused node token, or a principal Bot will not bind (revoked,
paired for another service, for someone else's robot, or revoked here), closes the socket with **4002**.
A node token lives 300 s: the machine sends `reauth` with a fresh one before it expires; with no valid
`reauth` within 330 s of the last token Bot closes the socket with **4002**. Any other Bearer is a device
credential, as above.

Frames sent while authentication is still in progress — right after an upgrade that carries the
header, or after `pair` until it is answered — are **kept** and handled in arrival order once it
completes (after `hello` and `config`), so a device may send its first `status` and its Stop report
straight after the upgrade. They are never answered `bot.not_paired`. If the credential is refused
they are discarded with the socket; after a refused `pair` they are answered as on an unpaired socket.
At most 64 frames wait; any more are answered `error` `bot.not_ready`.

### Server → device

| type | fields (besides v, seq, ts) | when |
|---|---|---|
| `paired` | `device_id, credential, publish_key, whip_url, robot_ids, profile_id, profile` | the answer to `pair`; `credential`/`publish_key`/`whip_url` are shown **once**; without OpenRestream configured `video: "not_configured"` instead of `publish_key`/`whip_url` |
| `hello` | `session_id, device_id, robot_ids, server_time` | on every authenticated connection |
| `config` | `heartbeat_ms, limits, allowed_commands, estop_latched` | right after `hello`, and again whenever the owner changes the robot's limits (or `allow` lists). `estop_latched` is a legacy field: Bot always sends `false` and no longer latches anything |
| `command` | `id, kind, value, deadline_ms, operator{subject,role}, robot_id, provenance?` | an operator's command passed the gate; `provenance` is present on `headlight` |
| `heartbeat_ack` | `echo, t, server_time` | the answer to `heartbeat`; `echo` is the heartbeat's `t` (or `null`), so the device computes RTT, and `t` repeats a finite `t` (device ms) unchanged — the field OpenVibe Link reads. The envelope `seq` is Bot's own counter and never echoes the device's |
| `rotate` | — | the owner forced a rotation of a Network-paired machine (`POST /devices/:id/rotate`); the machine rotates its credential with Network itself |
| `error` | `code, detail` | a frame the server refused |

### Device → server

| type | fields (besides v, seq, ts) | notes |
|---|---|---|
| `pair` | `robot, code, agent_version, device_kind, drivers[], capabilities{}, name` | the one-time pairing code; `robot` (from the installer command / QR) attributes a wrong try to that robot's code. With `BOT_PAIRING_AUTHORITY=network` → `error` `bot.pairing_moved` |
| `heartbeat` | `t, rtt_ms` | every `heartbeat_ms` (1 s); `t` is the device's send time in unix ms (a finite number), returned as both `heartbeat_ack.echo` and `heartbeat_ack.t`; `rtt_ms` is the device's own measured latency |
| `telemetry` | `battery, voltage, sensors{}, events[]?, …` | at most 2 Hz; extra frames are dropped — except a frame with a non-empty `events` array (a fault, a bump, low battery), which is always delivered and does not count against the samples' window. `battery` is either a 0..1 fraction or an object `{volts, percent}` with `percent` 0..100 (as OpenVibe Link sends it); `robot_state.battery` is always the fraction 0..1 (or `null`), while `robot_state.telemetry` keeps the raw frame. `sensors` carries a device's own keys and small objects; the LOOI phone app may send `compass` (`{"heading": 212}`, degrees), `gyro` (`{"x": 0, "y": 0, "z": 0}`), `tilt` (`{"pitch": 0, "roll": 0}`) and `rssi` (Wi-Fi RSSI, dBm), exposed to watchers only when the profile declares a matching `telemetry` widget (`sensor.compass`, `sensor.gyro`, `sensor.tilt`, `sensor.signal`; `SENSOR_KEYS` maps `signal` to `rssi`). `sensors.p7_battery` may carry `{ pct, at, unverified }`: `at` is an ISO time or epoch ms and `unverified: true` means the reading was taken at connect. `sensors.p7_commander` is the tray's own view `{ subject, role, channel, at }`: `role` is owner, mod or operator, `channel` is drive, head or headlight, and `at` is an ISO time or epoch ms no more than 5 s ahead of Bot's clock; anything else is ignored |
| `status` | `firmware, capabilities, faults[], estop_latched, device_kind?, drivers[]?, agent_version?` | on connect and on change. See below. `estop_latched` is a legacy field and is not read |
| `reauth` | `token` | a Network-paired machine only: a fresh node token for the same principal, before the last one expires (300 s); a refused one is answered `error` `bot.reauth_refused` and moves nothing |
| `ack` | `id, data?` | a command ran (or, keyed by a job id, a job was accepted: §1.2); `data` is a computer command's answer or a headlight's `{stage, admitted}` |
| `nack` | `id, fault_code` | a command (or a job, §1.2) was refused on the device |
| `estop_state` | `latched, by, at, robot_id?, local_stop?, reason?` | the old name of a machine's own Stop report; accepted, never latched or gated (Bot keeps only the last `latched` for the machines view's `voice.listening`). `robot_id` omitted = every robot the device serves; `local_stop: true` = held on the machine itself. See below |

`kind` is one of `drive`, `actuator`, `ptz`, `say`, `display`, `button`, `point`, `headlight` and `halt`, and a
device only ever gets the kinds its robot's profile declares (§1.1) or a custom action it declares in
`mapping.actions`, with values in the shapes and ranges declared there.
`deadline_ms` is an absolute epoch-ms instant and is present on the motion kinds (`drive`, `actuator`, `ptz`), on a
held `button`, and on `headlight` (which is not motion and never renews a motion deadline): the device **must** stop
the motors at that instant if no newer command arrived, and on every disconnect or crash path, without asking the
network. `halt` (value `{}`, no deadline) stops everything at once and always passes the gate.

**Headlights** (`headlight`, LOOI; `{ "on": true|false }`, explicit and never a toggle) are the owner's and People
Operators' only, never an anonymous viewer, a plain watcher or the queue. Bot mints the trusted fields itself, never
from the browser: `operator {subject, role}`, `turn_epoch`, an original lifetime of 300 ms, a `deadline_ms` of at most
250 ms, and `provenance { session, seq, issued_at_ms, expires_at_ms, clock_uncertainty_ms }` (the hello's session id,
this frame's seq and ts, the 300 ms expiry, and Bot's last measured device round trip). OpenVibe Link checks them
against the frame, keeps at least 200 ms of the original lifetime on receipt, and gives the driver the note's
envelope with `expires_at_mono_ns` on its shared clock. An `ack` with `data {stage:"headlight_pending", admitted:true}`
means accepted, **not confirmed**; `{stage:"headlight_refused", admitted:false}` means busy or rate-limited and the
panel keeps its displayed state; a `nack` is a rejection. `sensors.p7_headlight` telemetry carries
`{ commanded: true|false|null, pending, physical_state_verified: false }`: the panel's On/Off/Unknown is commanded
state only. At most two are accepted per rolling second, shared with the owner's local controls; nothing retries
automatically.

Bot sends a `halt` of its own when a `queue` robot's turn ends — the turn ran out, or its holder left —
before the next person's first command can pass the gate, so a held button, a drive still inside its
deadline or firmware that keeps going on its own never carries into the next turn. Its `operator` is
`{ "subject": null, "role": "system" }`; the device acks it like any command. A waiting person leaving
sends none. The same halt goes out when the owner or an operator takes over a turn (below).

**What the order guarantees, and what it does not.** Frames on one device connection arrive in the order
Bot sent them (one WebSocket), and OpenVibe Link handles them in that order. Two things follow:
- **Nothing decided under a turn follows that turn's halt.** Bot ends a turn and sends its halt in one
  synchronous step that also moves the robot's control epoch. A queue driver's command whose gate decision
  began before that step is refused (`bot.not_your_turn`) at the moment it would be sent, with no await between
  the check and the send. So on the wire, everything authorised under turn N precedes N's halt.
- **Lateness is bounded by the deadline.** Every motion command carries `deadline_ms` on Bot's clock, at
  most the robot's `max_command_ms` away. Link compares it with its estimate of Bot's clock on arrival, nacks
  a late one (`expired`) before any driver sees it, and gives a driver only the time left.

Across a reconnect nothing is replayed. Bot never queues commands for an offline device ("commands are never
queued"), `seq` starts again on each connection, and the device sees only server-minted command ids (Link
answers a repeated id from its dedup cache instead of running it again). A command in flight when the
socket drops is lost, and its operator gets `expired`.

**`turn_epoch`** (contracts 0.213.0) is the robot's control epoch, in milliseconds on Bot's clock, so it keeps rising
across a Bot restart:
- It moves when a turn ends, is left or is taken over. The halt for that change carries the new value, and every
  command carries the epoch current when it is sent. An owner's command right after a takeover carries the epoch its
  halt moved to.
- OpenVibe Link (Link#55) keeps the newest epoch a halt carried per robot, nacks `expired` any command older than it,
  and passes the epoch to drivers (`cmd.turn_epoch`), so a driver can check it too.
- It is absent until a robot's first turn change since Bot started. A command without it runs as before.

Bot's `seq` and `ts` are not passed to drivers: `seq` restarts on each connection and orders only that connection.

**Owner takeover.** When the owner or an operator sends a command to a `queue` robot while someone holds
the turn:
- Bot pauses that turn: the turn's clock stops.
- Bot sends its halt (audited `{ reason: "owner_takeover", turn_of }`), and the owner's or operator's command
  goes after it.
- The paused holder's commands are refused `bot.owner_control`, and waiting people stay in line.
- The turn resumes 15 s after their last command, or at once when they send `give_back` on `/control`. Its end
  moves on by the paused time.

**Crowd control** (`access_policy: "crowd"`, set through the API; plan §H2). Everyone signed in who joins and is
not the owner, a Mod or an Operator gets the role `crowd`:
- A crowd member's `drive` never reaches the device. It is an input for the robot's mixer, answered
  `command_result` `{ result: "mixed", steering: <people> }`. Any other kind is refused `bot.crowd_drive_only`
  (no halt: stopping is the owner's, a Mod's or an Operator's).
- While anyone has steered recently, Bot mixes the inputs every 250 ms (`server/crowd/mixers.js`). The style is
  `tug` (the average), `last` (the freshest input) or `mixed` (both, halved; the default). The viewer cap is a
  fraction of each axis, 0.5 by default. All of these live in `limits.crowd` (`style`, `window_ms`, `cap`).
- The mix goes to the device as one `drive` with `operator.role: "crowd"` and a 300 ms deadline. It passes the same
  gate as an operator's command, so the owner's limits, cooldown and sole control apply; sole control given to
  anyone stops the crowd.
- When the owner, a Mod or an Operator drives, the crowd waits one second. When nobody steers, nothing is sent and
  the robot stops at its deadline.
- The audit keeps one crowd row a second per robot and result, not one per tick.
- Every panel and watcher of the robot gets `crowd_tick` (`bot.crowd-tick@1`, contracts 0.449.0) at most twice a
  second while anyone steers: `people`, the crowd's `pull` per axis, `style`, `override` (`{ role }` of whoever
  drives over the crowd, or null) and `paused`. It names no person.

**Roles on the wire.** A command's `operator.role` is the role Bot's gate decided: `owner`, `mod`, `operator`, `queue`
(a signed-in person holding a turn), `crowd` (the crowd's one mixed drive) or `system` (Bot's own halt). A profile may
rename a role for its driver in `mapping.wire_roles`: LOOI's phone app knows no `queue`, so a turn holder reaches it as
`{ "subject": "usr_…", "role": "operator", "via": "queue", "turn": true }`. Bot's audit keeps the role it decided. Never
`viewer` or a guest: they are refused at the gate and nothing reaches the device.

**Robot settings** (`setting`, LOOI's speed stage, mode, head speed and spin limit; declared in the profile's open
`mapping.settings`, the contract keeping `commands` closed). The value is `{ "name": "speed_stage", "value": 48 }`, one of
the setting's declared `options`, or `{ "name": "yaw_center" }` for an action (`action: true`). Only the owner and Mods
may send one (`bot.command_not_allowed` "Only the owner and Mods change the robot's settings" for anyone else), and an
option in the setting's `owner_only` only the owner (`bot.owner_only`: LOOI's spin limit Off). It is not motion: no
deadline, and it never renews a lease. **It is a request**: the robot checks it, answers `ack` or `nack` with a
`fault_code` and an optional `message` (shown on the panel as it is), and reports what is really in effect (below). A
setting is sent as `kind: "setting"`, which `config.allowed_commands` lists for the owner.

**The robot's report** (the profile's `mapping.state`: LOOI reads `status.capabilities.looi_bridge`, then
`telemetry.sensors.looi_bridge`, later paths winning). Bot reads these fields from it, in any case and with these names:
`armed`, `stop_latched` (or `estop_latched`, `local_stop`; else the status frame's own `estop_latched`),
`operators_allowed`, `ble` (`ready`/`connected` or `disconnected`), `orientation` (`portrait`/`landscape`),
`yaw_from_center` (degrees), `yaw_center_set`, and each setting by its name (`mode: "DRIVE_AND_HEAD"` is the option
`drive_and_head`, `speed_stage: "24"` is `24`). Every panel and watcher gets it as `robot_state.state.ready`:
`{ reported, why, armed, stop, remote, link, settings, yaw_from_center, yaw_center_set, orientation }`, where `why` is null
when a remote driver can move the robot, else `offline`, `stop`, `link_down`, `not_armed` or `remote_off`. It names no
person. The panel shows why the robot waits before anyone presses, and marks a setting as waiting until the report shows it.

**A queue waits for its robot.** While a `queue` robot's report says it cannot move (`why` above: not armed, its STOP,
remote driving off, its link down, or its device gone), the turn in progress pauses with its clock stopped
(`robot_state.queue.paused` `{ by: "robot", why, words, since }`; the holder's commands are refused
`bot.robot_not_ready`), no new turn starts (`queue.held` `{ why, words }`), and the paused time is added to the turn when
the robot is ready again.

**The line from outside the panel**: `POST /api/v1/robots/:id/queue/join` and `…/queue/leave` (the person, or a
service acting for them with `bot.robot.control` and `X-OV-Subject`, as Live forwards a channel chat's `!drive`) put a
signed-in person in a `queue` robot's line or take them out, and answer `{ robot_id, queue }`, their own view of it.
Another policy answers `409 bot.not_a_queue`; no person, `401 bot.sign_in`.

**The fast lane** (`limits.lane_followers`, `limits.lane_subscribers`, the owner's switches): a person who follows the
owner's channel (Network, `network.follows.read`) joins the line in lane 1, a subscriber (Billing's entitlement check)
in lane 2, anyone else and every guest in lane 0. The next turn goes to the highest lane, then the earliest to join; a
person's `queue.position` counts those ahead of them that way and `queue.lane` says theirs. A read that fails is lane 0.

**A turn's top speed** (`limits.turn_speed`, a share 0.1–1 of the robot's own limits; `limits.guest_speed` for guests,
else the turn's): the gate clamps a turn holder's drive to it before the robot's own stage or ceiling applies. The owner,
Mods and Operators always drive at the robot's full limits.

**"Your turn"** (11-23): when someone signed in gets their turn and joined the line more than 5 s before, Bot pushes
them a Network notification as app bot (`network.notifications.push`; type `ROBOT_TURN`, the robot's panel as its link),
so a person who switched tabs does not miss it. Never a guest's. The line's turns are also events,
`bot.turn.started` `{ robot_id, owner, ends_at, guest, waiting }` and `bot.turn.ended` `{ robot_id, owner, reason:
turn_ended|turn_left, guest, presses_used }` (contracts 0.453.0), on OpenVibe.Events and the owner's webhooks. Neither
names the person.

**The device that drives**: when two devices of a robot are online, commands go to the newest to connect (a phone that
took over from an old computer still paired), and the owner's Devices card marks it. A simulator drives only when no real
device is online.

**The owner's caps on the robot** (`config.role_caps`, contracts 0.454.0): for whoever holds a turn (`operator.turn:
true`) and for guests (a `gst_` subject), `{ max_speed?, settings? }`: the turn's top speed (the gate already applies
it) and, for a profile setting marked `cap` (LOOI's speed stage), its highest option the owner chose on the Taking
turns card. The robot clamps those drivers to it (LOOI: a turn at stage 96 with a cap of 48 drives at 48). Sent with
config and again at once when the owner changes it. A robot may say it holds them in its status (`role_caps_applied`, LOOI app 0.2.20: `true` /
`false`, or the caps it applied in `role_caps`'s shape); the panel's robot card shows the cap, green once the robot
says it holds it and "waiting for the robot" while it says it does not. LOOI's `sensors.p7_head` carries the head's pose in `value`
(0–255) beside `orientation` (portrait or landscape) and the active range; the panel shows it under the head slider.

**A turn's presses** (`limits.turn_budget`, 50 by default; the owner sets it with the turn's length on the robot's page):
the buttons and clicks on the video a turn may send. Driving and the head never count (a held stick resends every
150 ms, which spent 50 commands in about 7 s): the turn's length (`limits.turn_ms`, 60 s by default) bounds them. A spent
turn is refused `bot.turn_budget` for presses only.

`status` of a Network-paired machine also says what it is: `device_kind` (`onboard` \| `bridge` \|
`server`), `drivers` (an array of strings), `capabilities` (an object) and `agent_version` (a string of at
most 40 characters), each optional. Bot stores them on the device row when they differ from it (the row
starts as `onboard`, no drivers, `{}`, no version); if any of them is invalid the frame is answered `error`
`bot.bad_frame` and the row is left unchanged. For a credential device these fields are not stored: what
it declared at pairing stays.

`config.limits` are the **effective** limits — the owner's (`PATCH /robots/:id` `limits`) clamped by the
profile's — as `{ max_speed, max_turn, max_command_ms, heartbeat_ms }`, the same numbers the gate clamps
with; `allowed_commands` is what the owner may send: the profile's kinds, cut by the owner's allowlist,
always with `halt`. Both are re-sent to the connected device the moment the owner changes the limits.

`whip_url` is where the device publishes its camera: OpenRestream's WHIP ingest (`POST`, RFC 9725, body
`application/sdp`) at `<BOT_WHIP_BASE>/<publish_key>`, any trailing slash on the base trimmed. It is built
from the device's own publish key (never the owner's stream key), so it is a secret like the key: returned
only by `pair` / `POST /pair` and by a rotation (which issues a new key, so a new URL), never by a read.
With `BOT_WHIP_BASE` unset or empty the field is left out of the answer entirely and the device runs
without video.

`publish_key` is an ingest key OpenRestream issued, the only kind its WHIP ingest admits: each robot has one
OpenRestream stream (external ref `bot:robot:<robot id>`, protocol `webrtc`, no recording), created at its first
pairing with `BOT_OPENRE_URL` set and found again by that ref. Bot authenticates with its own Network service
token (audience `openvibe.openre`), minted from its OAuth client, holding `openre.stream.read`,
`openre.stream.write`, `openre.key.rotate` and `openre.session.read`/`openre.output.read`/`openre.output.write`
(the last three for later panel video and restreaming); `BOT_OPENRE_TOKEN`, an operator-minted service token
with that grant (`openre.stream.*` covers the two read/write ones), overrides the minted one.
A pairing or `POST /devices/bind` rotates the stream's key with no grace (the robot's previous device stops publishing), a
credential rotation with the credential's grace, a revocation with no grace and the live session ended;
removing the robot does the same and archives the stream when nothing is live. Bot stores the stream id and
the key's hint, never the key. The same token carries the streaming toggles: `GET /robots/:id/streaming`
reads the stream (`openre.stream.read`) and `POST` PATCHes `recording_mode`/`mirror_to_live`
(`openre.stream.write`); Bot keeps neither, the OpenRestream stream is the only copy.
OpenRestream refusing is `502 bot.openre_refused` (its problem code in `detail`),
not answering `503 bot.openre_unavailable`; a pairing that fails so leaves the code unused and no device.
With `BOT_OPENRE_URL` unset, or neither `BOT_OPENRE_TOKEN` nor the Network client credentials available, the
answers carry `"video": "not_configured"` and neither `publish_key` nor `whip_url`.

### 1.1 Command values (the profile's `commands`)

Each profile (`server/profiles/*.json`) declares, per kind, what its device accepts; the gate allows only
those kinds (plus `halt`) and builds every value from the declaration — only the declared axes and
names, clamped into the declared ranges and the owner's limits; a value the device would refuse is
refused here (`bot.invalid_input`, `bot.unknown_actuator`) and never sent.

| kind | profile declares | the device gets |
|---|---|---|
| `drive` | `axes: { throttle, steer }` (differential) or `{ x, y, rotation }` (mecanum) → `[min, max]` | every declared axis (an absent one is 0): `{ "throttle": 0.6, "steer": -0.25 }` or `{ "x": 0.5, "y": -0.4, "rotation": 0 }`; `max_speed` caps throttle/x/y, `max_turn` steer/rotation. **Directions:** `throttle` + forward, `steer` + a right turn; `x` + forward, `y` + to the left, `rotation` + counter-clockwise (ROS REP 103). The panel's stick is up = forward, right = a right turn (or, with its Turn/Slide button on Slide, a slide right): `server/drive-axes.js` |
| `ptz` | `axes: { pan, tilt, zoom }` → `[min, max]` | only the axes sent: `{ "pan": 0.2 }` |
| `actuator` | `names: { <name>: { type, … } }` | `{ "name": "<name>", "value": … }` — `number` in its `range`; `rgb` `{r,g,b}` integers 0–255 (plus `index` < `count` when declared) or `null` (off); `tone` `{ "hz": 440 }` inside its `hz` range (an operator may send `{ "note": "A4" }`) or `null` (off); `bool` `true`/`false` |
| `say` | `max_chars` | `{ "text": "…" }` |
| `display` | `modes` of `text`, `face`, `image_png_b64`; `faces`; `max_chars` | exactly one of `{ "text" }`, `{ "face": "happy" }`, `{ "image_png_b64": "…" }` (base64, ≤ 48 KiB) |
| `halt` | — (every profile) | `{}` |
| `headlight` | `mapping.actions: ["headlight"]` (a custom action; `commands` stays closed) | `{ "on": true }` or `{ "on": false }`, exactly; no toggle, no other key |

The shipped profiles and the plugin each one matches (`test/profiles.test.js` checks every panel control
against these):

| profile | device | commands |
|---|---|---|
| `adeept.adr036` | Link plugin `adeept_adr036`, ordinary wheels | `drive {throttle, steer}`; `actuator` `pan`/`tilt` −1..1, `buzzer` tone 220–880 Hz, `lights` rgb (8 LEDs) |
| `adeept.adr036.mecanum` | Link plugin `adeept_adr036`, mecanum wheels | `drive {x, y, rotation}`; the same actuators |
| `cozmo` | Link plugin `cozmo` | `drive {throttle, steer}`; `actuator` `head` −1..1, `lift` 0..1, `backpack_lights`/`cube_lights` rgb; `say`; `display` text, face (`neutral happy sad surprised sleepy angry`) or image |
| `camera.onvif` | server driver `onvif` | `ptz {pan, tilt, zoom}` −1..1 |
| `looi` | Link plugin `looi` | `drive {throttle, steer}`; `actuator head` −1..1; custom action `headlight {on}` |
| `sim.rover` | server driver `sim` | `drive {throttle, steer}` |

The two server drivers are not machines that connect: Bot attaches them in-process (`server/sim`,
`server/onvif`). A `sim` device needs nothing; an `onvif` camera is configured with `BOT_ONVIF_CAMERAS`
(its URL plus `username_ref`/`password_ref` secret references — never the profile) and Bot translates each
`ptz` command into an ONVIF `ContinuousMove` (`Stop` at the deadline or on `halt`), carrying
the camera's `GetStatus` position in telemetry under `camera`.

**A machine's own Stop report stays local.** The frame's old name is `estop_state`; a device may still send it,
and Bot accepts it without latching, gating, clearing or auditing anything. It only remembers the last `latched` on
that connection, so the machines view reports a stopped machine as not listening (`voice.listening: false`). The tray's own Stop is its author's
program, and only that machine releases it. A `robot_id` the device is not attached to is refused with `error`
`bot.forbidden`; nothing changes on that robot.

**A local stop** is one held on the machine itself: `openvibe-link stop`, or a driver's own stop button through it.
Only a release on that machine (`openvibe-link resume`) lifts it. The Link keeps refusing motion (`nack` `local_stop`)
and reports the stop again. Bot does not keep that latch and never clears it; a remote stop is the plain `halt`
command, nothing more.

### Examples

Pair (unauthenticated socket):

```json
{ "v": 1, "seq": 1, "ts": 1738065600000, "type": "pair", "robot": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X",
  "code": "7Q2M-4XZP", "agent_version": "0.1.0", "device_kind": "onboard",
  "drivers": ["pca9685", "ads7830"], "capabilities": { "camera": { "resolution": "640x480" } }, "name": "Rover" }
```

The answer (the only time the credential appears over the wire):

```json
{ "v": 1, "seq": 1, "ts": 1738065600000, "type": "paired", "device_id": "dev_01J8Z4…",
  "credential": "Xb3…", "publish_key": "Vt9…", "whip_url": "https://ingest.openre.stream/whip/Vt9…",
  "robot_ids": ["rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X"],
  "profile_id": "adeept.adr036", "profile": { "id": "adeept.adr036", "limits": { "max_command_ms": 300, "heartbeat_ms": 1000 } } }
```

```json
{ "v": 1, "seq": 2, "ts": 1738065600000, "type": "hello", "session_id": "sess_01J8Z4…",
  "device_id": "dev_01J8Z4…", "robot_ids": ["rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X"], "server_time": "2026-09-29T19:20:00.000Z" }
```

```json
{ "v": 1, "seq": 3, "ts": 1738065600000, "type": "config",
  "heartbeat_ms": 1000, "limits": { "max_speed": 1, "max_turn": 1, "max_command_ms": 300, "heartbeat_ms": 1000 },
  "allowed_commands": ["drive", "actuator", "halt"], "estop_latched": false }
```

An actuator command on the Adeept (the pan servo, −1..1):

```json
{ "v": 1, "seq": 8, "ts": 1738065600000, "type": "command", "id": "cmd_01J8Z4E…", "kind": "actuator",
  "value": { "name": "pan", "value": -0.4 }, "deadline_ms": 1738065600300,
  "operator": { "subject": "usr_01J8…", "role": "operator" }, "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X" }
```

A drive command (a held control re-sends every 150 ms with a fresh `id`):

```json
{ "v": 1, "seq": 9, "ts": 1738065600000, "type": "command", "id": "cmd_01J8Z4F…", "kind": "drive",
  "value": { "throttle": 0.6, "steer": -0.25 }, "deadline_ms": 1738065600300,
  "operator": { "subject": "usr_01J8…", "role": "operator" }, "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X" }
```

A headlight (Bot stamps the actor, the epoch and the provenance; the browser sends only `kind` and `value`):

```json
{ "v": 1, "seq": 10, "ts": 1738065600000, "type": "command", "id": "cmd_01J8Z4H…", "ref": "op_hl…",
  "kind": "headlight", "value": { "on": true }, "deadline_ms": 1738065600250,
  "operator": { "subject": "usr_01J8…", "role": "owner" }, "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X",
  "provenance": { "session": "sess_01J8Z4A…", "seq": 10, "issued_at_ms": 1738065600000,
                  "expires_at_ms": 1738065600300, "clock_uncertainty_ms": 0 } }
```

Its link-level answer arrives in the ack's `data`: `{ "stage": "headlight_pending", "admitted": true }` (accepted,
not confirmed) or `{ "stage": "headlight_refused", "admitted": false }` (busy/rate; the panel keeps its state). A
`nack` is a rejection, with the driver's `message` as the reason the panel shows.

```json
{ "v": 1, "seq": 10, "ts": 1738065600005, "type": "ack", "id": "cmd_01J8Z4F…" }
{ "v": 1, "seq": 11, "ts": 1738065600010, "type": "nack", "id": "cmd_01J8Z4F…", "fault_code": "obstacle" }
```

```json
{ "v": 1, "seq": 12, "ts": 1738065600500, "type": "heartbeat", "t": 1738065600500, "rtt_ms": 63 }
{ "v": 1, "seq": 4, "ts": 1738065600501, "type": "heartbeat_ack", "echo": 1738065600500, "t": 1738065600500, "server_time": "2026-09-29T19:20:00.501Z" }
```

```json
{ "v": 1, "seq": 13, "ts": 1738065600800, "type": "telemetry", "battery": 0.72, "voltage": 7.41,
  "sensors": { "ultrasonic": 118 }, "rssi": -57 }
{ "v": 1, "seq": 14, "ts": 1738065600850, "type": "telemetry", "battery": 0.72, "events": [{ "kind": "bump" }] }
{ "v": 1, "seq": 15, "ts": 1738065600900, "type": "telemetry", "battery": { "volts": 7.42, "percent": 59 }, "sensors": { "ultrasonic": 118 } }
```

```json
{ "v": 1, "seq": 14, "ts": 1738065600900, "type": "status", "firmware": "adeept-0.1.0",
  "capabilities": { "drive": { "type": "differential", "axes": ["throttle", "steer"] } }, "faults": [] }
```


Liveness: the server marks a device **offline** when no frame arrives within
`heartbeat_ms × 2 + 3000 ms` (2 missed beats plus the grace) and never queues a command for it; a
heartbeat or any frame brings it back. The frames that arrive while it comes back (its config is sent again and it
is written online) wait behind that first frame and are handled in arrival order, so the last Stop report it sent is
the one the machines view shows. Commands are never replayed after a reconnect, and a repeated
`id` is answered with the first result without reaching the device again.

---

### 1.2 Jobs (platform.job-frame@1)

Bot is the dispatcher of plan T14: it hands a `platform.job@1` job to a paired OpenVibe Link over this socket
and meters it. The Run service (which owns `run.job.*`) calls it over the internal HTTP API under the
`bot.job.dispatch` capability: `POST /api/v1/jobs`, `POST /api/v1/jobs/:id/cancel` and `GET /api/v1/jobs/:id`
(`server/api/v1.js`) call the jobs service `server/jobs/index.js` `createJobs({ db, hub, usage, log, now })`, which
wraps `server/jobs/dispatch.js` `dispatch(db, nodeId, job, { link, project, subject, provider })` and
`cancel(db, jobId, { link })` and holds the one `createJobFrames` instance (and its stdout rings) that both this
socket and `GET /api/v1/jobs/:id` use. Each frame carries the envelope (`v`, `seq`, `ts`, `type`) and is validated
against `platform.job-frame@1` from the pinned openvibe-contracts; an invalid one is answered `error`
`bot.bad_frame`, and one naming a job of another device `error` `bot.unknown_job` (nothing changes).

| direction | type | fields | Bot's part |
|---|---|---|---|
| server → device | `job` | `job` (platform.job@1) | sent by `dispatch` when the device is connected, and resent on every reconnect while unacked. Never sent for a `class` missing from the device's stored `capabilities.worker.runtime_classes` (dispatch answers `409 bot.class_unadvertised`; a queued job whose class is no longer advertised fails with `fault_code` `bot.class_unadvertised`) |
| server → device | `job_cancel` | `id` | sent by `cancel` if the job was sent and has not ended; resent on a reconnect and when a `job_started` or `ack` crosses it. A job not yet started is `cancelled` at once; a cancelled job is never sent again |
| server → device | `job_exit_ack` | `id` | after every reading of the job is committed to `run_usage_outbox`; the Link then forgets the job and stops resending its `job_exit` |
| device → server | `ack` / `nack` | `id`, `fault_code` | the Link accepted (`placed`) or refused (`failed`, `fault_code` kept) the job. A job refused `not_ready` (worker busy) or `shutting_down` never started: `dispatch` of the same work again to another device whose Link never refused it queues and sends it there (a Link answers an id it answered once with the same answer, so the refusing device is never asked again). A queued job Bot itself refused on a reconnect (`bot.class_unadvertised`, `bot.not_owner`) is queued again on the same device, or on another one if it was never sent. A dispatch that finds the same job held by another device is answered `409 bot.job_id_reused` |
| device → server | `job_started` | `id, started_ms` | `running`; the first `started_ms` anchors every second and never changes |
| device → server | `job_stdout` | `id, chunk_seq, chunk` | the last 1 MiB of each job, in memory; a `chunk_seq` already held is dropped. Never metered |
| device → server | `job_usage` | `id, started_ms, second, cpu_ms?` | one reading for `second` (quantity 1); ignored once `job_exit` was taken |
| device → server | `job_exit` | `id, reason, code, result, usage{started_ms?, wall_ms, …}` | authoritative: writes (or finds) every second it stands for, sets the final state, then `job_exit_ack`. A second `job_exit` writes nothing and is acked again |

**Inputs by reference** (`server/jobs/input-refs.js`, plan-captions-1223). An argument is a ref when it is the
descriptor `openvibe-sdk/job-inputs` `put()` returns, as it is: the keys `ref`, `sha256`, `bytes` and `type`, optionally
the `expires_at` that `put()` adds, and no other, with a `ref` the job-inputs store mints (`ji_` and 32 lowercase hex,
the SDK's `isInput()`). It names a big input held in the short-lived job-inputs store: Bot never opens it and hands it
to the worker as it is. Such an object that is not a valid ref (`isInput()`, a media `type` with parameters allowed, an
ISO `expires_at`) is refused `422 bot.invalid_job`; any other object (`{ ref: 'main' }`, a `ref` no store minted, another
key) is an ordinary argument. Run checks refs only on its own POST; the check jobs it makes itself (artifact
`openvibe-codes`, `args.kind` `check`) pass one combination of a repository's `strategy.matrix` as `args.matrix`
unchecked, so that argument of such a job is plain data whatever its axes: a matrix whose axes are `ref`, `sha256`,
`bytes`, `type` and `expires_at` is kept and sent as it is, never refused. For a repeat of the same job, Bot compares
an input by its SHA-256, byte count and media type, not its temporary ref or expiry. Non-store refs and the check
matrix remain literal JSON. The same object as another argument, or as
the `matrix` of any other job, is judged as a ref. For one release the old inline copy may stand beside it (`audio_b64` beside `audio`):
it must be the very bytes the ref names (SHA-256 and size) or the job is refused, and it goes to the device whole every time the job is sent, a resend on a reconnect
included, so a Link that reads only `audio_b64` still works. `run_jobs` never holds the copy, `args_inline_ended` keeps
its SHA-256 and size (shown in `GET /jobs/:id` under `args_ended`). The copy waits in `run_job_inputs` only until the
Link answers the job (ack, nack, `job_started`, `job_exit`), it is cancelled or refused, the account is deleted, or the
job's own `ttl_ms` from its creation runs out (never read after it, swept within a minute). A reconnect never sends such
a job without its copy: it is refused `bot.input_gone`. Another long text of the job still leaves the row with the 6 h
sweep, as before.

States (`run_jobs.state`): `queued` → `placed` (ack) → `running` (`job_started`) → `succeeded` (exited, code 0),
`failed` (exited ≠ 0, `limit`, `stopped`, `failed`, or a `nack`), `cancelled`, `expired` (`ttl`).

**Metering keys.** Each wall-clock second `n` of a job is one `platform.usage-sample@1` reading:

| field | value |
|---|---|
| `id`, `idempotency_key` | `run:<job id>:<n>` |
| `service` / `operation` / `unit` | `run` / `function.invoke` / `s` |
| `quantity` | `1`; the partial last second `(wall_ms mod 1000)/1000`, never 0 |
| `at` | `new Date(started_ms + n*1000).toISOString()` |
| `resource` / `node` / `source` | the job id / the device id (`dev_…`) / `openvibe-link.worker` |
| `project`, `subject`, `provider` | from Bot's record of the job (what `dispatch` was given); left out when unset |

No field depends on when or how often a frame arrived, and no rating field is set. `job_exit` writes seconds
0 … floor(wall_ms/1000) − 1 and the partial last second, so a lost `job_usage` is backfilled; a resend, a
`job_usage` and the backfill of one second are one key, kept once in `run_usage_outbox` (`ON CONFLICT DO
NOTHING`). `run_jobs.usage_read` (seconds queued) only moves forward. Every reason is billed for the seconds the
process held, never beyond the job's own `limits.wall_ms` (a later second is not metered and `wall_ms` is capped
there). The relay posts each reading to OpenVibe.Billing's `billing.usage.record` (`POST <BOT_BILLING_URL>/api/v1/usage`,
`Authorization: Bearer <token>` with the operator's `BOT_BILLING_TOKEN` or a Network service token Bot mints for
audience `openvibe.billing`), one per request; 201 (written) and 200 (identical replay) mark it
sent. 400/409/413/422 mark it rejected (kept, never resent). Anything else, and `BOT_BILLING_URL` unset (or no
token and no Network client to mint one), leaves it queued and retried with backoff: a reading is never dropped
and never billed twice.

## 2. `/control` — the operator WebSocket

### Authentication

`ov_token` cookie (a Network user JWT, set by `/auth`) **or** `Authorization: Bearer <user JWT>`, or a
**service token** with capability `bot.robot.control` (audience `openvibe.bot`) plus
`X-OV-Subject: usr_…` naming the person it acts for, **or** a Drive ticket in the subprotocols
(`Sec-WebSocket-Protocol: ov.ticket, ov.ticket.<ticket>`; the server answers `ov.ticket`). Without one the
socket closes with code **4002**.
A Drive ticket is one-time, lasts 120 s and is for one robot and one person: their role, as the gate decides it
when they join (another robot is `error` `bot.forbidden`). `joined` carries the next ticket for a reconnect;
a spent or expired one closes **4002**. A panel on another site gets one in two ways:
- `POST /panel/:id/ticket` from the panel's own Drive popup (`/panel/:id/drive`, signed in on openvibe.bot,
  same-origin only), handed to the panel by `postMessage` on Bot's own origin;
- `POST /api/v1/robots/:id/control-ticket` from the page that frames the panel (§3): the panel asks it with
  `postMessage({ type: "ov-bot-ticket-request", robot_id })` sent to each `BOT_EMBED_ORIGINS` origin, and
  takes an answer only from `window.parent` on one of them: `{ type: "ov-bot-ticket", robot_id, ticket }`, or
  `{ type: "ov-bot-ticket-none", robot_id, message }` (shown as is: sign in, or the owner decides who drives).
  With no answer in 2.5 s the next Drive opens the popup.

While a framed panel drives, the page around it can drive with its own keyboard and gamepad. This is for when the
person is on the page and not in the frame (a Live channel's player).
- The panel tells each `BOT_EMBED_ORIGINS` origin when its controls go live, change or end:
  `{ type: "ov-bot-controls", robot_id, active, keys, pad }`.
  - `keys` lists the `KeyboardEvent.code`s it takes: the drive keys, WASD and the arrows on a robot made of buttons
    (they press its forward/back/left/right buttons), and the profile's button keys.
  - `active: false`, with no keys, ends it.
- The page sends those keys as `{ type: "ov-bot-key", robot_id, code, key, down, repeat }`, never while the person
  types.
- It sends its gamepad at most about 30 times a second as `{ type: "ov-bot-pad", robot_id, axes, buttons }`: axes
  -1…1 and buttons true while pressed. Pad input that has not arrived for 500 ms counts as let go.
- The panel takes these messages only from `window.parent` on an allowed origin, for its own robot, and a press only
  while it drives. They go through the same handlers and the same gate as its own input. A key's release always
  goes through.
The gate then applies the **acted-for subject's** role — a service acting for a viewer is a viewer.
The same gate is reachable over HTTP as `POST /robots/:id/commands` (§3), so a bound channel's chat can
forward commands without holding a socket. The HTTP gate is the same gate but not the same join: a caller
with no role is not put into a `queue` robot's queue (as a socket `join` would), so over HTTP a chat viewer
needs an explicit owner or operator role — a no-role caller is refused `bot.not_an_operator`.

**Roles and sole control.** The owner, a Mod and an Operator may drive; a Mod may also switch Operators on
or off and grant or clear sole control. Only the owner promotes an Operator to Mod or demotes a Mod, changes
speed/mode/Viewer access, or switches a Mod. A switched-off Operator (or Mod) is refused `bot.operator_off`;
under sole control every other subject's command is refused `bot.sole_control` (the owner and `halt` always
pass). Each authority change is in `robot_operator_audit` with the actor and subject, never a token.

### Client → server

| type | fields | notes |
|---|---|---|
| `join` | `robot_id` | subscribe to a robot; refused with `error` `bot.not_an_operator` when the caller has no access |
| `leave` | — | unsubscribe |
| `command` | `id, kind, value, ms?` | the same `kind`s as the device; `ms` requests a deadline (capped by `max_command_ms`) |
| `operators` | `id?, action, subject?, on?, role?` | `toggle` an Operator (owner or Mod) or a Mod (owner), `sole` grant/clear one subject (`subject: null` is Everyone), `role` promote an Operator to Mod or demote a Mod (owner). Every answer is `operators_result` |
| `give_back` | — | owner, Mod or operator: hand back a queue turn your driving paused (§1 Owner takeover); it resumes at once with its time kept |

### Server → client

| type | fields | notes |
|---|---|---|
| `joined` | `robot, role, profile, allowed_commands, state, operators` | the answer to `join`; `allowed_commands` is the role's allowlist cut to the profile's kinds, with `halt` for every role that may drive; `operators` is the roster, sole-control policy and Bot's command activity for the Operators card |
| `robot_state` | `state{robot_id, online, latency_ms, battery, battery_percent, telemetry, status, ready, drive, head, queue}` | on every change and on telemetry, ≤ 2 Hz (a telemetry frame with `events` always), and display-only drive/head changes at most 20 times a second; `battery` is 0..1 (a Node 0..100 reading is divided by 100, and a missing reading is `null`), `battery_percent` is the rounded 0..100 percentage, `drive` is the latest accepted drive (`{ x, y, left, right, at }`, zeroed after 500 ms without input) and `head` the latest head tilt (`{ value, at }`) — neither names a person |
| `operators_state` | `operators{sole, members[{subject, role, enabled}], viewers, activity{subject{last{kind,channel,at,source},drive_at,head_at,lights_at}}, now}` | the Operators card's live view: an accepted authority change at once, and activity at most twice a second. `channel` is drive, head, lights (non-motion), button, say, display or ptz. An admitted command is `source: "bot"`; a valid `sensors.p7_commander` from a roster member is recorded as that subject's activity with `source: "robot"` from its `at`, and the newer `at` wins on one channel |
| `operators_result` | `id?, action, ok, code?, reason?` | the answer to an `operators` frame; a refusal is never a silent drop |
| `command_result` | `id, result, code?, reason?, latency_ms?, cached?` | `result` is `ack`, `nack`, `refused` or `expired`; a repeated `id` is answered `cached: true` |
| `error` | `code, detail` | a frame or join the server refused |

`robot_state.queue` (only for a `queue` robot) is
`{ robot_id, subject, active, turn_ends_at, paused, position, budget, used }` — `subject` is the reader's own,
never another person's, so a waiting person's `position` is 1-based (0 while they hold the turn) and no
member ever learns the active driver's subject. When a turn ends Bot halts the robot before the next
turn starts (§1). `paused` is `null`, or `{ by: "owner" | "operator", since, resumes_after_idle_ms }` while an
owner or operator has taken the turn over (§1). The client message `give_back` (owner or operator)
resumes it at once.

### Examples

```json
{ "v": 1, "seq": 1, "ts": 1738065600000, "type": "join", "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X" }
```

```json
{ "v": 1, "seq": 1, "ts": 1738065600001, "type": "joined",
  "robot": { "id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X", "name": "Rover", "access_policy": "private" },
  "role": "operator", "profile": { "id": "adeept.adr036" },
  "allowed_commands": ["drive", "actuator", "halt"],
  "state": { "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X", "online": true, "latency_ms": 63, "battery": 0.72, "queue": null } }
```

```json
{ "v": 1, "seq": 2, "ts": 1738065600200, "type": "command", "id": "cmd_01J8Z4F…",
  "kind": "drive", "value": { "throttle": 0.6, "steer": -0.25 }, "ms": 300 }
```

```json
{ "v": 1, "seq": 2, "ts": 1738065600205, "type": "command_result", "id": "cmd_01J8Z4F…",
  "result": "ack", "latency_ms": 42 }
```

```json
{ "v": 1, "seq": 3, "ts": 1738065600206, "type": "command_result", "id": "cmd_01J8Z4F…",
  "result": "refused", "code": "bot.device_offline", "reason": "The robot is offline. Nothing you press waits for it: it moves only while it is connected." }
```

```json
{ "v": 1, "seq": 3, "ts": 1738065600800, "type": "robot_state",
  "state": { "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X", "online": true,
             "latency_ms": 63, "battery": 0.71,
             "telemetry": { "battery": 0.71, "voltage": 7.4 }, "status": null,
             "queue": { "active": false, "position": 3, "turn_ends_at": null, "budget": 50, "used": 0 } } }
```

Refusal codes (the gate, in order): `bot.robot_not_found`, `bot.unknown_command`, `bot.command_not_allowed`
(the profile takes no such kind), `bot.not_an_operator`, `bot.sign_in`,
`bot.read_only`, `bot.operator_off`, `bot.sole_control`, `bot.command_not_allowed` (the role's allowlist),
`bot.device_offline`, `bot.cooldown`,
`bot.not_your_turn` (said with the person's place in line), `bot.owner_control` (the owner or an operator has taken the
turn over), `bot.robot_not_ready` (the robot cannot move: the turn waits with its time kept), `bot.turn_budget` (presses
only), `bot.owner_only` (a setting's option only the owner may pick),
`bot.unknown_actuator`, `bot.invalid_input`, `bot.text_too_long`.
A `command` whose `id` is still in flight (the first one has not been acked) is answered `refused`
`bot.command_pending` rather than a second device command or a silent wait.
`halt` is never refused for the allowlist, a cooldown or the turn budget; it still needs a
role that may drive (a queue robot's turn holder, not someone waiting) and an online device.

### 2.1 `/watch` and the embeddable panel (plan T15 R9)

`GET /panel/:id/embed` is the panel for a frame on another site. It never redirects to sign in and sets no
cookie. A signed-in visitor (the `ov_token` cookie) who is a member gets their role exactly as `/panel/:id`
decides (a stranger on a `queue` robot: `queue`) and drives over `/control`; anyone else gets the role
`watcher` when the owner turned on `embed_public` (`POST /robots/:id/embed`), with every control disabled
and a "Sign in to control" link that opens `/panel/:id` in a new tab; otherwise `403` with only a link out.
Framed, that `403` page also tells the page around it,
`postMessage({ type: "ov-bot-embed-refused", robot_id })` to each `BOT_EMBED_ORIGINS` origin
(`/panel/refused.js`), so the page can hide the box and show its owner where to turn embedding on. The
owner's panel leads with **On your stream**: one button (`POST /robots/:id/on-stream`, owner only,
same-origin) turns `embed_public` on and sends them to their Live channel's bind prompt
(`<LIVE_URL>/@<username>?bind_robot=<id>`), and a **Who may drive** select (`POST /robots/:id/access`,
`private`/`invite`/`queue`) sits beside it.

**Guest turns** (11-23). On a `queue` robot whose owner turned on "Guests can take turns" (`limits.guest_turns`, off by
default; the Taking turns card) and whose panel is public, a watcher takes a place in line without signing in:
- `joined` on `/watch` says `guest_turns: true`, and the panel offers **Take a turn**.
- The watcher sends `{ "type": "take_turn" }`. Bot gives the socket a random guest id (`gst_…`, never an address or
  anything that names them), puts it in the line, and answers `joined` with `role: "queue"`, `guest: true`, the
  queue's `allowed_commands` and the state with the guest's own `queue` view. Every `robot_state` after that carries it.
- The guest's `command` frames go through the same gate as anyone's: only the turn's holder drives, only the queue's
  kinds (never a setting or a headlight), and a robot that cannot move holds the turn. On the wire the guest is
  `{ "subject": "gst_…", "role": "queue" }`, or `role: "operator", via: "queue", turn: true` where the profile renames it.
- One place per network address and robot (`error` `bot.one_place`). `{ "type": "leave_turn" }` or `leave` leaves the
  line at once; closing the page gives the place up after `BOT_GUEST_GRACE_MS` (30 s) unless the page comes back.
- A reload keeps the place: `joined` carries `guest_token` (the guest id signed for this robot by this process); the page
  keeps it for the tab and sends `{ "type": "take_turn", "token": … }` when it joins again. A place that is gone (or a
  token that is not this robot's) answers `bot.place_gone`. Places do not survive a Bot restart: they leave the line at boot.
- `limits.guest_turn_ms` makes a guest's turn shorter than a signed-in person's (`limits.turn_ms`).
- With the switch off, `take_turn` and a guest's command answer `bot.sign_in`.
An unknown robot is `404`. The panel shows only the controls and the optional Stop a role may use.
Its response carries `Content-Security-Policy: default-src 'self'; frame-ancestors 'self' <BOT_EMBED_ORIGINS>;
object-src 'none'; base-uri 'self'` and `Cache-Control: no-store`; every other page keeps
`frame-ancestors 'self'`. Framing takes both sides and the two lists are independent: `BOT_EMBED_ORIGINS` lets
a page frame Bot, while that page must list Bot's origin — its own `BASE_URL`, `https://openvibe.bot` in
production — in its own CSP `frame-src` (OpenVibe.Live computes it from `LIVE_BOT_URL`, default
`https://openvibe.bot`). Allow the framer here but not Bot there and the browser refuses the frame.

The watcher's panel joins on `wss://openvibe.bot/watch`: no credential, never a cookie or token.

| client → server | fields | answer |
|---|---|---|
| `join` | `robot_id` | `joined { role: "watcher", profile, allowed_commands: [], state }` for an `embed_public` robot; otherwise (or an unknown robot) `error` `bot.not_an_operator` |
| `leave` | — | unsubscribe |
| anything else (`command`, `stop`, `halt`, …) | — | `error` `bot.read_only`; never reaches a device or the audit |

A joined watcher then gets `robot_state { state }` on every change, as a `/control` subscriber does, but always
the **public state**: `{ robot_id, online, latency_ms, battery, battery_percent, ready, drive, head, telemetry }`, where
`telemetry` is `null` or `{ sensors: { … } }` holding only the keys the profile's `telemetry` widgets read
(`sensor.ultrasonic` → `ultrasonic`). `drive` is the latest accepted drive (`{ x, y, left, right, at }`, -1 to 1, zeroed
after 500 ms without input); `head` is the latest accepted head tilt (`{ value, at }`, held); neither names a person,
id or subject, and updates reach the stage at most 20 times a second. Never the queue, a subject, the device's ids,
its `status` or the rest of its telemetry.

**Adding a value watchers and stages can show** (for whoever writes a robot app or driver: a phone's compass, tilt or
Wi-Fi signal on LOOI):
1. **The device sends it** in a `telemetry` frame as `sensors.<key>`. Use a number or a small object (`{ "heading": 212 }`),
   with plain names (`compass`, `tilt`, `rssi`). Telemetry is at most 2 Hz. LOOI's shape: `telemetry.sensors.compass` is
   `{ "heading": 212 }` in degrees, `telemetry.sensors.gyro` is `{ "x": 0, "y": 0, "z": 0 }`, `telemetry.sensors.tilt` is
   `{ "pitch": 0, "roll": 0 }`, and `telemetry.sensors.rssi` is Wi-Fi RSSI in dBm.
2. **The profile declares it** with a widget `{ "type": "telemetry", "capability": "sensor.<key>", "label": "…" }` in
   `server/profiles/<robot>.json`. A name whose values live under other keys is mapped in `SENSOR_KEYS`
   (`server/realtime.js`): `sensor.signal` reads `rssi`.
3. **Watchers then get** `telemetry.sensors.<key>`, and a stage gets `{robot.sensors.<key>}`
   ([stage guide](stage.md#what-a-game-and-its-elements-can-read)). Nothing undeclared ever leaves Bot.

`robot_state` also always carries `online`, `latency_ms`, `battery` (0 to 1), `battery_percent` (0 to 100, rounded),
`ready` (the report above), `drive` and `head` (the display-only inputs above): a device does nothing extra for those.

Frames over 4 KiB close the socket (1009). Over `BOT_WATCH_MAX_PER_IP` open sockets from one client address
(default 20) or `BOT_WATCH_MAX_PER_ROBOT` watchers on one robot (default 500) the socket closes **4003**; the
owner turning `embed_public` off closes the robot's watchers with 4003 too.

```json
{ "v": 1, "seq": 1, "ts": 1738065600001, "type": "joined", "role": "watcher", "profile": { "id": "adeept.adr036" },
  "allowed_commands": [],
  "state": { "robot_id": "rob_01J8Z4M2Q0R7T9YV3K6N8P1W2X", "online": true,
             "latency_ms": 63, "battery": 0.72, "telemetry": { "sensors": { "ultrasonic": 41.5 } } } }
```

---

## 3. REST (the same gate, HTTP)

Every error is RFC 9457 `application/problem+json`. Authenticate with a Network **user token**
(`Authorization: Bearer`, people act on their own things) or a **service token** with the capability
shown; a service acts for `X-OV-Subject` / the body's `owner`. A person acts only as themself: naming
anyone else (`?owner=`, the body's `owner`, `X-OV-Subject`) is `403 bot.forbidden`; `?owner=` is refused,
never ignored, on both `GET /robots` and `POST /robots` (a service's `?owner=` on `POST /robots` must name
the subject it acts for). Without a token, every route but `GET /profiles`, `GET /profiles/:id`, `POST /pair`
and `POST /devices/bind` answers `401 bot.sign_in`: `GET /me`, `GET|POST /robots`, `GET|PATCH|DELETE /robots/:id`,
`POST /robots/:id/pairing-code`, `GET|POST /robots/:id/operators`, `DELETE /robots/:id/operators/:subject`,
`GET /robots/:id/devices`, `POST /devices/:id/rotate|revoke`, `POST /robots/:id/commands`, `GET /robots/:id/audit` and `GET|POST /robots/:id/streaming`. A node token gets `403 bot.forbidden` on the same
routes. Both come before any lookup, so a real robot or device id answers exactly as a made-up one. The three
jobs routes are service-only: the same `401 bot.sign_in` without a token, `403 bot.forbidden` for a person or a
node token, and a service token is judged on `bot.job.dispatch` alone.

| Method & path | Auth (capability) | Answer |
|---|---|---|
| `GET /profiles`, `GET /profiles/:id` | public | `{ profiles[] }` / `{ profile }` |
| `GET /me` | a person, or an app token (its own subject) | `{ subject, username, display_name, kind }`: the `usr_…` id an owner names |
| `GET /robots` | user (own robots), or `bot.robot.read` + `?owner=` | `{ robots[] }`; each carries `owner_subject`, `effective_limits` and `limits_source` (below) |
| `POST /robots` | the owner, or `bot.robot.manage` | `201 { robot, pairing{code,expires_at,installer} }`; with `BOT_PAIRING_AUTHORITY=network` the pairing is Network's and also carries `pairing_id`, and `503 bot.network_unavailable` if Network did not answer (no robot is created) |
| `GET /robots/:id` | a member, or `bot.robot.read` | `{ robot, role }`; `robot` carries `owner_subject`, `effective_limits` and `limits_source` (below) |
| `PATCH /robots/:id` | owner, or `bot.robot.manage` | `{ robot }`; new `limits` (including `allow`) re-send `config` to the connected device. A `max_speed`/`max_turn` above the profile default applies only once the robot is commissioned, and never above the profile's ceiling; only the owner's own person token may raise one (`403 bot.forbidden` for a service, even with `bot.robot.manage` acting for the owner) |
| `POST /robots/:id/commission` | **the owner, as a person**, body `{ confirm: true }` | `{ robot }` with `commissioned: { at, by }`; records who and when, one `robot.commission` audit row, re-sends `config`. `422 bot.confirm_required` without the confirm; `403 bot.forbidden` for an operator, an agent or any service token |
| `POST /robots/:id/uncommission` | **the owner, as a person** | `{ robot }` with `commissioned: null`: back to the profile's defaults at once, `config` re-sent, one `robot.uncommission` audit row |
| `DELETE /robots/:id` | owner, or `bot.robot.manage` | `204` |
| `POST /robots/:id/pairing-code` | owner, or `bot.robot.manage` | `201 { code, expires_at, installer }`; with `BOT_PAIRING_AUTHORITY=network` `201 { code, expires_at, pairing_id, installer }` minted by Network for the robot's owner, or `503 bot.network_unavailable` |
| `GET /robots/:id/operators` | member, or `bot.robot.read` | `{ operators[] }` |
| `POST /robots/:id/operators` | owner, or `bot.robot.manage` | `201 { operators[] }` |
| `DELETE /robots/:id/operators/:subject` | owner, or `bot.robot.manage` | `{ operators[] }` |
| `GET /robots/:id/devices` | member, or `bot.robot.read` | `{ devices[] }` (no hashes, `online`); the owner or a service also gets `driver_report`: `null` while offline or when the device never listed drivers, else `{ drivers: [{ name, driver, version, state, words }], faults: [{ driver, code, message }], ready, running, practice }` from its last `status` (pairing does not install a driver; `practice` is only the Link's `dryrun`) |
| `POST /devices/:id/rotate` | the robot's owner, `bot.device.connect` | `{ device, credential, publish_key, whip_url }` (once; `video: "not_configured"` instead of the key without OpenRestream); for a Network-paired machine `{ device, sent }` — the machine is sent `rotate`, no credential is answered |
| `POST /devices/:id/revoke` | the robot's owner, `bot.device.connect` | `{ device }`; the socket closes at once. A Network-paired machine's principal is revoked on Network too (`503 bot.network_unavailable` if Network did not answer: revoked here, retry) and never binds again. The OpenRestream key the device holds is revoked and its live session ended (`502`/`503 bot.openre_*` if OpenRestream did not: revoked here, retry) |
| `POST /devices/bind` | a Network node token (audience `openvibe.bot`), no body | `201 { device_id, publish_key, whip_url, robot_id, profile }` — `POST /pair`'s answer without `credential`; again → the same device and a new publish key (the old one stops working); without OpenRestream `video: "not_configured"` instead of the key. Refused: `401 bot.link_token_required`, `403 bot.link_not_bound` |
| `POST /robots/:id/commands` | owner/operator, `bot.robot.control` | `{ robot_id, id, result, code?, reason?, latency_ms?, cached? }` — one command through the same gate, audit and per-subject `id` idempotency key as `/control` (a bound channel's chat forwards here instead of a hardware socket). `result` is `ack`, `nack` or `expired` (a repeated `id` answers `cached: true`); a gate refusal is its code as an RFC 9457 problem: `403 bot.not_an_operator` / `bot.read_only` / `bot.not_your_turn`, `404 bot.robot_not_found`, `409 bot.device_offline` / `bot.command_pending` (the same `id` is still in flight), `422` the command-shape codes, `429 bot.cooldown` / `bot.turn_budget`. A service acting for a subject is rate-limited as that person (`user:<subject>`) and also, as a service, at 1200 a minute and 12000 an hour on its own token (`bot.control.service`), so naming a fresh well-formed subject on every request never lifts every ceiling |
| `POST /robots/:id/speech` | a service with `bot.robot.control` acting for the robot's owner or a Mod (`X-OV-Subject`) | body `{ audio_b64, mime, text?, from?, id? }` (at most 1,000 KB of base64), or `{ skip: true }` (a Mod skipped or cleared the channel's TTS: the robot stops the clip playing and drops the rest): a clip for the robot's speaker, OpenVibe.Live's channel chat TTS in the voice each person equipped. Sent to the driving device as a `say` with `operator { subject: null, role: "system" }` when it declares a speaker (`say.audio`, the clip types it plays; Bot then adds `say` to its `allowed_commands`); audited with its size only. `{ robot_id, result: "sent" }`; `403` for a person's token or another subject, `409 bot.no_speaker` / `bot.device_offline`, `422` for a clip that is not base64 audio or a type the robot does not play |
| `POST /robots/:id/control-ticket` | `bot.robot.control` acting for a person (`X-OV-Subject`) who is a member, or anyone on a `queue` robot | `{ ticket, robot_id, role, expires_in }`, `Cache-Control: no-store`: a Drive ticket for that person (§2), for the page that frames the panel. `403 bot.not_an_operator`; `422` without a subject |
| `GET /robots/:id/steps` | the owner, or `svc:actor` with `bot.robot.read` acting for the owner of a robot with `agent_control` on | `{ robot_id, name, profile_id, online, battery, sensors, steps[], max_steps, max_seconds }`: the robot's state and one example line per step word it takes (server/routines.js `stepHelp`) |
| `POST /robots/:id/steps` | the owner, or `svc:actor` with `bot.robot.control` acting for the owner of a robot with `agent_control` on | body `{ steps: "forward 1\nsay Hi" }` (routine step lines, at most 20 steps and 30 seconds, waits included) → `{ robot_id, result, steps }` once they end; `result` is `done` or `stopped: <why>` (the device going offline, a cooldown). Each step passes the gate as the owner and is audited as the caller. `403 bot.agent_not_allowed` while the owner's switch is off or for anyone but the owner, `403 bot.forbidden` for any other service, `409 bot.routine_busy` while a routine runs, `422 bot.invalid_routine` naming the wrong line. `POST /robots/:id/commands` holds `svc:actor` to the same switch and owner |
| `GET /robots/:id/audit?limit=&before=` | owner, or `bot.robot.read` | `{ audit[], next_before }` (newest first) |
| `GET /robots/:id/streaming` | a member, or `bot.robot.read` | `{ available, media{on}, live{on,effective}, stream_id }` (plus `reason` when unavailable), read from the robot's OpenRestream stream; `available:false` is `not_configured` (OpenRestream unset), `not_paired` (no stream yet) or `stream_missing` (OpenRestream answered 404) |
| `POST /robots/:id/streaming` | **the owner only**, or `bot.robot.manage` | body `{ to: "media"\|"live", on: bool }` → the new state (as `GET`). `media` sets the stream's `recording_mode` `vod`/`none` (record to OpenVibe.Media); `live` sets `mirror_to_live` (show on the owner's OpenVibe.Live channel). One audit row per real change (`streaming.media`/`streaming.live`); an idempotent repeat answers the state and writes none. `422 bot.invalid_streaming`; `409 bot.not_paired` / `bot.openre_not_configured`; `409 bot.live_refused` with Live's reason (no Live account, every slot taken) when `live` is switched on and Live does not take the stream |
| `POST /jobs`, `POST /jobs/:id/cancel`, `GET /jobs/:id` | **a service only**, with `bot.job.dispatch` (Run → Bot; a person or a node token is `403 bot.forbidden`) | `201 { job, sent }` / `{ job, sent }` / `{ job, stdout }`; `422 bot.invalid_input` without `project_id`, `409 bot.class_unadvertised` when the device does not advertise the job's class, `404 bot.job_not_found` |
| `POST /pair` | the one-time code is the credential | `201 { device_id, credential, publish_key, whip_url, robot_id, profile }`; with `BOT_PAIRING_AUTHORITY=network` always `410 bot.pairing_moved` (the `detail` names the Network URL) |

Not in `/api/v1`: `GET /api/health`, `GET /api/ready`, `GET /metrics`, `GET /release.json`, the
`/auth/*` SSO routes, `GET /` (the front page, `server/web/home.js`), `GET /install` (a 302 to the installer),
and the signed-in pages `GET|POST /robots`, `GET /pair/:id`, `GET /panel/:id`, `GET /panel/panel.{js,css}`,
the panel's owner-only forms `POST /robots/:id/operators` (body `username`, `role` `operator|viewer`; a leading
`@` is stripped; an unknown name is `422 bot.unknown_user` with `No OpenVibe account is called @<name>`) and
`POST /robots/:id/operators/:subject/remove` (the owner row cannot be removed), and `POST /robots/:id/queue/leave`
(any signed-in person; the next in line is promoted)
(`server/web/routes.js`; adding a robot and minting a code count against the `bot.robot.manage` per-person limit,
30 a minute and 300 an hour, as on `/api/v1`; past it `429 rate_limited`).

### The account ID, and a robot's real limits

`GET /me` answers the caller's `usr_…` subject — the id an owner names when adding an operator, and what
a service acts for. A person's token answers for that person; an app token answers for its own `sub`.
The same id is on <https://openvibe.network/my>, and Network's `GET https://openvibe.network/api/auth/me`
carries it as `user.subject_id`.

A robot's `limits` is only what the owner set (often `{}`), so `GET /robots` and `GET /robots/:id` add
the values the gate and the device really use:

```json
{ "robot": {
  "id": "rob_…", "owner_subject": "usr_…",
  "limits": { "max_speed": 0.4 },
  "effective_limits": { "max_speed": 0.4, "max_turn": 0.6, "max_command_ms": 300, "heartbeat_ms": 1000 },
  "limits_source": {
    "profile": { "max_speed": 0.5, "max_turn": 0.6, "max_command_ms": 300, "heartbeat_ms": 1000 },
    "robot": { "max_speed": 0.4 }
  }
} }
```

`effective_limits` is the same computation the command gate clamps with and the `config` frame sends, so
it cannot disagree with what the robot does. `limits_source.robot` lists only the owner's overrides.
### Commissioning a robot for higher limits

A profile's `limits` are every robot's defaults and stay the clamp until its owner commissions it. A profile
may also carry a hardware `ceiling` (`{ max_speed, max_turn }`; a profile without one has its `limits` as the
ceiling). Commissioning is a separate, owner-only action:

```
POST /api/v1/robots/rob_…/commission
{ "confirm": true }
→ { "robot": { …, "commissioned": { "at": "2026-11-06T…", "by": "usr_…" } } }
```

With it, `PATCH /robots/:id` may set `max_speed` and `max_turn` above the profile default and up to the
ceiling; without it they are clamped to the default exactly as before. `max_command_ms` is never raised (it
bounds how long a command may run). Uncommissioning returns to the defaults at once and the device is sent
the new config. Roles, cooldowns and the turn budget are unchanged, and operators and agents can
never commission or raise a limit: the route answers `403 bot.forbidden` for anyone but the owner's own
person token.

---

## 4. Audit and events

Every command — allowed or refused — is written to `command_audit` (robot, device, the operator
principal and its kind, role, kind, the clamped value summary, result `ack|nack|refused|expired`,
reason, latency, time), kept 30 days. Bot's own halt at the end of a queue turn (§1) is a row with
`operator_kind` `system`, no subject and `value` `{ reason: "turn_ended" | "turn_left" | "owner_takeover", turn_of }`; a
queue command refused because its turn ended while the gate decided is a `refused` row with reason `bot.turn_ended`. Changing a robot's streaming toggles writes one row per real change
(`kind` `streaming.media` or `streaming.live`, `value` `{ on }`, role `owner`, result `ack`); an
idempotent repeat writes none. Commissioning writes `robot.commission` and uncommissioning
`robot.uncommission`, both as the owner. The outbox publishes `bot.robot.online`, `bot.robot.offline`,
`bot.command.refused` — small payloads of ids, kinds and
results, never a credential, a pairing code, a publish key or a WHIP URL.

### Browser profile folder rollout

Bot already stores the Link computer plugin's latest describe in
`devices.capabilities.computer.browser`; `profile_folder` is a rollout label
(`old`, `platform`, or `configured`), not a filesystem path.
From a read-only Bot database session run `\i scripts/link-browser-profile-folders.sql`.
It returns one aggregate row for non-revoked, non-phone Network Links plus
credential-paired devices declaring a computer plugin; offline Links retain their last declaration.
Missing or unrecognised labels count as unknown. The percentage is old / (old + platform + configured),
rounded to two decimals, or NULL if none reported a known label. This is a last-declared rollout
measure, not an online census. It adds no public endpoint, new data collection or device calls.
