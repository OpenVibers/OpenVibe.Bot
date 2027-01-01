'use strict';
const kit = require('openvibe-shared/kit');
const sharedServe = require('openvibe-shared/serve');

/**
 * The signed-in pages, rendered on the server from data alone (pure functions, testable without a server).
 * The panel is a function of the robot's profile (ADR-043 decision 7): every widget comes from
 * `profile.widgets` and every control's name, shape and range from `profile.commands` — no robot-specific
 * code here. Every value is HTML-escaped; nothing is inline (the CSP is `default-src 'self'`), so the client
 * (public/panel.js) reads what it needs from data-* attributes, and the icons are inline SVG markup.
 *
 *   renderPanel({ robot, profile, role, allowed_commands, holdResendMs, mode, signedIn, streaming, people, signaling_url })
 *                                   mode 'embed': the framed panel (no topbar, no owner form, links open a new tab);
 *                                   `people` (owner page only) the non-owner members for the People card;
 *                                   `signaling_url` the robot's live OpenRestream WebRTC session, on the camera tiles
 *   renderEmbedRefused({ robotId })  the framed answer when the visitor may not see the robot
 *   renderWidget(widget, { profile, allowed_commands })
 *   renderRobotsPage({ robots, profiles, error, values })
 *   renderPairingPage({ robot, pairing, profile })
 *   renderLinkPage({ code, error, installer }), renderClaimPage({ claim, models, values, error }),
 *   renderClaimApproved({ robot, profile, live, chatUrl })   /link: a device that asked to be added (server/claims.js)
 *   camerasOf(profile)
 *   esc(value)
 */
const { qrSvg } = require('./qr');
const { stepHelp } = require('../routines');
const { driveMap, stickOf } = require('../drive-axes');
const social = require('openvibe-shared/social');
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
/** A data-* attribute's JSON, escaped for a double-quoted attribute. */
const data = (v) => esc(JSON.stringify(v));

const POLICIES = [['private', 'Only me and people I add'], ['invite', 'People I invite'], ['queue', 'Anyone, taking turns']];
// Crowd control (plan §H2) is set through the API until a session on a real robot; the forms list it only for a robot
// already set to it, so saving one of its other settings never switches it back to Private.
const CROWD_POLICY = ['crowd', 'Everyone at once (crowd control)'];
const policiesFor = (current) => (current === 'crowd' ? [...POLICIES, CROWD_POLICY] : POLICIES);
const POLICY_LABEL = { private: 'Private', invite: 'Invite only', queue: 'Open queue', crowd: 'Crowd control' };
const ROLE_LABEL = { owner: 'Owner', mod: 'Mod', operator: 'Operator', viewer: 'Viewer', queue: 'In the queue', crowd: 'In the crowd', watcher: 'Watching' };

// ── Icons: 24×24 strokes in currentColor, decorative (the text beside them is the label) ─────────────────────
const PATHS = {
    battery: '<rect x="2" y="7" width="17" height="10" rx="2.5"/><path d="M22 11v2"/><path d="M6 10.5v3M9.5 10.5v3"/>',
    signal: '<path d="M4 18v-2M9 18v-5M14 18v-8M19 18V7"/>',
    ruler: '<path d="M3 17 17 3l4 4L7 21z"/><path d="M7 13l2 2M10 10l2 2M13 7l2 2"/>',
    route: '<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h6.5a3.5 3.5 0 0 0 0-7h-5a3.5 3.5 0 0 1 0-7H16"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    up: '<path d="M12 5v14M5 12l7-7 7 7"/>',
    down: '<path d="M12 19V5M5 12l7 7 7-7"/>',
    left: '<path d="M5 12h14M12 5l-7 7 7 7"/>',
    right: '<path d="M19 12H5M12 5l7 7-7 7"/>',
    ccw: '<path d="M4 4v6h6"/><path d="M5.5 15a7.5 7.5 0 1 0 1.8-7.8L4 10"/>',
    cw: '<path d="M20 4v6h-6"/><path d="M18.5 15a7.5 7.5 0 1 1-1.8-7.8L20 10"/>',
    slide: '<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    stop: '<path d="M8.2 2h7.6L22 8.2v7.6L15.8 22H8.2L2 15.8V8.2z"/><path d="M8 12h8"/>',
    square: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
    camera: '<path d="M3 7h3l2-3h8l2 3h3v12H3z"/><circle cx="12" cy="13" r="3.5"/>',
    horn: '<path d="M3 10v4h4l6 5V5L7 10z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>',
    copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    robot: '<rect x="4" y="8" width="16" height="11" rx="2.5"/><path d="M12 4v4M9 13h.01M15 13h.01M2 13v2M22 13v2"/>',
    plug: '<path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5"/>',
    gamepad: '<path d="M7 7h10a4 4 0 0 1 4 4l.8 5a2.6 2.6 0 0 1-4.6 2L15 15H9l-2.2 3a2.6 2.6 0 0 1-4.6-2L3 11a4 4 0 0 1 4-4z"/><path d="M7.5 10v3M6 11.5h3M16 11h.01M18 13h.01"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    // The full panel under the video (12-02, the owner: the ••• "should be like an arrow or something to represent it
    // switches to panel mode"): a window, its lower panel, an arrow down into it.
    panel: '<rect x="3" y="3.5" width="18" height="17" rx="2.5"/><path d="M3 14.5h18"/><path d="M12 6.5v4.5M9.6 8.7 12 11l2.4-2.3"/>',
    bulb: '<path d="M9.5 18h5M10.5 21h3"/><path d="M12 3a6 6 0 0 0-3.7 10.7c.7.6 1.2 1.4 1.2 2.3v.5h5V16c0-.9.5-1.7 1.2-2.3A6 6 0 0 0 12 3z"/>',
};
const icon = (name, cls = 'icon') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${PATHS[name] || ''}</svg>`;
// The network's one glyph registry (openvibe-shared/glyphs): a Font Awesome name or a glyph name, drawn in the
// panel's currentColor. The old inline PATHS stay for the controls they already draw.
let glyphs = null;
try { glyphs = require('openvibe-shared/glyphs'); } catch { /* an older shared pin: the inline PATHS only */ }
const glyphIcon = (name, cls = 'icon') => {
    if (!glyphs) return icon(name, cls);
    const found = glyphs.path(name) ? name : glyphs.fromFa(name);
    const d = found ? glyphs.path(found) : '';
    return d ? `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${d}</svg>` : icon(name, cls);
};
/**
 * The arrows a stage game's keys wear (public/stage-view.js glyphOf), from Shared's registry: one hidden sprite in the
 * panel's page, so the stage draws them with <use> and never types an arrow character.
 */
const stageGlyphs = () => {
    if (!glyphs) return '';
    const symbols = ['up', 'down', 'left', 'right'].map((d) => `<symbol id="ovs-g-${d}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${glyphs.path(`arrow-${d}`) || ''}</symbol>`).join('');
    return `<svg class="stage-glyphs" aria-hidden="true" focusable="false" hidden>${symbols}</svg>`;
};
/** Hold-button icons by axis: [negative, positive]. */
// Each axis's [low end, high end] icon, by what the axis means (server/drive-axes.js): y + is left and rotation + is
// counter-clockwise, so their high end is drawn first, on the left.
const AXIS_ICONS = { throttle: ['down', 'up'], x: ['down', 'up'], y: ['right', 'left'], steer: ['left', 'right'], rotation: ['cw', 'ccw'], pan: ['left', 'right'], tilt: ['down', 'up'], zoom: ['minus', 'plus'] };
const AXIS_NAME = { throttle: 'Forward / back', x: 'Forward / back', y: 'Slide', steer: 'Steer', rotation: 'Turn on the spot', pan: 'Pan', tilt: 'Tilt', zoom: 'Zoom' };
const HIGH_FIRST = new Set(['y', 'rotation']);

/*
 * The panel's own files by their content (2026-11-11: Bot #393 shipped new markup, and the edge kept serving the old
 * panel.css under its plain address for a while, so the new stick drew without its styles). Each address carries the
 * file's hash, so a deploy is a new address and a cached copy can only ever be the right one.
 */
const _assetHash = new Map();
function versioned(src) {
    const m = /^\/panel\/([a-z0-9-]+\.(?:js|css))$/.exec(String(src));
    if (!m) return src;
    if (!_assetHash.has(m[1])) {
        let h = '';
        try { h = require('crypto').createHash('sha1').update(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'public', m[1]))).digest('hex').slice(0, 10); } catch { h = ''; }
        _assetHash.set(m[1], h);
    }
    const h = _assetHash.get(m[1]);
    return h ? `${src}?v=${h}` : src;
}

function page(title, body, { scripts = [], bodyClass = '', description = null, canonical = null, robots = null, htmlClass = '', htmlAttrs = '', colorScheme = 'dark' } = {}) {
    return `<!doctype html>
<html lang="en"${htmlClass ? ` class="${esc(htmlClass)}"` : ''}${htmlAttrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="${esc(colorScheme)}">
<meta name="theme-color" content="#11151c">
<title>${esc(title)} — OpenVibe.Bot</title>${robots ? `
<meta name="robots" content="${esc(robots)}">` : ''}${description ? `
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(title)} — OpenVibe.Bot">
<meta property="og:description" content="${esc(description)}">` : ''}${canonical ? `
<link rel="canonical" href="https://openvibe.bot${esc(canonical)}">` : ''}${description && canonical ? `
<meta property="og:url" content="https://openvibe.bot${esc(canonical)}">
<meta property="og:image" content="https://openvibe.bot${esc(social.url('bot'))}">
<meta name="twitter:card" content="summary_large_image">` : ''}
<link rel="stylesheet" href="${require('openvibe-shared/serve').url('kit.css')}">
<link rel="stylesheet" href="${versioned('/panel/panel.css')}">
</head>
<body${bodyClass ? ` class="${esc(bodyClass)}"` : ''}>
${body}
${scripts.map((s) => `<script src="${esc(versioned(s))}" defer></script>`).join('\n')}
</body>
</html>
`;
}

/** A button's own icon: an openvibe-shared glyph drawn inline (12-05; the profile check allows only real glyph names). */
const glyphSvg = (name) => { try { return `<span class="pad-icon" aria-hidden="true">${require('openvibe-shared/glyphs').svg(name, { size: 20 })}</span>`; } catch { return ''; } };
/** A widget's heading glyph, by its type (telemetry by its capability). */
const WIDGET_ICON = { battery: 'battery', latency: 'signal', 'telemetry:sensor.ultrasonic': 'ruler', 'telemetry:sensor.line': 'route', telemetry: 'sliders',
    look: 'eye', ptz: 'eye', lights: 'bulb', headlight: 'bulb', horn: 'horn', camera: 'camera', drive: 'gamepad', buttons: 'square' };
const disabledUnless = (ok) => (ok ? '' : ' disabled');
const topbar = (crumb = '', home = '/robots') => `<nav class="topbar"><a class="brand" href="${esc(home)}">${icon('robot')}<span>OpenVibe<b>.Bot</b></span></a>${crumb}</nav>`;

/** Hold buttons, one pair per axis: pressed sends the axis at its end of the range, released sends 0. */
function axisButtons(axes, enabled) {
    return Object.entries(axes).map(([axis, [lo, hi]]) => {
        const [neg, pos] = AXIS_ICONS[axis] || ['minus', 'plus'];
        const name = AXIS_NAME[axis] || axis;
        const btn = (v, ic) => `<button type="button" class="hold" data-hold="${data({ [axis]: v })}" aria-label="${esc(`${name} ${v}`)}"${disabledUnless(enabled)}>${icon(ic)}</button>`;
        const [first, second] = HIGH_FIRST.has(axis) ? [btn(hi, pos), btn(lo, neg)] : [btn(lo, neg), btn(hi, pos)];
        return `<div class="axis" data-axis="${esc(axis)}">${first}<span class="axis-name">${esc(name)}</span>${second}</div>`;
    }).join('');
}

/** The buttons that mean a direction on a robot made of buttons (panel.js presses them from keys, a stick and a pad). */
const DIRECTION_BUTTONS = [
    { dir: 'up', label: 'forward', names: ['forward', 'drive_forward', 'up'] },
    { dir: 'down', label: 'back', names: ['backward', 'back', 'reverse', 'down'] },
    { dir: 'left', label: 'left', names: ['turn_left', 'left', 'rotate_left'] },
    { dir: 'right', label: 'right', names: ['turn_right', 'right', 'rotate_right'] },
];

/**
 * The drive pad: a touch joystick for two axes (pointer events, see panel.js), hold buttons for the rest.
 * Its stick and direction buttons are the panel's arrangeable parts (make your own controls, stage 2):
 * the section around them flattens (`display: contents`) so each is a cell of the panel's grid.
 * Stop is its own optional part, off by default, added from the Arrange palette.
 */
/** The drive joystick: up is forward, right a right turn (or a slide right); server/drive-axes.js says which axes. */
function driveStick(stick, enabled, attrs = '') {
    const label = [stick.y && AXIS_NAME[stick.y], stick.x && (stick.x === 'rotation' ? 'turn' : AXIS_NAME[stick.x])].filter(Boolean).join(' and ');
    return `<div class="stick" data-joystick="${data(stick)}" ${attrs} role="img" aria-label="${esc(`Joystick: ${label}. Drag and hold to drive.`)}"${enabled ? '' : ' aria-disabled="true"'}>`
        + '<span class="stick-ring"></span><span class="stick-cross"></span><svg class="stick-dirs" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><path d="M50 5l6 7H44zM95 50l-7 6V44zM50 95l-6-7h12zM5 50l7-6v12z"/></svg>'
        + '<span class="stick-knob" data-knob></span></div>';
}
function drivePad(axes, enabled, attrs = {}, flatten = false) {
    const stick = stickOf(axes);
    const onStick = new Set(stick ? [stick.x, stick.y] : []);
    const rest = Object.fromEntries(Object.entries(axes).filter(([a]) => !onStick.has(a)));
    const joystick = stick ? driveStick(stick, enabled, `data-ov-part="stick" ${attrs.stick || ''}`) : '';
    const pad = Object.keys(rest).length ? `<div class="pad" data-ov-part="pad" ${attrs.pad || ''}>${axisButtons(rest, enabled)}</div>` : '';
    // One axis left beside the stick (a mecanum's slide): its two buttons sit either side of the stick, not in a row of
    // their own under it (12-05, the owner: "redesign & remove" the Slide row).
    const flank = !flatten && joystick && Object.keys(rest).length === 1 ? ' drive-pad--flank' : '';
    return `<div class="drive-pad${flank}" data-axes="${data(axes)}" data-drive-map="${data(driveMap(axes))}"${flatten ? ' data-ov-flatten="true"' : ''}>${joystick}${pad}</div>`;
}

