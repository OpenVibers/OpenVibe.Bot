'use strict';
const kit = require('openvibe-shared/kit');

/**
 * The public "Build for OpenVibe.Bot" pages (plan T15): a guide to writing a driver for the OpenVibe Link, the
 * robot-profile format, and a validator for a pasted profile.
 *
 * They are rendered with the app's own page helper (server/web/render.js, the one the robots page uses), which
 * emits the site stylesheet and no script at all, so these pages run under the site-wide `default-src 'self'`
 * CSP. Every value is escaped; the code samples are `<pre tabindex="0" class="installer"><code>…</code></pre>`, escaped.
 *
 *   renderDocsIndex({ config })                       GET /docs
 *   renderDriversPage({ config })                     GET /docs/drivers
 *   renderProfilesPage({ config, source, result })    GET /docs/profiles, POST /docs/profiles/validate
 *   renderAutomationPage({ config })                  GET /docs/automation (routines, webhooks, the agent switch)
 *   renderComputersPage({ config })                   GET /docs/computers (the Link's computer plugin for your agents)
 *   formatProblems(problems) / validationResult(result)
 */
const { esc } = require('./render');
const { framePage } = require('./home');
const simRover = require('../profiles/sim.rover.json');

// The driver protocol and the bundled drivers live in OpenVibe Link (the Link core and its plugins/ tree).
const NODE = 'https://github.com/OpenVibers/OpenVibe.Link';
const TREE = `${NODE}/tree/main`;
const BLOB = `${NODE}/blob/main`;

/** A code sample, in a `<pre tabindex="0"><code>` block, escaped. */
const code = (text) => `<pre tabindex="0" class="installer"><code>${esc(text)}</code></pre>`;
/** An external link (openvibe.bot's CSP allows none of these origins in a frame, so it is a plain link). */
const out = (href, text) => `<a href="${esc(href)}" rel="noopener">${esc(text)}</a>`;
/** A link on this site. */
const inLink = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;

const PAGES = [['/docs', 'Overview'], ['/docs/stage', 'Games on your stream'], ['/docs/drivers', 'Write a driver'], ['/docs/profiles', 'Robot profiles'], ['/docs/automation', 'Routines and webhooks'], ['/docs/computers', 'Your computer']];

