/*
 * OpenVibe.Bot — controllers: what each gamepad, flight stick or other controller does on a robot (12-01, the owner:
 * "a tab for setting up controllers and configuring … modular … nice for different controllers, flight sticks, or all
 * other devices"; Maticus's flight stick slid where he meant to turn).
 *
 *   OVControllers.ACTIONS               the things a controller can do: axes (forward, turn, slide, look) and buttons
 *                                       (stop, horn, lights, look ahead)
 *   OVControllers.kindOf(pad)           'gamepad' (the browser's standard mapping), 'flightstick' (by its name), 'other'
 *   OVControllers.preset(kind, pad)     the built-in bindings for that kind of device
 *   OVControllers.bindingsFor(pad)      this device's saved bindings (by its id), else its kind's preset
 *   OVControllers.save(pad, bindings, preset) / reset(pad)
 *   OVControllers.read(pad, bindings)   → { axes: { forward, turn, slide, pan, tilt } in -1…1, pressed: Set(action ids) }
 *   OVControllers.mount(root)           the Controllers view: devices, their live inputs, presets, a row per action
 *                                       (press to assign, invert, deadzone), and what the robot would get
 *
 * A binding: { type: 'axis', index, invert, deadzone, curve } | { type: 'buttons', neg, pos } | { type: 'button', index }.
 * Saved in this browser per device id (localStorage 'ov-bot-controller:<id>'); every robot's panel reads them, and a
 * change here reaches an open panel at once (the storage event). Nothing here talks to a robot.
 */