/** An actuator's name as a label: backpack_lights → Backpack lights. */
const humanName = (name) => { const s = String(name).replace(/_/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };

/** A profile's custom side actions, from the open `mapping.actions` (the closed `commands` contract cannot name them). */
const profileActions = (profile) => (profile && profile.mapping && Array.isArray(profile.mapping.actions) ? profile.mapping.actions : []);
const headlightAction = (profile) => profileActions(profile).includes('headlight');

/**
 * The LOOI headlights control: one labelled button, its state (On / Off / Unknown / Turning on… / Turning off…), the
 * unconfirmed note, and the two explicit choices when the commanded state is unknown. public/panel.js sends
 * {"kind":"headlight","value":{"on":true|false}}; this markup carries no state from the browser.
 */
function headlightControl(hidden = false) {
    return `<div class="control headlight" data-headlight${hidden ? ' hidden' : ''}>`
        + `<button type="button" class="headlight-toggle" data-headlight-toggle aria-expanded="false" title="Headlights">${icon('bulb')}<span class="control-name">Headlights</span> <span class="headlight-state" data-headlight-state>Unknown</span></button>`
        + `<span class="headlight-unconfirmed" data-headlight-unconfirmed>Not confirmed on the robot</span>`
        + `<span class="headlight-choices" data-headlight-choices hidden><button type="button" data-headlight-on>Turn on</button> <button type="button" data-headlight-off>Turn off</button></span>`
        + `</div><p class="headlight-note" data-headlight-note role="alert" hidden></p>`;
}

/** The colours RGB lights offer: [hex, name]. panel.css paints each swatch by its data-color. */
const LIGHT_COLOURS = [['#ffffff', 'White'], ['#ffb02e', 'Warm'], ['#ff3b30', 'Red'], ['#30d158', 'Green'], ['#0a84ff', 'Blue'], ['#bf5af2', 'Purple']];

/** One control per actuator the widget drives, by the actuator's declared type. */
/**
 * Sliders that repeat while held (2026-11-09, the LOOI bridge's short head-target leases): by profile and actuator, the
 * cadence in ms (75-250). The panel's own setting, not the profile contract's (bot.robot-profile@1 takes no extra
 * fields); a profile field can replace it with the next Contracts release.
 */
const HOLD_REPEAT_MS = { looi: { head: 90 } };
const holdRepeatOf = (profileId, name) => { const v = (HOLD_REPEAT_MS[profileId] || {})[name]; return v ? Math.min(250, Math.max(75, v)) : 0; };

function numberRange(name, a, enabled, profileId = '') {
    const repeat = a.type === 'number' ? holdRepeatOf(profileId, name) : 0;
    const [lo, hi] = a.range;
    const start = Math.min(hi, Math.max(lo, 0));
    return `<input type="range" min="${esc(lo)}" max="${esc(hi)}" step="${esc((hi - lo) / 40)}" value="${esc(start)}" data-actuator="${esc(name)}"${repeat ? ` data-hold-repeat="${esc(repeat)}"` : ''}${disabledUnless(enabled)}>`;
}

function actuatorControl(name, a, enabled, profileId = '') {
    const off = disabledUnless(enabled);
    const label = humanName(name);
    if (a.type === 'number') {
        // The head's mounting (Portrait or Landscape and its range), painted from sensors.p7_head when the robot sends it.
        const note = name === 'head' ? '<span class="slider-note" data-head-range hidden></span>' : '';
        return `<div class="control slider"><label class="slider-head"><span class="control-name">${esc(label)}</span>${note}<output class="control-value" data-value-of="${esc(name)}">0</output></label>`
            + `<div class="slider-row"><button type="button" class="step" data-step-for="${esc(name)}" data-step="-1" aria-label="${esc(`${label} down`)}"${off}>${icon('minus')}</button>`
            + `${numberRange(name, a, enabled, profileId)}`
            + `<button type="button" class="step" data-step-for="${esc(name)}" data-step="1" aria-label="${esc(`${label} up`)}"${off}>${icon('plus')}</button></div></div>`;
    }
    if (a.type === 'rgb') {
        // A few colours to tap (12-02, the owner: the panel showed the browser's own colour box, a white rectangle).
        const swatches = LIGHT_COLOURS.map(([hex, nameOf]) => `<button type="button" class="swatch" data-rgb-set="${esc(name)}" data-color="${hex}" aria-pressed="false" aria-label="${esc(`${label}: ${nameOf}`)}" title="${esc(nameOf)}"${off}></button>`).join('');
        return `<div class="control colour" role="group" aria-label="${esc(label)}"><span class="control-name">${esc(label)}</span>`
            + `<span class="swatches">${swatches}<button type="button" class="swatch-off" data-rgb-off="${esc(name)}"${off}>Off</button></span></div>`;
    }
    if (a.type === 'tone') return `<button type="button" class="hold tone" data-tone="${esc(name)}"${off}>${icon('horn')}<span>${esc(label)}</span></button>`;
    return `<label class="control toggle"><input type="checkbox" data-bool="${esc(name)}"${off}> <span class="control-name">${esc(name)}</span></label>`;
}

/**
 * The cameras a profile lists: `camera` is one camera ({ transport, resolution, name? }) or a list of them.
 * A profile with a camera widget and no camera entry still gets one slot.
 */
const isSim = (profile) => !!(profile && profile.mapping && profile.mapping.driver === 'sim');
/** A stream stage (stream.stage): no hardware, no device ever, only its stage (server/stage); driver `stage`. */
const isStage = (profile) => !!(profile && Array.isArray(profile.capabilities) && profile.capabilities.includes('stage'));

/** The panel's scripts: the client, plus the shared arena and its camera for a simulated robot (and /try's local rover). */
/**
 * Shared's one live feed (openvibe-shared 4.383.0 ov-feed.js, plan 5.1): the Live activity list keeps its rows, slides
 * new ones in and counts repeats up. Only when the pinned Shared has it; panel.js paints the list itself otherwise.
 */
function feedScript() {
    try {
        if (!require('openvibe-shared/files').BROWSER.includes('ov-feed.js')) return [];
        return [require('openvibe-shared/serve').url('ov-feed.js')];
    } catch { return []; }
}

function panelScripts(profile, local = false, embed = false) {
    // controllers.js before panel.js: the gamepad loop reads each controller through its setup (12-01).
    // stage-view.js before panel.js: the panel hands the stage its socket when it starts (public/stage-view.js); the art
    // kit (stage-art.js: drawn bodies, vector parts, shapes) before it.
    // ov-style.js first: the layout the server drew (data-ov-style) goes on before anything measures it.
    const frame = embed ? ['/panel/ov-style.js', '/panel/embed-frame.js'] : ['/panel/ov-style.js'];
    if (!isSim(profile)) return [...frame, ...feedScript(), '/panel/controllers.js', '/panel/stage-art.js', '/panel/stage-view.js', '/panel/panel.js'];
    return [...frame, ...feedScript(), '/panel/sim-world.js', '/panel/sim-bumper-notice.js', ...(local ? ['/panel/try-device.js'] : []), '/panel/controllers.js', '/panel/stage-art.js', '/panel/stage-view.js', '/panel/panel.js', '/panel/sim-view.js'];
}

function camerasOf(profile = {}) {
    const c = profile.camera;
    const list = Array.isArray(c) ? c.filter((x) => x && typeof x === 'object') : (c && typeof c === 'object' ? [c] : []);
    return list.length ? list : [{}];
}

/**
 * One tile per camera. A camera widget naming one (`camera`: its name or index) shows only that one.
 * `signaling_url` is the robot's live OpenRestream WebRTC session, when one is; the tile carries it (escaped)
 * so public/panel.js can play it — the server itself emits no script.
 */
function simulatedBumperNotice(profile) {
    return isSim(profile) ? '<p class="sim-bumper-notice" data-sim-bumper-notice role="status" aria-atomic="true"></p>' : '';
}

function cameraTiles(w, profile, signaling_url = null, pointEnabled = false) {
    const all = camerasOf(profile).map((c, i) => ({ c, i }));
    // A simulated robot's camera is drawn in the page from its pose (public/sim-view.js), never streamed.
    const simulated = isSim(profile);
    const pick = w.camera != null ? all.filter(({ c, i }) => c.name === w.camera || i === w.camera) : all;
    return (pick.length ? pick : all).map(({ c, i }) => {
        const res = typeof c.resolution === 'string' && /^\d+x\d+$/.test(c.resolution) ? c.resolution : '';
        const title = c.name || (all.length > 1 ? `Camera ${i + 1}` : '');
        const transport = simulated ? '' : c.transport === 'whip' ? 'WHIP (WebRTC ingest)' : c.transport ? String(c.transport).toUpperCase() : '';
        const caption = [title, res.replace('x', '×'), transport].filter(Boolean).join(' · ');
        const captionTitle = !simulated && c.transport === 'whip' ? 'WHIP is WebRTC-HTTP ingest: this camera sends video to OpenRestream over HTTP.' : '';
        return `<figure class="camera" data-camera="${esc(i)}"${res ? ` data-resolution="${esc(res)}"` : ''}${c.transport && !simulated ? ` data-transport="${esc(c.transport)}"` : ''}`
            + `${simulated ? ' data-sim-camera' : signaling_url ? ` data-signaling-url="${esc(signaling_url)}"` : ''}>`
            + `<div class="camera-screen" data-camera-screen${pointEnabled ? ' data-video-click' : ''}>${icon('camera', 'icon camera-icon')}`
            + `<p class="camera-title">${simulated ? 'The rover is starting.' : 'No live video right now.'}</p>`
            + `<p class="camera-sub">${simulated ? 'Its camera shows here once the simulator is running.' : 'The camera shows here while the robot is online and sending video.'}</p></div>`
            + (caption ? `<figcaption${captionTitle ? ` title="${esc(captionTitle)}"` : ''}>${esc(caption)}</figcaption>` : '')
            + '</figure>';
    }).join('');
}

/**
 * The robot's own card (Maticus's 11-21/11-23 asks; the profile's mapping.settings and mapping.state): a line saying why it
 * cannot move when it cannot, chips of what it reports (armed, its STOP, remote driving, its link, the mount, the spin from
 * center), and a picker per setting. A pick is a request: the robot checks it, and its report is what the picker shows (a
 * pick is marked waiting until the robot says it is in effect). The owner and Mods pick; everyone else sees the same rows,
 * read-only. Hidden until the robot first reports (public/panel.js paintRobot).
 */
function settingsWidget(profile, enabled) {
    const settings = (profile.mapping && profile.mapping.settings) || {};
    const rows = [];
    const actions = [];
    // In the profile's order (`order`; a profile stored as jsonb comes back with its keys sorted by length).
    const entries = Object.entries(settings).map((e, i) => [e, e[1].order != null ? e[1].order : 1000 + i]).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
    for (const [name, s] of entries) {
        if (s.action) {
            actions.push(`<button type="button" class="robot-action" data-set-action="${esc(name)}"${disabledUnless(enabled)}>${icon('plus')}<span>${esc(s.label)}</span></button>`);
            continue;
        }
        const options = s.options.map((o, i) => `<button type="button" role="radio" aria-checked="false" data-option="${data(o)}"${(s.owner_only || []).includes(o) ? ' data-owner-only' : ''}${disabledUnless(enabled)}>${esc((s.names && s.names[i]) || String(o))}</button>`).join('');
        rows.push(`<div class="robot-set" data-set="${esc(name)}"${s.when ? ` data-when="${data(s.when)}"` : ''}><span class="robot-set-l" id="set-${esc(name)}">${esc(s.label)}</span>`
            + `<div class="seg" role="radiogroup" aria-labelledby="set-${esc(name)}">${options}</div></div>`);
    }
    return '<p class="robot-ready" data-ready role="status" hidden></p>'
        + '<ul class="robot-chips" data-robot-chips aria-label="What the robot reports"></ul>'
        + (rows.length || actions.length ? `<div class="robot-sets" data-robot-sets>${rows.join('')}${actions.length ? `<div class="rcard-actions">${actions.join('')}</div>` : ''}</div>` : '')
        + '<p class="robot-set-note" data-set-note role="status" hidden></p>';
}

function renderWidget(w, { profile = {}, allowed_commands = [], signaling_url = null, part = null, partAttrs = {}, flatten = false, embed = false } = {}) {
    const commands = profile.commands || {};
    const kind = w.command ? w.command.kind : null;
    const enabled = !!kind && allowed_commands.includes(kind);
    const label = w.label || w.type;
    let inner;
    switch (w.type) {
        case 'drive': {
            const axes = (commands[kind] && commands[kind].axes) || {};
            // What Q and E do on this robot (public/panel.js): tilt the head where it has one, else turn where the
            // drive has a rotation axis, else nothing, and then the legend does not offer them.
            const headName = ((commands.actuator && commands.actuator.names) || {}).head;
            const m = driveMap(axes);
            const qe = headName ? ' · <kbd>Q</kbd> / <kbd>E</kbd> to tilt' : m.turn && m.slide ? ' · <kbd>Q</kbd> / <kbd>E</kbd> to slide' : axes.rotation ? ' · <kbd>Q</kbd> / <kbd>E</kbd> to turn' : '';
            const look = lookOf(profile) ? ' · <kbd>I J K L</kbd> to look' : '';
            inner = drivePad(axes, enabled, partAttrs, flatten)
                + `<p class="hint" data-ov-decor><kbd>W A S D</kbd> or arrows to drive${qe}${look} · <kbd>Space</kbd> to stop. `
                + `<span class="pad-hint" data-pad-hint>${icon('gamepad')} A gamepad works too: left stick drives, A sounds, B stops.</span></p>`;
            break;
        }
        case 'ptz': {
            const axes = (commands[kind] && commands[kind].axes) || {};
            // A camera that pans and tilts gets the joystick too (Maticus, 2026-10-27: "that cool virtual joystick from the
            // sim … would work killer for LOOI or any PTZ"): drag to move, let go to stop; zoom stays on its buttons.
            const ptzStick = axes.pan && axes.tilt
                ? `<div class="stick stick--ptz" data-ptz-stick="${data({ x: 'pan', y: 'tilt' })}" data-axes="${data(axes)}" role="img" aria-label="Joystick: pan and tilt. Drag and hold to move the camera."${enabled ? '' : ' aria-disabled="true"'}>`
                    + '<span class="stick-ring"></span><span class="stick-cross"></span><svg class="stick-dirs" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><path d="M50 5l6 7H44zM95 50l-7 6V44zM50 95l-6-7h12zM5 50l7-6v12z"/></svg><span class="stick-knob" data-knob></span></div>'
                : '';
            inner = `<div class="ptz-pad">${ptzStick}<div class="pad">${axisButtons(axes, enabled)}</div></div>`;
            break;
        }
        case 'pan-tilt': case 'servo': case 'head': case 'lift': case 'lights': case 'horn': {
            const names = (commands.actuator && commands.actuator.names) || {};
            const parts = (w.command && w.command.names ? w.command.names : []).filter((n) => names[n]).map((n) => actuatorControl(n, names[n], enabled, profile.id));
            // A profile may declare a custom side action in its open mapping (LOOI's headlight). It sits beside the
            // head slider, only for someone the gate allows; with no permission it is not drawn at all, not disabled.
            // The embed under a stream starts as an anonymous watcher and becomes the owner's or an Operator's controls
            // once a Drive ticket joins it (Maticus, 2026-11-13: "headlights work but the controls don't show up anywhere
            // but in the main .bot panel"), so there it is drawn hidden and public/panel.js shows it when the socket's
            // `joined` frame allows it.
            const look = w.type === 'pan-tilt' ? lookOf(profile, w) : null;
            if (look) parts.unshift(lookPad(look, enabled));
            if (w.type === 'head' && headlightAction(profile) && allowed_commands.includes('headlight')) parts.push(headlightControl());
            else if (w.type === 'head' && headlightAction(profile) && embed) parts.push(headlightControl(true));
            inner = `<div class="controls">${parts.join('')}</div>`;
            break;
        }
        case 'speaker': {
            const max = commands.say ? commands.say.max_chars : 200;
            inner = `<form class="control inline-form" data-say><input type="text" name="text" maxlength="${esc(max)}" placeholder="Something to say" aria-label="${esc(label)}"${disabledUnless(enabled)}>`
                + ` <button type="submit"${disabledUnless(enabled)}>Say</button></form>`;
            break;
        }
        case 'display': {
            const d = commands.display || { modes: [] };
            let fields = '';
            if (d.modes.includes('face')) fields += `<select name="face" aria-label="Face"${disabledUnless(enabled)}><option value="">Face…</option>${(d.faces || []).map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}</select>`;
            if (d.modes.includes('text')) fields += ` <input type="text" name="text" maxlength="${esc(d.max_chars)}" placeholder="Text" aria-label="Text"${disabledUnless(enabled)}>`;
            inner = `<form class="control inline-form" data-display>${fields} <button type="submit"${disabledUnless(enabled)}>Show</button></form>`;
            break;
        }
        case 'telemetry':
            inner = `<output class="readout" data-telemetry="${esc(w.capability || '')}">—</output>`;
            break;
        case 'battery':
            // The LOOI status row: a big percentage, a fill bar, a dash and the word "unknown" when there is no
            // reading (never 0 %), and a quiet freshness note ("read at connect" or "updated 12s ago").
            inner = '<div class="battery">'
                + '<div class="battery-head"><output class="readout" data-battery-text>—</output><span class="battery-note" data-battery-note>unknown</span></div>'
                + '<meter min="0" max="1" low="0.25" high="0.6" optimum="1" data-battery></meter>'
                + '<span class="battery-freshness" data-battery-freshness hidden></span>'
                + '</div>';
            break;
        case 'latency':
            inner = profile.id === 'looi'
                ? '<div class="stat"><output class="readout" data-latency data-quality="none">—</output><span class="stat-label">Latency, round trip</span></div>'
                : '<div class="stats">'
                    + '<div class="stat"><output class="readout" data-latency data-quality="none">—</output><span class="stat-label">Round trip, median</span></div>'
                    + '<div class="stat"><output class="readout" data-telemetry-age data-quality="none">—</output><span class="stat-label">Telemetry age</span></div>'
                    + '<div class="stat"><output class="readout" data-link>—</output><span class="stat-label">Device link</span></div>'
                    + '</div>';
            break;
        case 'camera':
            // In a frame whose page already plays the stream (a Live channel asks ?video=0): no second video (12-01, the
            // owner: "the video twice … confusing the user").
            if (embed === 'no-video') return '';
            inner = `<div class="cameras">${cameraTiles(w, profile, signaling_url,
                (profile.widgets || []).some((widget) => widget.type === 'video_click') && allowed_commands.includes('point'))}</div>${simulatedBumperNotice(profile)}`;
            break;
        case 'buttons': {
            const names = (commands.button && commands.button.names) || {};
            // A robot made of buttons (a relay profile: forward, backward, turn_left, turn_right …) with no drive of its own
            // drives from a joystick, the keyboard and a gamepad too: each direction presses its button (panel.js).
            const dirs = DIRECTION_BUTTONS.filter((d) => d.names.some((n) => names[n]));
            const hasDrive = (profile.widgets || []).some((x) => x.type === 'drive');
            const buttonStick = dirs.length >= 2 && !hasDrive
                ? `<div class="stick stick--buttons" data-button-stick role="img" aria-label="Joystick: presses ${esc(dirs.map((d) => d.label).join(', '))}. Drag and hold to drive."${enabled ? '' : ' aria-disabled="true"'}>`
                    + '<span class="stick-ring"></span><span class="stick-cross"></span><svg class="stick-dirs" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><path d="M50 5l6 7H44zM95 50l-7 6V44zM50 95l-6-7h12zM5 50l7-6v12z"/></svg><span class="stick-knob" data-knob></span></div>'
                    + `<p class="hint"><kbd>W A S D</kbd> or arrows press ${esc(dirs.map((d) => d.label).join(', '))}. <span class="pad-hint" data-pad-hint>${icon('gamepad')} A gamepad's stick and D-pad do too.</span></p>`
                : '';
            inner = `${buttonStick}<div class="button-grid">${Object.entries(names).map(([name, button]) =>
                `<button type="button" class="hold pad-button" data-button-name="${esc(name)}" data-button-hold="${button.hold ? 'true' : 'false'}"${button.key ? ` data-button-key="${esc(button.key)}"` : ''}${disabledUnless(enabled)}>`
                + `${button.icon ? glyphSvg(button.icon) : ''}<span>${esc(button.label)}</span>${button.key ? `<kbd>${esc(button.key)}</kbd>` : ''}</button>`).join('')}</div>`;
            break;
        }
        case 'settings':
            inner = settingsWidget(profile, allowed_commands.includes('setting'));
            break;
        case 'video_click':
            if (embed === 'no-video' || (profile.widgets || []).some((widget) => widget.type === 'camera')) return '';
            inner = `<div class="cameras">${cameraTiles(w, profile, signaling_url, enabled)}</div>${simulatedBumperNotice(profile)}`;
            break;
        case 'stage':
            // A stream stage's picture: the stage draws its game and elements here (public/stage-view.js); in a frame whose
            // page already plays the stream, over that stream instead (the overlay).
            if (embed === 'no-video') return '';
            return '<section class="widget widget-stage" data-widget="stage"><figure class="camera stage-box" data-stage-box aria-label="The stage"></figure></section>';
        default:
            inner = '';
    }
    // The settings card sends `setting` (the gate allows it to the owner and Mods); it shows once the robot reports.
    const cmd = w.command ? ` data-command="${data(w.command)}"` : w.type === 'settings' && profile.mapping && profile.mapping.settings ? ` data-command="${data({ kind: 'setting' })}"` : '';
    if (w.type === 'drive') {
        return `<section class="widget widget-drive" data-widget="drive" data-ov-host${flatten ? ' data-ov-flatten="true"' : ''}${cmd}><h2 data-ov-decor>${esc(label)}</h2>${inner}</section>`;
    }
    const partAttr = part ? ` data-ov-part="${esc(part)}" ${partAttrs[part] || ''}` : '';
    // Every widget heading has its glyph (12-05, the owner: "add icon … we need more icons on the UI").
    const glyph = WIDGET_ICON[w.type === 'telemetry' ? `telemetry:${w.capability || ''}` : w.type] || WIDGET_ICON[w.type];
    return `<section class="widget widget-${esc(w.type)}" data-widget="${esc(w.type)}"${cmd}${partAttr}${w.type === 'settings' ? ' hidden' : ''}><h2>${glyph ? icon(glyph, 'icon widget-icon') : ''}${esc(label)}</h2>${inner}</section>`;
}

/** One owner switch: a checkbox posted as name=on, after a hidden name=off so an unchecked box still says off. */
const toggle = (name, on, title, note, disabled = false, was = false) => `${was ? `<input type="hidden" name="${esc(name)}_was" value="${on ? 'on' : 'off'}">` : ''}<input type="hidden" name="${esc(name)}" value="off">
<label class="toggle"><input type="checkbox" name="${esc(name)}" value="on"${on ? ' checked' : ''}${disabled ? ' disabled' : ''}><span><b>${esc(title)}</b><small>${esc(note)}</small></span></label>`;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The owner's routines: what exists, Run and Remove, and the add form (plain markup, works without JavaScript). */
function routinesCard(robot, profile, a) {
    const help = stepHelp(profile);
    const v = a.values || {};
    const row = (r) => {
        const last = r.last_result ? `${r.last_result === 'running' ? 'running now' : `last: ${r.last_result}`}${r.last_run_at ? ` (${new Date(r.last_run_at).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : ''}` : 'not run yet';
        return `<li class="person"><span class="who"><b>${esc(r.name)}</b><small>${esc(a.describe(r.trigger))}${r.enabled ? '' : ' · off'} · ${esc(last)}</small></span>`
            + `<span class="routine-actions"><form method="post" action="/robots/${esc(robot.id)}/routines/${esc(r.id)}/run"><button type="submit">Run</button></form>`
            + `<form method="post" action="/robots/${esc(robot.id)}/routines/${esc(r.id)}/remove"><button type="submit" class="quiet">Remove</button></form></span></li>`;
    };
    const t = v.trigger || 'manual';
    return `<section class="setting-card" id="routines" aria-labelledby="routines-h"><h2 id="routines-h">Routines</h2>
<p class="setting-note">Steps the robot runs by itself, through the same limits and cooldowns as you. Run one now, on a schedule, or each time the robot comes online; anything the robot refuses stops it there.</p>
${a.routineError ? `<p class="error" role="alert">${esc(a.routineError)}</p>` : ''}
${a.routines.length ? `<ul class="people-list">${a.routines.map(row).join('\n')}</ul>` : ''}
<details${a.routineError ? ' open' : ''}><summary>Add a routine</summary>
<form class="routine-form" method="post" action="/robots/${esc(robot.id)}/routines">
<label class="field"><span>Name</span><input name="name" maxlength="60" required value="${esc(v.name || '')}" placeholder="Patrol"></label>
<label class="field"><span>Steps, one per line</span><textarea name="steps" rows="6" required spellcheck="false" placeholder="${esc(help.slice(0, 5).join('\n'))}">${esc(v.steps || '')}</textarea></label>
<p class="setting-note">This robot takes: ${help.map((w) => `<code>${esc(w)}</code>`).join(' ')} (seconds after a motion; a line starting with # is a note).</p>
<fieldset class="trigger"><legend>When</legend>
<label class="check"><input type="radio" name="trigger" value="manual"${t === 'manual' ? ' checked' : ''}> When I run it</label>
<label class="check"><input type="radio" name="trigger" value="every"${t === 'every' ? ' checked' : ''}> Every <input type="number" name="every" min="5" max="10080" step="1" value="${esc(v.every || '60')}" aria-label="Minutes"> minutes</label>
<label class="check"><input type="radio" name="trigger" value="daily"${t === 'daily' ? ' checked' : ''}> At <input type="time" name="at" value="${esc(v.at || '09:00')}" aria-label="Time (UTC)"> UTC on</label>
<span class="days">${DAYS.map((d, i) => `<label class="check"><input type="checkbox" name="days" value="${i}"${!v.days || v.days.includes(String(i)) ? ' checked' : ''}> ${d}</label>`).join(' ')}</span>
<label class="check"><input type="radio" name="trigger" value="online"${t === 'online' ? ' checked' : ''}> Each time it comes online</label>
</fieldset>
<button type="submit" class="primary">Save routine</button>
</form></details></section>`;
}

/** The owner's webhooks: where the robot's events go, the add form, and a new hook's secret once. */
function webhooksCard(robot, a) {
    const row = (h) => `<li class="person"><span class="who"><b>${esc(h.url)}</b><small>${esc((h.events || []).map((e) => e.replace(/^bot\./, '')).join(', '))}${h.last ? ` · last delivery: ${esc(h.last)}` : ''}</small></span>`
        + `<form method="post" action="/robots/${esc(robot.id)}/webhooks/${esc(h.id)}/remove"><button type="submit" class="quiet">Remove</button></form></li>`;
    return `<section class="setting-card" id="webhooks" aria-labelledby="webhooks-h"><h2 id="webhooks-h">Webhooks</h2>
<p class="setting-note">Bot posts this robot's events to your https endpoint, signed like OpenVibe.Events deliveries (<code>X-OpenVibe-Signature-V2</code>, with the hook's own secret), and retries for about three hours.</p>
${a.webhookSecret ? `<p class="secret-once" role="status">The new hook's secret, shown this once: <code>${esc(a.webhookSecret)}</code></p>` : ''}
${a.webhookError ? `<p class="error" role="alert">${esc(a.webhookError)}</p>` : ''}
${a.hooks.length ? `<ul class="people-list">${a.hooks.map(row).join('\n')}</ul>` : ''}
<form class="webhook-form" method="post" action="/robots/${esc(robot.id)}/webhooks">
<label class="field"><span>Endpoint (https)</span><input type="url" name="url" required maxlength="300" placeholder="https://example.com/robot-events"></label>
<span class="days">${a.events.map((e) => `<label class="check"><input type="checkbox" name="events" value="${esc(e)}" checked> ${esc(e.replace(/^bot\./, ''))}</label>`).join(' ')}</span>
<button type="submit">Add webhook</button>
</form></section>`;
}

/**
 * The owner's RobotStreamer card (server/robotstreamer): connect with a token once, pick one of the account's robots,
 * then say what each of its buttons does here. The token is never drawn again.
 */
function robotstreamerCard(robot, profile, rs) {
    const at = (p) => `/robots/${esc(robot.id)}/robotstreamer${p}`;
    const link = rs.link;
    const remove = `<form method="post" action="${at('/remove')}"><button type="submit" class="quiet">Remove RobotStreamer</button></form>`;
    let body;
    if (rs.choices) {
        body = rs.choices.length ? `<form class="embed-form" method="post" action="${at('/robot')}">
<label class="field"><span class="field-label">Your robot there</span><select name="rs_robot">${rs.choices.map((c) => `<option value="${esc(c.id)}">${esc(c.name)} (${esc(c.id)})</option>`).join('')}</select></label>
<button type="submit" class="primary">Use this robot</button></form>` : '<p class="setting-note">This RobotStreamer account has no robots yet.</p>';
    } else if (!link) {
        body = `<form class="embed-form" method="post" action="${at('')}" autocomplete="off">
<label class="field"><span class="field-label">Your RobotStreamer user name</span><input name="user" required maxlength="60" autocomplete="off" spellcheck="false"></label>
<label class="field"><span class="field-label">Your RobotStreamer token</span><input type="password" name="token" required maxlength="4000" autocomplete="off"></label>
<p class="setting-note">Bot seals your token and never shows it again. Remove takes it away.</p>
<button type="submit" class="primary">Connect RobotStreamer</button></form>`;
    } else if (!link.robot_id) {
        body = `<form method="post" action="${at('/choices')}"><button type="submit" class="primary">Choose your robot there</button></form>${remove}`;
    } else {
        const rows = [...Object.entries(link.buttons || {}), ['', '']];
        const help = ['stop', 'key up', ...stepHelp(profile).slice(0, 4)];
        body = `<p class="setting-note">Connected to <b>${esc(link.robot_name || link.robot_id)}</b> (${esc(link.robot_id)}) as ${esc(link.user)}. ${rs.connected ? 'Listening for presses now.' : 'Bot listens while this robot is online.'}</p>
<form class="routine-form" method="post" action="${at('/buttons')}"><fieldset class="trigger"><legend>What each button does</legend>
${rows.map(([c, l], i) => `<span class="share-form"><label class="field"><span class="field-label">Button command ${i + 1}</span><input name="command" maxlength="100" value="${esc(c)}" spellcheck="false" placeholder="honk"></label>
<label class="field"><span class="field-label">Does</span><input name="line" maxlength="200" value="${esc(l)}" spellcheck="false" placeholder="${esc(help[i % help.length])}"></label></span>`).join('\n')}
</fieldset><p class="setting-note">One step, as a routine takes it: ${help.map((w) => `<code>${esc(w)}</code>`).join(' ')}. <code>key &lt;word&gt;</code> plays a key of your stage's game. Leave a line empty to drop that button.</p>
<button type="submit" class="primary">Save buttons</button></form>${remove}`;
    }
    return `<section class="setting-card" id="robotstreamer" aria-labelledby="robotstreamer-h"><h2 id="robotstreamer-h">RobotStreamer buttons</h2>
<p class="setting-note">A press on a button of your robot's RobotStreamer page does here what you choose for it, as a visitor with this robot's own limits. Bot reads no chat there and keeps no name.</p>
${rs.error ? `<p class="error" role="alert">${esc(rs.error)}</p>` : ''}${body}</section>`;
}

/** The owner's agent switch: their OpenVibe.Actor agent may drive the robot as them, through the same gate. */
function agentForm(robot) {
    return `<section class="setting-card" id="agent" aria-labelledby="agent-h"><h2 id="agent-h">Your agent</h2>
<form class="embed-form" method="post" action="/robots/${esc(robot.id)}/agent">
${toggle('agent_control', robot.agent_control, 'Let my OpenVibe.Actor agent drive this robot', 'Ask your agent on openvibe.actor to move it, speak or show something. It acts as you, through the same limits and cooldowns, and every command it sends is on the record.')}
<button type="submit">Save</button>
</form></section>`;
}

/** The owner's directory switch: list the robot on /robots with a public page (/r/:id), watchable by anyone. */
function listingForm(robot) {
    return `<section class="setting-card" aria-labelledby="listing-h"><h2 id="listing-h">Directory</h2>
<form class="embed-form" method="post" action="/robots/${esc(robot.id)}/listing">
${toggle('listed', robot.listed, 'List it in the robot directory', 'It gets a public page where anyone can watch it live (never drive it, unless your queue lets them take a turn). Listing also turns on watching where it is embedded.')}
<button type="submit">Save</button>
</form>${robot.listed ? `<p class="setting-note"><a href="/r/${esc(robot.id)}">Its public page</a></p>` : ''}</section>`;
}

/**
 * "On your stream" (owner, 2026-10-26, from a streamer's notes: "impossible to put buttons on my stream"): one button
 * puts this robot's panel under the owner's OpenVibe.Live stream (it shows the panel where it is embedded, then opens
 * their channel, which asks to bind it), and who may drive from there is chosen beside it. Plain forms, no JavaScript.
 */
// Who can drive, in one choice (the owner, 2026-11-30: "its not clear how to make it so all viewers and users can control
// my robot"): letting signed-out viewers in was a second switch on another card that only appeared after choosing the
// open queue. "Everyone watching" is the open queue with guest turns on (POST /robots/:id/access).
const DRIVE_CHOICES = [
    ['private', 'Only me and people I add'],
    ['invite', 'People I invite'],
    ['queue', 'Anyone signed in, taking turns'],
    ['everyone', 'Everyone watching, taking turns (no sign-in needed)'],
    ['crowd-everyone', 'Everyone at once: no sign-in, no turns'],
];
const limitsObj = (robot) => { try { return typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : (robot.limits || {}); } catch { return {}; } };
function driveChoiceOf(robot) {
    const policy = robot.access_policy || 'private';
    if (policy === 'crowd' && limitsObj(robot).crowd_guests === true) return 'crowd-everyone';
    return policy === 'queue' && limitsObj(robot).guest_turns === true ? 'everyone' : policy;
}
function onStreamCard(robot, { liveUrl = null } = {}) {
    const policy = robot.access_policy || 'private';
    const choice = driveChoiceOf(robot);
    const choices = policy === 'crowd' ? [...DRIVE_CHOICES, CROWD_POLICY] : DRIVE_CHOICES;
    const state = robot.embed_public
        ? `<p class="setting-ok" role="status">${icon('check')}<span>Its panel shows wherever it is embedded. Bound to your channel, viewers see it under your stream.</span></p>`
        : '';
    return `<section class="setting-card on-stream" id="on-stream" aria-labelledby="on-stream-h"><h2 id="on-stream-h">On your stream</h2>
<p class="setting-note">Put this robot's buttons under your OpenVibe.Live stream so your viewers can drive it there. Your stream stays the video; the panel adds the buttons and the latency.</p>
${state}${liveUrl ? `<form method="post" action="/robots/${esc(robot.id)}/on-stream"><button type="submit" class="button primary">${icon('gamepad')}<span>Put the buttons under my OpenVibe.Live stream</span></button></form>
<p class="setting-note">Opens your channel on OpenVibe.Live, which asks you to confirm. To take it off, choose no robot there, or turn off the panel below.</p>` : ''}
<form class="access-form" method="post" action="/robots/${esc(robot.id)}/access">
<label class="field"><span class="field-label">Who can drive</span><select name="access_policy">${choices.map(([v, label]) => `<option value="${esc(v)}"${v === choice ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
<p class="setting-note">${choice === 'crowd-everyone' ? 'Everyone on your stream drives at once, signed in or not. How their presses become one drive, and how fast, is under <a href="#crowd">How the crowd steers</a>. You, your Mods and Operators drive over them.'
        : choice === 'everyone' ? 'Everyone on your stream sees <strong>Take a turn</strong>, signed in or not, and drives when their turn comes.'
        : choice === 'queue' ? 'Everyone signed in sees <strong>Take a turn</strong> and drives when their turn comes. Choose "Everyone watching" to let people who are not signed in take turns too.'
            : 'Only you and the people you add can drive; everyone else watches. Choose "Everyone watching" to let all your viewers take turns.'} How long a turn lasts is under Taking turns.</p>
<button type="submit">Save</button>
</form></section>`;
}

// How the crowd steers (plan §H2; stage 3: people's own mixers). Only on a crowd robot's page, for its owner; plain
// forms, no JavaScript. A mixer of the owner's own is offered as a style only once its current code passed a replay.
const CROWD_STYLE_CHOICES = [
    ['tug', 'Tug-of-war', 'Everyone counts the same; opposite pulls cancel.'],
    ['last', 'Last input wins', 'The newest press drives.'],
    ['mixed', 'Mixed', 'Half the whole crowd, half the newest press.'],
];
const CROWD_SPEEDS = [[0.25, 'A quarter'], [0.5, 'Half'], [0.75, 'Three quarters'], [1, 'Full']];
const MIXER_TEMPLATE = `// Turn what everyone presses into one drive.
// inputs: [{ who, role, axes: { throttle: 0.5, steer: -1 }, at, count }], each person's latest press
// config: { axes: { throttle: [-1, 1], … }, cap, windowMs }
// state:  kept between calls (a counter, a vote, the last pick)
function mix(inputs, config, state) {
  // A majority vote: each axis goes the way most people push it.
  const votes = {};
  for (const i of inputs) for (const [axis, v] of Object.entries(i.axes)) votes[axis] = (votes[axis] || 0) + Math.sign(v);
  const axes = {};
  for (const axis of Object.keys(config.axes)) axes[axis] = Math.sign(votes[axis] || 0);
  return { axes, why: 'majority' };
}
`;
/** A replay in words: how often it moved, and its average push beside Mixed's on the same crowd. */
function replayWords(m) {
    const r = m.replay;
    if (!m.replayed_at || !r) return 'Not replayed yet: replay it to use it.';
    if (!r.ok) return `Failed its replay: ${r.error || 'it did not answer'}.`;
    const own = (r.custom && r.custom.mean_abs) || {};
    const mixed = (r.styles && r.styles.mixed && r.styles.mixed.mean_abs) || {};
    const axis = Object.keys(own).find((a) => /throttle|forward|^x$/.test(a)) || Object.keys(own)[0];
    const push = axis ? ` · average ${esc(axis)} ${Math.round((own[axis] || 0) * 100)}% (Mixed ${Math.round((mixed[axis] || 0) * 100)}%)` : '';
    return `Passed a replay of ${r.sample ? 'a sample crowd' : 'your crowd'}: moved on ${(r.custom && r.custom.moving) || 0} of ${r.ticks} ticks${push}.`;
}
/** A replay as a picture: the mixer's push on the forward axis over the replay, beside Mixed's (an SVG, no script). */
function replaySpark(m) {
    const s = m.replay && m.replay.spark;
    if (!m.replay_ok || !s || !Array.isArray(s.yours) || s.yours.length < 2) return '';
    const W = 240, H = 48;
    const line = (vals) => vals.map((v, i) => `${Math.round((i / (vals.length - 1)) * W * 10) / 10},${Math.round((H / 2 - (Math.max(-1, Math.min(1, Number(v) || 0)) * (H / 2 - 3))) * 10) / 10}`).join(' ');
    const mixed = Array.isArray(s.mixed) && s.mixed.length > 1 ? `<polyline class="spark-mixed" points="${line(s.mixed)}"/>` : '';
    return `<figure class="mixer-spark"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(`${m.name} against Mixed on ${s.axis}, over the replay`)}"><line class="spark-zero" x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}"/>${mixed}<polyline class="spark-yours" points="${line(s.yours)}"/></svg>`
        + `<figcaption><span class="spark-key spark-yours-key">${esc(m.name)}</span> <span class="spark-key spark-mixed-key">Mixed</span> · ${esc(s.axis)}, forward up</figcaption></figure>`;
}
function mixerFields(robot, v = {}, { submit = 'Save mixer' } = {}) {
    return `<label class="field"><span>Name</span><input name="name" maxlength="60" required value="${esc(v.name || '')}" placeholder="Majority vote"></label>
<label class="field"><span>What it does (optional)</span><input name="description" maxlength="300" value="${esc(v.description || '')}" placeholder="Each way goes where most people push"></label>
<label class="field"><span>Code</span><textarea name="source" rows="14" required spellcheck="false" autocapitalize="off" autocomplete="off">${esc(v.source != null ? v.source : MIXER_TEMPLATE)}</textarea></label>
<p class="setting-note">It runs in a sandbox: no network, no files, 15 ms a tick. It only proposes: you, your Mods and Operators still drive over it, and the crowd speed and the robot's limits still hold it. Saving tries it on a sample crowd first.</p>
<button type="submit" class="primary">${esc(submit)}</button>`;
}
function agentLink(robot) {
    // The agent saves, replays and (asking me first) uses it itself, through OpenVibe Bot's tools in Connect (POST /mcp,
    // OpenVibe Bot a first-party app: the person gives it read and write on the Apps page).
    const prompt = `Write a crowd mixer for my OpenVibe.Bot robot "${robot.name}" (${robot.id}). A mixer is JavaScript: function mix(inputs, config, state) returns { axes: { … }, why }, where inputs are each person's latest press ({ who, role, axes, at, count }), config.axes gives each axis's range, and state is kept between calls. Save it with OpenVibe Bot's crowd_mixer_save, run crowd_mixer_replay and change it until the replay shows what I asked, then ask me before crowd_mixer_use (OpenVibe Bot's tools come through OpenVibe Connect: I give OpenVibe Bot read and write on https://openvibe.network/apps). Here is what I want it to do: `;
    return `https://openvibe.codes/?prompt=${encodeURIComponent(prompt)}`;
}
function crowdCard(robot, c) {
    const crowd = limitsObj(robot).crowd || {};
    const inUse = crowd.style === 'custom' ? crowd.mixer || null : null;
    const style = inUse ? `custom:${inUse}` : (crowd.style || 'mixed');
    const cap = crowd.cap != null ? Number(crowd.cap) : 0.5;
    const ready = c.mixers.filter((m) => m.replay_ok);
    const radio = (value, title, note) => `<label class="toggle crowd-style"><input type="radio" name="style" value="${esc(value)}"${value === style ? ' checked' : ''}><span><b>${esc(title)}</b><small>${esc(note)}</small></span></label>`;
    const row = (m) => {
        const using = m.id === inUse;
        const from = m.remix_of && c.galleryUrl ? ` · <a href="${esc(c.galleryUrl(m.remix_of))}" target="_blank" rel="noopener">from the gallery</a>` : '';
        return `<li class="person mixer-row" id="mixer-${esc(m.id)}"><span class="who"><b>${esc(m.name)}${using ? ' <span class="pill">In use</span>' : ''}</b><small>${m.description ? `${esc(m.description)} · ` : ''}${replayWords(m)}${from}</small>${replaySpark(m)}</span>`
            + `<span class="routine-actions"><form method="post" action="/robots/${esc(robot.id)}/mixers/${esc(m.id)}/replay"><button type="submit">Replay</button></form>`
            + (m.replay_ok && !using ? `<form method="post" action="/robots/${esc(robot.id)}/mixers/${esc(m.id)}/use"><button type="submit" class="primary">Use it</button></form>` : '')
            + (c.galleryUrl && m.gallery_listing_id ? `<a class="button quiet" href="${esc(c.galleryUrl(m.gallery_listing_id))}" target="_blank" rel="noopener">On the gallery</a>`
                : c.galleryUrl && m.replay_ok ? `<form method="post" action="/robots/${esc(robot.id)}/mixers/${esc(m.id)}/share"><button type="submit" class="quiet">Share on the gallery</button></form>` : '')
            + `<form method="post" action="/robots/${esc(robot.id)}/mixers/${esc(m.id)}/remove"><button type="submit" class="quiet">Remove</button></form></span>`
            + `<details class="mixer-edit"${c.editing === m.id ? ' open' : ''}><summary>Edit</summary><form class="routine-form" method="post" action="/robots/${esc(robot.id)}/mixers/${esc(m.id)}">${mixerFields(robot, c.editing === m.id && c.values ? c.values : m, { submit: 'Save changes' })}</form></details></li>`;
    };
    const recorded = c.recorded > 0 ? `${c.recorded} presses from your crowd in the last ten minutes: a replay plays those.` : 'Nothing recorded from your crowd yet: a replay plays a sample crowd of three people.';
    return `<section class="setting-card crowd-steer" id="crowd" aria-labelledby="crowd-h"><h2 id="crowd-h">How the crowd steers</h2>
<p class="setting-note">When many people steer at once, one drive comes out of what they press. You, your Mods and Operators always drive over the crowd.</p>
${c.error ? `<p class="error" role="alert">${esc(c.error)}</p>` : ''}
<form method="post" action="/robots/${esc(robot.id)}/crowd">
<fieldset class="crowd-styles"><legend class="field-label">Style</legend>
${CROWD_STYLE_CHOICES.map(([v, title, note]) => radio(v, title, note)).join('\n')}
${ready.map((m) => radio(`custom:${m.id}`, `Yours: ${m.name}`, m.description || 'Your own mixer')).join('\n')}
</fieldset>
<label class="field"><span class="field-label">Crowd speed</span><select name="speed">${CROWD_SPEEDS.map(([v, label]) => `<option value="${v}"${Math.abs(v - cap) < 1e-9 ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
<button type="submit">Save</button>
</form>
<h3 class="crowd-sub">Your own mixers</h3>
<p class="setting-note">Write the rule yourself: a small JavaScript function. ${esc(recorded)} A mixer drives only after its current code passed a replay.</p>
${c.mixers.length ? `<ul class="people-list">${c.mixers.map(row).join('\n')}</ul>` : ''}
<details${c.error && !c.editing ? ' open' : ''}><summary>Write a mixer</summary>
<form class="routine-form" method="post" action="/robots/${esc(robot.id)}/mixers">${mixerFields(robot, c.editing ? {} : (c.values || {}))}</form>
<p class="setting-note">Or <a href="${esc(agentLink(robot))}" target="_blank" rel="noopener">ask your agent on OpenVibe.Codes to write one</a>: say what you want and it writes, replays and saves it here, and asks you before it drives. Give it OpenVibe Bot on your <a href="https://openvibe.network/apps" target="_blank" rel="noopener">Apps page</a> first.</p>
</details>
${c.galleryUrl ? `<p class="setting-note">Or take one other people shared: <a href="https://openvibe.design/gallery?kind=mixer" target="_blank" rel="noopener">robot mixers on OpenVibe.Design</a>. Change it here and share it back: it credits them.</p>` : ''}</section>`;
}

/**
 * "Use on your robot" from a gallery listing (plan §H2 stage 3): the mixer's name, line and code, and the person's crowd
 * robots to add a copy to. The copy plays a replay before it can drive, like one written here.
 */
function renderMixerFromGallery({ listing, robots = [], listingUrl = null, error = null }) {
    const doc = listing.document || {};
    const by = listing.author && listing.author.name ? ` by ${listing.author.name}` : '';
    const choose = robots.length
        ? `<form method="post" class="routine-form" action="/mixers/from-design/${esc(encodeURIComponent(listing.id))}">
<label class="field"><span class="field-label">Add it to</span><select name="robot">${robots.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</select></label>
<button type="submit" class="primary">Add a copy</button>
<p class="setting-note">It plays back a recorded crowd first; it drives only after it passes and you pick it under How the crowd steers.</p>
</form>`
        : '<p class="setting-note">None of your robots is steered by its crowd yet. A mixer decides how many people steer one robot together: set a robot to crowd control first, then come back.</p>';
    const body = `${topbar('')}
<main class="page">
${kit.pageHead({ title: doc.name || listing.name || 'A crowd mixer', icon: 'gear', back: listingUrl ? { href: listingUrl, label: 'On the gallery' } : { href: '/robots', label: 'Robots' } })}
<p>A robot crowd mixer${esc(by)}.${doc.description ? ` ${esc(doc.description)}` : ''}</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
${choose}
<details class="mixer-edit"><summary>The code</summary><pre class="mixer-code"><code>${esc(doc.source || '')}</code></pre></details>
</main>`;
    return page(`${doc.name || 'A crowd mixer'}: use it on your robot`, body, { robots: 'noindex, nofollow' });
}

/**
 * "Use on your robot" for a stage game on OpenVibe.Design's gallery: pretend viewers playing it, then one button per
 * robot of yours (a stage plays one game: it replaces the one there, whose code stays in its Code history).
 * robots: [{ id, name, game }] (game: the name of the game on its stage now, or null).
 */
function renderStageFromGallery({ listing, robots = [], listingUrl = null, error = null }) {
    const doc = listing.document || {};
    const name = listing.name || doc.name || 'A stage game';
    const by = listing.author && listing.author.name ? ` by ${listing.author.name}` : '';
    const id = encodeURIComponent(listing.id);
    const choose = robots.length
        ? `<ul class="sg-robots">${robots.map((x) => `<li><form method="post" action="/stage/from-design/${esc(id)}"><input type="hidden" name="robot" value="${esc(x.id)}">
<button type="submit" class="${robots.length === 1 ? 'primary' : ''}">Put it on ${esc(x.name)}</button>${x.game ? `<span class="setting-note">Replaces ${esc(x.game)}; its code stays in the Code tab's history.</span>` : ''}</form></li>`).join('')}</ul>`
        : '<p class="setting-note">You have no robot yet. A stream with a stage is a robot here: add one (a stream works without hardware), then come back.</p>';
    const body = `${topbar('')}
<main class="page">
${kit.pageHead({ title: name, icon: 'spark', back: listingUrl ? { href: listingUrl, label: 'On the gallery' } : { href: '/robots', label: 'Robots' } })}
<p>A stage game${esc(by)}.${listing.summary ? ` ${esc(listing.summary)}` : ''}${Array.isArray(doc.modules) && doc.modules.length ? ` Uses ${esc(doc.modules.map((r) => { const m = /^(@[^@]+)@(\d+)$/.exec(String(r)); return m ? `${m[1]} v${m[2]}` : String(r); }).join(', '))}.` : ''}</p>
<div class="sg-play"><iframe src="/stage/gallery/${esc(id)}" title="${esc(name)}, played by pretend viewers"></iframe></div>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
${choose}
<p class="setting-note">It goes on that robot's stage, over its stream, with its pictures and sounds. Change anything on the Stage page, and share your version back: it credits the original.</p>
<details class="mixer-edit"><summary>The code</summary><pre class="mixer-code"><code>${esc(doc.source || '')}</code></pre></details>
</main>`;
    return page(`${name}: use it on your stream`, body, { robots: 'noindex, nofollow' });
}

/** The owner's embed switch: plain markup, works without JavaScript. On the panel it is a card; in the robots list, a compact row. */
function embedForm(robot, { card = true } = {}) {
    const form = `<form class="embed-form${card ? '' : ' embed-inline'}" method="post" action="/robots/${esc(robot.id)}/embed" data-embed-form>
${toggle('embed_public', robot.embed_public, 'Show the panel where it is embedded (your OpenVibe.Live stream)', "Your stream's page and any other page that embeds this robot show its panel to everyone. Driving still needs who you allow below, through Drive.")}
<button type="submit">Save</button>
</form>`;
    return card ? `<section class="setting-card" aria-labelledby="embed-h"><h2 id="embed-h">Embedding</h2>\n${form}</section>` : form;
}

// Why the streaming switches cannot be used right now, in the owner's words (domain.streaming reasons, plus
// 'unavailable' when OpenRestream did not answer while the page was drawn).
const STREAMING_WHY = {
    not_configured: 'Streaming needs OpenRe.Stream, which this server is not connected to.',
    not_paired: "Pair a device first: the robot's video stream is made when a device pairs.",
    stream_missing: "OpenRe.Stream no longer has this robot's stream. Pair the device again to make a new one.",
    unavailable: 'OpenRe.Stream did not answer just now, so these switches cannot be read. Reload in a moment.',
};

/**
 * The owner's streaming and recording switches (plan T15 row S), both off until the owner turns them on. They
 * are the robot's OpenRestream stream's own settings (domain.streaming): Bot keeps no copy, so the page shows what
 * OpenRestream says. The panel's own video never depends on either.
 */
function streamingForm(robot, streaming) {
    const s = streaming || { available: false, reason: 'unavailable', media: { on: false }, live: { on: false } };
    const off = !s.available;
    const why = off ? `<p class="setting-note" role="status">${esc(STREAMING_WHY[s.reason] || STREAMING_WHY.unavailable)}${s.reason === 'not_paired' ? ` <a href="/pair/${esc(robot.id)}">Pair a device</a>` : ''}</p>` : '';
    return `<section class="setting-card" aria-labelledby="streaming-h"><h2 id="streaming-h">Streaming and recording</h2>
<p class="setting-note">Off until you turn them on. Operators and viewers cannot change these.</p>
${why}<form class="streaming-form" method="post" action="/robots/${esc(robot.id)}/streaming" data-streaming-form>
${toggle('media', s.media && s.media.on, 'Record to OpenVibe.Media', 'Each time the robot goes live, OpenRe.Stream records the session to OpenVibe.Media as an unlisted video.', off, true)}
${toggle('live', s.live && s.live.on, "Send the robot's camera to my OpenVibe.Live channel", "Video only: OpenRe.Stream mirrors the camera to your Live channel. For the buttons under your stream, use \"On your stream\" above.", off, true)}
<button type="submit"${off ? ' disabled' : ''}>Save</button>
</form></section>`;
}

/** Robot-owned button profile editor. Add and remove submit the form and redraw it without saving. */
function localProfileForm(robot, profile, settings = {}) {
    const rows = settings.rows || Object.entries((profile.commands.button && profile.commands.button.names) || {})
        .map(([name, b]) => ({ name, label: b.label, key: b.key || '', cooldown: b.cooldown_ms == null ? '' : String(b.cooldown_ms), hold: !!b.hold, icon: b.icon || '' }));
    const shown = rows.length ? rows : [{ name: '', label: '', key: '', cooldown: '', hold: false }];
    const point = settings.point !== undefined ? settings.point : !!profile.commands.point;
    const pointCooldown = settings.pointCooldown !== undefined ? settings.pointCooldown :
        (profile.commands.point && profile.commands.point.cooldown_ms != null ? String(profile.commands.point.cooldown_ms) : '');
    // The icon field suggests every OpenVibe glyph name (12-05: people set their own icons).
    let glyphList = ''; try { glyphList = `<datalist id="ov-glyph-names">${require('openvibe-shared/glyphs').NAMES.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>`; } catch { /* no glyphs */ }
    // The picker (openvibe-shared 4.366.0): each icon field becomes a button with a searchable grid of every glyph;
    // the datalist stays as the fallback when scripts are off.
    try { const serve = require('openvibe-shared/serve'); glyphList += `<script src="${esc(serve.url('ov-glyphs.js'))}" defer></script><script src="${esc(serve.url('ov-icon-picker.js'))}" defer></script>`; } catch { /* serve unavailable */ }
    const fields = shown.map((row, i) => `<fieldset class="button-def">
<legend>Button ${i + 1}</legend>
<div class="button-def-grid">
<label class="field"><span>Name</span><input name="name_${i}" value="${esc(row.name)}" maxlength="32" autocomplete="off" pattern="[a-z][a-z0-9_]{0,31}" placeholder="horn"></label>
<label class="field"><span>Label</span><input name="label_${i}" value="${esc(row.label)}" maxlength="40" autocomplete="off" placeholder="Horn"></label>
<label class="field"><span>Key</span><input name="key_${i}" value="${esc(row.key)}" maxlength="16" autocomplete="off" placeholder="h"></label>
<label class="field"><span>Cooldown (ms)</span><input name="cooldown_${i}" type="number" min="0" step="1" value="${esc(row.cooldown)}" placeholder="0"></label>
<label class="field"><span>Icon</span><input name="icon_${i}" value="${esc(row.icon || '')}" maxlength="40" autocomplete="off" list="ov-glyph-names" data-ov-icon-picker placeholder="horn"></label>
</div>
<div class="button-def-foot">
<label class="check"><input name="hold_${i}" type="checkbox" value="on"${row.hold ? ' checked' : ''}> Hold while pressed</label>
<button type="submit" class="quiet" name="action" value="remove:${i}">Remove</button>
</div>
</fieldset>`).join('') + glyphList;
    return `<section class="setting-card" aria-labelledby="buttons-h"><h2 id="buttons-h">Buttons</h2>
<p class="setting-note">Each button sends its name to the robot. A key works while the panel has focus. Space always stops, and on a robot that drives its drive keys stay with driving. Buttons named forward, back (or backward), left (or turn_left) and right (or turn_right) also get a joystick, and W A S D, the arrows and a gamepad press them.</p>
${settings.error ? `<p class="error" role="alert">${esc(settings.error)}</p>` : ''}
<form method="post" action="/robots/${esc(robot.id)}/profile" data-profile-form>
<input type="hidden" name="count" value="${shown.length}">
${fields}
<button type="submit" class="quiet" name="action" value="add">Add a button</button>
<label class="toggle"><input type="checkbox" name="point" value="on"${point ? ' checked' : ''}><span><b>Video click</b><small>A click on the camera sends where it landed, for drivers.</small></span></label>
<label class="field"><span>Video click cooldown (ms)</span><input type="number" name="point_cooldown" min="0" step="1" value="${esc(pointCooldown)}" placeholder="0"></label>
<div class="form-actions">
<button type="submit" class="primary" name="action" value="save">Save buttons</button>
${settings.catalogueId && robot.profile_id.startsWith('local.') ? `<button type="submit" class="quiet" name="action" value="catalogue">Use ${esc(settings.catalogueId)} instead</button>` : ''}
</div>
</form></section>`;
}

/** A link out of a frame: always a new tab, never with a handle back to the framing page. */
const outLink = (href, text, cls = 'button') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;

/**
 * The owner's People card: who may drive (operators) and who may watch (viewers), each with Network's name
 * (or the subject id when Network was not reachable while the page was drawn), and the @username add form.
 * Rendered only for the owner's own page.
 */
function peopleCard(robot, people) {
    const roleName = (r) => ({ viewer: 'Viewer', mod: 'Mod', operator: 'Operator' }[r] || 'Operator');
    const row = (p) => {
        const remove = `<form method="post" action="/robots/${esc(robot.id)}/operators/${esc(encodeURIComponent(p.subject))}/remove"><button type="submit" class="quiet">Remove</button></form>`;
        const who = p.username
            ? `<b>${esc(p.display_name)}</b><small>@${esc(p.username)} · ${roleName(p.role)}</small>`
            : `<b>${esc(p.subject)}</b><small>name unavailable</small>`;
        return `<li class="person"><span class="who">${who}</span>${remove}</li>`;
    };
    const queue = robot.access_policy === 'queue' ? ' Anyone signed in can also take a turn: this robot uses the open queue.' : '';
    return `<section class="setting-card people" aria-labelledby="people-h"><h2 id="people-h">People</h2>
<p class="setting-note">Operators drive; Mods also run the Stage game's tools (never its settings); viewers watch.${queue}</p>
<ul class="people-list">
<li class="person"><span class="who"><b>You</b><small>Owner</small></span></li>
${(people || []).map(row).join('\n')}
</ul>
<form class="people-add" method="post" action="/robots/${esc(robot.id)}/operators"><label class="sr-only" for="people-name">Username</label><input id="people-name" name="username" placeholder="@username" required maxlength="41" autocomplete="off"><select name="role" aria-label="Role"><option value="operator">Operator</option><option value="mod">Mod (game tools)</option><option value="viewer">Viewer</option></select><button type="submit">Add</button></form>
</section>`;
}

/**
 * The Operators card (Maticus's 2026-11-12 LOOI spec): the owner, every Mod and Operator with a live activity
 * indicator and last command, the viewers' count, sole control, the per-person switches and promotion/demotion.
 * The server renders the whole roster; public/panel.js keeps it current from `operators_state`.
 * Actions are in the panel's /control socket and are checked again in server/domain/index.js, never here.
 */
function operatorsCard(robot, operators, role, viewer = null) {
    if (!operators) return '';
    const canManage = role === 'owner' || role === 'mod';
    const canRole = role === 'owner';
    const memberName = (m) => {
        if (!m) return 'Everyone';
        if (m.role === 'owner' && (!m.username || !m.display_name)) return 'the owner';
        return m.display_name || (m.username ? `@${m.username}` : m.subject);
    };
    const handle = (m) => (m.username ? `@${m.username}` : (m.display_name || String(m.subject).slice(0, 12)));
    const initial = (m) => String(m.display_name || m.username || m.subject || '?').trim().charAt(0).toUpperCase() || '?';
    const roleTag = { owner: 'OWNER', mod: 'MOD', operator: 'OPERATOR', viewer: 'VIEWER' };
    const sole = operators.sole;
    const soleName = sole ? memberName((operators.members || []).find((m) => m.subject === sole.subject)) : null;
    const isMe = (m) => !!(viewer && m.subject === viewer.subject);
    const toggle = (m) => {
        const canToggle = m.role !== 'owner' && ((role === 'owner' && (m.role === 'operator' || m.role === 'mod'))
            || (role === 'mod' && m.role === 'operator'));
        const checked = m.role === 'owner' ? ' checked' : (m.enabled !== false ? ' checked' : '');
        const disabled = canToggle ? '' : ' disabled';
        const title = m.role === 'owner' ? 'The owner is always on' : canToggle ? (m.enabled !== false ? 'Switch this person off' : 'Switch this person on') : 'Only the owner switches Mods; the owner and Mods switch Operators';
        return `<label class="ops-switch" title="${esc(title)}"><input type="checkbox" data-operator-toggle data-subject="${esc(m.subject)}"${checked}${disabled}><span class="ops-switch-track" aria-hidden="true"></span></label>`;
    };
    const soleButton = (m) => {
        if (!canManage || m.role === 'owner') return '';
        const active = !!(sole && sole.subject === m.subject);
        return `<button type="button" class="ops-sole${active ? ' is-on' : ''}" data-operator-sole="${esc(m.subject)}" data-sole-active="${active ? 'true' : 'false'}"${m.enabled === false ? ' disabled' : ''}>${active ? 'Sole · on' : 'Sole control'}</button>`;
    };
    const roleButton = (m) => {
        if (!canRole || (m.role !== 'operator' && m.role !== 'mod')) return '';
        const next = m.role === 'operator' ? 'mod' : 'operator';
        const label = m.role === 'operator' ? 'Make Mod' : 'Make Operator';
        const title = m.role === 'operator' ? 'Promote this Operator to Mod' : 'Demote this Mod to Operator';
        return `<button type="button" class="ops-role-btn" data-operator-role-set="${next}" data-operator-role data-subject="${esc(m.subject)}" title="${esc(title)}">${label}</button>`;
    };
    const activity = (m) => {
        if (m.role === 'viewer' || m.role === 'owner') return '';
        return `<span class="ops-live" data-operator-activity hidden><span class="dot"></span>Live</span>`
            + `<small class="ops-last" data-operator-last>No command yet</small>`
            + `<small class="ops-head-state" data-operator-head>Head idle</small>`;
    };
    const row = (m) => {
        const you = isMe(m) && m.role !== 'owner';
        const tag = m.role === 'owner' ? (isMe(m) ? 'OWNER · YOU' : 'OWNER') : (roleTag[m.role] || m.role);
        const sub = m.role === 'owner'
            ? 'Always has override.'
            : m.role === 'mod'
                ? 'Can switch Operators on or off and give or clear sole control. Cannot change speed, mode, or Viewer access, or promote Mods.'
                : 'Can drive and tilt the head while switched on.';
        return `<li class="ops-row ops-${esc(m.role)}" data-operator-subject="${esc(m.subject)}" data-operator-role="${esc(m.role)}" data-operator-enabled="${m.enabled !== false ? 'true' : 'false'}" data-operator-you="${isMe(m) ? 'true' : 'false'}" data-operator-name="${esc(handle(m))}">`
            + `<span class="ops-avatar" aria-hidden="true">${esc(initial(m))}</span>`
            + `<div class="ops-who"><p class="ops-name"><b>${esc(handle(m))}</b>${you ? ' <span class="ops-you">(you)</span>' : ''}`
            + `<span class="ops-role" data-operator-role-tag>${esc(tag)}</span>${activity(m)}</p></div>`
            + `<div class="ops-actions">${soleButton(m)}${toggle(m)}</div>`
            + `<p class="ops-sub"><span data-operator-sub>${esc(sub)}</span>${roleButton(m)}</p></li>`;
    };
    const viewers = (operators.members || []).filter((m) => m.role === 'viewer');
    const viewerRow = `<li class="ops-row ops-viewers"><span class="ops-avatar ops-count" aria-hidden="true">${esc(String(viewers.length))}</span>`
        + `<div class="ops-who"><p class="ops-name"><b>Viewers</b> <span class="pill">${esc(String(viewers.length))} watching</span></p>`
        + '<p class="ops-sub">Can watch only. No drive, head, lights, or speed/mode changes.</p></div>'
        + `<span class="pill">${robot.embed_public ? 'Watching' : 'Hidden'}</span></li>`;
    const rows = (operators.members || []).filter((m) => m.role !== 'viewer').map(row).join('\n');
    return `<section class="widget widget-operators" data-widget="operators" data-operators data-can-manage="${canManage ? 'true' : 'false'}" data-can-role="${canRole ? 'true' : 'false'}">
<h2>${glyphIcon('users')} <span>Operators</span></h2>
<div class="ops-head"><p class="ops-lede">People on this robot. Owner and Mods can hand sole control or switch someone off.${canRole ? ' Only you can promote a Mod, or change speed, mode, and Viewer access.' : ''}</p>
<span class="pill ops-mode" data-operators-mode>${sole ? `Sole: ${esc(soleName)}` : 'Everyone'}</span>
${canManage ? `<button type="button" class="ops-mode-btn" data-operators-clear${sole ? '' : ' hidden'}>Everyone</button>` : ''}</div>
<ul class="ops-list">
${rows}
${viewerRow}
</ul>
<p class="ops-robot" data-operators-robot hidden></p>
<p class="ops-footer">Everyone returns shared control to all enabled operators. Sole control admits only that person's commands; others get a clear refusal. Toggles apply immediately, with no tray restart. The tray's own Stop stays local. The owner always overrides.</p>
</section>`;
}

/**
 * The turn strip on a `queue` robot's panel. A signed-in non-member sees the active turn's countdown or their place in
 * line, with a plain leave form that works without JavaScript. The owner and operators see it only while their own
 * driving has paused someone's turn (owner takeover), with "Give back now". public/panel.js unhides and paints it from
 * the state frames; it stays hidden until one says there is something to show this person.
 */
function turnStrip(robot, role) {
    // A watcher of the public panel may become a guest in line (public/panel.js): its strip has a Leave button of its own.
    if (robot.access_policy === 'queue' && role === 'watcher') {
        return '<div class="turn" data-turn hidden><span class="turn-state" data-turn-state></span><span class="turn-meta" data-turn-meta></span><button type="button" class="quiet" data-guest-leave hidden>Leave the line</button></div>';
    }
    if (robot.access_policy !== 'queue' || !['queue', 'owner', 'operator'].includes(role)) return '';
    const leave = role === 'queue' ? `<form method="post" action="/robots/${esc(robot.id)}/queue/leave" data-turn-leave><button type="submit" class="quiet">Leave the queue</button></form>` : '';
    const give = role === 'queue' ? '' : '<button type="button" class="quiet" data-turn-give hidden>Give back now</button>';
    return `<div class="turn" data-turn hidden><span class="turn-state" data-turn-state></span><span class="turn-meta" data-turn-meta></span>${leave}${give}</div>`;
}

/**
 * The owner's limits card: the values the gate and the device actually enforce, each with where it came
 * from (the profile's default, or set for this robot), and the owner's account id. `robot.limits` alone
 * can be `{}`, which reads as "no limits"; these are the numbers the robot really uses.
 */
function limitsCard(robot, info, profile = null) {
    if (!info) return '';
    const { effective, profileName, robotLimits = {}, subject } = info;
    const row = (label, key, shown) => {
        const source = robotLimits[key] != null ? 'set for this robot' : `from the ${profileName} profile`;
        return `<li><b>${esc(label)}</b> <span>${esc(shown)}</span> <small>${esc(source)}</small></li>`;
    };
    return `<section class="setting-card" aria-labelledby="limits-h"><h2 id="limits-h">Limits</h2>
<p class="setting-note">What this robot enforces on every command, from anyone including you. A profile value applies until you set one for this robot.</p>
<ul class="people-list">
${row('Top speed', 'max_speed', effective.maxSpeed)}
${row('Turning', 'max_turn', effective.maxTurn)}
${row('Longest command', 'max_command_ms', `${effective.maxCommandMs} ms`)}
</ul>
<p class="setting-note">Your account ID <code data-copy-source>${esc(subject)}</code> <button type="button" class="copy" data-copy data-copy-label="Copy"><span data-copy-label>Copy</span></button></p>
</section>`;
}


/**
 * The look range (12-09; the owner, on the Adeept: "the tilt servo is still jerking over and over"): how far the head
 * can really turn and tilt. Bot clamps every pan and tilt command into it (server/look-range.js) and the look pad and
 * sliders end there, so the servo is never sent past its mechanical stop, where it pushes and shakes. Owner only (the
 * card sits with the limits); "Full range" clears it.
 */
function lookRangeCard(robot, profile) {
    const look = profile ? lookOf(profile) : null;
    if (!look) return '';
    const set = require('../look-range').of(robot) || {};
    const v = (axis, i) => (set[axis] ? set[axis][i] : look[axis][i]);
    const field = (label, name, value) => `<label>${esc(label)} <input type="number" name="${name}" min="-1" max="1" step="0.05" value="${esc(String(value))}" inputmode="decimal"></label>`;
    return `<section class="setting-card" id="look-range" aria-labelledby="look-range-h"><h2 id="look-range-h">Look range</h2>
<p class="setting-note">How far the camera can really turn and tilt. Pan and tilt stop here for everyone, so the head never pushes against its own stop, which is when a servo shakes. -1 is all the way down or left, 1 all the way up or right.${set.tilt || set.pan ? '' : ' Now: the full range.'}</p>
<form method="post" action="/robots/${esc(robot.id)}/look-range" class="setting-form look-range-form">
${field('Lowest tilt', 'tilt_min', v('tilt', 0))}
${field('Highest tilt', 'tilt_max', v('tilt', 1))}
${field('Furthest left', 'pan_min', v('pan', 0))}
${field('Furthest right', 'pan_max', v('pan', 1))}
<p><button type="submit">Save</button> <button type="submit" name="reset" value="1" class="quiet">Full range</button></p>
</form></section>`;
}

/**
 * An online device's drivers under its row (server/device-drivers.js): pairing only lets it connect, and the owner reads
 * here whether a driver actually runs. Nothing for a device that never listed drivers (the phone, the LOOI app).
 * `install` is the installer's --driver for this robot's profile ('none' when it needs no special driver).
 */
// What a report says of the robot moving: 'none', 'practice' (only when the profile names a real driver to install),
// 'stopped' or 'running'. The status pill and the note under the row both read it, so they never disagree.
function driversState(report, install) {
    if (!report) return null;
    if (!report.drivers.length) return 'none';
    if (report.practice && install && install !== 'none') return 'practice';
    if (!report.running) return 'stopped';
    return 'running';
}
const STUCK_PILL = { none: 'Online · no driver', practice: 'Online · practice driver only', stopped: 'Online · drivers stopped' };

function deviceDrivers(report, install) {
    const state = driversState(report, install);
    if (!state) return '';
    const flag = install && install !== 'none' ? ` Install it on that computer: OpenVibe Link <code>--driver ${esc(install)}</code>.` : '';
    const note = state === 'none' ? `Paired, but no driver runs on it yet, so the robot cannot move.${flag}`
        : state === 'practice' ? `Only the practice driver runs, so the robot does not move.${flag}`
            : state === 'stopped' ? 'Its drivers have stopped, so the robot cannot move.' : '';
    const chips = report.drivers.map((x) => `<li data-state="${esc(x.state || '')}">${esc(x.name)}: ${esc(x.words)}</li>`).join('');
    const faults = report.faults.map((f) => `<li>${esc([f.driver, f.message || f.code].filter(Boolean).join(': '))}</li>`).join('');
    return `<div class="device-drivers" data-drivers="${state}">${chips ? `<ul class="device-driver-list" aria-label="Drivers">${chips}</ul>` : ''}`
        + `${note ? `<p class="setting-note" role="status">${note}</p>` : ''}${faults ? `<ul class="device-faults" aria-label="Faults">${faults}</ul>` : ''}</div>`;
}

// A device's pill: "drives" only for the device commands go to and only when its report does not say it cannot move.
function devicePill(d, state, offline) {
    if (!d.online) return `<span class="pill">${esc(offline)}</span>`;
    const stuck = STUCK_PILL[state];
    if (stuck) return `<span class="pill online warn"><span class="dot"></span>${stuck}</span>`;
    return `<span class="pill online"><span class="dot"></span>${d.drives ? 'Online · drives' : 'Online now'}</span>`;
}

/**
 * The robot's devices (the owner's page; Maticus, 11-23): what connects as this robot, online now or when it was last
 * seen, and Revoke for one no longer used (its credential, its Network link and its video key go; it disconnects at once).
 * Revoking asks once more, inline.
 */
function devicesCard(robot, info) {
    const list = info && Array.isArray(info.devices) ? info.devices : null;
    if (!list) return '';
    const seen = (at) => {
        if (!at) return 'never connected';
        const s = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
        return s < 90 ? 'seen just now' : s < 5400 ? `last seen ${Math.round(s / 60)} min ago` : s < 129600 ? `last seen ${Math.round(s / 3600)} h ago` : `last seen ${Math.round(s / 86400)} days ago`;
    };
    const rows = list.map((d) => `<li class="device-row"><span class="device-name"><b>${esc(d.name || (d.link ? 'OpenVibe Link' : 'Device'))}</b>`
        + `<small>${esc([d.kind, d.agent_version].filter(Boolean).join(' · '))}</small></span>`
        + devicePill(d, driversState(d.report, info.install), seen(d.last_seen))
        + deviceDrivers(d.report, info.install)
        + `<details class="device-revoke"><summary>Revoke</summary><form method="post" action="/robots/${esc(robot.id)}/devices/${esc(d.id)}/revoke">`
        + `<p class="setting-note">It disconnects now and can never connect again; pair it afresh to use it.</p><button type="submit" class="danger">Revoke this device</button></form></details></li>`).join('');
    return `<section class="setting-card" id="devices" aria-labelledby="devices-h"><h2 id="devices-h">Devices</h2>
<p class="setting-note">What connects as this robot. When two are online, the newest to connect drives. Revoke one you no longer use, like an old computer.</p>
${rows ? `<ul class="people-list devices-list">${rows}</ul>` : '<p class="setting-note">No devices yet.</p>'}
<p class="setting-note"><a href="/pair/${esc(robot.id)}">Pair a device</a></p></section>`;
}

/**
 * Taking turns (a queue robot, the owner's page): how long a turn lasts and how many presses it has, with what each
 * means (Maticus, 11-23: "explain what the turn budget is and make it adjustable"). Driving is bounded by the turn's
 * length; the presses count buttons and clicks on the video, never the stick (a held stick resends every 150 ms).
 */
/** The owner's cap on a setting for turns or guests: a row of its options and "Any", as radio chips (no native select). */
function capChoice(field, setting, chosen) {
    const names = setting.names || setting.options.map(String);
    const one = (value, label) => `<label><input type="radio" name="${esc(field)}" value="${esc(value)}"${String(chosen == null ? '' : chosen) === String(value) ? ' checked' : ''}><span>${esc(label)}</span></label>`;
    return `<div class="seg seg-radio" role="radiogroup">${one('', 'Any')}${setting.options.map((o, i) => one(o, names[i])).join('')}</div>`;
}
function turnsCard(robot, info, profile = null) {
    if (robot.access_policy !== 'queue' || !info) return '';
    const own = info.robotLimits || {};
    const seconds = Math.round((own.turn_ms > 0 ? own.turn_ms : info.turnMs) / 1000);
    const presses = own.turn_budget > 0 ? own.turn_budget : info.turnBudget;
    const guestSeconds = own.guest_turn_ms > 0 ? Math.round(own.guest_turn_ms / 1000) : seconds;
    const pct = (v) => (v > 0 && v <= 1 ? Math.round(v * 100) : 100);
    return `<section class="setting-card" id="turns" aria-labelledby="turns-h"><h2 id="turns-h">Taking turns</h2>
<p class="setting-note">One person drives at a time, in the order they joined. A turn ends when its time is up or they leave. While the robot cannot move (not armed, its own STOP, remote driving off, or offline) the line waits and the turn keeps its time.</p>
<form method="post" action="/robots/${esc(robot.id)}/turns" class="limits-form">
<label class="field"><span class="field-label">Turn length (seconds)</span><input type="number" name="turn_s" min="10" max="3600" step="5" value="${esc(seconds)}" required></label>
<label class="field"><span class="field-label">Presses per turn</span><input type="number" name="turn_budget" min="1" max="10000" step="1" value="${esc(presses)}" required></label>
<p class="setting-note">Presses are buttons and clicks on the video. Driving and the head never count: the turn's length limits them.</p>
<label class="field"><span class="field-label">Top speed for turns (%)</span><input type="number" name="turn_speed" min="10" max="100" step="5" value="${esc(pct(own.turn_speed))}" required></label>
${toggle('guest_turns', own.guest_turns === true, 'Guests can take turns', 'Viewers who are not signed in can join the line from your stream. One place per network; a reload keeps it, closing the page gives it up. Needs the panel under your stream to be on.')}
<label class="field"><span class="field-label">Guest turn length (seconds)</span><input type="number" name="guest_turn_s" min="10" max="3600" step="5" value="${esc(guestSeconds)}" required></label>
<label class="field"><span class="field-label">Top speed for guests (%)</span><input type="number" name="guest_speed" min="10" max="100" step="5" value="${esc(pct(own.guest_speed > 0 ? own.guest_speed : own.turn_speed))}" required></label>
<p class="setting-note">Top speed is a share of the robot's own limits; the robot's speed setting still applies on top. You and your Mods and Operators always drive at full speed.</p>
${Object.entries((profile && profile.mapping && profile.mapping.settings) || {}).filter(([, s]) => s.cap && Array.isArray(s.options)).map(([name, s]) => `
<div class="field"><span class="field-label">Highest ${esc(String(s.label || name).toLowerCase())} for turns</span>${capChoice(`turn_cap_${name}`, s, (own.turn_settings || {})[name])}</div>
<div class="field"><span class="field-label">Highest ${esc(String(s.label || name).toLowerCase())} for guests</span>${capChoice(`guest_cap_${name}`, s, (own.guest_settings || {})[name])}</div>
<p class="setting-note">The robot holds turns (and guests) to it, whatever its own ${esc(String(s.label || name).toLowerCase())} is set to.</p>`).join('')}
${toggle('lane_followers', own.lane_followers === true, 'People who follow you go first', 'They wait in a faster lane: the next turn goes to a follower before anyone else in line.')}
${toggle('lane_subscribers', own.lane_subscribers === true, 'Your subscribers go first', 'Ahead of followers and everyone else in line.')}
<button type="submit">Save</button>
</form></section>`;
}

/**
 * Commissioning (owner only): raise this robot's max_speed/max_turn above the profile's defaults, up to its
 * ceiling, and drop back to the defaults at once. One explicit form each way; nothing here applies to an
 * operator or an agent.
 */
function commissionForm(robot, profile) {
    const limits = profile.limits || {};
    const ceiling = profile.ceiling || limits;
    const at = robot.commissioned || null;
    const own = robot.limits || {};
    const allow = `up to ${esc(ceiling.max_speed)} speed and ${esc(ceiling.max_turn)} turn`;
    const when = (iso) => { const d = new Date(iso); return isNaN(d) ? esc(iso) : esc(d.toISOString().slice(0, 16).replace('T', ' ')) + ' UTC'; };
    if (at) {
        // Commissioned: the owner sets this robot's own drive limits here (or with PATCH /api/v1/robots/:id).
        const field = (name, label, value, cap) => `<label class="setting-field"><span>${label}</span><input type="number" name="${name}" min="0.05" max="${esc(cap)}" step="0.05" value="${esc(value)}" required inputmode="decimal"><small>${esc(limits[name])} by default, at most ${esc(cap)}</small></label>`;
        return `<section class="setting-card" id="commission" aria-labelledby="commission-h"><h2 id="commission-h">Commissioned limits</h2>
<p class="setting-ok" role="status">Commissioned ${when(at.at)}. This robot may use your own speed and turn ${allow}.</p>
<form method="post" action="/robots/${esc(robot.id)}/limits" class="setting-form">
${field('max_speed', 'Top speed', own.max_speed != null ? own.max_speed : limits.max_speed, ceiling.max_speed)}
${field('max_turn', 'Top turn', own.max_turn != null ? own.max_turn : limits.max_turn, ceiling.max_turn)}
<button type="submit" class="primary">Save the limits</button></form>
<p class="setting-note">The robot gets them at once. Cooldowns and command length (${esc(limits.max_command_ms)} ms) stay as they are.</p>
<form method="post" action="/robots/${esc(robot.id)}/uncommission"><button type="submit" class="quiet">Return to the profile defaults (${esc(limits.max_speed)} speed, ${esc(limits.max_turn)} turn)</button></form></section>`;
    }
    // Not commissioned: one deliberate act, with the owner saying what they checked.
    return `<section class="setting-card" id="commission" aria-labelledby="commission-h"><h2 id="commission-h">Commissioned limits</h2>
<p class="setting-note">The profile's speed (${esc(limits.max_speed)}) and turn (${esc(limits.max_turn)}) limits clamp every command. Commissioning this robot lets you set its own higher values ${allow}. It records that you did it and when, and it is yours alone: operators and your agent can never do it.</p>
<form method="post" action="/robots/${esc(robot.id)}/commission" class="setting-form">
<label class="setting-check"><input type="checkbox" name="confirm" value="on" required> I have checked this robot can move faster safely: there is clear space around it, and I can reach its Stop.</label>
<button type="submit" class="primary">Commission this robot</button></form></section>`;
}


// ── The same controls over a picture ({mode=overlay}) or in a narrow card ({mode=compact}) ───────────────
// The embeddable panel normally draws the whole page. Over a stream it must draw only the live controls:
// the first stick, the first slider, Drive and a way to the full panel. Which ones exist comes from the
// robot's profile (commands + widgets), exactly as the full panel does; nothing here is robot-specific.
const BOT_VIEWS = new Set(['panel', 'overlay', 'compact']);
const botViewOf = (v) => (BOT_VIEWS.has(v) ? v : 'panel');
const BOT_VIEW_MIN = { panel: [320, 480], overlay: [280, 196], compact: [320, 112] };

/** The first stick the robot has: a drive joystick, a pan-tilt camera's, or a direction-button robot's. */
function overlayStickMarkup(profile, allowed) {
    const commands = profile.commands || {};
    for (const w of profile.widgets || []) {
        const kind = w.command ? w.command.kind : null;
        const enabled = !!kind && allowed.includes(kind);
        if (w.type === 'drive') {
            const axes = (commands[kind] && commands[kind].axes) || {};
            const stick = stickOf(axes);
            if (!stick) continue;
            // Over the video too: a robot that slides has its two slide buttons beside the stick (12-01: "everything is
            // not available" on the video). They are a hit area of their own: Live clips its frame to those, and the
            // column beside the stick was cut away on the channel page (12-02).
            const slide = stick.slide && axes[stick.slide] ? `<div class="pad pad--slide" data-bot-hit>${axisButtons({ [stick.slide]: axes[stick.slide] }, enabled)}</div>` : '';
            return `<section class="widget widget-drive bot-widget" data-widget="drive" data-command="${data(w.command)}">`
                + `<div class="drive-pad" data-axes="${data(axes)}" data-drive-map="${data(driveMap(axes))}">${driveStick(stick, enabled)}${slide}</div></section>`;
        }
        if (w.type === 'ptz') {
            const axes = (commands[kind] && commands[kind].axes) || {};
            if (!axes.pan || !axes.tilt) continue;
            return `<section class="widget widget-ptz bot-widget" data-widget="ptz" data-command="${data(w.command)}">`
                + `<div class="ptz-pad"><div class="stick stick--ptz" data-ptz-stick="${data({ x: 'pan', y: 'tilt' })}" data-axes="${data(axes)}" role="img" aria-label="Joystick: pan and tilt. Drag and hold to move the camera."${enabled ? '' : ' aria-disabled="true"'}>`
                + '<span class="stick-ring"></span><span class="stick-cross"></span><svg class="stick-dirs" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><path d="M50 5l6 7H44zM95 50l-7 6V44zM50 95l-6-7h12zM5 50l7-6v12z"/></svg><span class="stick-knob" data-knob></span></div></div></section>';
        }
        if (w.type === 'buttons') {
            const names = (commands.button && commands.button.names) || {};
            const dirs = DIRECTION_BUTTONS.filter((d) => d.names.some((n) => names[n]));
            if (dirs.length < 2) continue;
            return `<section class="widget widget-buttons bot-widget" data-widget="buttons" data-command="${data(w.command || { kind: 'button' })}">`
                + `<div class="stick stick--buttons" data-button-stick role="img" aria-label="${esc(`Joystick: presses ${dirs.map((d) => d.label).join(', ')}. Drag and hold to drive.`)}"${enabled ? '' : ' aria-disabled="true"'}>`
                + '<span class="stick-ring"></span><span class="stick-cross"></span><svg class="stick-dirs" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><path d="M50 5l6 7H44zM95 50l-7 6V44zM50 95l-6-7h12zM5 50l7-6v12z"/></svg><span class="stick-knob" data-knob></span></div></section>';
        }
    }
    return '';
}

/**
 * A pan-tilt head (two number actuators, pan and tilt): { widget, pan, tilt } for its look pad, or null. The owner,
 * 2026-11-30, on the Adeept: the one slider over the stream was the first actuator, pan, drawn upright, so "the up and
 * down slider makes it look left and right … there is no way to look down/up".
 */
function lookOf(profile, widget = null) {
    const names = ((profile.commands || {}).actuator || {}).names || {};
    const isNum = (n) => names[n] && names[n].type === 'number' && Array.isArray(names[n].range);
    for (const w of widget ? [widget] : (profile.widgets || [])) {
        if (w.type !== 'pan-tilt' || !w.command) continue;
        const list = w.command.names || [];
        if (list.includes('pan') && list.includes('tilt') && isNum('pan') && isNum('tilt')) return { widget: w, pan: names.pan.range, tilt: names.tilt.range };
    }
    return null;
}
/**
 * The look pad: the dot is where the head points (pan across, tilt up and down); drag or tap to move it there, it stays
 * when you let go, and a double tap centres it (public/panel.js).
 */
function lookPad(look, enabled) {
    return `<div class="look-pad stick stick--look" data-look-stick="${data({ x: 'pan', y: 'tilt', ranges: { pan: look.pan, tilt: look.tilt } })}" role="slider" tabindex="0" aria-label="Look: click or drag to point the camera; Home looks straight ahead" aria-valuetext="centre"${enabled ? '' : ' aria-disabled="true"'}>`
        + '<span class="stick-ring"></span><span class="stick-cross"></span><span class="look-dot stick-knob" data-knob></span></div>';
}

/** The first actuator slider (a number range) any widget drives, e.g. the LOOI's head. */
function overlaySlider(profile, allowed) {
    const commands = profile.commands || {};
    const names = (commands.actuator && commands.actuator.names) || {};
    for (const w of profile.widgets || []) {
        if (!['pan-tilt', 'servo', 'head', 'lift', 'lights', 'horn'].includes(w.type)) continue;
        const kind = w.command ? w.command.kind : null;
        for (const name of (w.command && w.command.names) || []) {
            const a = names[name];
            if (a && a.type === 'number') return { widget: w, name, actuator: a, enabled: !!kind && allowed.includes(kind) };
        }
    }
    return null;
}

const botPill = (robot, attrs = '') => `<span class="bot-pill bot-control" data-bot-pill data-online-pill data-state="connecting" data-bot-hit data-ov-part="pill" ${attrs}><span class="dot"></span><b class="bot-pill-name">${esc(robot.name)}</b><span class="bot-pill-state" data-bot-state>Connecting…</span></span>`;
// A watcher (the anonymous embed on a stream) takes the controls with Drive, as on the full panel, and the line
// under the controls says what the page around answered (sign in there, or the owner decides who drives). Ask 353,
// 2026-11-11: on a phone over the stream there was no way to start driving at all.
const botDrive = (canDrive, attrs = '') => (canDrive
    ? `<button type="button" class="bot-drive bot-control" data-drive data-drive-bar data-bot-hit data-ov-part="drive" ${attrs} title="Take the controls">${icon('gamepad')}<span>Drive</span></button>` : '');
const botNotice = '<p class="bot-notice bot-control" data-notice data-bot-hit role="alert" hidden></p>';
const botMore = (attrs = '') => `<button type="button" class="bot-more bot-control" data-bot-more data-bot-hit data-ov-part="more" ${attrs} aria-label="Open the full panel under the video" title="Open the full panel under the video">${icon('panel')}<span class="bot-more-label">Panel</span></button>`;
/**
 * RGB lights over the stream (12-02): one round bulb that turns them white or off, beside the headlights' place. Hidden
 * until the socket says this person may use the robot's actuators (panel.js); the panel keeps the colours.
 */
function rgbLightOf(profile) {
    const names = ((profile.commands || {}).actuator || {}).names || {};
    const name = Object.keys(names).find((n) => names[n] && names[n].type === 'rgb');
    return name && (profile.widgets || []).some((w) => w.type === 'lights') ? name : null;
}
const botLights = (name) => (name
    ? `<div class="bot-lights bot-control" data-bot-hit data-rgb-wrap hidden><button type="button" class="bot-round" data-rgb-flip="${esc(name)}" aria-pressed="false" aria-label="Lights: off. Turn them on" title="Lights">${icon('bulb')}</button></div>`
    : '');

/** The overlay/compact page: a transparent surface with only the controls, no topbar, header or widgets. */
function renderBotSurface({ robot, profile, role, allowed_commands = [], holdResendMs = 150, view = 'overlay', parentOrigins = [], signedIn = true, arrange = null }) {
    const surface = require('./surface');
    const arrangeApply = !!(arrange && arrange.layoutSource === 'account');
    const attrs = (id) => (arrange ? surface.attrsFor(arrange.catalog, arrange.layout, arrange.device, id, { apply: arrangeApply }) : '');
    const stick = overlayStickMarkup(profile, allowed_commands);
    const slider = overlaySlider(profile, allowed_commands);
    const canDrive = role === 'watcher' && !signedIn;
    const stop = botDrive(canDrive, attrs('drive'));
    const sliderLabel = slider ? esc(humanName(slider.name)) : '';
    const look = lookOf(profile);
    const lookEnabled = !!look && allowed_commands.includes(look.widget.command.kind);
    const sliderMarkup = look
        ? `<div class="bot-slider bot-look bot-control" data-bot-hit data-ov-part="slider" ${attrs('slider')}><section class="widget bot-widget" data-command="${data(look.widget.command)}">${lookPad(look, lookEnabled)}</section></div>`
        : slider
            ? `<div class="bot-slider bot-control" data-bot-hit data-ov-part="slider" ${attrs('slider')}><section class="widget bot-widget" data-command="${data(slider.widget.command)}"><label class="control bot-range-label"><span class="sr-only">${sliderLabel}</span>${numberRange(slider.name, slider.actuator, slider.enabled, profile.id)}</label></section></div>`
            : '';
    const stickMarkup = stick ? `<div class="bot-stick bot-control" data-bot-hit data-ov-part="stick" ${attrs('stick')}>${stick}</div>` : '';
    // The headlights over the stream: a round sun beside the controls, hidden until the socket allows them (owner and
    // Operators, after Drive). The same markup and behaviour as the full panel's (public/panel.js).
    const lightMarkup = headlightAction(profile)
        ? `<div class="bot-headlight bot-control" data-headlight-wrap data-bot-hit data-ov-part="headlight" ${attrs('headlight')}${allowed_commands.includes('headlight') ? '' : ' hidden'}>${headlightControl()}</div>`
        : '';
    const surfaceAttrs = arrange ? surface.overlaySurfaceAttrs(arrange.catalog, arrange.layout, arrange.device, arrangeApply && view !== 'compact') : '';
    const presence = !isStage(profile);
    const body = view === 'compact'
        ? `<div class="bot-compact" data-bot-compact${slider ? '' : ' data-no-slider'} ${surfaceAttrs}>${(isStage(profile) ? '' : botPill(robot, attrs('pill')))}${stickMarkup}${sliderMarkup}${lightMarkup}${stop}${botMore(attrs('more'))}${botNotice}</div>`
        // A robot's controls are drawn hidden (12-24, the owner on a channel at 390 px: "Device offline", and its pads
        // still lay over the picture under the player's "Tap for sound"): panel.js shows them while the robot answers, and
        // a small "Robot offline" says so for a few seconds when it does not. A stage with no robot has nothing to wait for.
        : `<div class="bot-overlay" data-bot-overlay${presence ? ' data-bot-presence hidden' : ''} ${surfaceAttrs}>${(isStage(profile) ? '' : botPill(robot, attrs('pill')))}${stickMarkup}${sliderMarkup}`
            // The top right, one row of round glass (12-02, the owner: the lights "dont really match the ui of the rest
            // of the stream"): Drive until you have the controls, the lights, then the way to the full panel.
            + `<div class="bot-actions">${stop}${lightMarkup}${botLights(rgbLightOf(profile))}${botMore(attrs('more'))}</div>${botNotice}</div>`
            + (presence ? '<p class="bot-away" data-bot-away data-bot-hit role="status" hidden>Robot offline</p>' : '');
    const dataScript = arrange ? `<script type="application/json" id="ov-arrange-data">${JSON.stringify({ catalog: arrange.catalog, layout: arrange.layout, device: arrange.device, surface: arrange.catalog.id, signedIn: arrange.signedIn, layoutSource: arrange.layoutSource || 'default', save: arrange.save || null, suggest: arrange.suggest || null, share: arrange.share || null, reset: arrange.reset || null, author: arrange.author || null, defaultLayout: arrange.defaultLayout || null }).replace(/</g, '\\u003c')}</script>` : '';
    return `<main id="panel" class="bot-surface" tabindex="0" data-robot-id="${esc(robot.id)}" data-role="${esc(role)}" data-hold-ms="${esc(holdResendMs)}" data-allowed="${data(allowed_commands)}" data-bot-view="${esc(view)}"${presence ? '' : ' data-stage'}${parentOrigins.length ? ` data-parent-origins="${esc(parentOrigins.join(' '))}"` : ''}>${body}${dataScript}${stageGlyphs()}</main>`;
}

/**
 * The channel owner's note when the robot their stream shows is offline (12-02: Maticus drove his new LOOI on
 * openvibe.bot while his channel still showed "LOOI Android", offline since the day before, so every press under his
 * stream was refused and nothing said why). panel.js shows it only to the robot's owner while the device is offline.
 */
function ownerOfflineNote(robot) {
    return `<p class="notice owner-offline" data-owner-offline role="status" hidden>${esc(robot.name)} is offline. To show another of your robots here, open it on openvibe.bot and choose <b>Put the buttons under my OpenVibe.Live stream</b>. <a href="/robots" target="_blank" rel="noopener">Your robots</a></p>\n`;
}

function renderPanel({ noVideo = false, robot, profile, role, allowed_commands = [], holdResendMs = 150, mode = 'page', view = 'panel', signedIn = true, streaming = null, people = null, operators = null, viewer = null, signaling_url = null, profileForm = {}, tryIt = false, automation = null, parentOrigins = [], liveUrl = null, limitsInfo = null, arrange = null, crowd = null, robotstreamer = null }) {
    const embed = mode === 'embed';
    const botView = embed ? botViewOf(view) : 'panel';
    if (embed && botView !== 'panel') {
        const [minWidth, minHeight] = BOT_VIEW_MIN[botView];
        return page(robot.name, renderBotSurface({ robot, profile, role, allowed_commands, holdResendMs, view: botView, parentOrigins, signedIn, arrange }), {
            scripts: panelScripts(profile, false, true),
            bodyClass: `embed-page bot-mode-${botView}`,
            htmlClass: `embed-page bot-mode-${botView}`,
            htmlAttrs: ` data-bot-view="${botView}" data-bot-min-width="${minWidth}" data-bot-min-height="${minHeight}"`,
            colorScheme: 'dark light',
        });
    }
    const minSize = BOT_VIEW_MIN.panel;
    // The feed alone (activity), or the panel without it (panel-tabbed): one page, the same socket and scripts.
    const pageView = embed && (view === 'activity' || view === 'panel-tabbed') ? view : 'panel';
    const htmlAttrs = embed ? ` data-bot-view="${pageView}" data-bot-min-width="${minSize[0]}" data-bot-min-height="${pageView === 'activity' ? 160 : minSize[1]}"` : '';
    const widgetOrder = (profile.widgets || []).map((w, i) => ({ w, i }))
        .sort((a, b) => (a.w.order != null ? a.w.order : 1e9 + a.i) - (b.w.order != null ? b.w.order : 1e9 + b.i));
    // The arrangeable part ids each widget draws: the drive is split into its stick and direction buttons.
    const byWidget = new Map();
    for (const p of (arrange && arrange.catalog ? arrange.catalog.parts || [] : [])) {
        const source = (arrange.parts || []).find((x) => x.id === p.id);
        if (!source || source.widgetIndex == null) continue;
        if (!byWidget.has(source.widgetIndex)) byWidget.set(source.widgetIndex, []);
        byWidget.get(source.widgetIndex).push(p.id);
    }
    const widgetParts = (i) => byWidget.get(i) || [];
    // A stream's stage has no robot: nothing is online or offline, so no such pill or note (public/panel.js keeps quiet too).
    const stage = isStage(profile);
    const arrangeApply = !!(arrange && arrange.layoutSource === 'account');
    const attrsOf = (ids) => Object.fromEntries(ids.map((id) => [id, arrange ? require('./surface').attrsFor(arrange.catalog, arrange.layout, arrange.device, id, { apply: arrangeApply }) : '']));
    const widgets = widgetOrder.map(({ w, i }) => renderWidget(w, { profile, allowed_commands, signaling_url, embed: embed && noVideo ? 'no-video' : embed, part: widgetParts(i)[0] || null, partAttrs: attrsOf(widgetParts(i)), flatten: arrangeApply }));
    // Stop is one ordinary part of bot.controls, off by default: it appears only when a layout adds it.
    if (arrange && require('./surface').partOf(arrange.catalog, 'stop')) {
        // The default layout places Stop hidden (off), so apply its attributes even when the page keeps its own look.
        const stopAttrs = require('./surface').attrsFor(arrange.catalog, arrange.layout, arrange.device, 'stop', { apply: true });
        widgets.push(`<section class="widget widget-stop" data-widget="stop" data-ov-part="stop" ${stopAttrs}>`
            + `<button type="button" class="stop plain-stop" data-stop>${icon('square')}<span>Stop</span></button></section>`);
    }
    // The readings in one status row (Maticus's LOOI: Battery | Latency; 12-02, the owner: "improve the gui layout",
    // the Adeept's battery, distance, line tracking and latency were a big card each). The server groups them when the
    // person has not arranged the panel; an arranged layout keeps their separate grid cells.
    if (!arrangeApply) {
        const reading = (html) => /data-widget="(battery|latency|telemetry)"/.test(html);
        const first = widgets.findIndex(reading);
        if (first >= 0 && widgets.filter(reading).length >= 2) {
            const row = widgets.filter(reading);
            const rest = widgets.filter((html) => !reading(html));
            rest.splice(Math.min(first, rest.length), 0, `<div class="status-row" data-status-row>${row.join('')}</div>`);
            widgets.splice(0, widgets.length, ...rest);
        }
    }
    // The Operators card sits under the controls, inside the same panel grid. A watcher has no roster and no card.
    const operatorsHtml = profile.id === 'looi' ? operatorsCard(robot, operators, role, viewer) : '';
    if (operatorsHtml) widgets.push(operatorsHtml);
    // Crowd control (bot.crowd-tick@1): one live line under the controls, for everyone in the panel: how many steer,
    // where the crowd pulls, and when it waits. It shows while the ticks come and hides when the crowd goes quiet.
    if (robot.access_policy === 'crowd' && role) {
        widgets.push('<section class="widget widget-crowd" data-widget="crowd" data-operators-crowd data-idle="true"><h2>Crowd</h2>'
            + '<div class="crowd-row"><span class="crowd-pad" aria-hidden="true"><span class="crowd-dot"></span></span>'
            + '<div class="crowd-read"><output class="readout" data-crowd-people>0</output><span class="crowd-what" data-crowd-what>Nobody is steering yet</span></div></div>'
            // The owner and Mods: who is steering, each with Kick (public/panel.js; GET /panel/:id/crowd).
            + (role === 'owner' || role === 'mod' ? '<ul class="crowd-who" data-crowd-who hidden></ul>'
                + '<p class="crowd-guests"><button type="button" class="crowd-guests-btn" data-crowd-guests aria-pressed="false">Guests steer: off</button></p>' : '')
            + '</section>');
    }
    const arrangeButton = arrange && arrange.src && role === 'owner'
        ? `<button type="button" class="arrange-btn" data-arrange data-arrange-src="${esc(arrange.src || '')}" title="Arrange the controls">${icon('sliders')}<span>Arrange</span></button>` : '';
    // Make your own controls (plan §AB.50, make-your-own-controls; the owner: "these can be AI vibe coded … interconnected
    // with openvibe.codes"): the robot's model and its parts as the brief, in Codes' box, never sent by itself.
    const partsLine = (profile.widgets || []).map((w) => String(w.title || w.type || '').trim()).filter(Boolean).slice(0, 16).join(', ');
    const makeBrief = `Make my own controls for my robot "${robot.name}" (${profile.name || robot.profile_id}, profile ${profile.id || robot.profile_id} on openvibe.bot). `
        + `Its panel today: ${partsLine || 'drive'}. Build a layout of its parts (bot.controls, ui.surface@1) that I can install as this robot's panel on openvibe.bot: `
        + 'bigger touch targets, icon buttons, the camera large. Keep Stop reachable.';
    const makeButton = role === 'owner' && !embed
        ? `<a class="arrange-btn make-btn" href="https://openvibe.codes/?prompt=${encodeURIComponent(makeBrief.slice(0, 1800))}" target="_blank" rel="noopener" title="Make your own controls with Codes">${glyphIcon('spark')}<span>Make your own</span></a>`
            // The stage (12-03): games, counts, pictures and buttons over the stream, made on its own page.
            + `<a class="arrange-btn" href="/panel/${esc(robot.id)}/stage" title="Games and elements on your stream">${icon('gamepad')}<span>Stage</span></a>` : '';
    const body = `<header class="panel-top">
${embed ? '' : tryIt ? topbar('<span class="crumb">Try the panel</span>', '/') : topbar(`<span class="crumb">${esc(robot.name)}</span>`)}
</header>
<main id="panel" tabindex="0" data-robot-id="${esc(robot.id)}" data-profile-id="${esc(profile.id || '')}" data-role="${esc(role)}" data-hold-ms="${esc(holdResendMs)}" data-allowed="${data(allowed_commands)}"${stage ? ' data-stage' : ''}${tryIt ? ' data-transport="local"' : ''} data-bot-view="${esc(botView)}"${embed && parentOrigins.length ? ` data-parent-origins="${esc(parentOrigins.join(' '))}"` : ''}>${stageGlyphs()}
<div class="panel-head">
${kit.pageHead({ title: `${robot.name}`, back: embed ? null : { href: '/', label: 'Home' } })}
<p class="meta">${stage ? '' : '<span class="pill online" data-online-pill data-state="connecting"><span class="dot"></span><span data-online-label>Connecting…</span></span>'}${(profile.name || robot.profile_id) && String(profile.name || robot.profile_id).trim().toLowerCase() !== String(robot.name || '').trim().toLowerCase() ? ` <span class="pill">${esc(profile.name || robot.profile_id)}</span>` : ''} <span class="pill role" data-role-label>${esc(ROLE_LABEL[role] || role)}</span></p>
${turnStrip(robot, role)}
${arrangeButton}${makeButton}
${embed && role === 'watcher' && !signedIn ? `<p class="embed-sign-in"><button type="button" class="button primary" data-drive data-drive-bar>${icon('gamepad')}<span>Drive</span></button> <a class="button embed-open" href="/panel/${esc(robot.id)}" target="_blank" rel="noopener" title="Open on openvibe.bot">${icon('external')}<span>Open on openvibe.bot</span></a></p>` : ''}
</div>
${tryIt ? tryIntro() : ''}
<section class="pbp" data-pbp hidden aria-labelledby="pbp-h"><div class="pbp-head"><h2 id="pbp-h">Live activity</h2><span class="pbp-sub">Who is doing what on the robot</span></div><ol class="pbp-list" data-pbp-list></ol></section>
<p class="notice" data-device-fault role="status" hidden></p>
<p class="notice" data-notice role="alert" hidden></p>
${embed && !stage ? ownerOfflineNote(robot) : ''}<div class="widgets"${arrange ? require('./surface').surfaceAttrs(arrange.catalog, arrange.layout, arrange.device, arrangeApply) : ''}>
${widgets.join('\n')}
</div>
${arrange ? `<script type="application/json" id="ov-arrange-data">${JSON.stringify({ catalog: arrange.catalog, layout: arrange.layout, device: arrange.device, surface: arrange.catalog.id, signedIn: arrange.signedIn, layoutSource: arrange.layoutSource || 'default', gallery: arrange.gallery || null, openShared: arrange.openShared || null, save: arrange.save || null, suggest: arrange.suggest || null, share: arrange.share || null, reset: arrange.reset || null, author: arrange.author || null, defaultLayout: arrange.defaultLayout || null }).replace(/</g, '\\u003c')}</script>` : ''}${tryIt ? tryOutro(profile) : ''}${role === 'owner' && !embed && !tryIt ? `<div class="owner-settings">${limitsCard(robot, limitsInfo, profile)}${limitsInfo ? lookRangeCard(robot, profile) : ''}${onStreamCard(robot, { liveUrl })}${crowd ? crowdCard(robot, crowd) : ''}${turnsCard(robot, limitsInfo, profile)}${devicesCard(robot, limitsInfo)}${localProfileForm(robot, profile, profileForm)}${commissionForm(robot, profile)}${automation ? routinesCard(robot, profile, automation) + webhooksCard(robot, automation) : ''}${robotstreamer ? robotstreamerCard(robot, profile, robotstreamer) : ''}${agentForm(robot)}${listingForm(robot)}${embedForm(robot)}${streamingForm(robot, streaming)}${people ? peopleCard(robot, people) : ''}</div>` : ''}
</main>`;
    return page(tryIt ? 'Try the panel with a simulated rover' : robot.name, body, {
        scripts: panelScripts(profile, tryIt, embed), bodyClass: embed ? 'embed-page' : 'panel-page',
        htmlClass: embed ? 'embed-page' : '', htmlAttrs, colorScheme: embed ? 'dark light' : 'dark',
        description: tryIt ? TRY_DESCRIPTION : null, canonical: tryIt ? '/try' : null,
    });
}

const TRY_DESCRIPTION = 'Drive a simulated rover from your browser with no account or hardware: the same Bot panel and safety gate a real robot gets, with a live camera.';

/** /try's opening lines: what this is, and that nothing here is real hardware. */
function tryIntro() {
    return `<section class="try-intro" aria-labelledby="try-h">
<h2 id="try-h">Drive a rover, right here</h2>
<p>This rover is simulated in your browser, so nothing you press moves real hardware. It goes through the same panel a paired robot gets: the same controls and the same limits.</p>
<ul class="try-keys"><li><kbd>W A S D</kbd> or the arrows, or drag the joystick</li><li><kbd>Space</kbd> stops</li><li>Follow the yellow tape, or find the crates</li></ul>
<p><button type="button" class="button quiet" data-try-reset>Back to the start</button></p>
</section>`;
}

/** /try's closing card: from the simulator to a real robot, and the profile this panel was drawn from. */
function tryOutro(profile) {
    return `<section class="try-next card" aria-labelledby="try-next-h">
<h2 id="try-next-h">Ready for a real one?</h2>
<p>Add a robot, pair its computer with one pasted command, and this panel drives it. A Raspberry Pi rover, a Cozmo through a nearby computer, an ONVIF camera or a phone are all a few minutes away.</p>
<p class="try-actions"><a class="button primary" href="/robots/new">Add a robot</a> <a class="button quiet" href="/models">See the models</a> <a class="button quiet" href="/docs/profiles">How a profile draws this panel</a> <a class="button quiet" href="/docs/drivers">Write a driver</a></p>
</section>
<script type="application/json" id="try-profile">${JSON.stringify(profile).replace(/</g, '\\u003c')}</script>`;
}

/**
 * The Drive popup (/panel/:id/drive): first-party, so it has the openvibe.bot session the frame cannot see. Its script
 * (public/drive.js) mints a one-time control ticket and hands it to the panel that opened it, then closes.
 */
function renderDrivePage({ robot }) {
    const body = `<main class="page drive-page" data-drive-page data-robot-id="${esc(robot.id)}">
<div class="card">${kit.pageHead({ title: `${robot.name}`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<p data-drive-status role="status">Connecting the panel…</p>
<p>${outLink(`/panel/${robot.id}`, 'Open the full panel instead')}</p></div>
</main>`;
    return page(`Drive ${robot.name}`, body, { scripts: ['/panel/drive.js'], bodyClass: 'drive-popup' });
}

/** The framed 403: no robot data, only a way out to openvibe.bot (where signing in may grant access). */
function renderEmbedRefused({ robotId, parentOrigins = [] }) {
    const body = `<main class="page embed-refused" data-embed-refused="${esc(robotId)}" data-parent-origins="${esc(parentOrigins.join(' '))}">
<div class="card"><p>This robot's panel is not shown here yet.</p>
<p class="setting-note">Its owner turns it on with "Put the buttons under my OpenVibe.Live stream" on the robot's page.</p>
<p>${outLink(`/panel/${robotId}#on-stream`, 'Open on openvibe.bot', 'button primary')}</p></div>
</main>`;
    // refused.js tells the page around the frame, so a stream page can hide the box or point its owner to the switch.
    return page('Not shown here yet', body, { bodyClass: 'embed-page', htmlClass: 'embed-page', colorScheme: 'dark light', scripts: ['/panel/refused.js'] });
}

/**
 * "Get a robot": the curated kits (server/kits), each with what it is, the parts to buy, its build guide and a
 * one-click start that opens the add form with the kit's tested profile chosen. Metadata only: no prices or
 * shop links until the owner settles supply (plan O29).
 */
function kitsSection(kits = [], profiles = []) {
    const shipped = new Set(profiles.map((p) => p.id));
    const usable = kits.filter((k) => shipped.has(k.profile_id));
    if (!usable.length) return '';
    const part = (p) => `<li><span class="part-qty">${esc(p.qty)}×</span><span>${esc(p.name)}${p.note ? `<small>${esc(p.note)}</small>` : ''}</span></li>`;
    const card = (k) => {
        const need = k.parts.filter((p) => p.required !== false).length;
        return `<li class="kit card"><div class="kit-head">${icon('robot', 'icon kit-icon')}<div><h3>${esc(k.name)}</h3>${k.vendor ? `<span class="pill">${esc(k.vendor)}</span>` : ''}</div></div>
<p class="kit-desc">${esc(k.description || '')}</p>
<details class="kit-parts"><summary>What you need <span class="muted">(${esc(need)} ${need === 1 ? 'part' : 'parts'})</span></summary><ul>${k.parts.map(part).join('')}</ul></details>
<p class="kit-actions"><a class="button primary" href="/robots/new?profile=${encodeURIComponent(k.profile_id)}">Add this robot</a> ${outLink(k.build_guide_url, 'Build guide', 'button quiet')}</p></li>`;
    };
    return `<section class="kits" aria-labelledby="kits-h"><h2 id="kits-h">Get a robot</h2>
<p class="muted">Curated kits with a ready-made profile: build one, pair it, and its panel already knows every motor and sensor.</p>
<ul class="kit-list">${usable.map(card).join('')}</ul></section>`;
}

function renderRobotsPage({ robots = [], profiles = [], kits = [], error = null, values = {} }) {
    const names = new Map(profiles.map((p) => [p.id, p.name]));
    const list = robots.length
        ? `<ul class="robots">${robots.map((r) => `<li class="robot-card"><a class="robot-name" href="/panel/${esc(r.id)}">${icon('robot')}<span>${esc(r.name)}</span></a>`
            + `<span class="robot-meta"><span class="pill">${esc(names.get(r.profile_id) || r.profile_id)}</span> <span class="pill">${esc(POLICY_LABEL[r.access_policy] || r.access_policy)}</span></span>`
            + `<span class="robot-actions"><a class="button" href="/panel/${esc(r.id)}">Open panel</a> <a class="button quiet pair" href="/pair/${esc(r.id)}">${icon('plug')}<span>Pair a device</span></a></span>${embedForm(r, { card: false })}</li>`).join('')}</ul>`
        : `<div class="empty">${icon('robot', 'icon empty-icon')}<p class="empty-title">No robots yet.</p><p>Add one below. A simulated rover needs no hardware and drives straight away.</p></div>`;
    const option = (v, label, selected) => `<option value="${esc(v)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
    const form = `<form class="add-robot card" id="add-robot" method="post" action="/robots">
<h2>Add a robot</h2>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<label class="field"><span class="field-label">Name</span><input type="text" name="name" maxlength="80" required autocomplete="off" placeholder="e.g. Kitchen rover" value="${esc(values.name || '')}"></label>
<label class="field"><span class="field-label">Model</span><select name="profile_id">${profiles.map((p) => option(p.id, p.name, p.id === values.profile_id)).join('')}</select></label>
<label class="field"><span class="field-label">Who may drive</span><select name="access_policy">${POLICIES.map(([v, label]) => option(v, label, v === (values.access_policy || 'private'))).join('')}</select></label>
<button type="submit" class="primary">Add robot</button>
</form>`;
    return page('Your robots', `${topbar()}\n<main class="page">\n${kit.pageHead({ title: `Your robots`, icon: 'gear', back: { href: '/', label: 'Home' } })}\n${list}\n${form}\n${kitsSection(kits, profiles)}\n</main>`);
}

function renderPairingPage({ robot, pairing, profile = null, phoneUrl = null }) {
    // A phone is the device itself: it pairs from its browser (the QR code opens /device/phone with the code).
    const phone = !!(profile && profile.mapping && profile.mapping.driver === 'phone' && phoneUrl);
    const first = phone
        ? `<li class="card phone-pair"><h2>Scan this with the phone <span class="pill">${esc(profile.name)}</span></h2>
<div class="qr-box">${qrSvg(phoneUrl, { label: `Opens the pairing page for ${robot.name} on the phone` })}</div>
<p class="muted">It opens the robot's page on the phone with this code filled in. Tap Pair, allow the camera, and keep the page open: the phone is the robot now. No app to install.</p>
<p class="muted">No camera app handy? Open <b>openvibe.bot/device/phone</b> on the phone and enter the robot and code by hand: <code>${esc(robot.id)}</code></p></li>`
        : `<li class="card"><h2>Run this on the machine that serves the robot${profile ? ` <span class="pill">${esc(profile.name)}</span>` : ''}</h2>
<pre tabindex="0" class="installer"><code data-copy-source>${esc(pairing.installer)}</code></pre>
<button type="button" class="copy" data-copy>${icon('copy')}<span data-copy-label>Copy the command</span></button></li>`;
    const body = `${topbar(`<span class="crumb">${esc(robot.name)}</span>`)}
<main class="page pairing" data-pair-robot="${esc(robot.id)}">
${kit.pageHead({ title: `Pair ${robot.name}`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<p class="pair-status" data-pair-status data-state="waiting" role="status" aria-live="polite"><span class="dot"></span><span data-pair-text>Waiting for the device.</span> <a class="button primary" href="/panel/${esc(robot.id)}" data-pair-open hidden>Open the panel</a></p>
<ol class="steps">
${first}
<li class="card"><h2>Or enter the pairing code</h2>
<p><strong class="code">${esc(pairing.code)}</strong></p>
<p class="muted">Valid until <time datetime="${esc(pairing.expires_at)}">${esc(pairing.expires_at)}</time>. It works once.</p></li>
</ol>
<p class="muted">This page turns green as soon as the device connects. <a href="/panel/${esc(robot.id)}">Open the panel</a> any time.</p>
</main>`;
    return page(`Pair ${robot.name}`, body, { scripts: ['/panel/panel.js'] });
}

/**
 * A gated page's answer on this origin (audit SEO-7): noindex, and a link to Network sign-in instead of a
 * redirect there. A redirect handed a crawler openvibe.network's canonical as this page's; this keeps the
 * page on openvibe.bot, says noindex, and a person is one click from signing in.
 */
function renderSignInPage({ next = '/robots', what = 'this page' } = {}) {
    const body = `${topbar('')}
<main class="page">
${kit.pageHead({ title: `Sign in to continue`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<p>${esc(what.charAt(0).toUpperCase() + what.slice(1))} is for OpenVibe accounts. Sign in and you come straight back here.</p>
<p><a class="button primary" href="/auth/login?next=${esc(encodeURIComponent(next))}">Sign in with OpenVibe</a></p>
</main>`;
    return page('Sign in to continue', body, { robots: 'noindex, nofollow' });
}

/**
 * /link (server/claims.js): the code a device shows after `curl -fsSL https://openvibe.link/install | sh` with no code.
 * renderLinkPage asks for it; renderClaimPage shows what that device found and the choices its robot starts with;
 * renderClaimApproved follows the device as it pairs on its own.
 */
function renderLinkPage({ code = '', error = null, installer = 'curl -fsSL https://openvibe.link/install | sh' } = {}) {
    const body = `${topbar('<span class="crumb">Add a device</span>')}
<main class="page link">
${kit.pageHead({ title: `Add a device`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<form class="card" method="get" action="/link">
<p>Enter the code the robot's computer shows. It shows one when you run this on it:</p>
<pre tabindex="0" class="installer"><code>${esc(installer)}</code></pre>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<label class="field"><span class="field-label">Code</span><input type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="XXXX-XXXX" value="${esc(code)}" required autofocus></label>
<button type="submit" class="primary">Continue</button>
</form>
<p class="muted">Nothing on the robot's card yet? <a href="/setup/sd-card">Start from a blank microSD card</a>: the card adds the robot by itself, with no code.</p>
</main>`;
    return page('Add a device', body);
}

/**
 * /link/phone (plan 2026-11-07 §13.2): link the Android app to this account. The code is Network's one-time pairing
 * code; the QR carries it in the app's own link, so scanning it opens OpenVibe Link with the code filled in.
 */
function renderPhoneLinkPage({ pairing = null, apkUrl = null, words = null } = {}) {
    if (!apkUrl || !pairing) {
        const body = `${topbar('<span class="crumb">Link on your phone</span>')}
<main class="page pairing">
${kit.pageHead({ title: `Link on your phone`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<p>OpenVibe Link for Android puts your agents' approvals in your pocket and adds <b>Send to OpenVibe</b> to every app's
share sheet. It is in testing and not published yet: when it is, you install it from here and pair it with a code.</p>
<p class="muted"><a href="https://openvibe.link/machines" rel="noopener">Your machines</a> · <a href="/robots">Your robots</a></p>
</main>`;
        return page('Link on your phone', body, { description: 'OpenVibe Link for Android: in testing, not published yet.' });
    }
    const qr = pairing.qr ? qrSvg(pairing.qr, { label: 'Opens OpenVibe Link with this pairing code' }) : '';
    const minutes = Math.max(1, Math.round((Date.parse(pairing.expires_at) - Date.now()) / 60000)) || 15;
    const body = `${topbar('<span class="crumb">Link on your phone</span>')}
<main class="page pairing">
${kit.pageHead({ title: `Link on your phone`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<p>OpenVibe Link puts your agents' approvals in your pocket and adds <b>Send to OpenVibe</b> to every app's share sheet.
First <a href="${esc(apkUrl)}" rel="noopener">install it on your Android phone</a>, then scan or type the code below.</p>
<ol class="steps">
<li class="card phone-pair"><h2>Scan this with the phone</h2>
<div class="qr-box">${qr}</div>
<p class="muted">The phone's camera opens OpenVibe Link with the code filled in. No password is typed on the phone here:
the code pairs the device, and the app asks you to sign in separately.</p></li>
<li class="card"><h2>Or type the code in the app</h2>
<p><strong class="code">${esc(pairing.code)}</strong></p>
<p class="muted">It works once, for the next ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} (until <time datetime="${esc(pairing.expires_at)}">${esc(String(pairing.expires_at).slice(11, 16))} UTC</time>).</p></li>
</ol>
<p class="muted">The phone shows up on your account as a device of kind <b>phone</b>. It has no camera or screen access, and
nothing on the phone is automated.</p>
${words ? `<p><b>Pairing a computer is different.</b> ${esc(words)}</p>` : ''}
<p class="muted"><a href="https://openvibe.link/machines" rel="noopener">Your machines</a> · <a href="/robots">Your robots</a></p>
</main>`;
    return page('Link on your phone', body, { description: 'Pair the OpenVibe Link Android app with a one-time code or its QR code.' });
}

function renderClaimPage({ claim, models = [], values = {}, error = null, now = Date.now() }) {
    const hw = claim.hardware || {};
    const minutes = (ms) => Math.max(0, Math.round(ms / 60000));
    const asked = minutes(now - new Date(claim.created_at).getTime());
    const left = minutes(new Date(claim.expires_at).getTime() - now);
    const suggested = models.some((m) => m.id === claim.suggested_profile) ? claim.suggested_profile : null;
    const chosen = values.profile_id || suggested || (models[0] && models[0].id);
    const facts = [
        ['Computer', [hw.model, hw.os, hw.arch].filter(Boolean).join(' · ') || 'not reported'],
        ['It found', (hw.found && hw.found.length ? hw.found.join(', ') : '') || hw.kit_name || 'no kit it knows'],
        ['Camera', hw.camera || 'none found'],
        ['Asked', `${asked < 1 ? 'just now' : `${asked} min ago`}${claim.address ? ` from ${claim.address}` : ''}`],
    ];
    const option = (m) => `<option value="${esc(m.id)}"${m.id === chosen ? ' selected' : ''}>${esc(m.name)}${m.id === suggested ? ' (found on it)' : ''}</option>`;
    const policy = values.access_policy || 'private';
    const live = values.live !== false;
    const body = `${topbar('<span class="crumb">Add a device</span>')}
<main class="page link">
${kit.pageHead({ title: `Add ${claim.hostname}?`, icon: 'gear', back: { href: '/', label: 'Home' } , lede: `Only approve a device you set up yourself, just now. If you did not run the command on it, deny it.` })}
<dl class="card facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
<form class="card" method="post" action="/link/${esc(claim.id)}/approve">
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<label class="field"><span class="field-label">Name</span><input type="text" name="name" maxlength="80" required autocomplete="off" value="${esc(values.name != null ? values.name : claim.hostname)}"></label>
<label class="field"><span class="field-label">Model</span><select name="profile_id">${models.map(option).join('')}</select></label>
<label class="field"><span class="field-label">Who may drive</span><select name="access_policy">${policiesFor(policy).map(([v, label]) => `<option value="${esc(v)}"${v === policy ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
<label class="field check"><input type="checkbox" name="live" value="on"${live ? ' checked' : ''}> <span>Show its camera on my OpenVibe.Live channel</span></label>
<button type="submit" class="primary">Approve</button>
</form>
<form method="post" action="/link/${esc(claim.id)}/deny"><button type="submit" class="quiet">Deny</button> <span class="muted">This code works for ${left} more minute${left === 1 ? '' : 's'}.</span></form>
</main>`;
    return page(`Add ${claim.hostname}`, body);
}

function renderClaimApproved({ robot, profile = null, live = false, chatUrl = null }) {
    const body = `${topbar(`<span class="crumb">${esc(robot.name)}</span>`)}
<main class="page pairing" data-pair-robot="${esc(robot.id)}">
${kit.pageHead({ title: `${robot.name} is yours`, icon: 'gear', back: { href: '/', label: 'Home' } })}
<p class="pair-status" data-pair-status data-state="waiting" role="status" aria-live="polite"><span class="dot"></span><span data-pair-text>Waiting for the device.</span> <a class="button primary" href="/panel/${esc(robot.id)}" data-pair-open hidden>Open the panel</a></p>
<ol class="steps">
<li class="card"><h2>The device carries on by itself${profile ? ` <span class="pill">${esc(profile.name)}</span>` : ''}</h2>
<p class="muted">It pairs, starts its driver and its camera, and prints its panel link. This page turns green when it connects.</p></li>
${live ? '<li class="card"><h2>On your Live channel</h2><p class="muted">Its camera goes on your OpenVibe.Live channel once it is streaming. Turn that off any time on its panel.</p></li>' : ''}
${chatUrl ? `<li class="card"><h2>Drive it from your chat</h2><p class="muted">Let your channel's chat commands (!forward, !left, !say …) drive this robot.</p><p><a class="button" href="${esc(chatUrl)}">Use it in my OpenVibe.Live chat</a></p></li>` : ''}
</ol>
<p class="muted"><a href="/panel/${esc(robot.id)}">Open the panel</a> any time.</p>
</main>`;
    return page(`${robot.name} is yours`, body, { scripts: ['/panel/panel.js'] });
}

/** A screen link that does not work (stopped, ended, never existed): one answer for every reason. */
function renderShareGone() {
    return page('Screen link', `<main class="page share-page">${kit.pageHead({ title: `This screen link does not work`, icon: 'gear', back: { href: '/', label: 'Home' } , lede: `It was stopped, it ended, or it never existed. Ask whoever shared it for a new one.` })}</main>`, { description: 'A shared computer screen on OpenVibe.Bot.' });
}

/** /screen/:token: a shared screen, live, for a frame or a tab; with "use" links, the mouse and keyboard too. */
function renderSharePage({ token, name, control, label, desk = 'main' }) {
    const base = `/screen/${encodeURIComponent(token)}`;
    const body = `<main class="page share-page" data-share="${esc(base)}" data-control="${control ? '1' : '0'}">
<header class="share-head"><h1>${esc(name)}${label ? ` <span class="muted">· ${esc(label)}</span>` : ''}</h1>
<p class="muted share-mode">${control ? 'Shared to watch and use' : 'Shared to watch'}${desk && desk !== 'main' ? `: the ${esc(desk)} desk, where an agent works (never the owner\'s own screen)` : ''}</p></header>
<figure class="camera machine-screen share-screen" data-screen-state="${esc(base)}/state.json" tabindex="${control ? '0' : '-1'}" aria-label="The shared screen${control ? ': turn on Use to click and type on it' : ''}">
<div class="camera-screen" data-camera-screen>${icon('plug', 'icon camera-icon')}<p class="camera-title" data-screen-status role="status">Looking for the screen…</p>
<p class="camera-sub">The picture comes from the computer itself, a few frames a second.</p></div>
</figure>
${control ? `<div class="share-controls">
<button type="button" class="primary" data-share-start hidden>Start the screen</button>
<label class="check share-use"><input type="checkbox" data-share-use> Use the mouse and keyboard</label>
${desk && desk !== 'main' ? `<button type="button" class="button" data-share-hold aria-pressed="false" title="The agent waits on this desk until you give it back">Take over</button>
` : ''}<button type="button" class="button quiet" data-share-stop>Stop the screen</button>
<span class="muted small" data-share-note role="status"></span></div>` : ''}
</main>`;
    return page(`${name}: shared screen`, body, { scripts: ['/panel/panel.js', ...(control ? ['/panel/screen-share.js'] : [])], bodyClass: 'share-body', description: 'A shared computer screen on OpenVibe.Bot.' });
}

/**
 * /device/phone: the page that makes a phone the robot's device (public/phone-device.js). Its setup form pairs it (the
 * QR code fills in the robot and code); once running, the screen is the robot's face, with the link and camera state
 * above it and the phone's own Stop below.
 */
function renderPhonePage() {
    const body = `<main id="phone" class="phone" data-state="setup">
<section class="phone-setup" data-setup>
<p class="phone-brand">${icon('robot')}<span>OpenVibe<b>.Bot</b></span></p>
${kit.pageHead({ title: `Make this phone a robot`, icon: 'gear', back: { href: '/', label: 'Home' } , lede: `Pair it with a robot you added on openvibe.bot. Its camera streams to the robot's panel, it says what the driver types, shows a face, and reports its battery and tilt. Nothing to install: keep this page open.` })}
<form class="phone-form" data-pair-form>
<div data-pair-fields>
<label class="field" data-robot-field><span class="field-label">Robot</span><input name="robot" autocomplete="off" spellcheck="false" placeholder="rob_…"></label>
<label class="field"><span class="field-label">Pairing code</span><input name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="ABCD-EFGH"></label>
</div>
<p class="phone-paired" data-paired hidden>Paired as <b data-paired-name></b>. <button type="button" class="quiet" data-unpair-setup>Pair with another robot</button></p>
<label class="check"><input type="checkbox" name="front"> Use the front camera</label>
<button type="submit" class="primary">Start</button>
<p class="error" data-error role="alert" hidden></p>
</form>
<p class="muted small">Get a code: on openvibe.bot, add a robot, choose <b>A phone</b>, and scan the code its pairing page shows.</p>
</section>
<section class="phone-run" data-run hidden>
<header class="phone-bar"><span class="phone-pill" data-link-state data-state="connecting">Connecting…</span><span class="phone-pill" data-video-state data-state="off"></span><span class="phone-rtt" data-rtt></span></header>
<div class="phone-face" data-face aria-live="polite"></div>
<p class="phone-safety" data-safety role="status" hidden></p>
<video class="phone-preview" data-preview muted playsinline autoplay hidden></video>
<footer class="phone-foot"><button type="button" class="phone-stop" data-local-stop>Stop</button><button type="button" class="quiet" data-forget>Unpair</button></footer>
</section>
</main>`;
    return page('This phone is a robot', body, { scripts: ['/panel/phone-device.js'], bodyClass: 'phone-page', description: 'Turn a phone into a robot on OpenVibe.Bot from its browser: its camera, voice and face, with nothing to install.', canonical: '/device/phone' });
}

/**
 * /admin/first-run: the measured first run, reviewers only. One row per step the Link reported (link.first_run), so
 * the number that reach each step and the median time between them answer whether installs get to a working machine.
 */
function renderFirstRunPage({ rows = [] }) {
    const order = ['installed', 'paired', 'self_check', 'first_job'];
    const byStep = new Map(order.map((s) => [s, []]));
    const byDevice = new Map();
    for (const r of rows) {
        if (!byStep.has(r.step)) continue;
        const at = Date.parse(r.at);
        byStep.get(r.step).push({ ...r, ms: Number.isFinite(at) ? at : 0 });
        if (!byDevice.has(r.device_id)) byDevice.set(r.device_id, {});
        byDevice.get(r.device_id)[r.step] = Number.isFinite(at) ? at : 0;
    }
    const median = (values) => {
        if (!values.length) return null;
        const a = [...values].sort((x, y) => x - y);
        const m = Math.floor(a.length / 2);
        return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    };
    const span = (from, to) => median([...byDevice.values()]
        .map((d) => (d[from] && d[to] && d[to] >= d[from] ? (d[to] - d[from]) / 1000 : null))
        .filter((x) => x !== null));
    const secs = (v) => {
        if (v === null || v === undefined) return '—';
        if (v < 1) return 'under a second';
        if (v < 90) return `${Math.round(v)} s`;
        const m = Math.round(v / 60 * 10) / 10;
        return `${m} min`;
    };
    const count = (s) => byStep.get(s).length;
    const checks = byStep.get('self_check');
    const failed = checks.filter((r) => r.ok === false).length;
    const rowsHtml = [
        ['Installed', count('installed'), null],
        ['Paired', count('paired'), span('installed', 'paired')],
        ['Self-check', count('self_check'), span('paired', 'self_check')],
        ['First job done', count('first_job'), span('self_check', 'first_job')],
    ].map(([label, n, d]) => `<tr><th scope="row">${label}</th><td>${n}</td><td>${esc(secs(d))}</td></tr>`).join('');
    const latest = [...byDevice.entries()].map(([id, steps]) => {
        const last = order.filter((s) => steps[s]).at(-1) || 'installed';
        const at = steps[last] || steps.installed || 0;
        return { id, last, at };
    }).sort((a, b) => b.at - a.at).slice(0, 25);
    const recent = latest.length
        ? `<ul class="dir-list">${latest.map(({ id, last, at }) => {
            const row = byStep.get(last).find((r) => r.device_id === id);
            return `<li class="dir-card"><div class="dir-card-link"><code>${esc(id)}</code><span class="dir-card-text">${esc(last.replace('_', ' '))}`
                + `${row && row.agent_version ? ` · Link ${esc(row.agent_version)}` : ''}${row && row.os ? ` · ${esc(row.os)}` : ''}`
                + `${at ? ` · <time datetime="${esc(new Date(at).toISOString())}" data-local-time>${esc(new Date(at).toISOString().slice(0, 16).replace('T', ' '))}</time> UTC` : ''}</span></div></li>`;
        }).join('')}</ul>`
        : '<p class="muted">No machine has reported a first run yet.</p>';
    const body = `<p class="dir-crumb"><a href="/robots/submissions">Review</a> / First runs</p>
<div class="dir-hero">${kit.pageHead({ title: `First run`, icon: 'gear', back: { href: '/', label: 'Home' } , lede: `How many machines reach each step of OpenVibe Link's guided first run, and the median time from the step before. A machine reports one event per step over its own device link (link.first_run); nothing here names a person, folder or address.` })}</div>
<section class="dir-sec"><h2>The funnel</h2>
<table class="dir-table"><caption class="sr-only">First-run steps, machines and median time</caption>
<thead><tr><th scope="col">Step</th><th scope="col">Machines</th><th scope="col">Median from the step before</th></tr></thead>
<tbody>${rowsHtml}</tbody></table>
<p class="muted">${count('self_check') - failed} self-check${count('self_check') - failed === 1 ? '' : 's'} passed${failed ? `, ${failed} failed` : ''}. A failed check is still a machine that got that far; its reason is in the machine's own record.</p></section>
<section class="dir-sec"><h2>Most recent</h2>${recent}</section>`;
    return page('First run', body, { description: 'The guided first run of OpenVibe Link, measured step by step.', canonical: '/admin/first-run' });
}

/**
 * The Controllers view (?mode=controllers on the embed; 12-01, the owner: "a tab for setting up controllers … modular …
 * flight sticks, or all other devices"): public/controllers.js draws it in #ov-controllers from the browser's own
 * gamepads. Nothing on it reaches the robot; the panel reads what it saves.
 */
function renderControllersPage({ robot, parentOrigins = [] }) {
    const body = `<main id="panel" class="ctl-page" data-robot-id="${esc(robot.id)}"${parentOrigins.length ? ` data-parent-origins="${data(parentOrigins)}"` : ''}>
<header class="ctl-top"><h1>${icon('gamepad')}<span>Controllers</span></h1></header>
<div id="ov-controllers" class="ctl-root"><noscript>Setting up a controller needs JavaScript.</noscript></div>
</main>`;
    return page(`Controllers: ${robot.name}`, body, { scripts: ['/panel/embed-frame.js', '/panel/controllers.js'], bodyClass: 'embed-page ctl-body-page', htmlClass: 'embed-page', robots: 'noindex, nofollow' });
}

module.exports = { isStage, stageGlyphs, renderControllersPage, renderMixerFromGallery, renderStageFromGallery, lookOf, page, renderPanel, renderPhonePage, renderSharePage, renderShareGone, panelScripts, isSim, TRY_DESCRIPTION, renderEmbedRefused, renderDrivePage, renderWidget, renderRobotsPage, renderPairingPage, renderPhoneLinkPage, renderLinkPage, renderSignInPage, renderClaimPage, renderClaimApproved, renderFirstRunPage, camerasOf, overlayStickMarkup, overlaySlider, esc };