/** The Build pages inside the OpenVibe Frame: a sidebar of the three pages beside the content, plain markup. */
function docsPage({ config, path, title, description, content }) {
    const side = PAGES.map(([href, label]) => `<a href="${esc(href)}"${href === path ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('');
    const body = `<div class="docs-wrap">
<nav class="docs-side" aria-label="Build for OpenVibe.Bot"><p class="docs-side-title">Build</p>${side}<div class="docs-side-rule"></div><a href="/robots">Your robots</a></nav>
<main id="main" class="docs-main">
${content}
<p class="docs-foot muted">The Link and its bundled drivers are in ${out(`${TREE}/plugins`, 'OpenVibers/OpenVibe.Link')}; the full protocol is ${out(`${BLOB}/docs/protocol.md`, 'protocol.md')} and the plugin contract is ${out(`${BLOB}/docs/plugins.md`, 'plugins.md')}.</p>
</main>
</div>`;
    return framePage({ config, title: title.includes('OpenVibe.Bot') ? title : `${title} · OpenVibe.Bot`, description, canonicalPath: path, body, head: '<link rel="stylesheet" href="/docs/docs.css"><script src="/docs/docs-copy.js" defer></script>' });
}

/** A message type: its name, a sentence, and a short JSON example. */
const message = (name, text, sample) => `<div class="card"><p><code>${esc(name)}</code> — ${esc(text)}</p>${code(sample)}</div>`;

// ── GET /docs ─────────────────────────────────────────────────────────────────────────────────────

function renderDocsIndex({ config }) {
    const content = `
${kit.pageHead({ title: `Build for OpenVibe.Bot`, icon: 'code', back: { href: '/', label: 'Home' } , lede: `OpenVibe.Bot drives a robot from its profile. Two things are open to build against: the driver — a separate program the OpenVibe Link runs — and the profile, the JSON that turns a driver's capabilities into a panel.` })}
<section class="card"><h2>Write a driver</h2>
<p>A driver is a separate program the OpenVibe Link starts and talks to in JSON lines over stdin/stdout. It can be written in any language. It may run on the robot (on-board), on a computer beside it (a bridge), or be attached by Bot itself on the server — the same protocol either way.</p>
<p>${inLink('/docs/stage', 'The stage')}: a game every viewer plays together, live counters, pictures and buttons on your stream; the game API, sprite sheets and your agent's tools.</p></section>
<section class="card"><p>${inLink('/docs/drivers', 'Write a driver')} covers the lifecycle, every message, the safety rules, a minimal Python driver, and how to test and contribute it.</p></section>
<section class="card"><h2>Robot profiles</h2>
<p>A profile (<code>bot.robot-profile@1</code>) says what the robot can do, which commands its driver accepts, and which widgets the panel shows. The panel is a function of the profile: a new robot needs a profile, not code.</p>
<p>${inLink('/docs/profiles', 'Robot profiles')} lists the fields, shows a full example, and has a validator for a profile you paste.</p></section>
<section class="card"><h2>Automate a robot</h2>
<p>${inLink('/docs/automation', 'Routines, webhooks and your agent')}: steps on a schedule, signed event deliveries to your server, and letting your OpenVibe.Actor agent drive.</p></section>
<section class="card"><h2>Your computer for your agents</h2>
<p>${inLink('/docs/computers', 'Your computer')}: the Link's computer plugin, its levels, approvals on the computer, desks, your own models, and the API.</p></section>
<section class="card"><h2>Robots</h2>
<p>Add a robot and drive it from any browser. The <b>Simulated rover</b> runs inside Bot with no hardware, so you can see your profile's panel before anything is wired up.</p>
<p>${inLink('/robots', 'Your robots')} · ${inLink('/install', 'Install a device')}</p></section>
<h2>Where things live</h2>
<ul>
<li>The <b>OpenVibe Link</b> (${out(NODE, 'OpenVibers/OpenVibe.Link')}) is the agent on the robot's machine: it pairs, holds the control link, and runs the drivers.</li>
<li>Drivers are Link <b>plugins</b> (${out(`${TREE}/plugins`, 'plugins/')}), written against the Python runtime ${out(`${TREE}/plugins/sdk`, 'openvibe_plugin')} or any language over the raw protocol.</li>
<li>Bundled drivers: ${out(`${TREE}/plugins/dryrun`, 'dryrun')}, ${out(`${TREE}/plugins/adeept_adr036`, 'adeept_adr036')}, ${out(`${TREE}/plugins/cozmo`, 'cozmo')}, ${out(`${TREE}/plugins/relay`, 'relay')} and ${out(`${TREE}/plugins/ros2`, 'ros2')} (any ROS 2 robot on <code>cmd_vel</code>, through rosbridge or rclpy; profiles <code>ros2.diffdrive</code> and <code>ros2.holonomic</code>, installer <code>--driver ros2</code>). LOOI's driver is written by LOOI owners against the contract in ${out(`${TREE}/docs/hardware-looi.md`, 'docs/hardware-looi.md')} (profile <code>looi</code>, installer <code>--driver looi</code>).</li>
<li>Profiles ship in this repository (${inLink('/api/v1/profiles', 'GET /api/v1/profiles')}) and are validated by the same loader the pages use.</li>
</ul>
`;
    return docsPage({ config, path: '/docs', title: 'Build for OpenVibe.Bot', description: 'Build drivers and robot profiles for OpenVibe.Bot, the open robot control panel: the protocol, the profile format and a validator.', content });
}

// ── GET /docs/drivers ──────────────────────────────────────────────────────────────────────────────

function renderDriversPage({ config }) {
    const content = `
${kit.pageHead({ title: `Write a driver`, icon: 'code', back: { href: '/', label: 'Home' } })}
<p class="muted">A driver is how OpenVibe.Bot moves a specific piece of hardware. This page is the spec: build against it instead of reverse-engineering Bot. The full contract is ${out(`${BLOB}/docs/plugins.md`, 'plugins.md')} in OpenVibe Link.</p>

<section class="card"><h2>What a driver is</h2>
<p>A driver is a <b>separate executable</b> the OpenVibe Link core starts. It can be written in any language. The two speak <b>JSON lines over stdin/stdout</b>: one JSON object per line, UTF-8, in each direction. The core never links driver code; the robot drivers are Python 3 because their hardware libraries are.</p>
<p>Nothing but protocol lines may go to stdout. Send diagnostics to <b>stderr</b> (the Python runtime points file descriptor 1 at stderr and keeps a private copy for the protocol, because hardware libraries print).</p>
<p>The Link core itself speaks a different protocol to openvibe.bot (<code>bot.device-message@1</code>, ${out(`${BLOB}/docs/protocol.md`, 'protocol.md')}); a driver never speaks it. The core is the one that pairs, holds the control link, applies the deadman and the local Stop, and forwards already-validated commands to a driver.</p></section>

<section class="card"><h2>The three connection kinds</h2>
<p>The robot's profile carries a <code>kind</code>, which says where the Link runs relative to the robot:</p>
<ul>
<li><b>on-board</b> (<code>kind: "onboard"</code>) — the Link runs on the robot itself, over its own GPIO/I²C bus. Example: ${out(`${TREE}/plugins/adeept_adr036`, 'adeept_adr036')} on a Raspberry Pi.</li>
<li><b>bridge</b> (<code>kind: "bridge"</code>) — the Link runs on a computer next to the robot and drives it over the robot's own link. Example: ${out(`${TREE}/plugins/cozmo`, 'cozmo')} through PyCozmo, where the computer joins the robot's Wi-Fi on one interface and the internet on another.</li>
<li><b>server-side</b> (<code>kind: "server"</code>) — there is no Link on the robot at all: Bot attaches the device itself from the server. Examples: the ${inLink('/docs/profiles', 'simulated rover')} and an ONVIF camera.</li>
</ul>
<p>The pairing's <code>device_kind</code> is <code>onboard</code> or <code>bridge</code>; a server-side robot is not installed on a machine.</p></section>

<section class="card"><h2>Lifecycle</h2>
<ol>
<li>The core starts the process and sends <code>hello</code>.</li>
<li>The driver answers <code>describe</code> <b>before touching any hardware</b>.</li>
<li>Unless <code>hello.probe</code> is true, the driver opens its hardware with every actuator stopped and sends <code>ready</code> (or <code>fault</code> if it cannot). Probe mode is used by <code>openvibe-link pair</code> and <code>openvibe-link plugins</code>: describe, then wait for EOF without opening anything.</li>
<li>The core sends <code>heartbeat</code> every 250 ms and commands as they arrive; the driver answers each command with <code>ack</code> or <code>nack</code>, and sends <code>telemetry</code>, <code>event</code> and <code>video</code> whenever it has them.</li>
<li>On shutdown the core sends <code>stop</code> and closes stdin; the driver stops everything and exits. After 2 s it is killed.</li>
</ol>
<p>A driver that exits is restarted with exponential backoff (1 s doubling to 30 s, reset after a minute of uptime). It starts stopped; if a local Stop is latched, the core sends <code>stop</code> right after <code>hello</code>. A driver that does not describe itself within 15 s, or stops reading stdin, is killed.</p></section>

<section class="card"><h2>Messages</h2>
<p>Every message is one JSON object on one line with an <code>op</code> field. Command <code>value</code> has already been validated and clamped to the owner's limits by the core, and <code>deadline_ms</code> is relative to receipt and already capped.</p>
<h3>Core to driver</h3>
${message('hello', 'start-up: the driver answers describe; then sets up unless probe', '{ "op": "hello", "config": { "backend": "real" }, "probe": false }')}
${message('command', 'act, then answer ack or nack with the same id', '{ "op": "command", "id": "cmd_01J8Z4M2Q0R7T9YV3K6N8P1W2X", "kind": "drive", "value": { "throttle": 0.5, "steer": 0 }, "deadline_ms": 300 }')}
${message('heartbeat', 'the core clock; note the time for the deadman', '{ "op": "heartbeat", "t": 1728384000000 }')}
${message('stop', 'stop every actuator (idempotent, safe at any time)', '{ "op": "stop" }')}
<h3>Driver to core</h3>
${message('describe', 'the driver names itself and its capabilities, before hardware', '{ "op": "describe", "driver": "my_arm", "version": "0.1.0", "protocol": 1, "capabilities": { "actuator": { "names": ["shoulder", "gripper"] } }, "motion_kinds": ["drive", "actuator"] }')}
${message('ready', 'setup finished, every actuator stopped', '{ "op": "ready" }')}
${message('fault', 'the driver runs but cannot drive; commands get this code as nack', '{ "op": "fault", "fault_code": "hardware", "message": "gripper not responding" }')}
${message('ack', 'the command was carried out', '{ "op": "ack", "id": "cmd_01J8Z4M2Q0R7T9YV3K6N8P1W2X" }')}
${message('nack', 'the command was refused', '{ "op": "nack", "id": "cmd_01J8Z4M2Q0R7T9YV3K6N8P1W2X", "fault_code": "unsupported", "message": "only actuators" }')}
${message('telemetry', 'battery, signal and sensor readouts', '{ "op": "telemetry", "battery": { "volts": 7.4, "percent": 82 }, "rssi": -54, "sensors": { "distance_cm": 34 } }')}
<p class="muted"><strong>Phone sensors on LOOI:</strong> send them in <code>telemetry.sensors</code> as <code>compass</code> (<code>{ "heading": 212 }</code>, degrees), <code>gyro</code> (<code>{ "x": 0, "y": 0, "z": 0 }</code>), <code>tilt</code> (<code>{ "pitch": 0, "roll": 0 }</code>) and <code>rssi</code> (Wi-Fi RSSI, dBm). A robot profile exposes a sensor with a telemetry widget <code>{ "type": "telemetry", "capability": "sensor.&lt;key&gt;", "label": "…" }</code> in <code>server/profiles/&lt;robot&gt;.json</code>; a value reported under another key is mapped in <code>SENSOR_KEYS</code> (<code>sensor.signal</code> reads <code>rssi</code>). Only declared readouts reach watchers and the stage's <code>robot.sensors.&lt;key&gt;</code>.</p>
${message('event', 'a discrete thing that happened', '{ "op": "event", "name": "cliff", "fields": { "side": "left" } }')}
${message('video', 'a frame written to a file; the core reads and encodes it', '{ "op": "video", "format": "jpeg", "path": "/run/frame-1.jpg", "width": 640, "height": 360, "seq": 1 }')}
<p class="muted"><code>video</code> writes each frame to a temporary name and renames it, so a slow reader never sees a partial file. Plugin events (<code>cliff</code>, <code>picked_up</code>, <code>low_battery</code>, …) travel as <code>event</code>. There is no separate event message type.</p></section>

<section class="card"><h2>Safety rules (requirements, not options)</h2>
<p>A driver <b>must stop every actuator itself</b>, because the core dying must never leave motors running:</p>
<ul>
<li>when its <b>stdin closes</b> (EOF), then exit;</li>
<li>when a <b>motion command's deadline passes</b> without a newer command (its own timer to <code>deadline_ms</code>);</li>
<li>when it has <b>not heard a heartbeat for 1 s</b> (and refuse motion with <code>no_heartbeat</code> until they return);</li>
<li>on <code>stop</code> and a <code>halt</code> command;</li>
<li>when its own sensors say so (for example a cliff or a pick-up).</li>
</ul>
<p><code>stop</code> must be idempotent and safe at any time, including before setup. A local Stop that your own hardware holds stays local: keep refusing motion until it is released there.</p>
<p><b>A stop on the robot itself.</b> If your robot or bridge has its own stop (a button, a hotkey, a sensor you trust), send <code>{"op": "local_stop", "reason": "…"}</code> (Python: <code>self.local_stop("reason")</code>), or run <code>openvibe-link stop</code> from a terminal. That sets the Link's <i>local</i> Stop: every actuator stops within a quarter second, the panel shows the robot as stopped on the robot, and only <code>openvibe-link resume</code> on that machine releases it. It works even when the Link is not answering and survives restarts. The tray's own Stop stays local. Handlers must not block — slow work (speech synthesis, file I/O) goes on a thread.</p></section>

<section class="card"><h2>A minimal driver in Python</h2>
<p>The Python runtime (<code>openvibe_plugin</code>, ${out(`${TREE}/plugins/sdk`, 'plugins/sdk')}) implements every safety rule above, so a driver only says how to move its hardware. <code>motion_kinds</code> is the set of kinds the runtime stops at their deadline.</p>
${code(`from openvibe_plugin import Fault, Plugin, clamp, run

class Arm(Plugin):
    driver, version = "my_arm", "0.1.0"
    motion_kinds = frozenset({"drive", "actuator"})   # stop these at their deadline

    def describe(self, config):
        return {"actuator": {"names": ["shoulder", "gripper"]}}

    def setup(self, config):
        self.bus = open_serial(config["port"])           # every actuator stopped when this returns

    def handle(self, cmd):
        if cmd.kind != "actuator":
            raise Fault("unsupported")
        self.bus.speed(cmd.value["name"], clamp(cmd.value.get("value"), -1, 1))

    def stop(self):
        if getattr(self, "bus", None):
            self.bus.stop_all()

if __name__ == "__main__":
    raise SystemExit(run(Arm()))`)}
<p class="muted">Test it with <code>openvibe_plugin.Runtime(plugin, infile, outfile, clock)</code> and a fake clock, as the bundled drivers do.</p></section>

<section class="card"><h2>The same driver in plain stdin/stdout</h2>
<p>Any language: read one JSON object per line, write one per line, and keep your own stop timers. This is the same arm, without the SDK.</p>
${code(`#!/usr/bin/env python3
import json, sys, threading, time

last = time.monotonic()          # when the last heartbeat (or fresh motion command) arrived
latched = False

def out(message):
    sys.stdout.write(json.dumps(message) + "\\n")
    sys.stdout.flush()

def stop():
    pass                         # stop every actuator here: idempotent, safe even before setup

def watchdog():
    while True:
        time.sleep(0.1)
        if time.monotonic() - last > 1.0:   # the deadman: no heartbeat for 1 s stops it
            stop()

threading.Thread(target=watchdog, daemon=True).start()

for line in sys.stdin:                    # EOF means the core is gone: stop and exit
    m = json.loads(line)
    if m["op"] == "hello":
        out({"op": "describe", "driver": "my_arm", "version": "0.1.0", "protocol": 1,
             "capabilities": {"actuator": {"names": ["shoulder", "gripper"]}},
             "motion_kinds": ["drive", "actuator"]})
        if not m.get("probe"):
            out({"op": "ready"})          # open the bus with every actuator stopped, then say ready
    elif m["op"] == "command":
        if latched or m["kind"] != "actuator":
            out({"op": "nack", "id": m["id"], "fault_code": "unsupported", "message": "only actuators"})
            continue
        move(m["value"]["name"], m["value"].get("value"))   # clamp and set your own deadline_ms timer
        last = time.monotonic()
        out({"op": "ack", "id": m["id"]})
    elif m["op"] == "heartbeat":
        last = time.monotonic()
    elif m["op"] == "stop":
        stop()
stop()`)}</section>

<section class="card"><h2>Test it</h2>
<p><b>With the <code>dryrun</code> driver</b> (${out(`${TREE}/plugins/dryrun`, 'plugins/dryrun')}): it accepts every kind, logs it, reports simulated battery and distance, and asks the core for the test-pattern camera. Add it to your <code>config.json</code> plugins and set <code>config.record: "&lt;path&gt;"</code> to append one JSON line per <code>setup</code>, <code>command</code> and <code>stop</code> — end-to-end tests read that file to check what reached the "robot".</p>
${code('{ "plugins": [ { "name": "dryrun", "config": { "record": "/tmp/dryrun.jsonl" } } ] }')}
<p><b>With the simulated rover</b> on this site: add a robot and pick the <b>Simulated rover</b> profile (${inLink('/robots', 'Your robots')}). Bot runs it in-process, so the panel renders from the profile and drives with no hardware and no Link. Use it to see exactly what your profile shows before wiring a driver.</p></section>

<section class="card"><h2>Contribute it</h2>
<p>Open a pull request to ${out(NODE, 'OpenVibers/OpenVibe.Link')} adding your driver under ${out(`${TREE}/plugins`, 'plugins/')}, with the robot profile it pairs with. The profile is validated by Bot's loader (<code>bot.robot-profile@1</code> plus the capability, driver, widget and command registries), and the driver is reviewed before it runs on anyone's Link. A genuinely new capability, driver or widget name is one line in Bot's registries — never a schema change.</p></section>
`;
    return docsPage({ config, path: '/docs/drivers', title: 'Write a driver', description: 'How to write a driver for the OpenVibe Link: JSON lines over stdio, the lifecycle, every message, the safety rules, a Python example and how to test it.', content });
}

// ── GET /docs/profiles · POST /docs/profiles/validate ─────────────────────────────────────────────

/** The validator's answer block: "valid", or the readable list of problems. */
function validationResult(result) {
    if (!result) return '';
    if (result.valid) {
        const p = result.profile || {};
        const widgets = Array.isArray(p.widgets) ? p.widgets.length : 0;
        return `<section class="card" aria-labelledby="result-h"><h2 id="result-h">Result</h2>
<p role="status"><strong>This profile is valid.</strong></p>
<p class="muted">id <code>${esc(p.id)}</code>, version <code>${esc(p.version)}</code>, ${widgets} widget${widgets === 1 ? '' : 's'}. It passes the same checks a shipped profile does: the <code>bot.robot-profile@1</code> contract and the loader's capability, driver, widget and command registries.</p></section>`;
    }
    const n = result.problems.length;
    return `<section class="card" aria-labelledby="result-h"><h2 id="result-h">Result</h2>
<div class="error" role="alert"><p><strong>This profile is not valid (${n} problem${n === 1 ? '' : 's'}):</strong></p>
<ul>${result.problems.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></section>`;
}