(function (root) {
    'use strict';
    if (root.OVControllers) return;
    const KEY = 'ov-bot-controller:';
    const ACTIONS = [
        { id: 'forward', label: 'Forward and back', kind: 'axis', group: 'Drive', toward: 'forward' },
        { id: 'turn', label: 'Turn', kind: 'axis', group: 'Drive', toward: 'right' },
        { id: 'slide', label: 'Slide sideways', kind: 'axis', group: 'Drive', toward: 'right' },
        { id: 'pan', label: 'Look left and right', kind: 'axis', group: 'Look', toward: 'right' },
        { id: 'tilt', label: 'Look up and down', kind: 'axis', group: 'Look', toward: 'up' },
        { id: 'center', label: 'Look ahead', kind: 'button', group: 'Look' },
        { id: 'stop', label: 'Stop', kind: 'button', group: 'Buttons' },
        { id: 'horn', label: 'Horn', kind: 'button', group: 'Buttons' },
        { id: 'lights', label: 'Lights', kind: 'button', group: 'Buttons' },
    ];
    const FLIGHT = /flight|joystick|hotas|x52|x56|t\.?16000|t\.?flight|extreme 3d|warthog|vkb|virpil|sidewinder|cyborg|\bstick\b/i;
    const axis = (index, invert = false) => ({ type: 'axis', index, invert, deadzone: 0.15, curve: 1 });
    const button = (index) => ({ type: 'button', index });
    const pair = (neg, pos) => ({ type: 'buttons', neg, pos });

    function kindOf(pad) {
        if (!pad) return 'other';
        if (FLIGHT.test(String(pad.id || ''))) return 'flightstick';
        if (pad.mapping === 'standard') return 'gamepad';
        return 'other';
    }
    function preset(kind, pad) {
        if (kind === 'flightstick') {
            // Pitch drives, roll turns, the twist slides (Chrome names the twist axis 5 where a stick has six, else 2).
            const twist = pad && pad.axes && pad.axes.length > 5 ? 5 : 2;
            return { forward: axis(1, true), turn: axis(0), slide: axis(twist), pan: pair(4, 5), tilt: pair(2, 3), center: button(6), stop: button(0), horn: button(1), lights: button(7) };
        }
        // A gamepad (and anything else with two sticks): the left stick moves, the right stick turns, the D-pad looks.
        return { forward: axis(1, true), slide: axis(0), turn: axis(2), pan: pair(14, 15), tilt: pair(13, 12), center: button(10), stop: button(1), horn: button(0), lights: button(3) };
    }
    const store = {
        get(k) { try { return root.localStorage ? root.localStorage.getItem(k) : null; } catch { return null; } },
        set(k, v) { try { if (root.localStorage) { if (v == null) root.localStorage.removeItem(k); else root.localStorage.setItem(k, v); } } catch { /* not kept */ } },
    };
    const idOf = (pad) => String((pad && pad.id) || 'remote').slice(0, 200);
    function saved(pad) {
        try { const v = JSON.parse(store.get(KEY + idOf(pad)) || 'null'); return v && typeof v === 'object' && v.bindings ? v : null; } catch { return null; }
    }
    function bindingsFor(pad) {
        const s = saved(pad);
        return s ? { ...preset(kindOf(pad), pad), ...s.bindings } : preset(kindOf(pad), pad);
    }
    function presetName(pad) { const s = saved(pad); return s ? s.preset || 'custom' : kindOf(pad) === 'flightstick' ? 'flightstick' : 'gamepad'; }
    function save(pad, bindings, name = 'custom') { store.set(KEY + idOf(pad), JSON.stringify({ preset: name, bindings })); }
    function reset(pad) { store.set(KEY + idOf(pad), null); }

    const pressed = (pad, i) => { const b = pad && pad.buttons && pad.buttons[i]; return !!(b && (b.pressed || b === true || b.value > 0.5)); };
    function value(pad, b) {
        if (!b || !pad) return 0;
        if (b.type === 'axis') {
            let v = Number(pad.axes && pad.axes[b.index]) || 0;
            const dz = Math.min(0.9, Math.max(0, Number(b.deadzone) || 0));
            v = Math.abs(v) <= dz ? 0 : Math.sign(v) * Math.min(1, (Math.abs(v) - dz) / (1 - dz));
            if (b.invert && v) v = -v;
            const k = Number(b.curve) || 1;
            return k === 1 || v === 0 ? v : Math.sign(v) * Math.abs(v) ** k;
        }
        if (b.type === 'buttons') return (pressed(pad, b.pos) ? 1 : 0) - (pressed(pad, b.neg) ? 1 : 0);
        if (b.type === 'button') return pressed(pad, b.index) ? 1 : 0;
        return 0;
    }
    function read(pad, bindings) {
        const axes = {}; const on = new Set();
        for (const a of ACTIONS) {
            const v = value(pad, bindings[a.id]);
            if (a.kind === 'axis') axes[a.id] = v;
            else if (v > 0) on.add(a.id);
        }
        return { axes, pressed: on };
    }
    const describe = (b) => (!b ? 'Not set' : b.type === 'axis' ? `Axis ${b.index + 1}${b.invert ? ', inverted' : ''}`
        : b.type === 'buttons' ? `Buttons ${b.neg + 1} and ${b.pos + 1}` : `Button ${b.index + 1}`);
    const nameOf = (pad) => String(pad.id || 'Controller').replace(/\s*\((?:STANDARD GAMEPAD\s*)?Vendor:.*$/i, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Controller';
    const KIND_WORD = { gamepad: 'Gamepad', flightstick: 'Flight stick', other: 'Controller' };

    // ── The Controllers view ─────────────────────────────────────────────────────────────────────────
    function el(tag, cls, text) { const n = root.document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
    function pads() { return [...(root.navigator.getGamepads ? root.navigator.getGamepads() : [])].filter((g) => g && g.connected); }

    function mount(host) {
        if (!host) return null;
        let current = null;        // the device being set up (its index)
        let assigning = null;      // { action, baseline } while waiting for an input
        let raf = 0;
        host.replaceChildren();
        // 12-12 (Maticus: 'shows it's getting inputs but doesn't actually work for controlling the robot'): this page sets a
        // controller up; the controls on the video drive. Say so.
        const intro = el('p', 'ctl-intro', 'Plug in a gamepad, a flight stick or any other controller and press one of its buttons. Each controller keeps its own setup in this browser, for every robot. You drive with the controls on the video (or the panel): what you set here applies there at once.');
        const list = el('div', 'ctl-devices'); list.setAttribute('role', 'tablist'); list.setAttribute('aria-label', 'Controllers');
        const empty = el('div', 'ctl-empty');
        empty.append(el('strong', '', 'No controller yet'), el('span', '', 'Connect one and press any button: browsers show a controller only after it is used.'));
        const body = el('div', 'ctl-body');
        const keys = el('section', 'ctl-keys');
        keys.append(el('h3', '', 'Keyboard'), el('p', '', 'W A S D or the arrows drive · Q and E slide · I J K L look · Space stops.'));
        host.append(intro, list, empty, body, keys);

        function drawDevices() {
            const all = pads();
            empty.hidden = all.length > 0;
            body.hidden = all.length === 0;
            if (!all.length) { list.replaceChildren(); current = null; return; }
            if (current == null || !all.some((p) => p.index === current)) current = all[0].index;
            list.replaceChildren(...all.map((p) => {
                const b = el('button', 'ctl-device'); b.type = 'button'; b.setAttribute('role', 'tab');
                b.setAttribute('aria-selected', String(p.index === current));
                b.append(el('span', 'ctl-device-name', nameOf(p)), el('span', 'ctl-chip', KIND_WORD[kindOf(p)]));
                b.addEventListener('click', () => { current = p.index; assigning = null; drawDevices(); drawBody(); });
                return b;
            }));
        }
        let rows = new Map();
        let inputs = null; let meters = null;
        function drawBody() {
            const pad = pads().find((p) => p.index === current);
            body.replaceChildren(); rows = new Map();
            if (!pad) return;
            // Presets: a chip each, and the custom one when the person changed something.
            const presets = el('div', 'ctl-presets'); presets.setAttribute('role', 'radiogroup'); presets.setAttribute('aria-label', 'Start from');
            const now = presetName(pad);
            for (const [id, label] of [['gamepad', 'Gamepad'], ['flightstick', 'Flight stick'], ['custom', 'Custom']]) {
                const c = el('button', 'ctl-preset', label); c.type = 'button'; c.setAttribute('role', 'radio'); c.setAttribute('aria-checked', String(now === id));
                if (id === 'custom') c.disabled = now !== 'custom';
                else c.addEventListener('click', () => { save(pad, preset(id, pad), id); drawBody(); });
                presets.append(c);
            }
            const resetBtn = el('button', 'ctl-reset', 'Reset'); resetBtn.type = 'button';
            resetBtn.addEventListener('click', () => { reset(pad); drawBody(); });
            const head = el('div', 'ctl-head'); head.append(el('span', 'ctl-label', 'Start from'), presets, resetBtn);
            // Live inputs: every axis as a bar, every button as a dot, so the person sees which is which.
            inputs = el('div', 'ctl-inputs'); inputs.setAttribute('aria-label', 'What the controller sends now');
            const axesRow = el('div', 'ctl-axes'); const btnRow = el('div', 'ctl-buttons');
            pad.axes.forEach((_, i) => { const a = el('span', 'ctl-axis'); a.dataset.i = i; a.append(el('span', 'ctl-axis-fill'), el('span', 'ctl-axis-n', String(i + 1))); axesRow.append(a); });
            pad.buttons.forEach((_, i) => { const d = el('span', 'ctl-btn', String(i + 1)); d.dataset.i = i; btnRow.append(d); });
            inputs.append(axesRow, btnRow);
            // A row per action: its binding, Change (press the stick or button), invert, deadzone.
            const table = el('div', 'ctl-map');
            const bind = bindingsFor(pad);
            let group = '';
            for (const a of ACTIONS) {
                if (a.group !== group) { group = a.group; table.append(el('h3', 'ctl-group', group)); }
                const r = el('div', 'ctl-row'); r.dataset.action = a.id;
                const label = el('span', 'ctl-action', a.label);
                const chip = el('span', 'ctl-binding', describe(bind[a.id]));
                const change = el('button', 'ctl-change', 'Change'); change.type = 'button';
                change.addEventListener('click', () => {
                    assigning = { action: a.id, kind: a.kind, baseline: pad.axes.map((v) => Number(v) || 0), buttons: pad.buttons.map((b) => !!(b && b.pressed)) };
                    for (const [, x] of rows) x.row.classList.remove('is-listening');
                    r.classList.add('is-listening'); chip.textContent = a.kind === 'axis' ? `Push it all the way ${a.toward}, or press two buttons…` : 'Press a button…';
                });
                const tools = el('span', 'ctl-tools');
                const b = bind[a.id];
                if (a.kind === 'axis' && b && b.type === 'axis') {
                    const inv = el('button', 'ctl-toggle', 'Invert'); inv.type = 'button'; inv.setAttribute('aria-pressed', String(!!b.invert));
                    inv.addEventListener('click', () => { const nb = { ...bindingsFor(pad) }; nb[a.id] = { ...nb[a.id], invert: !nb[a.id].invert }; save(pad, nb); drawBody(); });
                    const dz = el('span', 'ctl-step');
                    const minus = el('button', '', '−'); minus.type = 'button'; minus.setAttribute('aria-label', `Less deadzone for ${a.label}`);
                    const plus = el('button', '', '+'); plus.type = 'button'; plus.setAttribute('aria-label', `More deadzone for ${a.label}`);
                    const shown = el('span', 'ctl-step-v', `${Math.round((b.deadzone || 0) * 100)}%`);
                    const step = (d) => { const nb = { ...bindingsFor(pad) }; nb[a.id] = { ...nb[a.id], deadzone: Math.round(Math.min(0.5, Math.max(0, (nb[a.id].deadzone || 0) + d)) * 100) / 100 }; save(pad, nb); drawBody(); };
                    minus.addEventListener('click', () => step(-0.05)); plus.addEventListener('click', () => step(0.05));
                    dz.append(el('span', 'ctl-step-l', 'Deadzone'), minus, shown, plus);
                    tools.append(inv, dz);
                }
                const clear = el('button', 'ctl-clear', 'Clear'); clear.type = 'button'; clear.setAttribute('aria-label', `Clear ${a.label}`);
                clear.addEventListener('click', () => { const nb = { ...bindingsFor(pad) }; nb[a.id] = null; save(pad, nb); drawBody(); });
                tools.append(change, clear);
                r.append(label, chip, tools);
                table.append(r);
                rows.set(a.id, { row: r, chip });
            }
            // What the robot would get, live.
            meters = el('div', 'ctl-meters'); meters.setAttribute('aria-label', 'What the robot would get');
            for (const a of ACTIONS.filter((x) => x.kind === 'axis')) {
                const m = el('div', 'ctl-meter'); m.dataset.action = a.id;
                const bar = el('span', 'ctl-meter-bar'); bar.append(el('span', 'ctl-meter-fill'));
                m.append(el('span', 'ctl-meter-l', a.label), bar);
                meters.append(m);
            }
            body.append(head, el('h3', 'ctl-sub', 'Live inputs'), inputs, el('h3', 'ctl-sub', 'What each part does'), table, el('h3', 'ctl-sub', 'The robot would get'), meters);
        }
        function tick() {
            raf = root.requestAnimationFrame(tick);
            const pad = pads().find((p) => p.index === current);
            if (!pad || !inputs) return;
            inputs.querySelectorAll('.ctl-axis').forEach((n) => { const v = Number(pad.axes[n.dataset.i]) || 0; n.firstChild.style.transform = `scaleX(${v.toFixed(3)})`; n.classList.toggle('is-on', Math.abs(v) > 0.2); });
            inputs.querySelectorAll('.ctl-btn').forEach((n) => n.classList.toggle('is-on', !!(pad.buttons[n.dataset.i] && pad.buttons[n.dataset.i].pressed)));
            const r = read(pad, bindingsFor(pad));
            if (meters) meters.querySelectorAll('.ctl-meter').forEach((m) => { m.querySelector('.ctl-meter-fill').style.transform = `scaleX(${(r.axes[m.dataset.action] || 0).toFixed(3)})`; });
            for (const [id, x] of rows) if (!assigning || assigning.action !== id) x.row.classList.toggle('is-active', ACTIONS.find((a) => a.id === id).kind === 'axis' ? Math.abs(r.axes[id] || 0) > 0.1 : r.pressed.has(id));
            if (assigning) {
                let got = null;
                if (assigning.kind === 'axis') {
                    // The way it was pushed is the action's + (forward, right, up): pushed toward its low end, it is inverted.
                    pad.axes.forEach((v, i) => { if (!got && Math.abs((Number(v) || 0) - assigning.baseline[i]) > 0.6) got = axis(i, (Number(v) || 0) < assigning.baseline[i]); });
                    // Two buttons as an axis (a D-pad, a hat's buttons): the first pressed is the low end (back, left, down),
                    // the next the high.
                    if (!got) pad.buttons.forEach((b, i) => { if (!got && b && b.pressed && !assigning.buttons[i]) { if (assigning.neg == null) { assigning.neg = i; assigning.buttons[i] = true; const x = rows.get(assigning.action); if (x) x.chip.textContent = 'Now the other button…'; } else got = pair(assigning.neg, i); } });
                } else {
                    pad.buttons.forEach((b, i) => { if (!got && b && b.pressed && !assigning.buttons[i]) got = button(i); });
                }
                if (got) {
                    const nb = { ...bindingsFor(pad) }; nb[assigning.action] = got; save(pad, nb);
                    assigning = null; drawBody();
                }
            }
        }
        const onPads = () => { drawDevices(); drawBody(); };
        root.addEventListener('gamepadconnected', onPads);
        root.addEventListener('gamepaddisconnected', onPads);
        onPads();
        raf = root.requestAnimationFrame(tick);
        return { stop() { root.cancelAnimationFrame(raf); root.removeEventListener('gamepadconnected', onPads); root.removeEventListener('gamepaddisconnected', onPads); } };
    }

    root.OVControllers = { ACTIONS, kindOf, preset, bindingsFor, presetName, save, reset, read, value, describe, mount, KEY };
    if (typeof module === 'object' && module.exports) module.exports = root.OVControllers;
    const host = root.document && root.document.getElementById && root.document.getElementById('ov-controllers');
    if (host) mount(host);
})(typeof window !== 'undefined' ? window : globalThis);