function renderProfilesPage({ config, source = '', result = null } = {}) {
    const example = JSON.stringify(simRover, null, 2);
    const content = `
${kit.pageHead({ title: `Robot profiles`, icon: 'code', back: { href: '/', label: 'Home' } , lede: `A robot profile (bot.robot-profile@1) is the contract between a robot and its panel. The panel is a function of the profile: a new robot needs a profile, not code. Profiles ship as server/profiles/*.json, are validated by the loader, and are served at GET /api/v1/profiles.` })}<p>${inLink('/api/v1/profiles', 'Browse profiles')}</p>

<section class="card"><h2>Fields</h2>
<ul>
<li><code>id</code> — the profile's name, <code>^[a-z][a-z0-9._-]{1,63}$</code> (for example <code>sim.rover</code>).</li>
<li><code>version</code> — a positive integer; a new profile is a new version.</li>
<li><code>name</code> — what the owner sees. <code>vendor</code>, <code>description</code> — optional.</li>
<li><code>kind</code> — <code>onboard</code>, <code>bridge</code> or <code>server</code> (see ${inLink('/docs/drivers', 'Write a driver')}).</li>
<li><code>capabilities</code> — one or more of the registry: <code>drive.differential</code>, <code>drive.mecanum</code>, <code>servo.pan_tilt</code>, <code>head</code>, <code>lift</code>, <code>lights.rgb</code>, <code>lights.backpack</code>, <code>lights.cube</code>, <code>speaker.horn</code>, <code>speaker.say</code>, <code>display.text</code>, <code>sensor.ultrasonic</code>, <code>sensor.line</code>, <code>sensor.cliff</code>, <code>sensor.pickup</code>, <code>sensor.tilt</code>, <code>sensor.compass</code>, <code>sensor.gyro</code>, <code>sensor.signal</code>, <code>battery</code>, <code>ptz</code>, <code>camera</code>, <code>relay</code>. A typo is refused at load.</li>
<li><code>variants</code> — optional: one profile, several wheel layouts.</li>
<li><code>mapping</code> — <code>{ "driver": … }</code>, one of <code>pca9685</code>, <code>ads7830</code>, <code>cozmo</code>, <code>looi</code>, <code>onvif</code>, <code>sim</code>, <code>relay</code>, plus the driver's own hardware map (addresses, channels). A driver's side action the closed <code>commands</code> schema cannot name goes in the open <code>mapping.actions</code>; LOOI declares <code>["headlight"]</code>, which the gate allows to the owner and People Operators and renders with the head controls.</li>
<li><code>commands</code> — what the driver accepts, keyed by kind: <code>drive</code> and <code>ptz</code> (<code>{ axes: { &lt;axis&gt;: [min, max] } }</code>), <code>actuator</code> (<code>{ names: { &lt;name&gt;: { type: number|rgb|tone|bool, … } } }</code>), <code>say</code>, <code>display</code>, <code>button</code> and <code>point</code>. Every profile also takes <code>halt</code>. The gate allows only the kinds declared here and builds every value from it.</li>
<li><code>widgets</code> — the panel, in order. Each is <code>{ type, capability?, label?, command? }</code>; types are <code>drive</code>, <code>pan-tilt</code>, <code>servo</code>, <code>lights</code>, <code>horn</code>, <code>speaker</code>, <code>display</code>, <code>telemetry</code>, <code>battery</code>, <code>latency</code>, <code>ptz</code>, <code>camera</code>, <code>head</code>, <code>lift</code>, <code>buttons</code>, <code>video_click</code>. A widget that sends commands names them in <code>command</code>, checked against <code>commands</code> at load.</li>
<li><code>camera</code> — optional: <code>{ transport: "whip"|"onvif"|"rtsp", resolution }</code>.</li>
<li><code>limits</code> — optional, with defaults: <code>max_speed</code> and <code>max_turn</code> (1), <code>max_command_ms</code> (300), <code>heartbeat_ms</code> (1000). Positive; the stricter of these and the server's own limits applies.</li>
<li><code>ceiling</code> — optional: <code>{ max_speed, max_turn }</code>, what a robot's owner may raise those two to after commissioning it. It defaults to <code>limits</code>, so a profile without one never goes above them.</li>
</ul>
<p class="muted">The schema is <code>bot.robot-profile@1</code>; capability and widget names are open strings checked against the registries in <code>server/profiles/index.js</code>, so a new one is one line there, never a schema change.</p></section>

<section class="card"><h2>A full example</h2>
<p>The simulated rover (<code>sim.rover</code>), the profile the in-process simulator on this site runs:</p>
${code(example)}</section>

<section class="card"><h2>Validate a profile</h2>
<p>Paste a profile JSON. It is run through exactly the checks a shipped profile gets.</p>
<form method="post" action="/docs/profiles/validate">
<label class="field"><span class="field-label">Profile JSON</span>
<textarea name="profile" rows="14" spellcheck="false" autocomplete="off" placeholder="{ &quot;id&quot;: &quot;my.robot&quot;, ... }" required>${esc(source)}</textarea></label>
<button type="submit" class="primary">Validate</button>
</form>
<p class="muted">Tools can POST the profile as JSON to <code>/api/v1/profiles/validate</code> and read <code>{ valid, problems }</code> back.</p></section>

${validationResult(result)}
`;
    return docsPage({ config, path: '/docs/profiles', title: 'Robot profiles', description: 'The bot.robot-profile@1 format that turns a driver\'s capabilities into a panel, a full example, and a validator for your own profile.', content });
}

// ── GET /docs/automation ──────────────────────────────────────────────────────────────────────────

const WEBHOOK_VERIFY = `const { verifyDeliveryV2 } = require('openvibe-sdk/events');

// Express, with the raw body: the signature covers the exact bytes Bot sent.
app.post('/robot-events', express.text({ type: 'application/json' }), (req, res) => {
    if (!verifyDeliveryV2(req.body, req.headers, process.env.ROBOT_WEBHOOK_SECRET)) return res.status(401).end();
    const event = JSON.parse(req.body);   // { id, type, robot_id, occurred_at, data }
    if (event.type === 'bot.robot.offline') console.log('robot', event.robot_id, 'is offline');
    res.status(204).end();
});`;

const ACCOUNT_CALL = `curl https://openvibe.bot/api/v1/me \\
  -H "Authorization: Bearer $OPENVIBE_TOKEN"
# Response: {"subject": "usr_…", "username": "alex", "display_name": "Alex"}`;
const COMMISSION_CALL = `curl -X POST https://openvibe.bot/api/v1/robots/rob_…/commission \\
  -H "Authorization: Bearer $OPENVIBE_TOKEN" -H "Content-Type: application/json" \\
  -d '{"confirm": true}'
# Response: {"robot": {"id": "rob_…", "commissioned": {"at": "…", "by": "usr_…"}, …}}
# Undo it, back to the profile's defaults at once:
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/uncommission \\
  -H "Authorization: Bearer $OPENVIBE_TOKEN"`;

const STEPS_CALL = `curl -X POST https://openvibe.bot/api/v1/robots/rob_…/steps \\
  -H "Authorization: Bearer $OPENVIBE_TOKEN" -H "Content-Type: application/json" \\
  -d '{"steps": "forward 1\\nleft 0.5\\nheadlights #00ff00\\nstop"}'
# Response: {"robot_id": "rob_…", "result": "done", "steps": 4}`;

function renderAutomationPage({ config }) {
    const content = `
${kit.pageHead({ title: `Routines, webhooks and your agent`, icon: 'code', back: { href: '/', label: 'Home' } , lede: `A robot can move without anyone holding the controls, tell your own server what happened to it, and take orders from your OpenVibe.Actor agent. Every one of these goes through the same gate as a person at the panel: the robot's limits and cooldowns apply, and the audit records each command.` })}

<section class="card" aria-labelledby="steps-h"><h2 id="steps-h">Steps</h2>
<p>Routines and the agent both speak in steps, one per line, checked against the robot's own profile. A robot takes only what it has:</p>
<ul>
<li><code>forward 2</code>, <code>back 1 0.4</code>, <code>left 0.5</code>, <code>right 0.5</code>: drive for that many seconds, at an optional speed (0–1); <code>stop</code>.</li>
<li><code>wait 1</code>: pause.</li>
<li><code>say Hello</code>, <code>face happy</code>, <code>show Hi</code>: speech, a face or text on its display.</li>
<li><code>headlights #ff8800</code>, <code>horn A4 0.3</code>, <code>lights off</code>, <code>pan 0.5 1</code>: an actuator or a camera axis by its name in the profile, with a value and how long to hold it.</li>
<li><code>press horn</code>: one of its buttons.</li>
</ul>
<p>A held step (a motion or a tone) is re-sent inside the device's deadman window and released at its end. A refused step (the robot going offline, a cooldown) stops the rest, with the reason.</p></section>

<section class="card" aria-labelledby="routines-h"><h2 id="routines-h">Routines</h2>
<p>On a robot's panel, under <b>Routines</b>, the owner names a routine, writes its steps and picks when it runs:</p>
<ul>
<li>when the owner presses Run;</li>
<li>every N minutes (at least 5);</li>
<li>daily at a UTC time, on chosen weekdays;</li>
<li>each time the robot comes online.</li>
</ul>
<p>A routine runs as the owner. One routine runs on a robot at a time; removing a running routine stops it. Limits: 60 steps, 60 seconds a step, 10 minutes in all. The same list is <code>GET|POST /api/v1/robots/:id/routines</code>, <code>POST …/routines/:rid/run</code> and <code>DELETE …/routines/:rid</code>, for the owner or a service with <code>bot.robot.manage</code>.</p></section>

<section class="card" aria-labelledby="hooks-h"><h2 id="hooks-h">Webhooks</h2>
<p>Under <b>Webhooks</b>, the owner adds up to five https addresses, each for some of the robot's events: <code>bot.robot.online</code>, <code>bot.robot.offline</code>, <code>bot.command.refused</code>. Each hook has its own secret (<code>whsec_…</code>), shown once when it is made.</p>
<p>Bot posts <code>{ id, type, robot_id, occurred_at, data }</code>, signed the way OpenVibe.Events signs a delivery (<code>X-OpenVibe-Timestamp</code>, <code>X-OpenVibe-Signature-V2</code>), only to public addresses, never following a redirect. Anything but a 2xx is retried after 30 seconds, then 2, 10, 30 and 120 minutes. Check the signature before trusting a delivery:</p>
${code(WEBHOOK_VERIFY)}
<p class="muted">The API is <code>GET|POST /api/v1/robots/:id/webhooks</code> (the POST answers the secret) and <code>DELETE …/webhooks/:hid</code>.</p></section>

<section class="card" aria-labelledby="agent-h"><h2 id="agent-h">Your agent</h2>
<p>On the panel, <b>Your agent</b> has one switch: <b>Let my OpenVibe.Actor agent drive this robot</b>. It is off until the owner turns it on. With it on, a task you give ${out('https://openvibe.actor', 'OpenVibe.Actor')}, such as "drive my rover forward for a second and turn its lights green", can see your robots (online, battery, sensors) and run steps on this one, as you. It never acts for anyone else, and turning the switch off stops it at once.</p>
<p>Your own token runs steps directly, and answers when they end:</p>
${code(STEPS_CALL)}
<p class="muted"><code>GET /api/v1/robots/:id/steps</code> answers the robot's state and the step words it takes. A call takes at most 20 steps and 30 seconds; the agent's calls are refused with <code>403 bot.agent_not_allowed</code> while the switch is off.</p></section>

<section class="card" aria-labelledby="account-h"><h2 id="account-h">Find your account ID</h2>
<p>Every person is a <code>usr_…</code> subject, and it is what an owner names when they add an operator or hand a robot to a service. Your own token answers it:</p>
${code(ACCOUNT_CALL)}
<p>A robot's answer carries its owner and the limits it really enforces, so an integrator never has to read <code>limits: {}</code> as "no limits": <code>owner_subject</code>, <code>effective_limits</code> (<code>max_speed</code>, <code>max_turn</code>, <code>max_command_ms</code>, <code>heartbeat_ms</code>) and <code>limits_source</code> (<code>profile</code> and <code>robot</code>). The same ID is on <a href="https://openvibe.network/my">openvibe.network/my</a>, and Network answers it at <code>GET https://openvibe.network/api/auth/me</code> as <code>user.subject_id</code>.</p></section>
<section class="card" aria-labelledby="commission-h"><h2 id="commission-h">Higher limits, commissioned</h2>
<p>A profile's <code>limits</code> are every robot's defaults and clamp its commands. If the hardware can do more, the profile names a <code>ceiling</code>, and the robot's owner may — only after commissioning that robot — set its own <code>max_speed</code> and <code>max_turn</code> above the default and up to that ceiling. Without commissioning they are clamped to the default exactly as before, and <code>max_command_ms</code> is never raised. Commissioning records who and when in the audit; uncommissioning returns the robot to the defaults at once. Operators, apps and agents can never commission a robot or raise a limit.</p>
${code(COMMISSION_CALL)}
<p class="muted">On the panel it is under <b>Commissioned limits</b>. The same action is <code>POST /api/v1/robots/:id/commission</code> (body <code>{ "confirm": true }</code>) and <code>POST /api/v1/robots/:id/uncommission</code>.</p></section>
`;
    return docsPage({ config, path: '/docs/automation', title: 'Routines, webhooks and your agent', description: 'Make a robot run steps on a schedule, send its events to your server signed, and let your OpenVibe.Actor agent drive it, all through the same gate.', content });
}


// ── GET /docs/computers ────────────────────────────────────────────────────────────────────────────

const COMPUTER_INSTALL = `curl -fsSL https://openvibe.link/install | sh -s -- \\
  --network https://openvibe.network --pairing pair_… --code ABCD-1234 --computer ask`;
const COMPUTER_APPROVE = `openvibe-link approvals          # what waits: id, kind, what it would do
openvibe-link approve cmd_01J…   # let it run
openvibe-link deny cmd_01J…      # refuse it
openvibe-link stop               # the kill switch: observe only until resume
openvibe-link tray               # the same in your notification area (Linux, Windows)`;
const COMPUTER_CALL = `curl -X POST https://openvibe.bot/api/v1/machines/dev_…/commands \\
  -H "Authorization: Bearer $OPENVIBE_TOKEN" -H "Content-Type: application/json" \\
  -d '{"kind": "exec", "value": {"argv": ["git", "status", "--short"], "cwd": "/home/you/site"}}'
# Response: {"machine_id": "dev_…", "result": "ack", "data": {"exit_code": 0, "stdout": " M index.html\\n", …}}`;

function renderComputersPage({ config }) {
    const content = `
${kit.pageHead({ title: `Your computer for your agents`, icon: 'code', back: { href: '/', label: 'Home' } , lede: `The OpenVibe Link's computer plugin lets your agents use your own computer: its terminal, its files, its screen and (when you allow it) its mouse and keyboard. It is off unless you install it, it never runs as root, and you decide what it may do on the computer itself. Nothing on OpenVibe can raise that level.` })}

<section class="card" aria-labelledby="install-h"><h2 id="install-h">Install it</h2>
<p>On ${out('https://openvibe.link/machines', 'Your machines')}, choose <b>Add a machine</b> and run the command under <b>Let your agents use it</b> on the computer, from your own account (the installer uses sudo itself):</p>
<pre tabindex="0" class="installer install-command"><code data-copy-source>${esc(COMPUTER_INSTALL)}</code></pre>
<button type="button" class="copy" data-copy data-copy-label="Copy the command"><span data-copy-label>Copy the command</span></button>
<p class="muted">The installer is also at <a href="https://openvibe.link/install">openvibe.link/install</a>, which keeps working. What the Link is and what it does is on <a href="https://openvibe.link">openvibe.link</a>.</p>
<p>The Link then runs as you, never as root, and its only folder is your home folder. Linux for now; elsewhere, run the Link in your own session with the plugin in its config (${out(`${BLOB}/docs/computer.md`, 'computer.md')}).</p></section>

<section class="card" aria-labelledby="levels-h"><h2 id="levels-h">Levels, set on the computer</h2>
<ul>
<li><b>observe</b> (the default): take a screenshot; list, inspect and read files inside its folders.</li>
<li><b>ask</b>: also run programs, write files there and use the mouse and keyboard, each only after you approve it on the computer (the approval says exactly what: "click at 640, 360", "type 12 characters", "press ctrl+s").</li>
<li><b>trusted</b>: run programs, write files inside its folders and use the mouse and keyboard without asking.</li>
<li><b>full</b>: as trusted, anywhere your account can reach.</li>
</ul>
<p>A program is always a program and its arguments, never a shell line. It runs for at most the time you set (30 seconds by default), at most two at once, and its output is cut at 64 KB. A path is checked after links are followed, so a link out of a folder is outside it.</p></section>

<section class="card" aria-labelledby="approve-h"><h2 id="approve-h">Approving on the computer</h2>
<p>At level <b>ask</b>, a request waits up to two minutes for your answer. You can answer in three places:</p>
<ul>
<li><b>The tray</b> (Linux and Windows). <code>openvibe-link tray</code> lists what waits, each with <b>Approve</b> and <b>Deny</b>, beside the stop and resume. It raises a notification with the same two buttons, and its icon turns amber while something waits. The installer starts it when you sign in.</li>
<li><b>A notification or dialog</b> from the Link itself when it runs in your session: buttons on Linux, a dialog whose default is Deny on macOS.</li>
<li><b>The command line</b>:</li>
</ul>
${code(COMPUTER_APPROVE)}
<p>An approval is not taken while the agent is using the mouse or keyboard, nor for two seconds after, so a click the agent makes can never press Approve. Deny always goes through.</p>
<p>The local stop drops the computer to observe at once: what runs is killed, what waits is denied, and nothing runs or changes until you resume.</p></section>

<section class="card" aria-labelledby="agent-c-h"><h2 id="agent-c-h">Your agent</h2>
<p>On ${out('https://openvibe.link/machines', 'Your machines')}, <b>Let my agent use this computer</b> is off until you turn it on. With it on, a task you give ${out('https://openvibe.actor', 'OpenVibe.Actor')}, such as "what changed in ~/site today?", can list and read files, run programs and write files there, as you and at your level. The ${out('https://openvibe.actor/console', 'Console')} shows what waits for you. Turning the switch off stops it at once.</p>
<p><b>Let my watches check things from this computer</b> is a separate switch. It lets ${out('https://openvibe.watch', 'OpenVibe.Watch')} probe your own network from the computer for your watches, for example "tell me when my NAS stops answering". It allows only probes: one GET or one TCP connect, to private addresses only.</p></section>

<section class="card" aria-labelledby="desks-h"><h2 id="desks-h">Desks: a computer of its own for each task</h2>
<p>Your agent does not use your screen. Each task gets a <b>desk</b> on one of your machines: a screen, browser, files and sign-ins of its own, so several tasks work at once without touching each other or you.</p>
<ul>
<li><b>Two kinds.</b> A <b>browser desk</b> is a browser alone, with no screen to draw. It costs about half as much, so it is what most web work gets, and it runs on a Mac too. A <b>whole desk</b> is a full screen where the agent can also open programs, such as an office suite or a terminal (OpenVibe Link v0.26.0; Linux).</li>
<li><b>Watch it, take it over.</b> A running task shows <b>Watch and take over</b> on its page in ${out('https://openvibe.actor', 'OpenVibe.Actor')}, and Vibe offers the same link in your chat. While you use the mouse and keyboard there, the agent waits; when you stop, it goes on.</li>
<li><b>It hands you the steps that are yours.</b> For a sign-in, a code sent to your phone, a CAPTCHA or a payment, the agent gets the page ready and asks you to do that step on its desk ("Needs you"). It never types a password itself.</li>
<li><b>Sign in once.</b> On OpenVibe Link v0.24.0 or newer, your agent's browser profile is kept on each machine: a site you signed in to on one task's desk is still signed in on the next.</li>
<li><b>Never your own network.</b> Every page the agent's browser opens goes through a guard on the machine (Link v0.25.0): nothing on it can reach your router, printer or other computers at home, unless you set the machine to <b>full</b>.</li>
<li><b>A spare computer as a desk host.</b> An old laptop or a mini PC can host desks for all your tasks: on ${out('https://openvibe.link/machines', 'Your machines')}, choose <b>Add a machine</b> and run the desk host command (Linux). It needs no screen, keyboard or sign-in, runs under an account of its own, and is used before your own computer when a task can work anywhere.</li>
<li><b>See and stop them.</b> Each machine says how many desks run on it; <b>See its desks</b> lists them, to watch, take over or stop. A desk nobody uses for 15 minutes stops by itself, and the computer's kill switch (<code>openvibe-link stop</code>) stops them all.</li>
</ul>
<p>How many run at once depends on the machine's memory (one whole desk per 2 GB by default; a browser desk counts as half). The details are in ${out(`${BLOB}/docs/computer.md`, 'computer.md')}.</p></section>

<section class="card" aria-labelledby="models-c-h"><h2 id="models-c-h">Your own models</h2>
<p>If you run a model on your computer (Ollama, LM Studio or llama.cpp's server), your OpenVibe AI can think with it: free, private to you, and with no port opened.</p>
<ul>
<li><b>Set it up.</b> On ${out('https://openvibe.link/machines', 'Your machines')}, choose <b>Add a machine</b> and run the command under <b>Use the models you run on it</b>, or add <code>--ai</code> to any other one (OpenVibe Link v0.28.0 or newer). The installer says which model server it finds.</li>
<li><b>Turn it on.</b> The machine's card lists its models and how fast they answer there. <b>Let my AI use this computer's models</b> lets OpenVibe ask them for you; nothing reaches them before that.</li>
<li><b>Use it.</b> <b>Use these models in OpenVibe.Chat</b> fills in "Your AI key" on OpenVibe.Chat. Your Vibe and the AI members you set up can then think with your computer. On OpenVibe.Live, a streamer's AI viewers can too: choose <b>A model on my own computer</b> as their AI source.</li>
<li><b>Any of your computers.</b> Choose <b>any of my computers</b> instead of one, and OpenVibe asks the fastest of yours that is on and has the model, then the next when one is busy.</li>
<li><b>Only yours, only for you.</b> A request goes to your computer only when it is your own work, and never to anyone else's computer. When your computer is off, it waits for you: it is never answered by another provider in its place. The machine's record on openvibe.bot keeps the model and how much was asked, never the text.</li>
</ul>
<p>The details are in ${out(`${BLOB}/docs/ai.md`, 'ai.md')}.</p></section>

<section class="card" aria-labelledby="screen-c-h"><h2 id="screen-c-h">Watch your screen live</h2>
<p>On ${out('https://openvibe.link/machines', 'Your machines')}, <b>Show my screen</b> shows the computer's screen live, to you only, for 10 minutes (30 seconds to 30 minutes through the API).</p>
<ul>
<li><b>Private.</b> It goes to a private stream of that computer's own: nothing is recorded, it never appears on OpenVibe Live, and only you can open it. Your agents, your watches and anyone else cannot start it.</li>
<li><b>How it is captured.</b> The computer takes a few pictures of its screen a second with the same tools as a screenshot. It needs OpenVibe Link v0.12.0 or newer, with the computer plugin running in your desktop session.</li>
<li><b>It says so.</b> The desktop shows a notice when it starts, and <code>openvibe-link status</code> shows it while it runs.</li>
<li><b>Stopping it.</b> <b>Stop showing my screen</b> ends it, and so do its time running out and <code>openvibe-link stop</code> on the computer, at once. To never offer it, set <code>allow_screen_stream: false</code> in the plugin's config.</li>
</ul>
<p>From the API, with your own token: <code>POST /api/v1/machines/:id/screen</code> (<code>seconds</code>, <code>fps</code> from 1 to 5) starts it, <code>GET</code> answers <code>signaling_url</code> once the computer is sending, and <code>DELETE</code> stops it. On a desk, <code>POST /api/v1/machines/:id/screen/hold</code> (<code>take</code> true or false) takes it over from the agent or gives it back: while you have it, the agent's browser steps there wait. A desk link to use it has the same <b>Take over</b> button.</p></section>

<section class="card" aria-labelledby="api-c-h"><h2 id="api-c-h">The API</h2>
<p>Your own token reaches your own computers. The answer comes back in <code>data</code>:</p>
${code(COMPUTER_CALL)}
<ul>
<li><code>exec</code>: <code>argv</code>, <code>cwd</code>, <code>timeout_s</code>, <code>stdin</code>, and returns <code>exit_code</code>, <code>stdout</code>, <code>stderr</code>, <code>truncated</code>, <code>timed_out</code>.</li>
<li><code>fs</code>: <code>op</code> list, stat, read (<code>offset</code>, <code>length</code>), write (<code>content_b64</code>, <code>mode</code> create, overwrite or append) or mkdir, and an absolute <code>path</code>.</li>
<li><code>screen</code>: <code>max_width</code>, and returns a JPEG in <code>content_b64</code>.</li>
<li><code>browser</code>: <code>action</code>, which is one of:
<ul>
<li><code>open</code> a <code>url</code>;</li>
<li><code>click</code> a CSS <code>selector</code> or the button or link showing <code>text</code>;</li>
<li><code>fill</code> a field (<code>selector</code> and <code>text</code>);</li>
<li><code>press</code> a <code>key</code>;</li>
<li><code>back</code>, <code>read</code>, <code>screenshot</code> or <code>close</code>.</li>
</ul>
The page answers with its URL, title, text and links. The browser is the agent's own, in a profile of its own on your computer; it never sees your browser's sessions. Reading, screenshots and closing run at every level; the rest are approved one by one at ask. Below full, <code>open</code> refuses an address on your own network. The audit keeps the host, the selector, the key and the number of characters filled, never the text.</li>
<li><code>input</code>: <code>action</code> (<code>move</code>, <code>click</code>, <code>double_click</code>, <code>right_click</code> at <code>x</code>, <code>y</code>; <code>scroll</code> by <code>dy</code>; <code>type</code> a <code>text</code>; <code>key</code> one key or chord such as <code>ctrl+s</code>), with <code>width</code> and <code>height</code> of the screenshot the coordinates come from; the computer scales them to its real screen. It acts, so your level decides: never at observe, approved one by one at ask. xdotool on Linux (X11), cliclick on macOS. The audit keeps the action and the number of characters typed, never the text.</li>
<li><code>desk</code>: <code>action</code> <code>start</code> (with <code>desk</code> <code>desk-&lt;name&gt;</code>, <code>kind</code> <code>browser</code> or <code>desktop</code>, and a kept <code>profile</code>), <code>stop</code>, <code>status</code> or <code>list</code>. <code>screen</code>, <code>input</code>, <code>browser</code> and <code>exec</code> then take the same <code>desk</code> to act there, never on your own screen; <code>exec</code> also takes <code>detach</code> to leave a program running on a whole desk until the desk stops.</li>
<li><code>ai</code>: <code>model</code> (one of its models), <code>messages</code> (<code>role</code> and <code>content</code>), <code>max_tokens</code>, <code>temperature</code>, and returns <code>message</code>, <code>usage</code> and <code>ms</code>, from the computer's own model server. <code>POST /api/v1/machines/:id/ai-models</code> with <code>on</code> is the switch above; OpenVibe's own AI uses the models only while it is on.</li>
<li><code>probe</code>: <code>target</code> (<code>http(s)://…</code> or <code>tcp://host:port</code> on the computer's own network), and returns the status and body of one GET, or whether the port is open. It is read-only and runs at every level.</li>
</ul>
<p class="muted"><code>GET /api/v1/machines</code> lists your machines with their level, its <code>node_id</code> on Network (<code>lnk_…</code>) and, for a machine running OpenVibe.Codes agents, the <code>fleet</code> its Link last reported (<code>fleet_at</code> says when): each agent's id, whether it is installed and signed in, each limit window's label, used and limit and when it frees, and any promotional API credit as its own <code>credit_expiry</code> list (label, what is left, currency and when it expires; it does not reset) — labels, numbers and times only, never a key, a token or an account name. A machine whose plugin is off answers <code>409 bot.computer_off</code>; a refusal on the computer answers <code>result: "nack"</code> with the reason. The audit keeps the program name or the file and path, never its content.</p></section>
`;
    return docsPage({ config, path: '/docs/computers', title: 'Your computer for your agents', description: 'Let your agents use your own computer through the OpenVibe Link: a desk of its own for each task (watch it and take it over), its terminal, files, screen, mouse and keyboard, at the level you set on the computer, with approvals there and a kill switch; and let your AI think with the models you run on it.', content });
}


// ── GET /docs/stage ───────────────────────────────────────────────────────────────────────────────

const STAGE_GAME = `// A game: Bot runs it in a sandbox and every viewer draws the same world from view().
// Coordinates are shares of the video: x 0 (left) to 1 (right), y 0 (top) to 1 (bottom).
module.exports = {
    meta: { name: 'Bubbles', tick_hz: 10, styles: ['red', 'blue'], join: 'Pick a colour', tap: 'Tap to move' },
    init(world) { world.players = {}; },
    join(world, player, args, save) {                     // player: { id, name, role, guest }; save: kept progress or null
        if (Object.keys(world.players).length >= 30) return 'Full right now.';   // a string refuses, in words
        world.players[player.id] = { x: 0.5, y: 0.5, tx: 0.5, ty: 0.5, style: args.style || 'red', name: player.name, score: (save && save.score) || 0 };
    },
    leave(world, player) { delete world.players[player.id]; },
    input(world, player, input) {                         // { type: 'tap', x, y }, or your own types from buttons
        const p = world.players[player.id];
        if (p && input.type === 'tap') { p.tx = input.x; p.ty = input.y; }
    },
    owner(world, action, args) { if (action === 'reset') world.players = {}; },   // the owner's and Mods' tools
    tick(world, dt) {
        for (const p of Object.values(world.players)) { p.x += (p.tx - p.x) * Math.min(1, dt * 3); p.y += (p.ty - p.y) * Math.min(1, dt * 3); }
    },
    view(world) {
        const all = Object.values(world.players);
        return {
            sprites: all.map((p, i) => ({ id: String(i), player: Object.keys(world.players)[i], style: p.style, x: p.x, y: p.y, size: 1, anim: 'idle', label: p.name })),
            dots: [], hud: { players: all.length }, events: [],
        };
    },
    saves(world) { const out = {}; for (const [id, p] of Object.entries(world.players)) out[id] = { score: p.score }; return out; },
};`;

const STAGE_KIT = `const kit = require('stage/kit');
module.exports = {
  meta: {
    name: 'Bubble Pop', join: 'Pick a bubble', styles: ['pink', 'fish'],
    input: { tap: true, aim: true, keys: ['up', 'down', 'left', 'right', 'a'], a: 'Dash' },
    art: {                                        // drawn by every viewer's browser: no picture needed
      pink: { body: 'shape', shape: 'blob', color: '#ff6a9a' },
      fish: { body: 'parts', color: '#ff8a3d', accent: '#ffd84a', parts: [
        { p: 'tri', x: -0.8, w: 0.55, h: 0.9, c: 'accent', swing: { deg: 24, hz: 3, at: [-0.55, 0], when: 'move' } },
        { p: 'ellipse', x: 0.1, w: 1.5, h: 1, c: 'body', line: 0.05, lc: 'dark' },
        { p: 'circle', x: 0.55, y: -0.12, r: 0.15, c: 'white', blink: true },
        { p: 'circle', x: 0.59, y: -0.1, r: 0.08, c: 'eye', blink: true } ] },
    },
    tools: [{ name: 'spark', label: 'Sparkle here', tap: true }, { name: 'clear', label: 'Clear', confirm: 'Clear them all?' }],
    effects: { pop: [{ fx: 'sparkle', color: '#ffd84a' }, { fx: 'word', text: '+1' }], ten: [{ fx: 'confetti' }, { fx: 'shake' }] },
  },
  // … init, join, input (taps, aims, keys: kit.press / kit.axis), owner, tick (kit.steer, kit.hits, kit.every) …
  view(world) {
    return {
      sprites: [/* { id, player, style, x, y, flip, pace, label, say } */],
      shapes: [/* { kind: 'star', id, x, y, r: 0.02, color: '#ffd84a', glow: '#ffe98a' } */],
      events: kit.drain(world),
    };
  },
};`;

const STAGE_RULE = `{ "kind": "rule", "name": "Feeding time", "props": {
  "trigger": { "type": "every", "minutes": 30 },
  // or { "type": "daily", "at": "20:30", "tz": "America/Los_Angeles" }
  // or { "type": "when", "value": "poll.stg_….total", "op": ">=", "than": 50, "cooldown_s": 300 }
  "actions": [
    { "do": "poll", "element": "stg_…", "op": "close" },
    { "do": "tool", "name": "food", "args": { "count": 8 } },
    { "do": "show", "element": "stg_…" }
  ]
} }
# Run it now: POST /api/v1/robots/rob_…/stage/elements/stg_…/run`;

const STAGE_STYLE = `style: {
    font: 'rounded',            // system, rounded, serif, mono, display
    size: 1.3, weight: 800,     // 0.5 to 4 times its own size; 400, 600 or 800
    color: '#ffffff', bg: '#102030', bg_opacity: 0.6,
    border: '#6fd3ff', border_width: 2, radius: 16, padding: 0.6,
    shadow: true, opacity: 1, align: 'center',
    animation: 'pop',           // fade, pop, slide (once, as it appears); pulse, float, glow (always)
}`;

const STAGE_OPTIONS = `meta: {
    name: 'Shrimp Quest', actions: 'Upgrades', you: { size: 'Size', pellets: 'Pellets' },
    options: [
        { key: 'characters', type: 'list', styles: true, label: 'Shrimp to pick from', min_items: 1, max_items: 8,
          fields: [{ key: 'key', type: 'text' }, { key: 'label', type: 'text' }, { key: 'color', type: 'color', default: '#e0533f' }],
          default: [{ key: 'red', label: 'Red', color: '#e0533f' }] },
        { key: 'speed', type: 'number', label: 'Swim speed', min: 0.04, max: 0.6, step: 0.01, default: 0.16, unit: 'tank/s', group: 'Shrimp' },
        { key: 'auto_feed_min', type: 'integer', label: 'Feed by itself every', min: 0, max: 240, default: 0, unit: 'min', group: 'Food' },
        { key: 'upgrades', type: 'boolean', label: 'Upgrades', default: true, group: 'Upgrades' },
    ],
},
// …and in any handler: ctx.options.speed, ctx.options.characters`;

const STAGE_STYLES = `"styles": {
  "red": {
    "asset": "<the uploaded sheet's id>",
    "frame_w": 128, "frame_h": 96, "faces": "right",
    "anims": {
      "idle": { "row": 0, "frames": 4, "fps": 6 },
      "swim": { "row": 1, "frames": 8, "fps": 12 }
    }
  }
}`;

const STAGE_CALLS = `# Everything on a robot's stage (its owner, or a service acting for them)
curl https://openvibe.bot/api/v1/robots/rob_…/stage -H "Authorization: Bearer $TOKEN"

# Put Shrimp Quest on it
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/elements -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/json' -d '{"kind":"game","name":"Shrimp Quest","props":{"template":"shrimp-quest"}}'

# A live counter in the top right
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/elements -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/json' \\
  -d '{"kind":"stat","props":{"label":"Shrimp","value":"game.hud.shrimp"},"place":{"overlay":{"x":0.78,"y":0.03,"w":0.2,"h":0.1}}}'

# Upload a sprite sheet (PNG, WebP or GIF; 1 MB, 4096 px)
curl -X POST 'https://openvibe.bot/api/v1/robots/rob_…/stage/assets?name=red-shrimp.png' -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: image/png' --data-binary @red-shrimp.png

# Drop food, as the owner would from the overlay
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/actions -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/json' -d '{"action":"food","args":{"count":5}}'

# A game's earlier code (each change keeps the code it replaced, the last 20), one of them, and a restore
curl https://openvibe.bot/api/v1/robots/rob_…/stage/elements/stg_…/versions -H "Authorization: Bearer $TOKEN"
curl https://openvibe.bot/api/v1/robots/rob_…/stage/elements/stg_…/versions/3 -H "Authorization: Bearer $TOKEN"
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/elements/stg_…/versions/3/restore -H "Authorization: Bearer $TOKEN"

# Copy the stage of another of your robots here (its elements, a game's code, pictures and sounds; "replace": true
# clears this one first); the robots with a stage you can copy from
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/copy -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/json' -d '{"from":"rob_…","replace":false}'
curl https://openvibe.bot/api/v1/robots/rob_…/stage/copy-sources -H "Authorization: Bearer $TOKEN"

# A picture or sound from a link (HTTPS, a public address; checked by its bytes as any upload)
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/assets/from-url -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com/glass-shrimp.webp","name":"Glass shrimp"}'

# A pack: load one (its characters become the game's; ?mode=merge adds them), from a file or a link, and download any
# stage as one
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/pack -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/zip' --data-binary @shrimp-pack.zip
curl -X POST https://openvibe.bot/api/v1/robots/rob_…/stage/pack/from-url -H "Authorization: Bearer $TOKEN" \\
  -H 'Content-Type: application/json' -d '{"url":"https://example.com/shrimp-pack.zip","mode":"merge"}'
curl -o my-stage.zip https://openvibe.bot/api/v1/robots/rob_…/stage/pack -H "Authorization: Bearer $TOKEN"`;

const STAGE_PACK = `{
  "format": "ov-stage-pack@1",
  "name": "Shrimp Quest by Maticus",
  "by": "Maticus",
  "template": "shrimp-quest",
  "characters": [
    { "key": "mecha", "label": "Micro Mecha Lobster", "color": "#c8102e",
      "sheet": "sheets/mecha.webp", "frame_w": 204, "frame_h": 112, "faces": "left",
      "anims": { "idle": { "row": 0, "frames": 12, "fps": 6 },
                 "swim": { "row": 1, "frames": 12, "fps": 10 },
                 "settle": { "row": 2, "frames": 10, "fps": 6 } } }
  ],
  "sounds": { "eat": { "file": "sounds/plop.wav", "volume": 0.6 } },
  "pictures": [{ "file": "art/sign.png", "name": "Sign" }]
}`;

function renderStagePage({ config }) {
    const kinds = [
        ['game', 'A game played over the whole video: every viewer sees the same world, Bot runs it.', '{ template | code, settings: { max_players, tap_ms, guests }, styles }'],
        ['text', 'Words, with live values in {braces}.', '{ text, size, color, align, background }'],
        ['stat', 'A label and one live value, big.', '{ label, value, unit, color }'],
        ['meter', 'A bar between two numbers, filled by a live value.', '{ label, value, min, max, color }'],
        ['image', 'A picture you uploaded.', '{ asset, alt, fit }'],
        ['button', 'A press: an owner tool, or a move for viewers.', '{ label, action: game.owner | game.input, name, args, who }'],
        ['leaderboard', 'One of the game\'s rankings, live, the viewer\'s own row lit.', '{ board, title, rows, value_label, color }'],
        ['timer', 'A countdown to a moment (every viewer sees the same one), a stopwatch from one, or the clock.', '{ mode: countdown | stopwatch | clock, to, since, label, done }'],
        ['goal', 'Progress toward a number: a bar, the count and the target.', '{ label, value, target, unit, color }'],
        ['ticker', 'Words that scroll across, with live values in braces.', '{ text, speed }'],
        ['shape', 'A box, a band or a fade of colour, to lay the rest out on.', '{ fill, fill_to, opacity }'],
        ['rule', 'Something the stage does by itself (never drawn): every few minutes, each day at a time, or when a value crosses a line.', '{ trigger, actions, note }'],
        ['poll', 'A question viewers vote on over the stream, counted live (or kept back until you close it); you close, open and reset it on the stream.', '{ question, choices, who: everyone | signed_in, results: live | after }'],
    ].map(([k, w, p]) => `<tr><td><code>${esc(k)}</code></td><td>${esc(w)}</td><td><code>${esc(p)}</code></td></tr>`).join('');
    const content = `
${kit.pageHead({ title: `The stage: games and elements on your stream`, icon: 'code', back: { href: '/docs', label: 'Build' }, lede: `What you put on your stream: a game every viewer plays together, a live counter, a picture, a button. You make it on OpenVibe.Bot, by hand or by asking your AI agent; it is drawn over your video on your OpenVibe.Live channel and over the camera in your robot's panel. OpenVibe hosts it: you write the game's rules, Bot runs them and keeps one world for everyone.` })}
<section class="card" id="for-agents"><h2>For your AI agent</h2>
<p>The whole guide, as one Markdown file an agent reads in one go: ${inLink('/docs/stage.md', 'openvibe.bot/docs/stage.md')}. It has the game API, characters drawn from data (vector parts, shapes, emoji), shapes, effects, the owner's tools, taps and keys, the kit's helpers, packs and every API call, with a whole game to start from. The example games are plain text beside it: ${inLink('/docs/stage/templates/star-catch.js', 'star-catch.js')}, ${inLink('/docs/stage/templates/shrimp-quest.js', 'shrimp-quest.js')}, ${inLink('/docs/stage/templates/shrimp-race.js', 'shrimp-race.js')}, ${inLink('/docs/stage/templates/pixel-board.js', 'pixel-board.js')} and ${inLink('/docs/stage/templates/cockpit.js', 'cockpit.js')}.</p>
<p>Tell your agent: <em>"Read openvibe.bot/docs/stage.md and make me a game where …"</em>. It writes the game and its art; you load it on the Stage page (a pack, or paste its code), or it saves it itself through OpenVibe Bot's tools.</p></section>
<section class="card"><h2>Where it shows</h2>
<p>A robot's stage is drawn by one renderer in two places: over the video on the Live channel the robot is bound to (the same frame the robot's controls use), and over the camera in its panel here. A stage shows to the public once the robot is shown on your stream. Anyone signed in on the page plays as themselves; signed-out viewers play as "Guest 1", "Guest 2" while you allow guests.</p></section>
<section class="card"><h2>Elements</h2>
<div class="table-scroll"><table><thead><tr><th>Kind</th><th>What it is</th><th>Props</th></tr></thead><tbody>${kinds}</tbody></table></div>
<p>Each element has a place over the video, <code>place.overlay { x, y, w, h }</code> as shares of it (a game covers all of it, or the part you keep it to: one camera of a grid, its play area, its world's 0 to 1 then shares of that part), and who sees it: <code>everyone</code>, <code>signed_in</code> or <code>owner</code> (you and your Mods). Text, stats and meters read live values: <code>{game.hud.&lt;name&gt;}</code> (what your game's view puts in <code>hud</code>), <code>{game.you.&lt;name&gt;}</code> (each viewer's own number, from <code>view.players</code>), <code>{game.players}</code>, and the robot's public state <code>{robot.&lt;path&gt;}</code> such as <code>robot.battery</code> (0 to 1), <code>robot.battery_percent</code> (0 to 100), <code>robot.online</code>, <code>robot.ready.why</code>, a declared <code>robot.sensors.&lt;key&gt;</code> or <code>robot.drive.y</code> (<code>{robot.head.value}</code> too), and a poll's <code>{poll.&lt;element id&gt;.total}</code> or <code>.leader</code>. A binding names a value; nothing in an element runs code.</p>
<p>On a phone (a video under 560 px wide) an element can sit elsewhere: <code>place.phone { x, y, w, h }</code>. It can show only while a live value says so: <code>place.when { value: "game.players", op: "&gt;", than: 0 }</code> (ops <code>&gt; &gt;= &lt; &lt;= = != set empty</code>).</p>
<p>Any element but a game takes a style, <code>props.style</code>, over its kind's own look, every field optional:</p>
${code(STAGE_STYLE)}</section>
<section class="card"><h2>Write a game</h2>
<p>A game is JavaScript that sets <code>module.exports</code>. Bot runs it on its own worker in QuickJS: no network, no files, no clock but the <code>now</code> it is given, 16 MB of memory and 20 ms a turn. Its world stays inside the sandbox between turns; ten times a second (or <code>meta.tick_hz</code>, 2 to 20) Bot hands it the moves that came in, calls <code>tick</code>, and sends what <code>view</code> answers to every viewer. Every handler but <code>view</code> is optional. A handler that returns a string refuses the move in those words.</p>
${code(STAGE_GAME)}
<p>Copy ${inLink('/docs/stage#star-catch', 'Star Catch')} or ${inLink('/docs/stage#shrimp-quest', 'Shrimp Quest')} to start from a whole game. Before a game is saved it is tried once in the sandbox (a join, a tap, its first tool, a key when it takes keys); code that fails is refused in words.</p>
<p><strong>Try it</strong> in the game's Code tab goes further: three pretend viewers play your code for ten seconds (they join, tap, drag, hold the arrow keys, press your game's buttons, and your tools are used), and the recording plays above the code, drawn as your viewers would see it, with what happened in a line. <strong>Try with 20</strong> plays it with a stream-sized crowd and says how long a step took against the time it has. An error names your game's line that threw. Nothing reaches your stream until you save. Your agent gets the same answer from <code>stage_game_check</code> (with <code>players</code> up to 20).</p></section>
<section class="card" id="kit"><h2>The stage kit: make anything</h2>
<p>Nothing on the stage belongs to one game: Shrimp Quest is made of the same parts as yours. A game declares, in its <code>meta</code>:</p>
<ul>
<li><strong>Its characters' art</strong> (<code>meta.art</code>): drawn live by each viewer's browser from data, no picture needed. A body is the <code>shrimp</code>, a <code>shape</code> (circle, square, triangle, diamond, star, hex, blob, heart, ring; with eyes), a <code>glyph</code> (letters or an emoji) or <code>parts</code>: vector art from ellipses, circles, boxes, triangles, polygons, lines and arcs, each in its own colour or the character's, able to swing (harder as it moves), bob, blink, or show only while moving. Any body takes a look (plain, glass, neon, paper, pixel) and the owner's colours. The owner can still give any character a sprite sheet in Look.</li>
<li><strong>Its tools</strong> (<code>meta.tools</code>): the owner's buttons over the stream, each a <code>name</code>, a <code>label</code>, and whether it is placed where the owner taps or asks first.</li>
<li><strong>Its effects</strong> (<code>meta.effects</code>): what each event looks like on every screen: a ring, a burst, bubbles, a sparkle, confetti, a word, a flash or a shake, in its colours.</li>
<li><strong>How it is played</strong> (<code>meta.input</code>): taps, aiming (hold and drag), and keys: the arrows, WASD, A and B on a keyboard, and a pad on a touch screen.</li>
</ul>
<p>Its view draws sprites (each may say words in a bubble), dots and <strong>shapes</strong>: boxes, circles, rings, lines, polygons, stars and words, under or over the sprites, gliding when they have an id. <code>require('stage/kit')</code> gives movement (straight or eased like a swimmer), edges, bounces, hits, timers, ids, events, keys and leaderboards in a line each.</p>
<p>Each player gets their own line too: their numbers, their moves, which of the game's buttons are on, how long one rests, and <strong>meters</strong> (<code>players[id].meters</code>: air, poop, level), bars in their corner that pulse when the game raises an alert. Beside the kit, <code>require('stage/meters')</code> keeps those meters for you, <code>require('stage/school')</code> swims a school of fish and <code>require('stage/hunt')</code> runs a hunter like the tank's octopus.</p>
<p><strong>Played from chat:</strong> viewers type <code>!play</code>, then the game's own words: a key (<code>!left</code>) takes a step, a button (<code>!shield</code>) presses it. Viewers on Kick, Twitch or YouTube play through the stream's chat relay as guests, so the game's <em>Guests may play</em> switch decides. A game that wants none of it says <code>input: { chat: false }</code>.</p>
${code(STAGE_KIT)}
<p>Every field is in ${inLink('/docs/stage.md', 'the guide')}.</p></section>
<section class="card"><h2>Rules: what the stage does by itself</h2>
<p>A rule says when and what. <strong>When</strong>: every N minutes (1 to 1440), each day at a time in your zone, or the moment a live value crosses a line (any binding, the same comparisons as show-when, at most once in its cooldown). <strong>What</strong>, up to four in order, as you: one of the game's owner tools, a poll closed, opened or reset, or another element shown or hidden. Rules run while your stage is open (someone watching it, when the game runs too); each one's last runs are kept, with what every action answered, and the Stage page has <em>Run it now</em>. Nothing in a rule is code, and viewers never see one.</p>
${code(STAGE_RULE)}</section>
<section class="card"><h2>Options: what the owner changes without code</h2>
<p>A game says what can be changed in <code>meta.options</code>; the Stage page draws a form from it (grouped, with defaults, units and help), and the game reads the owner's values in <code>ctx.options</code> on every call. A change reaches the running game at once: the world goes on. Bot holds every value to its field (a number to its min and max, a choice to its choices), whatever was saved.</p>
${code(STAGE_OPTIONS)}
<p>Types: <code>number</code>, <code>integer</code> (min, max, step, unit), <code>boolean</code>, <code>text</code> (max_length), <code>choice</code> (choices), <code>color</code> and <code>list</code> (rows of those fields, min_items and max_items). A list with <code>styles: true</code> is the game's characters: each row's <code>key</code> is a style viewers pick from, its <code>label</code> the name they read and its <code>color</code> the colour a style without a sprite sheet is drawn in.</p></section>
<section class="card"><h2>The view</h2>
<ul>
<li><code>sprites</code>: up to 300 of <code>{ id, player?, style, anim, x, y, size, flip, angle, label }</code>. The renderer eases each one from where it was to where the view puts it, so ten views a second move smoothly. <code>player</code> marks a viewer's own sprite (they see a ring under it).</li>
<li><code>dots</code>: up to 600 of <code>{ x, y, r, color }</code>: food, bubbles, pellets. <code>r</code> is a share of the video's height.</li>
<li><code>hud</code>: up to 24 named numbers or words, for text, stats and meters.</li>
<li><code>shapes</code>: up to 200 of <code>{ kind: rect | circle | ring | line | poly | star | text, x, y, … , color, alpha, angle, z, glow, id }</code>: the world's obstacles, zones, stars and words.</li>
<li><code>events</code>: <code>{ type, x, y, text, fx?, color? }</code>, for a moment: a sound (one per type, the owner's), and the effect <code>meta.effects</code> gives its type (Shrimp Quest's <code>eat</code> is bubbles and a +1).</li>
<li><code>players</code>: each player's own line, <code>{ [player id]: { hud: { size, pellets }, actions: [{ name, args, label, words, enabled }] } }</code>. Bot sends each viewer only their own: their numbers (labelled by <code>meta.you</code>) and the moves the game offers them (under the button <code>meta.actions</code> names, "Upgrades"); a move sends <code>input</code> with that name and args.</li>
<li><code>boards</code>: up to 4 rankings, <code>{ biggest: [{ name, value, player }] }</code>, for leaderboard elements.</li>
<li>A sprite may carry <code>tint</code> (its colour when drawn for you), <code>glow</code> (a shine around it), <code>say</code> (words in a bubble), <code>pace</code> (how hard it moves), <code>angle</code>, <code>alpha</code> and <code>z</code>.</li>
</ul>
<p>On a Live channel the page tells the overlay the stream's own size, so taps land on the video whatever its shape.</p></section>
<section class="card"><h2>What Bot keeps, whatever the game says</h2>
<ul>
<li>Who may play: signed-in people, and guests only while you allow them.</li>
<li>The tap pace (<code>settings.tap_ms</code>, 250 ms by default), the cap on players (<code>settings.max_players</code>, 40) and your robot's time-outs, from its Live activity.</li>
<li>Owner tools only for you and your Mods; the rules (players, pace, guests) only for you.</li>
<li>A game that fails 20 turns in a row stops until you save it again; it ticks only while someone watches.</li>
<li>Progress (<code>saves</code>) is kept for signed-in players only, 4 KB each; the world is kept every 30 seconds, so a restart carries on.</li>
</ul></section>
<section class="card"><h2>Sprites</h2>
<p>Upload PNG sprite sheets with transparency (WebP and GIF work too; at most 1 MB and 4096 px a side). One row per animation, frames left to right, all the same size, the character facing right (or say <code>"faces": "left"</code>). Then give each style its sheet:</p>
${code(STAGE_STYLES)}
<p>Rows a game plays: Shrimp Quest plays <code>swim</code> while a shrimp swims, <code>settle</code> while it slows, stops and sinks a little at its point, and <code>idle</code> while it hovers there (each viewer's browser adds the hover's gentle rise and fall). A sheet without a row plays its <code>idle</code>. A change of direction is drawn as a turn, a quarter second through edge-on, never a flip.</p>
<p>A style without a sheet is drawn for you, live in each viewer's browser, so a game works before any art exists: its antennae reach forward while it hovers and sweep back as it swims, and its swimmerets flutter, blurred, while it swims. Give it a look: <code>{ "look": "glass", "color": "#ff6a3d", "accent": "#ffb347", "pattern": "band" }</code>. Looks are <code>plain</code>, <code>glass</code> (clear, its gut showing), <code>robot</code> (metal plates, rivets, a lit eye), <code>paper</code> (a cut-out with its shadow), <code>neon</code> and <code>pixel</code>; markings are <code>stripes</code>, <code>spots</code> and <code>band</code> (a stripe down its back). On the Stage page, Look has them all and <em>Surprise me</em>. A single picture (a sheet of one frame) swims too: its body bends, the tail end most (<code>"still": "still"</code> keeps it still). WebM with transparency does not play in Safari, and Lottie is heavy for dozens of sprites at once, so sheets it is.</p>
<p>Have a loop on a green or blue screen (an MP4, a WebM or a GIF)? On the Stage page, a character's Look has <strong>From a video or GIF</strong>: your browser takes 8 to 32 frames through the clip, finds the screen's colour in the corners (or you say green, blue, or none for art that already has transparency), keys it out and takes its colour off the edges, keeps the character in place (each frame centred on what it shows, so a shrimp that swam up in the clip does not drift inside its sprite; switch it off to keep the clip's movement), takes all of the clip or a third of it (a loop that rests, swims and settles gives a row for each), scales them to the height you pick and packs them in one row. You see it play over a tank, change anything and see it again, then <em>Use it</em>: it is uploaded as a picture (PNG, or WebP when PNG is over 1 MB) and set as that character's sheet, idle and swim. The clip never leaves your browser; only the finished sheet is uploaded.</p>
<h3>Sounds</h3>
<p>Short sounds go up the same way (MP3, OGG or WAV, up to 512 KB; known by their bytes). A game says which moments it has in <code>meta.events</code> (<code>{ eat: 'A shrimp eats a pellet' }</code>, the <code>type</code>s of its view's events), and its element's <code>props.sounds</code> gives each one a sound and how loud: <code>{ "eat": { "asset": "&lt;the sound's id&gt;", "ext": "wav", "volume": 0.6 } }</code>. Viewers' browsers play them once they tap the stream (a burst of the same moment is one sound), and a Sound switch on the stream mutes them for that viewer, remembered.</p></section>
<section class="card" id="packs"><h2>Packs</h2>
<p>A pack is a stage's art in one .zip: a <code>pack.json</code> and the files it names. Loading one checks every file as an upload would, puts them on the stage and sets them on its game: its characters (each one's sheet, frame size, which way it faces and its rows) become the ones viewers pick from (or join them: <em>merge</em>), its sounds the game's, its pictures the stage's. A stage with no game gets the pack's <code>template</code>. Any stage downloads as a pack, so art made once loads on another robot, or on a friend's stream. On the Stage page: Add, <strong>A pack</strong>. At most 64 files, 16 MB packed, 24 MB unpacked; each picture 1 MB and 4096 px, each sound 512 KB.</p>
${code(STAGE_PACK)}</section>
<section class="card"><h2>The API and your agent</h2>
<p>Your agent on OpenVibe.Codes (or any agent you connect to OpenVibe Bot on the Apps page) has the stage as tools: <code>stage</code>, <code>stage_template</code>, <code>stage_game_check</code>, <code>stage_element_save</code>, <code>stage_element_remove</code>, <code>stage_tool</code>, <code>stage_asset_add</code> (a picture or sound from a link or as base64) and <code>stage_pack_import</code> (a pack from a link or as base64), on <code>POST /mcp</code>. Ask it "put Shrimp Quest on my tank and add a counter", or "make me a glass shrimp character and put it in the game", and it does, as you. The same calls over the API:</p>
${code(STAGE_CALLS)}</section>
<section class="card" id="shrimp-quest"><h2>Shrimp Quest</h2>
<p>The first game, for a tank of opae ula: viewers pick a shrimp (yours: names and colours are options, sprite sheets are Look), tap where it swims, and grow by eating the food you drop (where you tap, or at random) or that the tank drops by itself on a timer. Whoever reaches a pellet first eats it; growth, pellets and upgrades (a faster tail, a better nose, a glow) are kept per account; the biggest ever and the hungriest are its boards. Speed, growth, the biggest size, food, smell, how long a shrimp stays after its viewer leaves, names and upgrade prices are all options. You remove a shrimp, clear the food or reset the tank from the overlay. Read its code with <code>stage_template</code> or <code>GET /api/v1/robots/rob_…/stage/templates/shrimp-quest</code>.</p></section>
<section class="card" id="gallery"><h2>The gallery: share a game, use someone else's</h2>
<p>Games people make are shared on <a href="https://openvibe.design/gallery?kind=game" rel="noopener">OpenVibe.Design's gallery</a>, free. A game's <strong>Share</strong> tab on the Stage page puts yours there, with its characters, pictures and sounds, once pretend viewers have played it without it breaking. Anyone can watch a shared game played on its listing. <strong>Use on your robot</strong> there, or <strong>Add → From the gallery</strong> on your Stage page, makes it your stage's game (the one before keeps its code in its history). Change it and share it back: the listing names the game it came from. Agents have <code>stage_gallery</code> and <code>stage_gallery_use</code>.</p></section>
<section class="card" id="star-catch"><h2>Star Catch</h2>
<p>The kit's example (<code>star-catch</code>): viewers pick a critter (a blob, a fish or a bot, drawn from parts), steer it by tapping or dragging where it should go or with the arrow keys, dash with A, and catch the stars you drop where you tap or in a shower, or that appear by themselves. Every tenth star rains confetti. Its code is ${inLink('/docs/stage/templates/star-catch.js', 'star-catch.js')}: start your own game from it.</p></section>
<section class="card" id="more-games"><h2>Shrimp Race, Pixel Board and Cockpit</h2>
<p><strong>Shrimp Race</strong> (<code>shrimp-race</code>): viewers pick a racer and tap anywhere to swim it across; once enough are in (an option) a countdown starts the round by itself, the first over the line wins, and after a break the next round begins. Wins are kept per account and are its board (<code>wins</code>). Options: the racers, taps to cross, the countdown, the break, racers to start, names. Owner tools: <code>start</code>, <code>stop</code>, <code>remove</code>, <code>reset</code>, <code>reset_wins</code>.</p>
<p><strong>Pixel Board</strong> (<code>pixel-board</code>): a board of lights over the stream that everyone paints together, one dot at a time with a wait between dots. The colours (up to eight; viewers pick and change theirs), the columns and rows (576 dots at most), the dot size, the empty dots shown or not, the wait and how long dots stay are options; dots painted are kept per account and are its board (<code>painted</code>). Owner tools: <code>clear</code>, <code>clear_player</code>, <code>fill</code>, <code>remove</code>. Its join picker shows colours, not drawings: a game says <code>meta.picker: 'swatch'</code> for that.</p>
<p><strong>Cockpit</strong> (<code>cockpit</code>): a display-only dashboard built on <code>ctx.robot</code>, for a stream like the MechaLOOI cockpit: battery and link gauges, a status lamp from <code>ready.why</code>, a moving drive stick and two throttle bars, a head-tilt dial and a small sensor list; empty readings show "—". Its code is ${inLink('/docs/stage/templates/cockpit.js', 'cockpit.js')}.</p></section>`;
    return docsPage({ config, path: '/docs/stage', title: 'The stage: games and elements on your stream', description: 'Put a game every viewer plays together, live counters, pictures and buttons on your stream: OpenVibe.Bot hosts and runs it, drawn over your video on OpenVibe.Live. The game API, the view, sprite sheets, the REST API and your agent\'s tools.', content });
}

module.exports = { renderDocsIndex, renderDriversPage, renderProfilesPage, renderAutomationPage, renderComputersPage, renderStagePage, validationResult };
