'use strict';

/**
 * The panel client (plain ES, no build step, no framework). The server rendered every widget from the robot's
 * profile (server/web/render.js); this wires them to wss://<host>/control with the session cookie: `join`,
 * paint the robot's state, and send each command with a fresh id (an id is an idempotency key, so a re-send
 * with the same one would never reach the robot).
 *
 * Every held input — a hold button, the touch joystick, a key, a gamepad's stick or d-pad — is one source of a
 * command kind; the sources of one kind are merged into one value, re-sent every holdResendMs while any is
 * held, and releasing a source sends its axes at zero at once: the device's deadline is the last line of
 * defence, never the way a panel stops a robot. Losing the socket, the window or the page releases everything.
 *
 *   joystick  pointer events with pointer capture, a deadzone; pointerup/cancel → a zero drive at once
 *   keyboard  arrows/WASD drive (up forward, left and right turn), Space stops; Q/E tilt the head where the robot has one,
 *             else slide sideways on a robot that strafes, else turn; I/J/K/L move a pan-tilt head (the look pad)
 *   gamepad   polled on requestAnimationFrame only while a pad is connected and the page has focus: left stick
 *             (and d-pad) drive (on a robot that strafes: forward and sideways, the right stick turns), A = the first tone,
 *             B = Stop; gamepaddisconnected releases it all
 *   latency   round trip from a command's id to its result on /control (rolling median) + telemetry age
 *   camera    each tile the server marked with a live OpenRestream session's signaling URL plays it: the
 *             mediasoup-client viewer flow OpenVibe.Live runs, reconnecting with backoff; a tile with no
 *             URL is left as the server drew it
 *
 * A watcher (data-role="watcher": the embed's anonymous, read-only view) joins on /watch instead and only paints
 * the state it is sent: no command or stop frame is ever sent from it. Its Drive button opens
 * /panel/:id/drive, a first-party popup with the openvibe.bot session the frame cannot see; the popup posts back a
 * one-time ticket (same origin only), and the panel re-joins on /control offering it as a subprotocol. Each join
 * made that way carries the next ticket, so a dropped socket reconnects; when none is left it watches again.
 *
 * Also on the pairing page: [data-copy] copies the installer command, and [data-pair-robot] joins the robot on
 * /control (the owner's own, read-only use of it) to flip "Waiting for the device." when the device connects.
 */
(() => {
    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
    const wsUrl = (path = '/control') => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;

    // The camera pins under the page header on phones (public/panel.css): keep its height in --top-h.
    const pageTop = $('.panel-top');
    if (pageTop) {
        const setTop = () => document.documentElement.style.setProperty('--top-h', `${pageTop.offsetHeight}px`);
        setTop();
        if ('ResizeObserver' in window) new ResizeObserver(setTop).observe(pageTop); else window.addEventListener('resize', setTop);
    }

    for (const b of $$('[data-copy]')) {
        b.addEventListener('click', () => {
            // The command in the button's own card (adding a machine offers several), else the page's one.
            const src = $('[data-copy-source]', b.closest('.card') || document) || $('[data-copy-source]');
            const label = $('[data-copy-label]', b);
            if (src && navigator.clipboard) {
                navigator.clipboard.writeText(src.textContent).then(() => {
                    b.dataset.copied = 'true';
                    if (label) label.textContent = 'Copied';
                    setTimeout(() => { delete b.dataset.copied; if (label) label.textContent = b.dataset.copyLabel || 'Copy the command'; }, 2000);
                }, () => {});
            }
        });
    }

    // ── Pairing page: a live online indicator ─────────────────────────────────────────────────────────
    const pair = $('[data-pair-robot]');
    if (pair) {
        const status = $('[data-pair-status]');
        const text = $('[data-pair-text]');
        const open = $('[data-pair-open]');
        let tries = 0;
        const show = (online) => {
            status.dataset.state = online ? 'online' : 'waiting';
            text.textContent = online ? 'The device is connected.' : 'Waiting for the device.';
            open.hidden = !online;
        };
        const watch = () => {
            const ws = new WebSocket(wsUrl());
            ws.onopen = () => ws.send(JSON.stringify({ v: 1, type: 'join', robot_id: pair.dataset.pairRobot }));
            ws.onmessage = (e) => {
                let m; try { m = JSON.parse(e.data); } catch { return; }
                if ((m.type === 'joined' || m.type === 'robot_state') && m.state) { tries = 0; show(!!m.state.online); }
                if (m.type === 'error' && /not_an_operator|robot_not_found/.test(m.code)) { tries = -1; ws.close(); }
            };
            ws.onclose = (e) => { if (tries >= 0 && e.code !== 4002) setTimeout(watch, Math.min(10000, 1000 * 2 ** tries++)); };
        };
        watch();
        return;
    }

    // The live video runs on any page with a tile (a robot's panel and embed, a machine's live screen), so it comes
    // before the panel's own wiring, which needs #panel.
    // ── Live camera: the robot's OpenRestream WebRTC session ────────────────────────────────────────
    // A tile the server marked with a live session's viewer signaling URL plays it: the mediasoup-client
    // `sfu-viewer-*` flow OpenVibe.Live's watch page runs against OpenRestream's /w/<session id> signaling
    // (watch → ready → recv transport → consume). mediasoup-client's package ships no browser bundle, so
    // the pinned ESM build Live loads comes from esm.sh — the panel's own CSP allows exactly that origin.
    // A tile with no URL is left alone; one whose session ends keeps its placeholder and reconnects with
    // the same backoff as /control.
    const MEDIASOUP_URL = 'https://esm.sh/mediasoup-client@3.18.7';
    let mediasoup = null;
    const loadMediasoup = () => (mediasoup ||= import(MEDIASOUP_URL).then(
        (m) => m.Device || (m.default && m.default.Device),
        (e) => { mediasoup = null; throw e; }));

    /** The first `type` frame on an OpenRestream viewer socket; a viewer error, a close or silence rejects. */
    function viewerWait(ws, type, timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            if (ws.readyState !== WebSocket.OPEN) return reject(new Error('the camera signaling socket closed'));
            let timer;
            const done = (finish) => {
                clearTimeout(timer);
                ws.removeEventListener('message', onMessage);
                ws.removeEventListener('close', onClose);
                finish();
            };
            const onMessage = (e) => {
                let m; try { m = JSON.parse(e.data); } catch { return; }
                if (m.type === type) done(() => resolve(m));
                else if (m.type === 'watch-queued') done(() => reject(new Error('nothing is publishing yet')));
                else if (m.type === 'sfu-error' || m.type === 'sfu-viewer-error') done(() => reject(new Error(m.error || m.type)));
            };
            const onClose = () => done(() => reject(new Error('the camera signaling socket closed')));
            timer = setTimeout(() => done(() => reject(new Error(`no ${type} from the camera`))), timeoutMs);
            ws.addEventListener('message', onMessage);
            ws.addEventListener('close', onClose);
        });
    }

    function liveCamera(tile) {
        const url = tile.dataset.signalingUrl;
        const screen = $('[data-camera-screen]', tile);
        if (!url || !screen) return;
        const placeholder = [...screen.children];
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.hidden = true;
        screen.appendChild(video);
        let current = null;    // the session being connected: { ws, transport, consumers }
        let timer = null;      // the pending reconnect
        let attempt = 0;
        let stopped = false;   // stop(): no more reconnects (a machine's screen that ended)

        /** The tile shows the video or its placeholder, never both. */
        function showLive(on) {
            video.hidden = !on;
            for (const el of placeholder) el.hidden = on;
        }
        function teardown() {
            const session = current;
            current = null;
            video.srcObject = null;
            if (!session) return;
            for (const c of session.consumers) { try { c.close(); } catch { /* gone */ } }
            if (session.transport) { try { session.transport.close(); } catch { /* gone */ } }
            if (session.ws) { try { session.ws.close(); } catch { /* gone */ } }
        }
        /** The placeholder returns, the session closes, and the next attempt is a backoff away. */
        function retry() {
            if (timer || stopped) return;
            showLive(false);
            teardown();
            timer = setTimeout(() => { timer = null; connect(); }, Math.min(10000, 500 * 2 ** attempt++));
        }

        async function connect() {
            const session = { ws: null, transport: null, consumers: [] };
            const stale = () => current !== session;
            current = session;
            try {
                const ws = new WebSocket(url);
                session.ws = ws;
                await new Promise((open, fail) => {
                    ws.addEventListener('open', open, { once: true });
                    ws.addEventListener('close', () => fail(new Error('the camera signaling socket closed')), { once: true });
                });
                if (stale()) return;
                ws.send(JSON.stringify({ type: 'watch' }));
                const ready = await viewerWait(ws, 'sfu-viewer-ready');
                if (stale()) return;
                if (!ready.producers || !ready.producers.length) throw new Error('the camera has no live track yet');
                const Device = await loadMediasoup();
                if (stale()) return;
                const device = new Device();
                await device.load({ routerRtpCapabilities: ready.rtpCapabilities });
                if (stale()) return;
                ws.send(JSON.stringify({ type: 'sfu-viewer-create-transport' }));
                const created = await viewerWait(ws, 'sfu-viewer-transport-created');
                if (stale()) return;
                const transport = device.createRecvTransport({
                    id: created.id, iceParameters: created.iceParameters, iceCandidates: created.iceCandidates,
                    dtlsParameters: created.dtlsParameters, iceServers: created.iceServers || [],
                });
                session.transport = transport;
                transport.on('connect', ({ dtlsParameters }, cb, errb) => {
                    if (stale()) return errb(new Error('the camera session is gone'));
                    ws.send(JSON.stringify({ type: 'sfu-viewer-connect-transport', transportId: transport.id, dtlsParameters }));
                    viewerWait(ws, 'sfu-viewer-transport-connected').then(() => cb(), () => errb(new Error('the camera transport did not connect')));
                });
                const media = new MediaStream();
                for (const producer of ready.producers) {
                    ws.send(JSON.stringify({ type: 'sfu-viewer-consume', transportId: transport.id, producerId: producer.id, rtpCapabilities: device.rtpCapabilities }));
                    const consumed = await viewerWait(ws, 'sfu-viewer-consumed');
                    if (stale()) return;
                    const consumer = await transport.consume({ id: consumed.id, producerId: consumed.producerId, kind: consumed.kind, rtpParameters: consumed.rtpParameters });
                    session.consumers.push(consumer);
                    media.addTrack(consumer.track);
                }
                if (stale()) return;
                video.srcObject = media;
                showLive(true);
                attempt = 0;
                await video.play().catch(() => { /* autoplay holds the track anyway */ });
                ws.addEventListener('close', () => { if (!stale()) retry(); });
            } catch (e) {
                if (!stale()) retry();
            }
        }
        connect();
        return {
            stop() {
                stopped = true;
                if (timer) { clearTimeout(timer); timer = null; }
                showLive(false);
                teardown();
            },
        };
    }
    for (const tile of $$('[data-signaling-url]')) liveCamera(tile);

    // ── A machine's live screen (/machines/:id/screen): wait until the machine publishes, then play it as a camera ──
    for (const time of $$('time[data-local-time]')) {
        const at = new Date(time.getAttribute('datetime'));
        if (!Number.isNaN(at.getTime())) time.textContent = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    for (const tile of $$('[data-screen-state]')) {
        const status = $('[data-screen-status]', tile);
        let playing = null;
        let misses = 0;
        const say = (text) => { if (status) status.textContent = text; };
        const poll = async () => {
            let s = null;
            try {
                const r = await fetch(tile.dataset.screenState, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
                s = r.ok ? await r.json() : null;
            } catch { s = null; }
            if (s && s.signaling_url && !playing) {
                tile.dataset.signalingUrl = s.signaling_url;
                say('Connecting to the screen…');
                playing = liveCamera(tile);
            } else if (playing && s && s.state === 'off') {
                // The machine stopped (its time is up, Stop, or its kill switch): leave the last word on the page.
                playing.stop();
                say('Your screen is no longer shown.');
                return;
            } else if (!playing) {
                misses += 1;
                say(s && s.online === false ? 'The machine is offline.' : misses > 20 ? 'Still waiting for the machine. Is the Link running in your desktop session?' : 'Waiting for the machine…');
            }
            setTimeout(poll, playing ? 5000 : 1500);
        };
        if (status && !$('.error', document)) poll();
    }

    const main = document.getElementById('panel');
    if (!main) return;
    const ROBOT_ID = main.dataset.robotId;
    let watcher = main.dataset.role === 'watcher';
    let ticket = null;        // the next control ticket (the embed's Drive), spent by the connect that offers it
    let driving = false;      // joined /control with a ticket
    let crowdGuest = false;   // a signed-out viewer steering with the crowd (set when /watch joins; read by announceControls)
    const HOLD_MS = Number(main.dataset.holdMs) || 150;
    const MIN_GAP_MS = 40;        // a moving stick sends at most this often between the hold re-sends
    const STICK_DEADZONE = 0.12;  // touch joystick, fraction of its radius
    const PAD_DEADZONE = 0.18;    // gamepad sticks drift more than a finger
    let allowed = JSON.parse(main.dataset.allowed || '[]');
    let ws = null;
    let joined = false;
    let myRole = main.dataset.role && main.dataset.role !== 'watcher' ? main.dataset.role : null;   // the role the joined frame gave this panel (owner, mod, operator, viewer, queue)
    let retry = 0;
    let gone = false;          // refused for good (no access): no reconnect
    // The embeddable panel's two compact views (?mode=overlay|compact): only the live controls, over a picture or
    // in one row. The controls fade after four seconds without a touch, and come back on the first one.
    const BOT_VIEW = main.dataset.botView || 'panel';
    // A stream's stage (data-stage, profile stream.stage) has no robot: never online or offline, and no Stop to send.
    const NO_ROBOT = 'stage' in main.dataset;
    const botSurface = $('[data-bot-overlay], [data-bot-compact]');
    let botIdle = 0;
    function botWake() {
        if (BOT_VIEW !== 'overlay' || !botSurface) return;
        botSurface.classList.remove('is-idle');
        clearTimeout(botIdle);
        botIdle = setTimeout(() => botSurface.classList.add('is-idle'), 4000);
    }
    if (BOT_VIEW === 'overlay' && botSurface) {
        for (const ev of ['pointermove', 'pointerdown', 'touchstart', 'keydown']) document.addEventListener(ev, botWake, { passive: true });
        botWake();
    }
    if (BOT_VIEW !== 'panel') main.addEventListener('pointerdown', () => { try { main.focus({ preventScroll: true }); } catch { /* older browser */ } });
    // Over the picture, a robot's controls only while it answers (12-24, the owner on a channel at 390 px: "Device
    // offline", and its two pads and the arrow buttons still lay over the stream under the player's "Tap for sound").
    // The server draws them hidden; the first report that the robot is online shows them, a drop of up to 10 s (a Bot
    // deploy, Link dialling back) keeps them, and a longer one fades them out. "Robot offline" says so for a few seconds,
    // once each time it goes. The panel under the video keeps saying "Device offline".
    const OVERLAY_DROP_MS = 10000;
    const AWAY_CHIP_MS = 4000;
    const presenceEl = BOT_VIEW === 'overlay' ? $('.bot-overlay[data-bot-presence]', main) : null;
    const awayEl = presenceEl ? $('[data-bot-away]', main) : null;
    let presenceShown = false;
    let awaySaid = false;
    // Only the robot's own report says it is offline (12-24): a socket Bot refused (4003, too many watchers) or one that
    // dropped is no word of the robot, so the controls may go but "Robot offline" is never said of it.
    let robotSaidOffline = false;
    let dropTimer = 0; let leaveTimer = 0; let awayTimer = 0;
    function sayAway(on, { text = 'Robot offline', hold = false } = {}) {
        if (!awayEl) return;
        clearTimeout(awayTimer); awayTimer = 0;
        awayEl.classList.remove('is-fading');
        if (!on) { awayEl.hidden = true; return; }
        awayEl.textContent = text;
        awayEl.hidden = false;
        if (hold) return;
        awayTimer = setTimeout(() => {
            awayEl.classList.add('is-fading');
            awayTimer = setTimeout(() => { awayTimer = 0; awayEl.hidden = true; awayEl.classList.remove('is-fading'); }, 400);
        }, AWAY_CHIP_MS);
    }
    function sayOffline() {
        if (awaySaid || !robotSaidOffline) return;
        awaySaid = true; sayAway(true);
    }
    function leaveOverlay() {
        dropTimer = 0;
        presenceEl.classList.add('is-leaving');
        leaveTimer = setTimeout(() => {
            leaveTimer = 0;
            presenceShown = false;
            presenceEl.hidden = true;
            presenceEl.classList.remove('is-leaving');
            releaseAll('offline');
        }, 300);
        sayOffline();
    }
    // online: true or false from the robot's report; null when the socket closed and nothing is known.
    function overlayPresence(online) {
        if (!presenceEl) return;
        if (online === true) {
            robotSaidOffline = false;
            clearTimeout(dropTimer); dropTimer = 0;
            clearTimeout(leaveTimer); leaveTimer = 0;
            presenceEl.classList.remove('is-leaving');
            awaySaid = false;
            sayAway(false);
            if (!presenceShown) { presenceShown = true; presenceEl.hidden = false; botWake(); }
            return;
        }
        if (online === false) robotSaidOffline = true;   // a socket that closes after it keeps what the robot last said
        if (presenceShown) { if (!dropTimer && !leaveTimer) dropTimer = setTimeout(leaveOverlay, OVERLAY_DROP_MS); return; }
        sayOffline();
    }
    // Signed out (4002) and not trying again: nothing more will come from the robot, and the person has to act. What is
    // drawn stays with its "Sign in again" line; with nothing drawn, the chip says it and stays.
    function overlaySignedOut(text) {
        if (!presenceEl) return;
        clearTimeout(dropTimer); dropTimer = 0;
        if (leaveTimer) {
            clearTimeout(leaveTimer); leaveTimer = 0;
            presenceEl.classList.remove('is-leaving');
        }
        if (presenceShown) { sayAway(false); return; }
        sayAway(true, { text, hold: true });
    }

    const commandOf = (el) => { const s = el.closest('[data-command]'); return s ? JSON.parse(s.dataset.command) : null; };
    const kindOf = (el) => { const c = commandOf(el); return c ? c.kind : null; };
    const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const round = (v) => Math.round(v * 100) / 100;

    function notice(text) {
        const n = $('[data-notice]');
        if (!n) return;
        // An alert region re-announces whatever is written to it: unchanged text (a crowd's input, ten a second) is not.
        if (n.textContent === (text || '') && n.hidden === !text) return;
        n.textContent = text || '';
        n.hidden = !text;
    }
    function raw(frame) {
        if (!ws || ws.readyState !== 1) return false;     // OPEN, for a WebSocket and /try's local socket alike
        // /watch is read-only, except a guest's drive on a crowd robot whose owner let guests steer (joined allows it).
        // A guest in line (11-23) also takes and leaves a turn and sends the queue's commands.
        // …and anyone watching plays the stage's game (stage_input; Bot decides whether guests may).
        if (watcher && frame.type !== 'join' && frame.type !== 'take_turn' && frame.type !== 'leave_turn' && frame.type !== 'stage_input'
            && !(frame.type === 'command' && (guestTurn ? allowed.includes(frame.kind) : (frame.kind === 'drive' || frame.kind === 'actuator') && allowed.includes(frame.kind)))) return false;
        ws.send(JSON.stringify({ v: 1, ...frame }));
        return true;
    }

    // ── Latency: a command's id → its result ──────────────────────────────────────────────────────────
    const sentAt = new Map();     // id → performance.now() at send
    const samples = [];           // the last round trips, ms
    let lastTelemetryAt = 0;
    // A robot that was online moments ago reads "Reconnecting…" for a short grace before "Device offline": every Bot
    // deploy restarts it (WebSocket close 1012) and Link dials back in about 2 s, which showed streamers "offline" for
    // a blink each time (Maticus, 2026-11-12). The controls still follow the truth: they are off while it is away.
    const RECONNECT_GRACE_MS = 8000;
    let lastOnlineAt = 0;
    let graceTimer = null;
    let lastPainted = null;
    function onlineNow(state) {
        if (state.online) { lastOnlineAt = performance.now(); clearTimeout(graceTimer); graceTimer = null; return 'online'; }
        const since = performance.now() - lastOnlineAt;
        if (lastOnlineAt && since < RECONNECT_GRACE_MS) {
            clearTimeout(graceTimer);
            graceTimer = setTimeout(() => { graceTimer = null; if (lastPainted && !lastPainted.online) paint(lastPainted); }, RECONNECT_GRACE_MS - since + 50);
            return 'reconnecting';
        }
        return 'offline';
    }
    function send(kind, value) {
        if (!joined || !allowed.includes(kind)) return false;
        const id = newId();
        if (!raw({ type: 'command', id, kind, value })) return false;
        window.dispatchEvent(new CustomEvent('ov-bot-command', { detail: { kind, value } }));
        sentAt.set(id, performance.now());
        if (sentAt.size > 200) sentAt.delete(sentAt.keys().next().value);
        return id;
    }
    const quality = (ms, ok, poor) => (ms == null ? 'none' : ms <= ok ? 'good' : ms <= poor ? 'fair' : 'poor');
    function roundTrip(id, result) {
        const t0 = sentAt.get(id);
        if (t0 == null) return;
        sentAt.delete(id);
        if (result !== 'ack' && result !== 'nack') return;     // refused/expired never reached the robot and back
        samples.push(performance.now() - t0);
        if (samples.length > 21) samples.shift();
        const sorted = [...samples].sort((a, b) => a - b);
        const median = Math.round(sorted[Math.floor(sorted.length / 2)]);
        for (const el of $$('[data-latency]')) { el.textContent = `${median} ms`; el.dataset.quality = quality(median, 120, 300); }
    }
    function paintAge() {
        const age = lastTelemetryAt ? performance.now() - lastTelemetryAt : null;
        for (const el of $$('[data-telemetry-age]')) {
            el.textContent = age == null ? '—' : age < 1000 ? `${Math.round(age / 100) * 100} ms` : `${(age / 1000).toFixed(age < 10000 ? 1 : 0)} s`;
            el.dataset.quality = quality(age, 1500, 4000);
        }
    }
    if ($('[data-telemetry-age]')) setInterval(paintAge, 250);

    // ── Held sources ──────────────────────────────────────────────────────────────────────────────────
    // kind → { src: Map<source, value>, timer, last, sent }: the sources of one kind are sent as one value.
    const holds = new Map();
    const combined = (h) => Object.assign({}, ...h.src.values());
    function sendHeld(kind, h) {
        clearTimeout(h.trail);
        h.trail = null;
        const value = combined(h);
        h.last = performance.now();
        h.sent = JSON.stringify(value);
        send(kind, value);
        paintStick(kind, value);
    }
    /** Press or move a source: sent at once when new, else when it changed and MIN_GAP_MS has passed. */
    function holdSet(kind, source, value) {
        if (!kind) return;
        let h = holds.get(kind);
        if (!h) { h = { src: new Map(), timer: null, trail: null, last: 0, sent: null }; holds.set(kind, h); }
        const fresh = !h.src.has(source);
        h.src.set(source, value);
        const wait = MIN_GAP_MS - (performance.now() - h.last);
        if (fresh || (JSON.stringify(combined(h)) !== h.sent && wait <= 0)) sendHeld(kind, h);
        else if (JSON.stringify(combined(h)) !== h.sent && !h.trail) h.trail = setTimeout(() => sendHeld(kind, h), wait);
        if (!h.timer) h.timer = setInterval(() => sendHeld(kind, h), HOLD_MS);
    }
    /** Let a source go: its axes are sent at zero at once (merged with what is still held). */
    function holdRelease(kind, source) {
        const h = kind && holds.get(kind);
        if (!h || !h.src.has(source)) return;
        const released = h.src.get(source);
        h.src.delete(source);
        const zero = {};
        for (const axis of Object.keys(released)) zero[axis] = 0;
        const value = { ...zero, ...combined(h) };
        send(kind, value);
        if (!h.src.size) { clearInterval(h.timer); clearTimeout(h.trail); holds.delete(kind); paintStick(kind, {}); } else paintStick(kind, value);
    }

    // Hold buttons (the axes the joystick does not cover, the ptz pad).
    function pressButton(el) {
        if (el.disabled) return;
        el.classList.add('held');
        holdSet(kindOf(el), el, JSON.parse(el.dataset.hold));
    }
    function releaseButton(el) { el.classList.remove('held'); holdRelease(kindOf(el), el); }
    // A held tone: { el → timer }.
    const tones = new Map();
    function pressTone(el) {
        if (el.disabled || tones.has(el)) return;
        const value = { name: el.dataset.tone, value: { note: 'A4' } };
        el.classList.add('held');
        send('actuator', value);
        tones.set(el, setInterval(() => send('actuator', value), HOLD_MS));
    }
    function releaseTone(el) {
        if (!tones.has(el)) return;
        clearInterval(tones.get(el));
        tones.delete(el);
        el.classList.remove('held');
        send('actuator', { name: el.dataset.tone, value: null });
    }
    // A hold button may have both a pointer and a key down. Only the first starts it; the last release
    // sends up. Re-sending down keeps the device's deadline alive while the operator holds it.
    const buttonHolds = new Map();
    function pressProfileButton(el, source) {
        if (el.disabled || !joined || !allowed.includes('button')) return;
        const name = el.dataset.buttonName;
        if (el.dataset.buttonHold !== 'true') { send('button', { name }); return; }
        let h = buttonHolds.get(el);
        if (!h) {
            h = { sources: new Set(), timer: null };
            buttonHolds.set(el, h);
            el.classList.add('held');
            send('button', { name, state: 'down' });
            h.timer = setInterval(() => send('button', { name, state: 'down' }), HOLD_MS);
        }
        h.sources.add(source);
    }
    function releaseProfileButton(el, source) {
        const h = buttonHolds.get(el);
        if (!h) return;
        h.sources.delete(source);
        if (h.sources.size) return;
        clearInterval(h.timer);
        buttonHolds.delete(el);
        el.classList.remove('held');
        send('button', { name: el.dataset.buttonName, state: 'up' });
    }
    for (const el of $$('[data-button-name]')) {
        el.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            pressProfileButton(el, `pointer:${e.pointerId}`);
        });
        for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'])
            el.addEventListener(event, (e) => releaseProfileButton(el, `pointer:${e.pointerId}`));
        el.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    function releaseAll(why) {
        // Held slider repeats stop too (Stop, blur, a hidden page): the slider code listens for this. Why it happened rides
        // along (blur, hidden, pagehide, or a stop): the look pad's chosen spot still goes on a blur.
        why = typeof why === 'string' ? why : (why && why.type) || 'stop';
        try { window.dispatchEvent(new CustomEvent('ov-bot-release-all', { detail: { why } })); } catch { /* */ }
        for (const [kind, h] of [...holds]) for (const source of [...h.src.keys()]) {
            if (source instanceof Element) releaseButton(source); else holdRelease(kind, source);
        }
        for (const el of [...tones.keys()]) releaseTone(el);
        for (const [el, h] of [...buttonHolds]) for (const source of [...h.sources]) releaseProfileButton(el, source);
        for (const s of sticks) s.release();
        for (const k of [...dirRepeats.keys()]) { const i = k.indexOf('|'); dirRelease(k.slice(0, i), k.slice(i + 1)); }
        pad.reset();
        for (const el of $$('.held')) el.classList.remove('held');
    }

    function holdable(el, press, release) {
        el.addEventListener('pointerdown', (e) => { e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ } press(el); });
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, () => release(el));
        el.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    $$('[data-hold]').forEach((el) => holdable(el, pressButton, releaseButton));
    $$('[data-tone]').forEach((el) => holdable(el, pressTone, releaseTone));
    window.addEventListener('blur', releaseAll);
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll('hidden'); });
    window.addEventListener('pagehide', releaseAll);

    // ── The drive's axes, read from the page (the profile's ranges) ───────────────────────────────────
    const driveSection = $('.widget-drive[data-command]');
    const DRIVE = driveSection ? JSON.parse(driveSection.dataset.command).kind : 'drive';
    const drivePad = driveSection && $('[data-axes]', driveSection);
    const driveAxes = drivePad ? JSON.parse(drivePad.dataset.axes) : {};
    const stickEl = driveSection && $('[data-joystick]', driveSection);
    const STICK = stickEl ? JSON.parse(stickEl.dataset.joystick) : {};
    // What the axes mean (server/drive-axes.js): fwd, turn and the sign of a right turn, slide and the sign of a slide right.
    const DRIVE_MAP = drivePad && drivePad.dataset.driveMap ? JSON.parse(drivePad.dataset.driveMap) : {};
    const FLIP = new Set(STICK.flip || []);   // axes whose + is to the left: the stick's right sends their low end
    // The stick's left and right: turning, or sliding sideways while the Turn/Slide button says Slide.
    const stickX = STICK.x || null;
    /** A unit value on an axis → the axis's range (negative to its low end, positive to its high end). */
    const scale = (axis, u) => { const r = driveAxes[axis]; return r ? round(u >= 0 ? u * r[1] : -u * r[0]) : 0; };
    /** A stick position (x right, y up, both -1…1) past a radial deadzone → the drive value for the stick's axes. */
    function stickValue(x, y, deadzone) {
        const r = Math.hypot(x, y);
        const k = r <= deadzone ? 0 : Math.min(1, (r - deadzone) / (1 - deadzone)) / r;
        const v = {};
        if (stickX) v[stickX] = scale(stickX, (FLIP.has(stickX) ? -x : x) * k);
        if (STICK.y) v[STICK.y] = scale(STICK.y, y * k);
        return v;
    }

    // ── Touch joystick ────────────────────────────────────────────────────────────────────────────────
    const sticks = [];
    function paintStick(kind, value) {
        if (kind !== DRIVE || !stickEl) return;
        const knob = $('[data-knob]', stickEl);
        const unit = (axis) => { const v = Number(value[axis]) || 0; const r = driveAxes[axis]; return !r ? 0 : v >= 0 ? (r[1] ? v / r[1] : 0) : (r[0] ? -v / r[0] : 0); };
        const x = stickX ? unit(stickX) * (FLIP.has(stickX) ? -1 : 1) : 0;
        const y = STICK.y ? unit(STICK.y) : 0;
        const m = Math.hypot(x, y) > 1 ? Math.hypot(x, y) : 1;
        knob.style.transform = `translate(${(x / m) * 75}%, ${(-y / m) * 75}%)`;   // the knob is 40 % of the stick: 75 % of it reaches the rim
        stickEl.classList.toggle('active', x !== 0 || y !== 0);
    }
    if (stickEl) {
        let pointer = null;
        const source = 'stick';
        const at = (e) => {
            const r = stickEl.getBoundingClientRect();
            const radius = r.width / 2;
            let x = (e.clientX - (r.left + radius)) / radius;
            let y = -(e.clientY - (r.top + r.height / 2)) / radius;
            const m = Math.hypot(x, y);
            if (m > 1) { x /= m; y /= m; }
            return stickValue(x, y, STICK_DEADZONE);
        };
        const release = () => {
            if (pointer == null) return;
            pointer = null;
            stickEl.classList.remove('held');
            holdRelease(DRIVE, source);
        };
        stickEl.addEventListener('pointerdown', (e) => {
            if (stickEl.getAttribute('aria-disabled') === 'true' || pointer != null) return;
            e.preventDefault();
            pointer = e.pointerId;
            try { stickEl.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            stickEl.classList.add('held');
            holdSet(DRIVE, source, at(e));
        });
        stickEl.addEventListener('pointermove', (e) => { if (e.pointerId === pointer) holdSet(DRIVE, source, at(e)); });
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) stickEl.addEventListener(ev, (e) => { if (e.pointerId === pointer) release(); });
        stickEl.addEventListener('contextmenu', (e) => e.preventDefault());
        sticks.push({ release });
    }
    // 12-01: no Turn/Slide toggle any more (the stick turns, two buttons slide); a remembered "slide" is forgotten.
    try { localStorage.removeItem(`ov-bot-stick-mode:${ROBOT_ID}`); } catch { /* not kept */ }

    // ── A robot made of buttons drives too (Maticus, 2026-10-27: "WASD keyboard AND game controller … that cool virtual
    // joystick from the sim") ──────────────────────────────────────────────────────────────────────────────────
    // A relay robot's direction buttons (forward, backward, turn_left, turn_right …; render.js DIRECTION_BUTTONS) are
    // pressed from WASD and the arrows, its joystick, and a gamepad's stick and D-pad, when the robot has no drive of its
    // own. A hold button is held while the input is; a plain one is pressed again every REPEAT_MS while it is.
    const DIR_NAMES = { up: ['forward', 'drive_forward', 'up'], down: ['backward', 'back', 'reverse', 'down'], left: ['turn_left', 'left', 'rotate_left'], right: ['turn_right', 'right', 'rotate_right'] };
    const KEY_DIR = { ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down', ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right' };
    const REPEAT_MS = 300;
    const dirButton = (dir) => (DIR_NAMES[dir] || []).map((n) => $(`[data-button-name="${n}"]`)).find(Boolean) || null;
    const buttonDrive = !Object.keys(driveAxes).length && Object.keys(DIR_NAMES).filter(dirButton).length >= 2;
    const dirRepeats = new Map();   // `${dir}|${source}` → the timer re-pressing a plain button
    function dirPress(dir, source) {
        const el = dirButton(dir);
        if (!el || el.disabled || !joined || !allowed.includes('button')) return false;
        if (el.dataset.buttonHold === 'true') { pressProfileButton(el, source); return true; }
        const k = `${dir}|${source}`;
        if (dirRepeats.has(k)) return true;
        el.classList.add('held');
        pressProfileButton(el, source);
        dirRepeats.set(k, setInterval(() => pressProfileButton(el, source), REPEAT_MS));
        return true;
    }
    function dirRelease(dir, source) {
        const el = dirButton(dir);
        if (!el) return;
        if (el.dataset.buttonHold === 'true') { releaseProfileButton(el, source); return; }
        const k = `${dir}|${source}`;
        if (!dirRepeats.has(k)) return;
        clearInterval(dirRepeats.get(k));
        dirRepeats.delete(k);
        if (![...dirRepeats.keys()].some((x) => x.startsWith(`${dir}|`))) el.classList.remove('held');
    }
    /** A stick position (x right, y up) → the direction it points in once past half way, or null. */
    const stickDir = (x, y) => (Math.hypot(x, y) < 0.5 ? null : Math.abs(x) > Math.abs(y) ? (x > 0 ? 'right' : 'left') : (y > 0 ? 'up' : 'down'));
    /** Where a pointer is on a stick: x right, y up, both -1…1, the knob drawn there. */
    function stickAt(el, e) {
        const r = el.getBoundingClientRect();
        const radius = r.width / 2;
        let x = (e.clientX - (r.left + radius)) / radius;
        let y = -(e.clientY - (r.top + r.height / 2)) / radius;
        const m = Math.hypot(x, y);
        if (m > 1) { x /= m; y /= m; }
        const knob = $('[data-knob]', el);
        if (knob) knob.style.transform = `translate(${x * 75}%, ${-y * 75}%)`;
        return { x, y };
    }
    /** A joystick other than the drive's: onMove({ x, y }) while dragged, onEnd() when let go of (or released). */
    function extraStick(el, onMove, onEnd) {
        let pointer = null;
        const end = () => {
            if (pointer == null) return;
            pointer = null;
            el.classList.remove('held', 'active');
            const knob = $('[data-knob]', el);
            if (knob) knob.style.transform = '';
            onEnd();
        };
        el.addEventListener('pointerdown', (e) => {
            if (el.getAttribute('aria-disabled') === 'true' || pointer != null) return;
            e.preventDefault();
            pointer = e.pointerId;
            try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            el.classList.add('held', 'active');
            onMove(stickAt(el, e));
        });
        el.addEventListener('pointermove', (e) => { if (e.pointerId === pointer) onMove(stickAt(el, e)); });
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, (e) => { if (e.pointerId === pointer) end(); });
        el.addEventListener('contextmenu', (e) => e.preventDefault());
        sticks.push({ release: end });
    }
    const buttonStick = $('[data-button-stick]');
    if (buttonStick) {
        let dir = null;
        extraStick(buttonStick, ({ x, y }) => {
            const d = stickDir(x, y);
            if (d === dir) return;
            if (dir) dirRelease(dir, 'bstick');
            dir = d;
            if (d) dirPress(d, 'bstick');
        }, () => { if (dir) dirRelease(dir, 'bstick'); dir = null; });
    }
    // A camera's pan and tilt from a joystick (the PTZ widget): the stick's lean is the speed, let go stops it.
    const ptzStick = $('[data-ptz-stick]');
    if (ptzStick) {
        const kind = kindOf(ptzStick) || 'ptz';
        const axes = JSON.parse(ptzStick.dataset.axes || '{}');
        const map = JSON.parse(ptzStick.dataset.ptzStick);
        const at = (axis, u) => { const r = axes[axis]; return r ? round(u >= 0 ? u * r[1] : -u * r[0]) : 0; };
        extraStick(ptzStick, ({ x, y }) => {
            const r = Math.hypot(x, y);
            const k = r <= STICK_DEADZONE ? 0 : Math.min(1, (r - STICK_DEADZONE) / (1 - STICK_DEADZONE)) / r;
            if (!joined || !allowed.includes(kind)) return;
            holdSet(kind, 'ptzstick', { [map.x]: at(map.x, x * k), [map.y]: at(map.y, y * k) });
        }, () => holdRelease(kind, 'ptzstick'));
    }

    // ── Keyboard: arrows (and WASD) drive: up forward, left and right turn; Q/E slide (or turn); Space stops ──────────
    // Which axis and which end a key moves comes from the drive map (server/drive-axes.js), never from the axis names.
    const KEYS = { ArrowUp: 'forward', KeyW: 'forward', ArrowDown: 'back', KeyS: 'back', ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right', KeyQ: 'aside-left', KeyE: 'aside-right' };
    // Q and E tilt the head on a robot that has one (Maticus, 2026-11-10: on LOOI they were bound to a turn axis its
    // drive does not have, so they did nothing). Q is up, E is down. They go through the head slider's own command
    // (send('actuator', { name: 'head', value })): the same socket, identity, operator stamp, commissioned limits and
    // per-command deadline as a drag. While a key is held a fresh command goes at the slider's hold cadence (LOOI: 90 ms),
    // each one step on from the slider's own value, clamped to its range, and the slider moves with it, so a drag after the
    // keys starts where the head is going (the slider sends absolute targets: no jump). Release sends nothing: head 0 is
    // Center, not stop, and the last command's lease bounds what is left of the move. Q and E together: nothing. Blur, a
    // hidden page, pagehide, Stop and a lost socket stop it (releaseAll and stopDrive).
    const HEAD_KEYS = { KeyQ: 1, KeyE: -1 };
    const headSlider = () => $('[data-actuator="head"]');
    const head = { down: new Set(), timer: null };
    const headEnabled = () => { const el = headSlider(); return !!el && !el.disabled && joined && allowed.includes('actuator'); };
    function headStop() { if (head.timer) { clearInterval(head.timer); head.timer = null; } }
    function headStep() {
        const el = headSlider();
        if (!el || !headEnabled()) { head.down.clear(); return headStop(); }
        const up = head.down.has('KeyQ'), down = head.down.has('KeyE');
        if (up === down) return headStop();
        const lo = Number(el.min), hi = Number(el.max), step = Number(el.step) || (hi - lo) / 40;
        const next = Math.round(Math.min(hi, Math.max(lo, Number(el.value) + (up ? step : -step))) * 1000) / 1000;
        el.value = String(next);
        send('actuator', { name: el.dataset.actuator, value: next });
    }
    function headRun() {
        headStop();
        const up = head.down.has('KeyQ'), down = head.down.has('KeyE');
        if (up === down) return;   // none, or both: nothing moves and nothing is sent
        headStep();
        const el = headSlider();
        head.timer = setInterval(headStep, Number(el && el.dataset.holdRepeat) || HOLD_MS);
    }
    function headPress(code) { if (!headEnabled()) return false; head.down.add(code); headRun(); return true; }
    function headRelease(code) { if (!head.down.delete(code)) return; headRun(); }
    function headReleaseAll() { head.down.clear(); headStop(); }
    window.addEventListener('ov-bot-release-all', headReleaseAll);

    // ── The look pad: a pan-tilt head's position, drawn as a dot (render.js lookPad) ─────────────────────────────────
    // The owner, 2026-11-30, on the Adeept: the one upright slider over the stream panned the head, and nothing tilted it.
    // The pad is the head's whole reach: right is pan's high end, up is tilt's high end. Press or drag anywhere and the
    // head goes there; it stays where it is let go; a double tap with a finger centres it. The pan and tilt sliders of
    // the full panel move with it and it with them. I/K tilt up/down and J/L pan left/right while held.
    // The pad sends where the finger is, at most every LOOK_SEND_MS, and the robot glides there itself at its own capped
    // speed (Link's Adeept driver: servo_speed_dps, a smooth start and stop). It used to glide here too, so a click took
    // two seconds to arrive and a second click on the same spot read as a double tap and centred the head (the owner,
    // 2026-12-05: "a quarter of the time you click a spot … it doesn't actually go there … wiggles around in that spot").
    const LOOK_SEND_MS = 80;
    const LOOK_KEY_STEP = 0.045;     // what one tick of a held I/J/K/L key moves
    const LOOK_LOCAL_MS = 4000;      // after this pad sends, Bot's frames move only the camera ring, not the dot
    const LOOK_KEYS = { KeyI: ['y', 1], KeyK: ['y', -1], KeyJ: ['x', -1], KeyL: ['x', 1] };
    const lookPads = [];
    for (const el of $$('[data-look-stick]')) {
        const cfg = JSON.parse(el.dataset.lookStick);
        const section = el.closest('[data-command]');
        const kind = section ? JSON.parse(section.dataset.command).kind : 'actuator';
        const names = { x: cfg.x, y: cfg.y };
        const ranges = cfg.ranges || {};
        const goal = { x: 0, y: 0 };          // where the head is going: -1…1, right and up (the finger, a key, a tap)
        const lastSent = { x: null, y: null };
        let sendTimer = null;
        let lastSendAt = -Infinity;
        let localUntil = 0;
        const dot = $('[data-knob]', el);
        const toValue = (axis, u) => { const r = ranges[names[axis]] || [-1, 1]; return round(u >= 0 ? u * r[1] : -u * r[0]); };
        const toUnit = (axis, v) => { const r = ranges[names[axis]] || [-1, 1]; v = Number(v) || 0; return v >= 0 ? (r[1] ? v / r[1] : 0) : (r[0] ? -v / r[0] : 0); };
        const enabled = () => el.getAttribute('aria-disabled') !== 'true' && joined && allowed.includes(kind);
        const words = (u, pos, neg) => (Math.abs(u) < 0.05 ? 'centre' : `${Math.round(Math.abs(u) * 100)} % ${u > 0 ? pos : neg}`);
        // The pad's reach, measured (12-05, the owner: the dot ran out of the pad and the pad was "jaggedy"): the dot's
        // centre goes as far as the pad's half size less the dot's half size and a small margin, whatever size the
        // page's CSS gives either. A percentage assumed a 28 % dot; the sites' styles make it bigger.
        const reach = () => {
            const r = el.getBoundingClientRect();
            const d = dot ? dot.getBoundingClientRect().width : r.width * 0.28;
            return { x: Math.max(8, r.width / 2 - d / 2 - 6), y: Math.max(8, r.height / 2 - d / 2 - 6) };
        };
        // Where the camera points now, from Bot's frames: a faint ring that glides there behind the dot, so a spot
        // the head is still travelling to never pulls the dot back.
        let cam = el.querySelector('.look-cam');
        if (!cam && dot) { cam = document.createElement('span'); cam.className = 'look-cam'; cam.setAttribute('aria-hidden', 'true'); el.insertBefore(cam, dot); }
        const camAt = { x: 0, y: 0 };
        function paintCam() {
            if (!cam) return;
            const m = reach();
            cam.style.transform = `translate(${camAt.x * m.x}px, ${-camAt.y * m.y}px)`;
            cam.classList.toggle('is-away', Math.hypot(camAt.x - goal.x, camAt.y - goal.y) > 0.06);
        }
        function paint() {
            const m = reach();
            if (dot) dot.style.transform = `translate(${goal.x * m.x}px, ${-goal.y * m.y}px)`;
            paintCam();
            el.classList.toggle('active', Math.abs(goal.x) > 0.02 || Math.abs(goal.y) > 0.02);
            el.setAttribute('aria-valuetext', `${words(goal.x, 'right', 'left')} across, ${words(goal.y, 'up', 'down')}`);
            for (const axis of ['x', 'y']) {
                const value = toValue(axis, goal[axis]);
                for (const input of $$(`input[data-actuator="${names[axis]}"]`)) input.value = String(value);
                for (const out of $$(`[data-value-of="${names[axis]}"]`)) out.textContent = String(value);
            }
        }
        function flush(axis) {
            const value = toValue(axis, goal[axis]);
            if (value === lastSent[axis] || !enabled()) return false;
            lastSent[axis] = value;
            send(kind, { name: names[axis], value });
            return true;
        }
        function sendNow() {
            if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
            lastSendAt = performance.now();
            const x = flush('x'), y = flush('y');
            if (x || y) localUntil = lastSendAt + LOOK_LOCAL_MS;
        }
        // The first spot goes at once; a drag sends its newest spot every LOOK_SEND_MS, and its last one always.
        function schedule() {
            if (sendTimer) return;
            const wait = LOOK_SEND_MS - (performance.now() - lastSendAt);
            if (wait <= 0) sendNow();
            else sendTimer = setTimeout(sendNow, wait);
        }
        function moveTo(x, y) {
            goal.x = Math.max(-1, Math.min(1, x));
            goal.y = Math.max(-1, Math.min(1, y));
            paint();
            schedule();
        }
        // Stop: what is waiting is not sent, and the head stays where the robot stopped it (Bot's next look frame draws
        // it). A blur, a hidden page or leaving: the spot already chosen still goes; it is a place, not a held key.
        window.addEventListener('ov-bot-release-all', (e) => {
            const why = e && e.detail && e.detail.why;
            if (why === 'blur' || why === 'hidden' || why === 'pagehide') { if (sendTimer) sendNow(); return; }
            if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
            localUntil = 0;
        });
        // The pad is a square reach: each axis on its own, the dot's centre kept inside the pad.
        const pointAt = (e) => {
            const r = el.getBoundingClientRect();
            const m = reach();
            return [(e.clientX - (r.left + r.width / 2)) / m.x, -(e.clientY - (r.top + r.height / 2)) / m.y];
        };
        if (typeof ResizeObserver === 'function') new ResizeObserver(() => paint()).observe(el);
        let pointer = null;
        let lastTap = 0;
        let lastTapAt = [0, 0];
        let tracking = false;
        el.addEventListener('pointerdown', (e) => {
            if (!enabled() || pointer != null) return;
            e.preventDefault();
            pointer = e.pointerId;
            try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            el.classList.add('held');
            const now = performance.now();
            const [ux, uy] = pointAt(e);
            // A double tap with a finger, on one spot, looks straight ahead. A mouse never: a second click on a spot is
            // someone insisting on that spot, and Home (or the pad's centre) is there for straight ahead.
            if (e.pointerType === 'touch' && now - lastTap < 300 && Math.hypot(ux - lastTapAt[0], uy - lastTapAt[1]) < 0.08) {
                lastTap = 0; tracking = false; moveTo(0, 0); return;
            }
            lastTap = now;
            lastTapAt = [ux, uy];
            tracking = true;
            moveTo(ux, uy);
        });
        el.addEventListener('pointermove', (e) => { if (e.pointerId === pointer && tracking) moveTo(...pointAt(e)); });
        const end = (e) => { if (e.pointerId !== pointer) return; pointer = null; tracking = false; el.classList.remove('held'); };
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, end);
        el.addEventListener('contextmenu', (e) => e.preventDefault());
        // The pad focused: the arrows move it a step, Home centres it.
        el.addEventListener('keydown', (e) => {
            const step = { ArrowLeft: [-0.1, 0], ArrowRight: [0.1, 0], ArrowUp: [0, 0.1], ArrowDown: [0, -0.1] }[e.key];
            if (e.key === 'Home') { e.preventDefault(); e.stopPropagation(); if (enabled()) moveTo(0, 0); return; }
            if (!step) return;
            e.preventDefault(); e.stopPropagation();
            if (enabled()) moveTo(goal.x + step[0], goal.y + step[1]);
        });
        // A slider of the full panel moved by hand: the dot follows it (the slider sends its own command).
        for (const axis of ['x', 'y']) {
            for (const input of $$(`input[data-actuator="${names[axis]}"]`)) {
                input.addEventListener('input', () => { goal[axis] = toUnit(axis, input.value); lastSent[axis] = toValue(axis, goal[axis]); paint(); });
            }
        }
        // Where the camera points, from Bot (`look` in joined and its own frame; the owner, 12-01: one viewer's pad showed
        // the centre while the camera pointed elsewhere, and their first drag swung it across at full speed). The pad
        // takes it whenever nobody is moving it here: never under a finger, while a spot waits to go, or for
        // LOOK_LOCAL_MS after this pad sent one (Bot's frame can still carry the spot before it).
        // An axis Bot has no value for is at the centre (the driver centres the head when it connects).
        // The ring always follows Bot; the dot (where you asked) takes Bot's value only when nobody here moved it for a
        // while and it differs (someone else, a key, the full panel's sliders), so it never jumps back mid-glide.
        const sync = (look) => {
            if (!look || typeof look !== 'object') return;
            const seen = {};
            for (const axis of ['x', 'y']) {
                const v = Number(look[names[axis]]);
                seen[axis] = Math.max(-1, Math.min(1, toUnit(axis, Number.isFinite(v) ? v : 0)));
            }
            camAt.x = seen.x; camAt.y = seen.y;
            if (pointer != null || sendTimer || performance.now() < localUntil) { paintCam(); return; }
            for (const axis of ['x', 'y']) {
                goal[axis] = seen[axis];
                lastSent[axis] = toValue(axis, goal[axis]);
            }
            paint();
        };
        paint();
        lookPads.push({ el, enabled, sync, center: () => moveTo(0, 0), step: (axis, sign) => moveTo(goal.x + (axis === 'x' ? sign * LOOK_KEY_STEP : 0), goal.y + (axis === 'y' ? sign * LOOK_KEY_STEP : 0)) });
    }
    const look = { down: new Set(), timer: null };
    function lookStop() { if (look.timer) { clearInterval(look.timer); look.timer = null; } }
    function lookTick() {
        const pad = lookPads.find((l) => l.enabled());
        if (!pad || !look.down.size) { look.down.clear(); return lookStop(); }
        for (const code of look.down) { const [axis, sign] = LOOK_KEYS[code]; pad.step(axis, sign); }
    }
    function lookPress(code) {
        if (!lookPads.some((l) => l.enabled())) return false;
        if (look.down.has(code)) return true;
        look.down.add(code);
        lookTick();
        if (!look.timer) look.timer = setInterval(lookTick, LOOK_SEND_MS);
        return true;
    }
    function lookRelease(code) { look.down.delete(code); if (!look.down.size) lookStop(); }
    window.addEventListener('ov-bot-release-all', () => { look.down.clear(); lookStop(); });
    /** A field the person types into (chat, a name): keys there are words, never controls. A slider or a button is not. */
    const textEntry = (t) => !!t && (t.isContentEditable === true || /^(TEXTAREA|SELECT)$/.test(t.tagName || '')
        || (t.tagName === 'INPUT' && !/^(range|checkbox|radio|button|submit|color)$/i.test(t.type || '')));

    /** A key → { axis: its end of the range } on the drive, or null when the drive has none of its axes. */
    function keyValue(code) {
        const move = KEYS[code];
        const m = DRIVE_MAP;
        if (!move) return null;
        const end = (axis, sign) => (axis && driveAxes[axis] ? { [axis]: driveAxes[axis][sign > 0 ? 1 : 0] } : null);
        if (move === 'forward') return end(m.fwd, 1);
        if (move === 'back') return end(m.fwd, -1);
        const right = move === 'right' || move === 'aside-right';
        // A and D (and the arrows) turn; Q and E slide on a robot that strafes, else turn on one that turns in place.
        if (move === 'left' || move === 'right') return m.turn ? end(m.turn, right ? m.turnRight : -m.turnRight) : end(m.slide, right ? m.slideRight : -m.slideRight);
        if (m.slide && m.turn) return end(m.slide, right ? m.slideRight : -m.slideRight);
        return m.turn === 'rotation' ? end(m.turn, right ? m.turnRight : -m.turnRight) : null;
    }
    const driveEnabled = () => joined && allowed.includes(DRIVE);
    function keyPress(code, source) {
        const v = keyValue(code);
        if (!v || !driveEnabled()) return false;
        holdSet(DRIVE, source, v);
        const btn = driveSection && $(`[data-hold='${JSON.stringify(v)}']`, driveSection);
        if (btn) btn.classList.add('held');
        return true;
    }
    function keyRelease(code, source) {
        const v = keyValue(code);
        const btn = v && driveSection && $(`[data-hold='${JSON.stringify(v)}']`, driveSection);
        if (btn) btn.classList.remove('held');
        holdRelease(DRIVE, source);
    }
    const typing = (e) => /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
    // A key from the page around the frame (e.remote) was already checked there: not while typing, only while driving.
    const profileKey = (e) => (e.remote || main.contains(document.activeElement)) &&
        $$('[data-button-key]').find((el) => !el.disabled && (el.dataset.buttonKey === e.code || el.dataset.buttonKey.toLowerCase() === e.key.toLowerCase()));
    function onKeyDown(e) {
        if (LOOK_KEYS[e.code] && lookPads.length && !textEntry(e.target)) {
            if (lookPress(e.code)) { e.preventDefault(); return; }
        }
        if (HEAD_KEYS[e.code] && headSlider()) {
            if (textEntry(e.target)) return;
            e.preventDefault();
            if (!e.repeat) headPress(e.code);
            return;
        }
        if (typing(e)) return;
        // Escape hands the keyboard back to the page (Live focuses its player), so the overlay never traps it.
        if (e.code === 'Escape' && BOT_VIEW !== 'panel') {
            releaseAll();
            try { main.blur(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch { /* */ }
            for (const origin of PARENTS) { try { window.parent.postMessage({ type: 'ov-bot-blur-controls', robot_id: ROBOT_ID }, origin); } catch { /* not that origin */ } }
            return;
        }
        const focusedButton = e.target.closest && e.target.closest('[data-button-name]');
        if (focusedButton && (e.code === 'Enter' || e.code === 'Space')) {
            e.preventDefault(); if (!e.repeat) pressProfileButton(focusedButton, `key:${e.code}`); return;
        }
        // Stop and the drive keys first: a button's key never shadows them.
        if (e.code === 'Space' && !NO_ROBOT) { e.preventDefault(); stopDrive(); return; }
        if (keyValue(e.code)) { e.preventDefault(); if (!e.repeat) keyPress(e.code, `key:${e.code}`); return; }
        // A robot made of buttons: the drive keys press its direction buttons.
        if (buttonDrive && KEY_DIR[e.code] && dirButton(KEY_DIR[e.code])) { e.preventDefault(); if (!e.repeat) dirPress(KEY_DIR[e.code], `key:${e.code}`); return; }
        const button = profileKey(e);
        if (button) { e.preventDefault(); if (!e.repeat) pressProfileButton(button, `key:${e.code}`); }
    }
    function onKeyUp(e) {
        if (LOOK_KEYS[e.code]) lookRelease(e.code);
        if (HEAD_KEYS[e.code]) headRelease(e.code);
        for (const [el, h] of buttonHolds) if (h.sources.has(`key:${e.code}`)) releaseProfileButton(el, `key:${e.code}`);
        if (KEYS[e.code]) keyRelease(e.code, `key:${e.code}`);
        if (KEY_DIR[e.code]) dirRelease(KEY_DIR[e.code], `key:${e.code}`);
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);

    function stopDrive() {
        // The machine's own Stop (halt): release every local hold, then send the one command that stops it.
        releaseAll();
        send('halt', {});
    }
    $$('[data-stop]').forEach((el) => el.addEventListener('click', stopDrive));

    // ── Gamepad ───────────────────────────────────────────────────────────────────────────────────────
    const PAD_DPAD = { 12: 'ArrowUp', 13: 'ArrowDown', 14: 'ArrowLeft', 15: 'ArrowRight' };
    /** A stick axis past its deadzone, rescaled to -1…1. */
    const dead = (v, dz) => (Math.abs(v) <= dz ? 0 : Math.sign(v) * Math.min(1, (Math.abs(v) - dz) / (1 - dz)));
    const ROTATE = STICK.x !== 'rotation' && driveAxes.rotation ? 'rotation' : null;   // a stick that does not turn: the right stick does
    const pad = {
        loop: 0,
        down: new Set(),      // buttons held at the last poll
        tone: null,           // the tone button A holds
        // After a reset (blur, a hidden page, Stop) nothing is pressed again until the pad is let go of
        // entirely: a stick still pushed or a button still held does not undo a release.
        latched: false,
        dir: null,            // the direction button the pad holds (a robot made of buttons)
        reset() {
            holdRelease(DRIVE, 'pad');
            this.actions = new Set();
            if (this.dir) { dirRelease(this.dir, 'pad'); this.dir = null; }
            for (const [b, code] of Object.entries(PAD_DPAD)) if (this.down.has(Number(b))) keyRelease(code, `pad:${b}`);
            if (this.tone) { releaseTone(this.tone); this.tone = null; }
            this.latched = true;
        },
    };
    // The page around the frame (a Live channel) sends its gamepad while this panel drives and the page, not the frame,
    // has the focus (Live public/js/bot-embed.js): { axes, buttons: [pressed] }, at most about 30 times a second.
    let remotePad = null;
    const REMOTE_PAD_MS = 500;
    function gamepad() {
        const local = [...(navigator.getGamepads ? navigator.getGamepads() : [])].find((g) => g && g.connected);
        if (local && document.hasFocus()) return { pad: local, focused: true };
        if (remotePad && performance.now() - remotePad.at < REMOTE_PAD_MS) {
            return { pad: { id: remotePad.id, mapping: remotePad.mapping, axes: remotePad.axes, buttons: remotePad.buttons.map((b) => ({ pressed: !!b })), connected: true }, focused: true };
        }
        return local ? { pad: local, focused: document.hasFocus() } : null;
    }
    function padPoll() {
        pad.loop = 0;
        const g = gamepad();
        const p = g && g.pad;
        if (!p) { pad.reset(); pad.down.clear(); return; }      // the last pad went: stop polling
        const ax = (i) => Number(p.axes[i]) || 0;
        const now = new Set(p.buttons.map((b, i) => (b && b.pressed ? i : -1)).filter((i) => i >= 0));
        if (buttonDrive) {
            // A robot made of buttons: the left stick or the D-pad points at a direction, and its button is pressed.
            // Like the drive: after a reset nothing is pressed again until the pad is let go of; B lets go.
            const ok = g.focused && !document.hidden && joined && allowed.includes('button');
            let want = stickDir(dead(ax(0), PAD_DEADZONE), -dead(ax(1), PAD_DEADZONE));
            if (!want) for (const [b, d] of Object.entries({ 12: 'up', 13: 'down', 14: 'left', 15: 'right' })) if (now.has(Number(b))) { want = d; break; }
            if (!ok) {
                if (!pad.latched) pad.reset();
            } else if (pad.latched) {
                if (!want && !now.size) pad.latched = false;
            } else if (now.has(1) && !pad.down.has(1)) {
                pad.reset();
            } else if (want !== pad.dir) {
                if (pad.dir) dirRelease(pad.dir, 'pad');
                pad.dir = want;
                if (want) dirPress(want, 'pad');
            }
            pad.down = now;
            pad.loop = requestAnimationFrame(padPoll);
            return;
        }
        // The person's own setup for this controller (public/controllers.js, the Controllers view; 12-01: a flight stick
        // slid where its owner meant to turn): every action read through its binding.
        const OVC = window.OVControllers || null;
        const mapped = OVC ? padMapOf(p) : null;
        const r = mapped ? OVC.read(p, mapped) : null;
        let v;
        if (r) {
            v = {};
            const ax2 = r.axes;
            if (DRIVE_MAP.fwd) v[DRIVE_MAP.fwd] = scale(DRIVE_MAP.fwd, ax2.forward || 0);
            if (DRIVE_MAP.slide) v[DRIVE_MAP.slide] = scale(DRIVE_MAP.slide, (ax2.slide || 0) * DRIVE_MAP.slideRight);
            // A robot that cannot slide turns with whatever slides or turns (a gamepad's left stick turns it, as before).
            if (DRIVE_MAP.turn) v[DRIVE_MAP.turn] = scale(DRIVE_MAP.turn, (DRIVE_MAP.slide ? (ax2.turn || 0) : (ax2.turn || ax2.slide || 0)) * DRIVE_MAP.turnRight);
        } else if (DRIVE_MAP.slide && DRIVE_MAP.turn) {
            // A robot that strafes: the left stick moves it (forward and sideways), the right stick turns it.
            v = {};
            if (DRIVE_MAP.fwd) v[DRIVE_MAP.fwd] = scale(DRIVE_MAP.fwd, -dead(ax(1), PAD_DEADZONE));
            v[DRIVE_MAP.slide] = scale(DRIVE_MAP.slide, dead(ax(0), PAD_DEADZONE) * DRIVE_MAP.slideRight);
            v[DRIVE_MAP.turn] = scale(DRIVE_MAP.turn, dead(ax(2), PAD_DEADZONE) * DRIVE_MAP.turnRight);
        } else {
            v = stickValue(ax(0), -ax(1), PAD_DEADZONE);
            if (ROTATE) v[ROTATE] = scale(ROTATE, dead(ax(2), PAD_DEADZONE));
        }
        const moving = Object.values(v).some((x) => x !== 0);
        if (!g.focused || document.hidden || !driveEnabled()) {
            if (!pad.latched) pad.reset();
        } else if (pad.latched) {
            if (!moving && !now.size) pad.latched = false;
        } else {
            if (moving) holdSet(DRIVE, 'pad', v);
            else holdRelease(DRIVE, 'pad');
            if (r) { padActions(r); pad.down = now; pad.loop = requestAnimationFrame(padPoll); return; }
            for (const b of now) if (!pad.down.has(b)) {
                if (PAD_DPAD[b]) keyPress(PAD_DPAD[b], `pad:${b}`);
                else if (b === 0) { pad.tone = $$('[data-tone]').find((el) => !el.disabled) || null; if (pad.tone) pressTone(pad.tone); }
                else if (b === 1) { stopDrive(); pad.reset(); }     // a stick still pushed does not drive on
            }
            for (const b of pad.down) if (!now.has(b)) {
                if (PAD_DPAD[b]) keyRelease(PAD_DPAD[b], `pad:${b}`);
                else if (b === 0 && pad.tone) { releaseTone(pad.tone); pad.tone = null; }
            }
        }
        pad.down = now;
        pad.loop = requestAnimationFrame(padPoll);
    }
    // A controller's setup, read once per device until the Controllers view changes it (the storage event).
    const padMaps = new Map();
    function padMapOf(p) {
        const key = String(p.id || 'remote');
        if (!padMaps.has(key)) padMaps.set(key, window.OVControllers.bindingsFor(p));
        return padMaps.get(key);
    }
    window.addEventListener('storage', (e) => { if (!e.key || String(e.key).startsWith('ov-bot-controller:')) padMaps.clear(); });
    /** The buttons and the look, as actions: each button once as it goes down; the look at the pad's own pace. */
    function padActions(r) {
        const was = pad.actions || new Set();
        const t = performance.now();
        const lookPad = lookPads.find((l) => l.enabled());
        if (lookPad && t - (pad.lookAt || 0) >= LOOK_SEND_MS) {
            const pan = r.axes.pan || 0, tilt = r.axes.tilt || 0;
            if (Math.abs(pan) > 0.3) lookPad.step('x', Math.sign(pan));
            if (Math.abs(tilt) > 0.3) lookPad.step('y', Math.sign(tilt));
            if (Math.abs(pan) > 0.3 || Math.abs(tilt) > 0.3) pad.lookAt = t;
        }
        for (const a of r.pressed) if (!was.has(a)) {
            if (a === 'stop') { stopDrive(); pad.reset(); }
            else if (a === 'horn') { pad.tone = $$('[data-tone]').find((el) => !el.disabled) || null; if (pad.tone) pressTone(pad.tone); }
            else if (a === 'lights') { const h = $('[data-headlight-toggle]'); if (h && !h.disabled) h.click(); }
            else if (a === 'center' && lookPad) lookPad.center();
        }
        if (was.has('horn') && !r.pressed.has('horn') && pad.tone) { releaseTone(pad.tone); pad.tone = null; }
        pad.actions = new Set(r.pressed);
    }
    const padStart = () => {
        main.dataset.gamepad = 'true';
        if (!pad.loop) { pad.latched = false; pad.down.clear(); pad.loop = requestAnimationFrame(padPoll); }   // a fresh pad has nothing to undo
    };
    window.addEventListener('gamepadconnected', padStart);
    window.addEventListener('gamepaddisconnected', () => {
        pad.reset();
        pad.down.clear();
        if (![...(navigator.getGamepads ? navigator.getGamepads() : [])].some((g) => g && g.connected)) {
            cancelAnimationFrame(pad.loop); pad.loop = 0; delete main.dataset.gamepad;
        }
    });
    if ([...(navigator.getGamepads ? navigator.getGamepads() : [])].some((g) => g && g.connected)) padStart();

    // ── One-shot controls ─────────────────────────────────────────────────────────────────────────────
    /** At most one send per HOLD_MS while a slider moves; the last value is always sent. */
    function throttled(fn) {
        let last = 0; let timer = null; let pending = null;
        return (...args) => {
            pending = args;
            const wait = HOLD_MS - (Date.now() - last);
            if (wait <= 0) { last = Date.now(); fn(...pending); pending = null; return; }
            if (!timer) timer = setTimeout(() => { timer = null; last = Date.now(); if (pending) fn(...pending); pending = null; }, wait);
        };
    }
    // A slider whose profile asks for it (data-hold-repeat, 75-250 ms) sends its current value again as a new command
    // while the pointer holds it, and stops at once on release, cancel, a lost capture, blur, a hidden page or pagehide:
    // nothing is replayed from anywhere, and no command goes after release (2026-11-09, the LOOI head's short leases).
    const repeats = new Set();
    $$('[data-actuator]').forEach((el) => {
        let lastSent = 0;
        const sendNow = () => { lastSent = Date.now(); send('actuator', { name: el.dataset.actuator, value: Number(el.value) }); };
        const push = throttled(sendNow);
        el.addEventListener('input', push);
        const every = Number(el.dataset.holdRepeat) || 0;
        if (!every) return;
        let timer = null;
        const stop = () => { if (timer) { clearInterval(timer); timer = null; } repeats.delete(stop); };
        el.addEventListener('pointerdown', (e) => {
            if (el.disabled) return;
            try { el.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            stop();
            timer = setInterval(() => { if (!el.isConnected || el.disabled) return stop(); if (Date.now() - lastSent >= every - 5) sendNow(); }, every);
            repeats.add(stop);
        });
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, stop);
    });
    // Controls v2: a slider says its value and fills its track to it (--p); − and + beside it step it a tenth of its
    // range, the same input a drag makes, so the same command goes (and the same throttle holds).
    const fmt = (v) => (Math.abs(v) >= 10 ? String(Math.round(v)) : String(Math.round(v * 100) / 100));
    $$('input[type="range"][data-actuator]').forEach((el) => {
        const out = document.querySelector(`[data-value-of="${CSS.escape(el.dataset.actuator)}"]`);
        const paint = () => { const lo = Number(el.min), hi = Number(el.max), v = Number(el.value); el.style.setProperty('--p', `${((v - lo) / ((hi - lo) || 1)) * 100}%`); if (out) out.textContent = fmt(v); };
        el.addEventListener('input', paint);
        el.addEventListener('change', paint);
        paint();
    });
    $$('[data-step-for]').forEach((b) => b.addEventListener('click', () => {
        const el = document.querySelector(`input[data-actuator="${CSS.escape(b.dataset.stepFor)}"]`);
        if (!el || el.disabled) return;
        const lo = Number(el.min), hi = Number(el.max);
        el.value = String(Math.min(hi, Math.max(lo, Number(el.value) + ((hi - lo) / 10) * Number(b.dataset.step))));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }));
    // ── Make your own controls: the Arrange editor and the Controls v2 store's one migration ─────────────
    // The panel is drawn with the person's ui.layout@1 on the server (never a flash of the default). Arrange
    // loads openvibe-shared/ov-arrange.js only when pressed; the editor works on these real parts. The old
    // browser store (ov-bot-pad-prefs: pad size, readouts) becomes a layout once, then goes.
    const arrangeData = () => {
        const el = document.getElementById('ov-arrange-data');
        if (!el) return null;
        try { return { el, data: JSON.parse(el.textContent) }; } catch { return null; }
    };
    (() => {
        let raw = null;
        try { raw = localStorage.getItem('ov-bot-pad-prefs'); if (raw != null) localStorage.removeItem('ov-bot-pad-prefs'); } catch { /* private mode */ }
        if (raw == null) return;
        const got = arrangeData();
        if (!got || got.data.layoutSource === 'account') return;
        let prefs = {};
        try { prefs = JSON.parse(raw) || {}; } catch { return; }
        const { data } = got;
        const set = (id, fn) => { const e = (data.layout.parts || []).find((p) => p.id === id); if (e) fn(e); };
        if (prefs.size === 'l') {
            const cols = data.catalog && data.catalog.grid ? data.catalog.grid.columns[data.device] : 4;
            const stick = (data.layout.parts || []).find((p) => p.id === 'stick');
            if (stick && stick.place && stick.place.x != null) {
                stick.place.w = Math.min(3, cols); stick.place.h = 3;
                stick.place.x = Math.max(0, Math.min(stick.place.x, cols - stick.place.w));
            }
        }
        if (prefs.readouts === 'off') for (const id of ['battery', 'latency', 'telemetry']) set(id, (p) => { p.visible = false; });
        got.el.textContent = JSON.stringify(data);
        // Put it on this page's already-rendered parts too, so the person sees their old arrangement at once.
        const surfaceEl = document.querySelector('#panel .widgets[data-ov-surface]') || document.querySelector('#panel .bot-overlay[data-ov-surface]');
        if (surfaceEl && data.surface === 'bot.controls') {
            const cols = data.catalog && data.catalog.grid ? data.catalog.grid.columns[data.device] : 4;
            const cell = data.catalog && data.catalog.grid ? data.catalog.grid.cell_px[data.device] : 64;
            surfaceEl.setAttribute('data-ov-arranged', 'true');
            surfaceEl.style.setProperty('--ov-cols', String(cols));
            surfaceEl.style.setProperty('--ov-cell', `${cell}px`);
            surfaceEl.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
            surfaceEl.style.gridAutoRows = `minmax(${cell}px, auto)`;
        }
        for (const e of data.layout.parts || []) {
            const el = document.querySelector(`[data-ov-part="${CSS.escape(e.id)}"]`);
            if (!el) continue;
            if (e.place && e.place.x != null) { el.style.gridColumn = `${e.place.x + 1} / span ${e.place.w}`; el.style.gridRow = `${e.place.y + 1} / span ${e.place.h}`; }
            el.hidden = e.visible === false;
        }
        if (data.signedIn && data.save) {
            fetch(data.save, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ surface: data.surface, device: data.device, catalog: data.catalog, layout: data.layout }) }).catch(() => {});
        }
    })();

    (() => {
        const btn = document.querySelector('[data-arrange]');
        if (!btn) return;
        let opening = false;
        let saved = false;
        const post = async (url, body) => {
            const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error((out.reasons && out.reasons[0]) || out.detail || 'That did not work.');
            return out;
        };
        const launch = () => {
            const got = arrangeData();
            if (!got || !window.OVArrange) { opening = false; return; }
            const { data } = got;
            const surfaceEl = document.querySelector('#panel .widgets[data-ov-surface]') || document.querySelector('#panel .bot-overlay[data-ov-surface]') || document.querySelector('#panel .bot-compact[data-ov-surface]');
            if (!surfaceEl) { opening = false; return; }
            // Every Save, Reset and Share the editor is waiting on, not only the latest: when each ends the editor
            // marks itself saved or says "Shared", so a shared layout read meanwhile is applied only after all of
            // them, and stays saveable and unannounced-over.
            const pending = new Set();
            const track = (run) => { pending.add(run); const clear = () => { pending.delete(run); }; run.then(clear, clear); return run; };
            // The SDK's rules, as the server reads them: a hidden part covers nothing, and a layout whose every part is
            // hidden is still a layout. Without the SDK core the editor's fallback would count hidden parts as covering,
            // so each hidden part is checked in its own rows (or its own place on its edge), past everything else: it
            // keeps every other check and covers nothing. The editor's own Save and Share use the same check as the
            // preview, so a layout that opened can be saved.
            const uncovering = (layout) => {
                const parts = Array.isArray(layout && layout.parts) ? layout.parts : null;
                if (!parts) return layout;
                const int = (n) => Number.isInteger(n) && n >= 0;
                let row = 0, order = 0;
                for (const p of parts) {
                    const at = p && p.place;
                    if (at && !at.dock && int(at.y) && int(at.h)) row = Math.max(row, at.y + at.h);
                    if (at && at.dock && int(at.order)) order = Math.max(order, at.order + 1);
                }
                return { ...layout, parts: parts.map((p) => {
                    const at = p && p.visible === false && p.place;
                    if (!at) return p;
                    if (at.dock) { if (!int(at.order)) return p; const place = { ...at, order }; order += 1; return { ...p, place }; }
                    if (!int(at.y) || !int(at.h) || at.h < 1) return p;
                    const place = { ...at, y: row }; row += at.h; return { ...p, place };
                }) };
            };
            const rules = (catalog, layout, device) => {
                const core = window.OVArrangeCore || (window.OVArrange && window.OVArrange.core);
                return core && typeof core.validate === 'function' ? core.validate(catalog, layout, device)
                    : window.OVArrange.validate(catalog, uncovering(layout));
            };
            window.ovArrange = window.OVArrange.open({
                surface: surfaceEl, catalog: data.catalog, layout: data.layout, device: data.device, validate: rules,
                defaults: () => data.defaultLayout && JSON.parse(JSON.stringify(data.defaultLayout)),
                onSave: (layout) => track((async () => {
                    const out = await post(data.save, { surface: data.surface, device: data.device, catalog: data.catalog, layout });
                    data.layout = layout; got.el.textContent = JSON.stringify(data); saved = true;
                    return out;
                })()),
                onAsk: async (words, request) => post(data.suggest, { surface: data.surface, device: data.device, words, layout: request.layout, catalog: data.catalog }),
                onShare: (layout) => track((async () => {
                    const out = await post(data.share, { surface: data.surface, device: data.device, catalog: data.catalog, layout });
                    data.layout = layout; got.el.textContent = JSON.stringify(data); saved = true;
                    return out;
                })()),
                onReset: () => track((async () => {
                    const out = await post(data.reset, { surface: data.surface, device: data.device });
                    data.layout = window.ovArrange.layout(); data.layoutSource = 'default'; got.el.textContent = JSON.stringify(data); saved = true;
                    return out;
                })()),
                onClose: () => { opening = false; if (saved) setTimeout(() => location.reload(), 60); },
                confirm: () => true,
            });
            // The parts palette has one optional part here: Stop. It is off until a person adds it, and it is
            // just a plain button that sends the robot's own Stop (halt). The editor's Save keeps the change.
            const bar = document.querySelector('.ov-arrange-bar .ov-arrange-actions');
            const editorial = window.ovArrange;
            if (bar && editorial && data.surface === 'bot.controls' && data.gallery && data.openShared) {
                const tools = document.createElement('details');
                tools.className = 'bot-layout-links';
                tools.innerHTML = '<summary>Layouts</summary><a target="_blank" rel="noopener noreferrer">Browse control layouts</a><form><label>Shared layout link<input type="url" required autocomplete="off" placeholder="Paste a Network layout link"></label><button type="submit" class="ovk-btn ovk-btn--quiet">Open in editor</button></form><span role="status"></span>';
                tools.querySelector('a').href = data.gallery;
                bar.before(tools);
                const form = tools.querySelector('form'), input = form.querySelector('input'), open = form.querySelector('button'), status = tools.querySelector('[role=status]');
                form.addEventListener('submit', async (event) => {
                    event.preventDefault();
                    if (open.disabled) return;
                    const before = editorial.layout();
                    open.disabled = true; status.textContent = 'Opening layout…';
                    try {
                        const out = await post(data.openShared, { link: input.value.trim(), device: data.device });
                        if (pending.size) status.textContent = 'Waiting for Save, Reset or Share to finish…';
                        // A macrotask after they settle, so the editor's own "Saved" or "Shared" step has run first.
                        while (pending.size) { await Promise.allSettled([...pending]); await new Promise((done) => setTimeout(done, 0)); }
                        if (!tools.isConnected || window.ovArrange !== editorial) return;
                        if (JSON.stringify(before) !== JSON.stringify(editorial.layout())) throw new Error('The arrangement changed. Open the link again to replace it.');
                        // Borrow appearance only, not the author, sharing policy, key bindings or gamepad bindings.
                        const parts = new Map(out.parts.map((p) => [p.id, p]));
                        const preview = { ...before, parts: before.parts.map((p) => {
                            const source = parts.get(p.id);
                            return source ? { ...p, place: source.place, style: source.style, visible: source.visible !== false } : { ...p, visible: false };
                        }) };
                        const valid = rules(data.catalog, preview, data.device);
                        if (!valid.ok) throw new Error('This layout is not for this panel and device.');
                        editorial.apply(preview);
                        // A share link made before this is for the arrangement it replaced.
                        for (const box of document.querySelectorAll('.ov-arrange-bar .ov-arrange-share')) box.remove();
                        bar.querySelector('[data-save]').disabled = false;
                        const stop = bar.querySelector('[data-add-stop]');
                        if (stop) { stop.disabled = preview.parts.some((p) => p.id === 'stop' && p.visible !== false); stop.textContent = stop.disabled ? 'Stop added' : 'Add Stop'; }
                        const said = bar.closest('.ov-arrange-bar') && bar.closest('.ov-arrange-bar').querySelector('[data-status]');
                        if (said) { said.textContent = 'Shared layout open. Save to keep it.'; delete said.dataset.tone; }
                        status.textContent = 'Open in the editor. Save to keep it.';
                    } catch (err) { status.textContent = err.message || 'Could not open the layout.'; }
                    finally { open.disabled = false; }
                });
            }
            if (bar && editorial && (data.catalog.parts || []).some((p) => p.id === 'stop')) {
                const add = document.createElement('button');
                add.type = 'button'; add.className = 'ovk-btn ovk-btn--quiet'; add.dataset.addStop = 'true';
                const sync = () => {
                    const part = (editorial.layout().parts || []).find((p) => p.id === 'stop');
                    const on = !!(part && part.visible !== false);
                    add.textContent = on ? 'Stop added' : 'Add Stop';
                    add.disabled = on;
                };
                add.addEventListener('click', () => {
                    const layout = editorial.layout();
                    const part = (layout.parts || []).find((p) => p.id === 'stop');
                    if (!part) return;
                    part.visible = true;
                    editorial.apply(layout);
                    sync();
                    const save = document.querySelector('.ov-arrange-bar [data-save]');
                    if (save) { save.disabled = false; save.click(); }
                });
                bar.insertBefore(add, bar.firstChild);
                sync();
            }
        };
        btn.addEventListener('click', () => {
            if (opening) return;
            opening = true;
            if (window.OVArrange) return launch();
            const src = btn.dataset.arrangeSrc;
            if (!src) { opening = false; return; }
            const sc = document.createElement('script');
            sc.src = src; sc.async = true;
            sc.onload = launch;
            sc.onerror = () => { opening = false; };
            document.head.appendChild(sc);
        });
    })();
    const stopRepeats = () => { [...repeats].forEach((s) => s()); };
    window.addEventListener('blur', stopRepeats);
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopRepeats(); });
    window.addEventListener('pagehide', stopRepeats);
    window.addEventListener('ov-bot-release-all', stopRepeats);
    const rgb = (hex) => ({ r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16) });
    // RGB lights: the panel's swatches and Off, and the overlay's bulb (white or off). What this page last sent is what
    // they show; the robot reports no colour.
    const lightsShown = new Map();   // actuator name → the hex last sent, or null for off
    function paintLights(name) {
        const hex = lightsShown.get(name) || null;
        for (const b of $$('[data-rgb-set]')) if (b.dataset.rgbSet === name) b.setAttribute('aria-pressed', String(b.dataset.color === hex));
        for (const b of $$('[data-rgb-flip]')) {
            if (b.dataset.rgbFlip !== name) continue;
            b.setAttribute('aria-pressed', String(!!hex));
            b.setAttribute('aria-label', hex ? 'Lights: on. Turn them off' : 'Lights: off. Turn them on');
            b.title = hex ? 'Lights: on' : 'Lights: off';
        }
    }
    function setLights(name, hex) {
        if (!send('actuator', { name, value: hex ? rgb(hex) : null })) return;
        lightsShown.set(name, hex);
        paintLights(name);
    }
    $$('[data-rgb-set]').forEach((el) => el.addEventListener('click', () => setLights(el.dataset.rgbSet, el.dataset.color)));
    $$('[data-rgb-off]').forEach((el) => el.addEventListener('click', () => setLights(el.dataset.rgbOff, null)));
    $$('[data-rgb-flip]').forEach((el) => el.addEventListener('click', () => setLights(el.dataset.rgbFlip, lightsShown.get(el.dataset.rgbFlip) ? null : '#ffffff')));
    $$('[data-bool]').forEach((el) => el.addEventListener('change', () => send('actuator', { name: el.dataset.bool, value: el.checked })));

    // ── LOOI headlights ───────────────────────────────────────────────────────────────────────────────
    // The driver's telemetry is the truth: sensors.p7_headlight {commanded, pending, physical_state_verified}.
    // A press sends the opposite explicit state; Unknown offers Turn on and Turn off. The pending state is shown
    // until telemetry says it settled, and a refusal never changes the displayed state.
    const headlightEl = $('[data-headlight]');
    const headlightIds = new Set();
    const hl = { commanded: null, pending: false, verified: false, target: null, choices: false, timer: null };
    const hlStateEl = headlightEl && $('[data-headlight-state]', headlightEl);
    const hlToggle = headlightEl && $('[data-headlight-toggle]', headlightEl);
    const hlChoices = headlightEl && $('[data-headlight-choices]', headlightEl);
    const hlUnconfirmed = headlightEl && $('[data-headlight-unconfirmed]', headlightEl);
    const hlBadge = $('[data-headlight-note]');
    // Over a stream the control is drawn hidden (the embed starts as a watcher); the socket's `joined` frame says whether
    // this person may use it, and it shows or hides with that.
    const hlBox = headlightEl && (headlightEl.closest('[data-headlight-wrap]') || headlightEl);
    function hlNotice(text) {
        if (!hlBadge) return;
        hlBadge.textContent = text || '';
        hlBadge.hidden = !text;
    }
    function paintHeadlight() {
        if (!headlightEl || !hlStateEl) return;
        const on = hl.target != null ? hl.target : hl.commanded;
        const state = hl.pending
            ? (on === true ? 'Turning on…' : on === false ? 'Turning off…' : 'Unknown')
            : (hl.commanded === true ? 'On' : hl.commanded === false ? 'Off' : 'Unknown');
        hlStateEl.textContent = state;
        // The look follows the state (panel.css): on, off, unknown, or waiting for the robot.
        headlightEl.dataset.state = hl.pending ? 'pending' : hl.commanded === true ? 'on' : hl.commanded === false ? 'off' : 'unknown';
        if (hlUnconfirmed) hlUnconfirmed.hidden = hl.verified;
        const unknown = !hl.pending && hl.commanded === null;
        if (hlChoices) hlChoices.hidden = !(unknown && hl.choices);
        hlToggle.setAttribute('aria-expanded', String(!!(unknown && hl.choices)));
        hlToggle.setAttribute('aria-label', `Headlights: ${state}. ${hl.pending ? 'Waiting for the robot.' : unknown ? 'Choose Turn on or Turn off.' : `Press to turn ${hl.commanded ? 'off' : 'on'}.`}`);
        hlToggle.disabled = hl.pending;
    }
    function sendHeadlight(on) {
        if (hl.pending || !joined) return;
        hlNotice('');
        hl.pending = true;
        hl.target = on;
        hl.choices = false;
        paintHeadlight();
        const id = send('headlight', { on });
        if (!id) { hl.pending = false; hl.target = null; paintHeadlight(); return; }
        headlightIds.add(id);
        if (headlightIds.size > 100) headlightIds.delete(headlightIds.values().next().value);
        clearTimeout(hl.timer);
        // No automatic retry: if no telemetry arrives, stop claiming it is turning, and keep the state that was shown.
        hl.timer = setTimeout(() => { if (hl.pending) { hl.pending = false; hl.target = null; paintHeadlight(); } }, 2000);
    }
    function headlightAck(m) {
        clearTimeout(hl.timer);
        hl.timer = null;
        if (m.result === 'ack' && m.data && m.data.stage === 'headlight_pending' && m.data.admitted === true) {
            hlNotice('');
            if (!hl.pending) { hl.pending = true; paintHeadlight(); }
            return;
        }
        if (m.result === 'ack' && !m.data) {
            // An older/plain ack means accepted; keep the pending state only while telemetry may still arrive.
            hl.timer = setTimeout(() => { if (hl.pending) { hl.pending = false; hl.target = null; paintHeadlight(); } }, 2000);
            return;
        }
        if (m.result === 'ack' && m.data && m.data.stage === 'headlight_refused' && m.data.admitted === false) {
            hl.pending = false; hl.target = null;
            hlNotice('Busy, try again in a moment.');
            paintHeadlight();
            return;
        }
        if (m.result === 'nack') {
            hl.pending = false; hl.target = null;
            hlNotice(`The robot refused: ${m.reason || 'no reason given'}`);
            paintHeadlight();
            return;
        }
        if (m.result === 'refused') {
            hl.pending = false; hl.target = null;
            const busy = ['bot.headlight_busy', 'bot.cooldown', 'bot.command_pending'].includes(m.code);
            hlNotice(busy ? 'Busy, try again in a moment.' : (m.reason || 'It was refused.'));
            paintHeadlight();
            return;
        }
        if (m.result === 'expired') {
            hl.pending = false; hl.target = null;
            paintHeadlight();
        }
    }
    /** Paint the commanded/pending state from the driver's telemetry (the only state the robot actually reports). */
    function headlightTelemetry(sensors) {
        if (!headlightEl) return;
        const h = sensors && sensors.p7_headlight;
        if (!h || typeof h !== 'object') return;
        if (h.commanded === true || h.commanded === false || h.commanded === null) hl.commanded = h.commanded;
        hl.pending = h.pending === true;
        hl.verified = h.physical_state_verified === true;
        if (!hl.pending) {
            hl.target = null;
            clearTimeout(hl.timer);
            hl.timer = null;
        }
        paintHeadlight();
    }
    if (headlightEl) {
        hlToggle.addEventListener('click', () => {
            if (hl.pending) return;
            if (hl.commanded === null) {
                hl.choices = !hl.choices;
                paintHeadlight();
                if (hl.choices) {
                    const first = $('[data-headlight-on]', headlightEl);
                    if (first) first.focus();
                }
                return;
            }
            sendHeadlight(!hl.commanded);
        });
        $('[data-headlight-on]', headlightEl).addEventListener('click', () => sendHeadlight(true));
        $('[data-headlight-off]', headlightEl).addEventListener('click', () => sendHeadlight(false));
        paintHeadlight();
    }
    // ── The play-by-play (12-02, Maticus: "a little running play by play of robot actions at the top that the operator
    // can see or the owner can see … moderation on that too … easily time them out"). Bot sends it to the owner, Mods
    // and Operators only; the owner and Mods get Time out on each person's line. Names are set with textContent. ──────
    const pbpBox = $('[data-pbp]');
    const pbpList = pbpBox && $('[data-pbp-list]', pbpBox);
    let pbpLast = null;
    let pbpAt = 0;   // when the last frame came (the times count on from its `now`)
    const PBP_ROLE = { owner: 'Owner', mod: 'Mod', operator: 'Operator', queue: 'Turn', crowd: 'Crowd', chat: 'Chat', viewer: 'Viewer' };
    function pbpAgo(at, nowIso) {
        const ms = Math.max(0, (Date.parse(nowIso) || Date.now()) - Date.parse(at));
        if (!Number.isFinite(ms) || ms < 3000) return 'now';
        if (ms < 60000) return `${Math.round(ms / 1000)}s`;
        if (ms < 3600000) return `${Math.round(ms / 60000)}m`;
        return `${Math.round(ms / 3600000)}h`;
    }
    const canTimeOut = (e) => !!e.subject && e.role !== 'chat' && e.role !== 'owner'
        && (myRole === 'owner' || (myRole === 'mod' && e.role !== 'mod'));
    function closePbpMenus() { for (const m of $$('.pbp-menu', pbpBox || document)) m.remove(); for (const b of $$('[data-pbp-mod]', pbpBox || document)) b.setAttribute('aria-expanded', 'false'); }
    function openPbpMenu(btn, entry, out) {
        const open = btn.getAttribute('aria-expanded') === 'true';
        closePbpMenus();
        if (open) return;
        const menu = document.createElement('div');
        menu.className = 'pbp-menu';
        menu.setAttribute('role', 'menu');
        const opts = out ? [[0, 'End the time-out']] : [[1, '1 minute'], [10, '10 minutes'], [60, '1 hour']];
        for (const [minutes, label] of opts) {
            const b = document.createElement('button');
            b.type = 'button';
            b.setAttribute('role', 'menuitem');
            b.textContent = label;
            b.addEventListener('click', () => { raw({ type: 'moderate', id: newId(), subject: entry.subject, minutes }); b.disabled = true; });
            menu.append(b);
        }
        // Under its line, inside the list: never cut off by the list's scroll.
        btn.closest('.pbp-row, .ovfeed-item').append(menu);
        btn.setAttribute('aria-expanded', 'true');
        const first = menu.querySelector('button');
        if (first) first.focus();
    }
    document.addEventListener('click', (e) => { if (pbpBox && !e.target.closest('.pbp-menu, [data-pbp-mod]')) closePbpMenus(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePbpMenus(); });
    // Shared's live feed (ov-feed.js, plan 5.1) when the page has it: rows kept by id, new ones slide in, a repeat's ×N
    // counts up, the times move on. Without it, the list is painted again from each frame (below).
    let pbpFeed = null;
    let pbpTimeouts = {};
    let pbpOpenFor = null;
    function decoratePbp() {
        return (e, extra, row) => {
            const timeouts = pbpTimeouts;
            const openFor = pbpOpenFor;
            extra.textContent = '';
            row.classList.toggle('is-out', !!(e.subject && timeouts[e.subject]));
            if (e.role && PBP_ROLE[e.role]) {
                const chip = document.createElement('span');
                chip.className = 'pbp-role';
                chip.dataset.role = e.role;
                chip.textContent = PBP_ROLE[e.role];
                extra.append(chip);
            }
            if (e.subject && timeouts[e.subject] && !canTimeOut(e)) {
                const out = document.createElement('span');
                out.className = 'pbp-out';
                out.textContent = 'Timed out';
                extra.append(out);
            }
            if (canTimeOut(e)) {
                const mod = document.createElement('button');
                mod.type = 'button';
                mod.className = 'pbp-mod';
                mod.dataset.pbpMod = String(e.id);
                mod.setAttribute('aria-haspopup', 'menu');
                mod.setAttribute('aria-expanded', 'false');
                mod.title = `Time out ${e.name || 'this person'}`;
                mod.textContent = timeouts[e.subject] ? 'Timed out' : 'Time out';
                if (timeouts[e.subject]) mod.dataset.out = 'true';
                mod.addEventListener('click', (ev) => { ev.stopPropagation(); openPbpMenu(mod, e, !!timeouts[e.subject]); });
                extra.append(mod);
                if (openFor === String(e.id)) setTimeout(() => openPbpMenu(mod, e, !!timeouts[e.subject]), 0);
            }
        };
    }
    function paintPlayByPlay(frame) {
        if (!pbpBox || !pbpList) return;
        pbpLast = frame;
        const entries = Array.isArray(frame.entries) ? frame.entries : [];
        const timeouts = frame.timeouts || {};
        pbpBox.hidden = false;
        if (window.OVFeed) {
            pbpOpenFor = (() => { const b = $('[data-pbp-mod][aria-expanded="true"]', pbpBox); return b ? b.dataset.pbpMod : null; })();
            pbpTimeouts = timeouts;
            if (!pbpFeed) pbpFeed = window.OVFeed.mount(pbpList, { empty: 'Nothing yet. Every drive, look, light and turn shows here as it happens.', max: 60, decorate: decoratePbp() });
            pbpFeed.set(entries.map((e) => ({ ...e, who: e.name || 'Someone', what: e.what, count: e.count })), { now: frame.now });
            return;
        }
        // A menu open on a line stays open while the list refreshes under it.
        const openFor = (() => { const b = $('[data-pbp-mod][aria-expanded="true"]', pbpBox); return b ? b.dataset.pbpMod : null; })();
        pbpList.textContent = '';
        if (!entries.length) {
            const li = document.createElement('li');
            li.className = 'pbp-empty';
            li.textContent = 'Nothing yet. Every drive, look, light and turn shows here as it happens.';
            pbpList.append(li);
            return;
        }
        for (const e of entries) {
            const li = document.createElement('li');
            li.className = 'pbp-row';
            if (e.subject && timeouts[e.subject]) li.classList.add('is-out');
            const when = document.createElement('time');
            when.className = 'pbp-when';
            when.dateTime = e.at;
            when.textContent = pbpAgo(e.at, frame.now);
            const who = document.createElement('b');
            who.className = 'pbp-who';
            who.textContent = e.name || 'Someone';
            const what = document.createElement('span');
            what.className = 'pbp-what';
            what.textContent = e.what + (e.count > 1 ? ` ×${e.count}` : '');
            li.append(when, who, what);
            if (e.role && PBP_ROLE[e.role]) {
                const chip = document.createElement('span');
                chip.className = 'pbp-role';
                chip.dataset.role = e.role;
                chip.textContent = PBP_ROLE[e.role];
                li.append(chip);
            }
            if (e.subject && timeouts[e.subject] && !canTimeOut(e)) {
                const out = document.createElement('span');
                out.className = 'pbp-out';
                out.textContent = 'Timed out';
                li.append(out);
            }
            if (canTimeOut(e)) {
                const mod = document.createElement('button');
                mod.type = 'button';
                mod.className = 'pbp-mod';
                mod.dataset.pbpMod = String(e.id);
                mod.setAttribute('aria-haspopup', 'menu');
                mod.setAttribute('aria-expanded', 'false');
                mod.title = `Time out ${e.name || 'this person'}`;
                mod.textContent = timeouts[e.subject] ? 'Timed out' : 'Time out';
                if (timeouts[e.subject]) mod.dataset.out = 'true';
                mod.addEventListener('click', (ev) => { ev.stopPropagation(); openPbpMenu(mod, e, !!timeouts[e.subject]); });
                li.append(mod);
                if (openFor === String(e.id)) setTimeout(() => openPbpMenu(mod, e, !!timeouts[e.subject]), 0);
            }
            pbpList.append(li);
        }
    }
    // "now", "5s", "2m": the times move on between frames.
    setInterval(() => {
        if (!pbpLast || !pbpBox || pbpBox.hidden || $('.pbp-menu', pbpBox)) return;
        const frame = pbpLast;
        paintPlayByPlay({ ...frame, now: new Date((Date.parse(frame.now) || Date.now()) + (Date.now() - pbpAt)).toISOString() });
        pbpLast = frame;
    }, 5000);

    // ── Operators (Maticus's 2026-11-12 LOOI spec) ──────────────────────────────────────────────────
    // The server draws the roster. This keeps it current from `operators_state` (Bot's own stamps for activity),
    // sends a toggle / sole / role, and shows the refusal in the same notice line as a command's.
    const opsCard = $('[data-operators]');
    const opsNames = new Map();
    if (opsCard) for (const row of $$('[data-operator-subject]', opsCard)) opsNames.set(row.dataset.operatorSubject, row.dataset.operatorName || row.dataset.operatorSubject);
    const ops = { sole: null, members: [], activity: {}, viewers: 0, now: null };
    function opsName(subject) {
        if (!subject) return 'that person';
        return opsNames.get(subject) || String(subject).slice(0, 14);
    }
    const OPS_CHANNEL = { drive: 'Drive', head: 'Head', lights: 'Lights', button: 'Button', say: 'Say', display: 'Display', ptz: 'Camera' };
    const OPS_ROLE = { owner: 'OWNER · YOU', mod: 'MOD', operator: 'OPERATOR', viewer: 'VIEWER' };
    function opsAgo(at) {
        const then = Date.parse(at);
        const now = Date.parse(ops.now) || Date.now();
        if (!Number.isFinite(then)) return 'just now';
        const ms = Math.max(0, now - then);
        if (ms < 1000) return 'just now';
        if (ms < 60000) return `${Math.round(ms / 1000)}s ago`;
        if (ms < 3600000) return `${Math.round(ms / 60000)}m ago`;
        return `${Math.round(ms / 3600000)}h ago`;
    }
    const opsFresh = (rec, channel) => {
        if (!rec || !rec[`${channel}_at`]) return false;
        const then = Date.parse(rec[`${channel}_at`]);
        const now = Date.parse(ops.now) || Date.now();
        return Number.isFinite(then) && now - then < 1500;
    };
    function opsSend(action, fields) {
        if (!joined) { notice('Join the robot first.'); return; }
        raw({ type: 'operators', action, ...fields });
    }
    function paintOperators(state, keepNow = false) {
        if (!opsCard || !state) return;
        ops.sole = state.sole || null;
        ops.members = state.members || [];
        ops.activity = state.activity || {};
        ops.viewers = state.viewers || 0;
        if (!keepNow) ops.now = state.now || new Date().toISOString();
        const mode = $('[data-operators-mode]', opsCard);
        if (mode) mode.textContent = ops.sole ? `Sole: ${opsName(ops.sole.subject)}` : 'Everyone';
        const clear = $('[data-operators-clear]', opsCard);
        if (clear) clear.hidden = !ops.sole;
        for (const p of $$('.ops-viewers .pill', opsCard)) if (/watching/.test(p.textContent)) p.textContent = `${ops.viewers} watching`;
        for (const m of ops.members) {
            const row = $(`[data-operator-subject="${CSS.escape(m.subject)}"]`, opsCard);
            if (!row) continue;
            row.dataset.operatorRole = m.role;
            row.dataset.operatorEnabled = String(m.enabled !== false);
            row.dataset.operatorName = opsNames.get(m.subject) || row.dataset.operatorName || m.subject;
            row.classList.remove('ops-owner', 'ops-mod', 'ops-operator', 'ops-viewer');
            row.classList.add(`ops-${m.role}`);
            const tag = $('[data-operator-role-tag]', row);
            if (tag) tag.textContent = m.role === 'owner' ? (row.dataset.operatorYou === 'true' ? 'OWNER · YOU' : 'OWNER') : (OPS_ROLE[m.role] || m.role);
            const sub = $('[data-operator-sub]', row);
            if (sub) sub.textContent = m.role === 'owner'
                ? 'Always has override.'
                : m.role === 'mod'
                    ? 'Can switch Operators on or off and give or clear sole control. Cannot change speed, mode, or Viewer access, or promote Mods.'
                    : 'Can drive and tilt the head while switched on.';
            const rec = ops.activity[m.subject];
            const active = m.enabled !== false && (opsFresh(rec, 'drive') || opsFresh(rec, 'head'));
            row.classList.toggle('is-live', active);
            const live = $('[data-operator-activity]', row);
            if (live) live.hidden = !active;
            const last = $('[data-operator-last]', row);
            if (last) last.textContent = rec && rec.last ? `${OPS_CHANNEL[rec.last.channel] || 'Control'} · ${opsAgo(rec.last.at)}${rec.last.channel === 'lights' ? ' · non-motion' : ''}` : 'No command yet';
            const head = $('[data-operator-head]', row);
            if (head) head.textContent = opsFresh(rec, 'head') ? 'Head active' : 'Head idle';
            const toggle = $('[data-operator-toggle]', row);
            if (toggle) {
                toggle.checked = m.enabled !== false;
                const can = m.role !== 'owner' && (myRole === 'owner' || (myRole === 'mod' && m.role === 'operator'));
                toggle.disabled = !can;
            }
            const soleBtn = $('[data-operator-sole]', row);
            if (soleBtn) {
                const active = !!(ops.sole && ops.sole.subject === m.subject);
                soleBtn.dataset.soleActive = active ? 'true' : 'false';
                soleBtn.textContent = active ? 'Sole · on' : 'Sole control';
                soleBtn.hidden = !(myRole === 'owner' || myRole === 'mod');
                soleBtn.disabled = m.enabled === false;
            }
            const roleBtn = $('[data-operator-role]', row);
            if (roleBtn) {
                roleBtn.hidden = !(myRole === 'owner' && (m.role === 'operator' || m.role === 'mod'));
                roleBtn.dataset.operatorRoleSet = m.role === 'operator' ? 'mod' : 'operator';
                roleBtn.textContent = m.role === 'operator' ? 'Make Mod' : 'Make Operator';
            }
        }
        // The robot's own view, while it is fresh: one quiet line under the roster. Text only, never markup.
        const robotLine = $('[data-operators-robot]', opsCard);
        if (robotLine) {
            const nowMs = Date.parse(ops.now) || Date.now();
            let view = null;
            for (const m of ops.members) {
                const rec = ops.activity[m.subject];
                const last = rec && rec.last;
                if (!last || last.source !== 'robot') continue;
                const at = Date.parse(last.at);
                if (!Number.isFinite(at) || nowMs - at >= 5000) continue;
                if (!view || at > view.at) view = { at, last, name: opsName(m.subject) };
            }
            const channel = view && ['drive', 'head', 'lights'].includes(view.last.channel) ? view.last.channel : null;
            robotLine.textContent = view && channel ? `The robot follows: ${view.name} (${channel})` : '';
            robotLine.hidden = !robotLine.textContent;
        }
    }
    // Crowd control's card (bot.crowd-tick@1): how many steer, the style, and the pull as a dot in a pad (right is
    // steer, up is forward). Two seconds after the last tick the card says nobody is steering: an idle crowd sends none.
    const CROWD_STYLE = { tug: 'tug-of-war', last: 'last input wins', mixed: 'mixed' };
    let crowdHide = 0;
    function crowdWords(pull) {
        // Right is a right turn: steer +, or rotation − (counter-clockwise is +); a sideways pull counts as a turn here.
        const fwd = Number(pull.throttle ?? pull.x ?? 0);
        const turn = pull.steer != null ? Number(pull.steer) : pull.rotation != null ? -Number(pull.rotation) : -Number(pull.y ?? 0);
        const parts = [];
        if (fwd > 0.15) parts.push('forward'); else if (fwd < -0.15) parts.push('back');
        if (turn > 0.15) parts.push('right'); else if (turn < -0.15) parts.push('left');
        return { fwd, turn, words: parts.length ? `pulling ${parts.join(' and ')}` : 'holding still' };
    }
    function paintCrowd(tick) {
        const card = $('[data-operators-crowd]');
        if (!card) return;
        const people = $('[data-crowd-people]', card);
        const what = $('[data-crowd-what]', card);
        const dot = $('.crowd-dot', card);
        clearTimeout(crowdHide);
        if (!tick) {
            card.dataset.idle = 'true'; card.dataset.paused = 'false';
            if (people) people.textContent = '0';
            if (what) what.textContent = 'Nobody is steering';
            if (dot) { dot.style.setProperty('--x', '0'); dot.style.setProperty('--y', '0'); }
            return;
        }
        const { fwd, turn, words } = crowdWords(tick.pull || {});
        if (dot) { dot.style.setProperty('--x', String(Math.max(-1, Math.min(1, turn)))); dot.style.setProperty('--y', String(Math.max(-1, Math.min(1, fwd)))); }
        const who = { owner: 'the owner', mod: 'a Mod', operator: 'an Operator' };
        const driver = tick.override && (myRole === tick.override.role && tick.override.role === 'owner' ? 'you drive' : `${who[tick.override.role] || 'someone'} drives`);
        if (people) people.textContent = String(tick.people);
        if (what) what.textContent = tick.paused && driver
            ? `steering · waiting while ${driver}`
            : `steering · ${words} · ${CROWD_STYLE[tick.style] || tick.style}`;
        card.dataset.idle = 'false';
        card.dataset.paused = tick.paused ? 'true' : 'false';
        crowdHide = setTimeout(() => paintCrowd(null), 2000);
        loadCrowdWho();
    }
    // The owner and Mods: "Guests steer" (off by default and again whenever the robot connects; POST …/crowd/guests).
    function paintGuestSwitch(body) {
        const sw = $('[data-crowd-guests]');
        if (!sw || !body) return;
        const on = !!body.guests;
        sw.setAttribute('aria-pressed', on ? 'true' : 'false');
        sw.textContent = on ? 'Guests steer: on' : 'Guests steer: off';
        sw.disabled = body.embed_public === false;
        sw.title = body.embed_public === false ? 'Turn on the public panel first: guests steer from it' : 'Let people who are not signed in steer with the crowd';
    }
    {
        const sw = $('[data-crowd-guests]');
        if (sw) {
            sw.addEventListener('click', async () => {
                const on = sw.getAttribute('aria-pressed') !== 'true';
                sw.disabled = true;
                try {
                    const r = await fetch(`/panel/${encodeURIComponent(ROBOT_ID)}/crowd/guests`, { method: 'POST', credentials: 'same-origin',
                        headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ on }) });
                    const b = await r.json().catch(() => ({}));
                    if (!r.ok) notice(b.detail || 'That did not work. Try again.');
                    else { paintGuestSwitch({ guests: b.guests, embed_public: true }); notice(b.guests ? 'Guests can steer with the crowd until the robot reconnects' : 'Only people signed in steer now'); }
                } catch { notice('That did not work. Try again.'); } finally { sw.disabled = false; }
            });
            setTimeout(() => loadCrowdWho(true), 0);
        }
    }
    // The owner and Mods: who is steering, each with Kick (GET /panel/:id/crowd, POST …/kick; the tick names no one).
    // Asked at most every 3 s, and only while the crowd sends ticks.
    let crowdWhoAt = 0, crowdWhoBusy = false;
    async function loadCrowdWho(force = false) {
        const list = $('[data-crowd-who]');
        if (!list || crowdWhoBusy || (!force && Date.now() - crowdWhoAt < 3000)) return;
        crowdWhoBusy = true; crowdWhoAt = Date.now();
        try {
            const r = await fetch(`/panel/${encodeURIComponent(ROBOT_ID)}/crowd`, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
            if (!r.ok) return;
            const body = (await r.json()) || {};
            const people = body.people || [];
            paintGuestSwitch(body);
            list.textContent = '';
            for (const p of people.slice(0, 12)) {
                const li = document.createElement('li'); li.className = 'crowd-person';
                const who = document.createElement('span'); who.className = 'crowd-person-name';
                who.textContent = p.name ? (p.username ? `${p.name} (@${p.username})` : p.name) : 'Someone';
                const when = document.createElement('span'); when.className = 'crowd-person-when';
                when.textContent = p.seconds_ago < 2 ? 'steering now' : `${p.seconds_ago}s ago`;
                const kick = document.createElement('button'); kick.type = 'button'; kick.className = 'crowd-kick';
                kick.textContent = 'Kick 10 min';
                kick.setAttribute('aria-label', `Take ${who.textContent} out of the crowd for 10 minutes`);
                kick.addEventListener('click', async () => {
                    kick.disabled = true;
                    try {
                        const k = await fetch(`/panel/${encodeURIComponent(ROBOT_ID)}/crowd/kick`, { method: 'POST', credentials: 'same-origin',
                            headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ subject: p.subject, minutes: 10 }) });
                        notice(k.ok ? `${who.textContent} is out of the crowd for 10 minutes` : 'That did not work. Try again.');
                    } catch { notice('That did not work. Try again.'); }
                    loadCrowdWho(true);
                });
                li.append(who, when, kick);
                list.append(li);
            }
            list.hidden = !people.length;
        } catch { /* the card stays as it was */ } finally { crowdWhoBusy = false; }
    }
    if (opsCard) {
        // Age "1s ago" and the Live badge even when no new command arrives (both are read from Bot's stamp).
        setInterval(() => { if (joined) { ops.now = new Date().toISOString(); paintOperators(ops, true); } }, 1000);
        opsCard.addEventListener('click', (e) => {
            const btn = e.target.closest && e.target.closest('button');
            if (!btn) return;
            if (btn.matches('[data-operators-clear]')) { opsSend('sole', { subject: null }); return; }
            const soleBtn = btn.closest('[data-operator-sole]');
            if (soleBtn) { opsSend('sole', { subject: soleBtn.dataset.soleActive === 'true' ? null : soleBtn.dataset.operatorSole }); return; }
            const roleBtn = btn.closest('[data-operator-role]');
            if (roleBtn) { opsSend('role', { subject: roleBtn.dataset.subject, role: roleBtn.dataset.operatorRoleSet }); return; }
        });
        opsCard.addEventListener('change', (e) => {
            const toggle = e.target.closest && e.target.closest('[data-operator-toggle]');
            if (toggle) opsSend('toggle', { subject: toggle.dataset.subject, on: toggle.checked });
        });
    }

    $$('form[data-say]').forEach((f) => f.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = f.elements.text.value.trim();
        if (text && send('say', { text })) f.elements.text.value = '';
    }));
    $$('form[data-display]').forEach((f) => f.addEventListener('submit', (e) => {
        e.preventDefault();
        const face = f.elements.face ? f.elements.face.value : '';
        const text = f.elements.text ? f.elements.text.value.trim() : '';
        if (face) send('display', { face });
        else if (text) send('display', { text });
    }));

    // Each camera tile takes its camera's shape (CSSOM, so the CSP's no-inline rule holds).
    for (const cam of $$('[data-resolution]')) {
        const [w, h] = cam.dataset.resolution.split('x').map(Number);
        const screen = $('[data-camera-screen]', cam);
        if (w > 0 && h > 0 && screen) screen.style.aspectRatio = `${w} / ${h}`;
    }
    for (const screen of $$('[data-video-click]')) screen.addEventListener('click', (e) => {
        if (!joined || !allowed.includes('point')) return;
        const box = screen.getBoundingClientRect();
        const video = $('video', screen);
        let left = box.left; let top = box.top; let width = box.width; let height = box.height;
        // object-fit: contain leaves letterboxing. The command coordinates name the displayed pixels.
        if (video && !video.hidden && video.videoWidth && video.videoHeight) {
            const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
            width = video.videoWidth * scale; height = video.videoHeight * scale;
            left += (box.width - width) / 2; top += (box.height - height) / 2;
        }
        if (!width || !height || e.clientX < left || e.clientX > left + width || e.clientY < top || e.clientY > top + height) return;
        send('point', { x: (e.clientX - left) / width, y: (e.clientY - top) / height });
    });

    // A press on a control that is still locked, by someone who may take the controls here, asks for them as Drive does
    // (the locked control dims with a lock; public/panel.css). Their next press drives.
    main.addEventListener('pointerdown', (e) => {
        if (!watcher || driving) return;
        const t = e.target && e.target.closest ? e.target.closest('[data-command], .bot-stick, .bot-slider') : null;
        if (!t || (e.target.closest && e.target.closest('[data-drive], [data-bot-more]'))) return;
        const drive = $('[data-drive]:not([hidden])');
        if (!drive) return;
        e.preventDefault();
        drive.click();
    }, true);

    // ── State ─────────────────────────────────────────────────────────────────────────────────────────
    function enableControls() {
        for (const el of $$('[data-headlight] button')) el.disabled = !(joined && allowed.includes('headlight'));
        // The overlay's lights bulb: for the owner, a Mod or an Operator, once the robot takes their actuator commands.
        for (const el of $$('[data-rgb-wrap]')) el.hidden = !(joined && allowed.includes('actuator') && ['owner', 'mod', 'operator'].includes(myRole));
        for (const section of $$('[data-command]')) {
            const ok = joined && allowed.includes(JSON.parse(section.dataset.command).kind);
            // The pad's arrangement is this person's own and works offline: it is never a control of the robot.
            // A custom action in the card (LOOI's headlights) has its own kind: never disable it from the actuator's
            // state. The join below enables it only when the panel may send headlights.
            for (const el of $$('button, input, select', section)) if (!el.closest('[data-headlight]')) el.disabled = !ok;
            for (const el of $$('[data-joystick], [data-button-stick], [data-ptz-stick], [data-look-stick]', section)) { if (ok) el.removeAttribute('aria-disabled'); else el.setAttribute('aria-disabled', 'true'); }
        }
        announceControls();
    }
    // Framed by an allowed page (a Live channel), this panel tells it while its controls are live and which keys they
    // take, so the page sends those keys and its gamepad here when the person is on the page and not in the frame
    // (Maticus, 2026-10-27: "WASD keyboard AND game controller" on the stream page). Live public/js/bot-embed.js.
    let announced = '';
    function controlKeys() {
        const keys = new Set();
        if (driveEnabled()) { for (const code of Object.keys(KEYS)) if (keyValue(code)) keys.add(code); keys.add('Space'); }
        if (headSlider() && headEnabled()) { keys.add('KeyQ'); keys.add('KeyE'); keys.add('Space'); }
        if (lookPads.some((l) => l.enabled())) for (const code of Object.keys(LOOK_KEYS)) keys.add(code);
        if (buttonDrive && joined && allowed.includes('button')) for (const [code, dir] of Object.entries(KEY_DIR)) if (dirButton(dir)) keys.add(code);
        for (const el of $$('[data-button-key]')) if (!el.disabled) keys.add(el.dataset.buttonKey);
        return [...keys];
    }
    function announceControls() {
        if (!framed) return;
        // A crowd's guest steers too (12-03, LuckyJack: a gamepad "showing inputs but not controlling"): the page sends
        // its keys and gamepad to them as to anyone driving.
        const keys = (driving || crowdGuest) && joined ? controlKeys() : [];
        const msg = { type: 'ov-bot-controls', robot_id: ROBOT_ID, active: keys.length > 0, keys, pad: keys.length > 0 };
        const text = JSON.stringify(msg);
        if (text === announced) return;
        announced = text;
        for (const origin of PARENTS) {
            try { window.parent.postMessage(msg, origin); } catch { /* not that origin */ }
        }
    }
    // What a device's refusal means, in words (a nack's fault code). A deadline that passed in transit is not news.
    // The LOOI app's codes (Maticus's 11-23 spec §5): never "you are not an operator" when Bot gave the person a turn.
    const NACK_TEXT = {
        local_stop: 'The robot is stopped on the robot itself; release it there first.',
        stop_latched: 'The robot\'s own STOP is on. It is released on the robot.',
        not_connected: 'The robot is not connected to its device.',
        ble_disconnected: 'The robot lost the link to its body (Bluetooth).',
        no_heartbeat: 'The device lost its link to the robot.',
        not_ready: 'The robot is still starting.',
        plugin_down: 'The robot\'s driver is not running.',
        not_armed: 'The robot is connected but not armed yet: the streamer arms it on the robot.',
        no_grant: 'The streamer has not turned on remote driving on the robot yet.',
        role_refused: 'The robot\'s app does not take this kind of driver yet (role_refused).',
        unknown_kind: 'The robot\'s app does not know that command yet.',
        not_neutral: 'Let go of the stick first, then try again.',
        not_camera_only: 'That works in Camera only mode.',
        yaw_center_failed: 'The robot could not set its center: its heading is not ready.',
        yaw_limit: 'At the spin limit: turn back toward the center.',
        moving: 'Stop moving before changing that.',
        owner_only: 'Only the owner can pick that.',
    };
    const QUIET_NACKS = new Set(['expired', 'stale', 'already_armed']);
    function nackText(code) {
        if (!code || QUIET_NACKS.has(code)) return '';
        return NACK_TEXT[code] || `The robot refused that (${code}).`;
    }
    /** The device's own faults (status.faults from the Link: { code, driver, message }), while it is online. */
    function paintFaults(state) {
        const el = $('[data-device-fault]');
        if (!el) return;
        const faults = state && state.online && state.status && Array.isArray(state.status.faults) ? state.status.faults : [];
        const text = faults.slice(0, 3).map((f) => {
            const code = String((f && f.code) || 'fault');
            const msg = f && f.message ? String(f.message).slice(0, 160) : '';
            return msg ? `${code}: ${msg}` : code;
        }).join(' · ');
        el.textContent = text ? `Device fault: ${text}` : '';
        el.hidden = !text;
    }
    // A readout's sensor keys by the widget's capability, as the Link's drivers report them (Adeept: distance_cm and
    // line {left, middle, right}; Cozmo: cliff and picked_up), else the capability's own name. One key found shows its
    // value; several show each by name.
    const SENSOR_KEYS = { ultrasonic: ['distance_cm', 'ultrasonic'], line: ['line'], cliff: ['cliff', 'picked_up'], pickup: ['picked_up', 'pickup'], signal: ['signal', 'rssi'] };
    function sensorValue(sensors, capability) {
        const name = capability.replace(/^sensor\./, '');
        const found = (SENSOR_KEYS[name] || [name]).filter((key) => sensors[key] !== undefined);
        if (!found.length) return [null, undefined];
        if (found.length === 1) return [found[0], sensors[found[0]]];
        return ['', Object.fromEntries(found.map((key) => [key, sensors[key]]))];
    }
    const flag = (x) => (x === true ? 'on' : x === false ? 'off' : x);
    function readout(v, key = null) {
        if (v == null) return '—';
        if (key === 'distance_cm' && typeof v === 'number') return v >= 400 ? 'over 4 m' : `${Math.round(v)} cm`;
        if (typeof v !== 'object') return String(flag(v));
        return Object.entries(v).map(([k, x]) => `${k.replace(/_/g, ' ')}: ${typeof x === 'object' ? JSON.stringify(x) : flag(x)}`).join(' · ') || '—';
    }
    function setOnline(state, label) {
        const pill = $('[data-online-pill]');
        if (pill) pill.dataset.state = state;
        const online = $('[data-online-label]');
        if (online) online.textContent = label;
    }
    /** The overlay's one-line state: offline, your turn, someone else's turn, or just online. */
    function paintBotPill(state) {
        const pill = $('[data-bot-pill]');
        if (!pill) return;
        const queue = state.queue;
        let label = 'Online'; let dataState = 'online';
        const now = onlineNow(state);
        if (now === 'reconnecting') { label = 'Reconnecting…'; dataState = 'busy'; }
        else if (now === 'offline') { label = 'Offline'; dataState = 'offline'; }
        else if (queue && queue.active) { label = 'Your turn'; dataState = 'turn'; }
        else if (queue && queue.turn_ends_at) { label = 'Someone else driving'; dataState = 'busy'; }
        const text = $('[data-bot-state]');
        if (text) text.textContent = label;
        pill.dataset.state = dataState;
    }
    // Battery | Latency. A missing reading is a dash, an empty bar and the word unknown, never 0 %; a voltage is
    // never invented. The tray's reading says how fresh it is (Maticus's P7 list, 2026-11-12): a fresh poll is
    // { pct, usb, raw, at } with no `unverified`, shown as "updated 12s ago"; `unverified` comes only with a read at
    // connect or a stale value, shown as "provisional" with its age ("provisional, from 3m ago", or "provisional, read
    // at connect" when the tray says so). No `at` and not unverified: no note.
    function batteryAge(at) {
        const then = typeof at === 'number' ? at : Date.parse(at);
        if (!Number.isFinite(then)) return '';
        const ms = Math.max(0, Date.now() - then);
        return ms < 60000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60000)}m`;
    }
    // The head's mounting, as the tray reports it in sensors.p7_head { orientation, min, max, center } (raw 0-255, 255
    // is down): Portrait adds a down-travel floor so a phone mounted upright cannot hit the chassis. Display only; the
    // tray clamps every head command itself (Maticus, 2026-11-12).
    function paintHeadRange(state) {
        const sensors = state.telemetry && state.telemetry.sensors;
        const h = sensors && sensors.p7_head && typeof sensors.p7_head === 'object' ? sensors.p7_head : null;
        const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
        const orientation = h && typeof h.orientation === 'string' ? h.orientation.toLowerCase() : '';
        const [min, max, center] = h ? [num(h.min), num(h.max), num(h.center)] : [null, null, null];
        // The head's pose (LOOI app 0.2.17: p7_head.value, raw 0–255) beside the range.
        const pose = h ? num(h.value) : null;
        let text = '';
        if (orientation === 'portrait' || orientation === 'landscape') {
            const name = orientation === 'portrait' ? 'Portrait' : 'Landscape';
            const range = min != null && max != null ? ` · ${min}–${max}` : '';
            text = `${name}${range}${center != null ? `, centre ${center}` : ''}${pose != null ? ` · now ${pose}` : ''}`;
        }
        for (const el of $$('[data-head-range]')) { el.textContent = text; el.hidden = !text; el.dataset.orientation = orientation || ''; }
    }
    function paintBattery(state) {
        const fraction = state.battery;
        const sensors = state.telemetry && state.telemetry.sensors;
        const p7 = sensors && sensors.p7_battery && typeof sensors.p7_battery === 'object' ? sensors.p7_battery : null;
        let freshness = '';
        if (fraction != null && p7) {
            if (p7.unverified === true) {
                // A minute old or less is the read at connect; older is a value gone stale.
                const then = p7.at == null ? NaN : (typeof p7.at === 'number' ? p7.at : Date.parse(p7.at));
                const stale = Number.isFinite(then) && Date.now() - then > 60000 && p7.source !== 'connect';
                freshness = stale ? `provisional, from ${batteryAge(p7.at)} ago` : 'provisional, read at connect';
            } else if (p7.at != null) {
                const age = batteryAge(p7.at);
                if (age) freshness = `updated ${age} ago`;
            }
        }
        for (const el of $$('[data-battery]')) {
            if (fraction == null) { el.removeAttribute('value'); el.dataset.state = 'unknown'; el._tweenFrom = null; }
            else { tweenNumber(el, Math.max(0, Math.min(1, fraction)), (v) => { el.value = String(v); }); el.dataset.state = 'known'; }
        }
        for (const el of $$('[data-battery-text]')) {
            if (fraction == null) { el.textContent = '—'; el._tweenFrom = null; }
            else tweenNumber(el, fraction * 100, (v) => { el.textContent = `${Math.round(v)} %`; });
        }
        for (const el of $$('[data-battery-note]')) { el.textContent = fraction != null ? '' : 'unknown'; el.hidden = fraction != null; }
        for (const el of $$('[data-battery-freshness]')) { el.textContent = freshness; el.hidden = !freshness; }
    }
    // A live number glides to its new value (12-05, the owner: "animate smooth … not so jaggedy"): 500 ms, eased, and
    // a brief glow when it moved; the first value and Motion off are set at once.
    function tweenNumber(el, to, draw) {
        const from = el._tweenFrom;
        el._tweenFrom = to;
        if (el._tweenRaf) cancelAnimationFrame(el._tweenRaf);
        const root = document.documentElement;
        const still = !root || (root.dataset && root.dataset.ovMotion === 'off') || typeof requestAnimationFrame !== 'function'
            || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
        if (from == null || still || Math.abs(to - from) < 1e-9) { draw(to); return; }
        if (el.classList && Math.abs(to - from) / Math.max(1, Math.abs(from)) > 0.02) { el.classList.remove('just-changed'); void el.offsetWidth; el.classList.add('just-changed'); }
        const t0 = performance.now(), ms = 500;
        const step = (t) => {
            const f = Math.min(1, (t - t0) / ms), e = 1 - (1 - f) ** 3;
            draw(from + (to - from) * e);
            el._tweenRaf = f < 1 ? requestAnimationFrame(step) : 0;
        };
        el._tweenRaf = requestAnimationFrame(step);
    }
    function paint(state) {
        if (!state) return;
        lastPainted = state;
        paintFaults(state);
        const now = NO_ROBOT ? 'online' : onlineNow(state);
        if (!NO_ROBOT) {
            setOnline(now === 'online' ? 'online' : now === 'reconnecting' ? 'disconnected' : 'offline', now === 'online' ? 'Online' : now === 'reconnecting' ? 'Reconnecting…' : 'Device offline');
            paintBotPill(state);
            overlayPresence(!!state.online);
            main.dataset.deviceOnline = String(!!state.online);
        }
        // The channel owner, on a stream whose robot is offline: which robot this is, and how to show another (12-02).
        for (const el of $$('[data-owner-offline]')) el.hidden = !(now === 'offline' && myRole === 'owner');
        if (state.telemetry) lastTelemetryAt = performance.now();
        else if (!state.online) lastTelemetryAt = 0;
        paintAge();
        for (const el of $$('[data-link]')) el.textContent = state.latency_ms != null ? `${state.latency_ms} ms` : '—';
        if (!samples.length) for (const el of $$('[data-latency]')) {
            if (state.latency_ms != null) tweenNumber(el, state.latency_ms, (v) => { el.textContent = `${Math.round(v)} ms`; });
            else { el.textContent = '—'; el._tweenFrom = null; }
            el.dataset.quality = quality(state.latency_ms, 120, 300);
        }
        paintBattery(state);
        paintHeadRange(state);
        paintRobot(state);
        const sensors = state.telemetry && state.telemetry.sensors;
        headlightTelemetry(sensors);
        for (const el of $$('[data-telemetry]')) {
            const [key, value] = sensors ? sensorValue(sensors, el.dataset.telemetry) : [null, null];
            el.textContent = readout(key != null ? value : null, key);
        }
        window.dispatchEvent(new CustomEvent('ov-bot-state', { detail: state }));
    }

    // ── The robot's own card (the profile's mapping.settings / mapping.state; Maticus, 11-21 and 11-23) ─────────
    // What the robot reports is the truth. A pick is a request the robot checks: it is marked waiting until the report
    // shows it in effect (or the robot acks a setting it does not report), until the robot refuses it (its words), or 4 s.
    // The owner and Mods pick; everyone else reads the same rows. An option only the owner may pick stays the owner's.
    const robotEl = $('[data-widget="settings"]');
    const readyEl = robotEl && $('[data-ready]', robotEl);
    const chipsEl = robotEl && $('[data-robot-chips]', robotEl);
    const setNoteEl = robotEl && $('[data-set-note]', robotEl);
    const settingIds = new Map();   // command id → { name, value }
    const pendingSet = new Map();   // setting name → { value, timer }
    const confirmed = new Map();    // setting name → the value the robot acked (for a setting its report leaves out)
    const sameOption = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    const setNote = (text) => { if (setNoteEl) { setNoteEl.textContent = text || ''; setNoteEl.hidden = !text; } };
    const READY_TEXT = {
        offline: () => 'The robot is offline.',
        stop: () => 'Stopped on the robot: its own STOP is on, and it is released there.',
        link_down: () => 'The robot lost the link to its body (Bluetooth).',
        not_armed: (owner) => (owner ? 'Arm the robot on its phone to drive.' : 'Waiting for the streamer to arm the robot.'),
        remote_off: (owner) => (owner ? 'Remote driving is off on the robot: turn on Allow operators there so others can drive.' : 'The streamer has not turned on remote driving yet.'),
    };
    // The owner's caps for turns and guests (Taking turns), in the option's own name, and whether the robot says it
    // holds them (LOOI app 0.2.20: green once it does, "waiting" while it says it does not).
    function capsChip(c) {
        const say = (set) => Object.entries(set || {}).map(([name, v]) => {
            const row = $$('[data-set]', robotEl).find((x) => x.dataset.set === name);
            const button = row && $$('[data-option]', row).find((b) => sameOption(JSON.parse(b.dataset.option), v));
            return button ? button.textContent : String(v);
        }).join(', ');
        const turn = say(c.turn);
        const guest = say(c.guest);
        const text = turn ? `Turn cap ${turn}${guest && guest !== turn ? ` · guests ${guest}` : ''}` : `Guest cap ${guest}`;
        if (c.applied === true) return ['ok', text];
        if (c.applied === false) return ['wait', `${text} (waiting for the robot)`];
        return ['', text];
    }
    function paintRobot(state) {
        if (!robotEl) return;
        const r = state && state.ready;
        if (!r || !r.reported) { robotEl.hidden = true; return; }
        robotEl.hidden = false;
        const owner = myRole === 'owner';
        if (readyEl) {
            const text = r.why && READY_TEXT[r.why] ? READY_TEXT[r.why](owner) : '';
            readyEl.textContent = text;
            readyEl.hidden = !text;
            readyEl.dataset.tone = r.why === 'stop' || r.why === 'link_down' ? 'stop' : 'wait';
        }
        if (chipsEl) {
            const chips = [];
            if (r.stop === true) chips.push(['stop', 'STOP on']);
            else if (r.armed != null) chips.push([r.armed ? 'ok' : 'wait', r.armed ? 'Armed' : 'Not armed']);
            if (r.remote != null) chips.push([r.remote ? 'ok' : 'off', r.remote ? 'Remote driving on' : 'Remote driving off']);
            if (r.link) chips.push([r.link === 'up' ? 'ok' : r.link === 'down' ? 'stop' : 'wait', r.link === 'up' ? 'Link up' : r.link === 'down' ? 'Link down' : 'Linking']);
            if (r.orientation) chips.push(['', r.orientation === 'portrait' ? 'Portrait' : 'Landscape']);
            if (r.yaw_center_set === false) chips.push(['wait', 'Center not set']);
            else if (r.yaw_from_center != null) chips.push(['', `${Math.round(Math.abs(r.yaw_from_center))}° from center`]);
            if (r.caps) chips.push(capsChip(r.caps));
            chipsEl.textContent = '';
            for (const [tone, text] of chips) {
                const li = document.createElement('li');
                li.className = 'robot-chip';
                if (tone) li.dataset.tone = tone;
                li.textContent = text;
                chipsEl.append(li);
            }
            chipsEl.hidden = !chips.length;
        }
        const settings = r.settings || {};
        const can = joined && allowed.includes('setting');
        const valueOf = (name) => (settings[name] !== undefined ? settings[name] : confirmed.get(name));
        // Someone who cannot change them reads the settings as a few more chips, not a wall of pickers they cannot use.
        const setsEl = $('[data-robot-sets]', robotEl);
        if (setsEl) setsEl.hidden = !can;
        if (!can && chipsEl) {
            for (const row of $$('[data-set]', robotEl)) {
                const v = valueOf(row.dataset.set);
                if (v === undefined) continue;
                const when = row.dataset.when ? JSON.parse(row.dataset.when) : null;
                if (when && !Object.entries(when).every(([k, w]) => valueOf(k) !== undefined && sameOption(valueOf(k), w))) continue;
                const button = $$('[data-option]', row).find((b) => sameOption(JSON.parse(b.dataset.option), v));
                const label = $('.robot-set-l', row);
                const li = document.createElement('li');
                li.className = 'robot-chip';
                li.dataset.tone = 'setting';
                li.textContent = row.dataset.set === 'mode' ? (button ? button.textContent : String(v)) : `${label ? label.textContent : row.dataset.set} ${button ? button.textContent : v}`;
                chipsEl.append(li);
            }
            chipsEl.hidden = !chipsEl.children.length;
        }
        for (const row of $$('[data-set]', robotEl)) {
            const name = row.dataset.set;
            const when = row.dataset.when ? JSON.parse(row.dataset.when) : null;
            row.hidden = !!when && !Object.entries(when).every(([k, v]) => valueOf(k) !== undefined && sameOption(valueOf(k), v));
            const current = valueOf(name);
            const pending = pendingSet.get(name);
            if (pending && settings[name] !== undefined && sameOption(settings[name], pending.value)) { clearTimeout(pending.timer); pendingSet.delete(name); }
            const waiting = pendingSet.get(name);
            for (const b of $$('[data-option]', row)) {
                const v = JSON.parse(b.dataset.option);
                b.setAttribute('aria-checked', String(current !== undefined && sameOption(current, v)));
                b.classList.toggle('is-pending', !!waiting && sameOption(waiting.value, v));
                const ownerOnly = b.hasAttribute('data-owner-only') && !owner;
                b.disabled = !can || ownerOnly;
                if (ownerOnly) b.title = 'Only the owner can pick this'; else b.removeAttribute('title');
            }
        }
        for (const b of $$('[data-set-action]', robotEl)) b.disabled = !can;
        // Nothing to read or pick here (a watcher, before the robot says anything): no empty "Robot" card (12-02).
        const shows = (el) => !!el && !el.hidden && (el !== chipsEl || el.children.length > 0);
        robotEl.hidden = !(shows(readyEl) || shows(chipsEl) || (setsEl && !setsEl.hidden));
    }
    function pickSetting(name, value) {
        const id = send('setting', value === undefined ? { name } : { name, value });
        if (!id) return;
        settingIds.set(id, { name, value });
        if (settingIds.size > 50) settingIds.delete(settingIds.keys().next().value);
        if (value !== undefined) {
            const was = pendingSet.get(name);
            if (was) clearTimeout(was.timer);
            pendingSet.set(name, { value, timer: setTimeout(() => {
                pendingSet.delete(name);
                setNote('The robot has not confirmed that yet.');
                if (lastPainted) paintRobot(lastPainted);
            }, 4000) });
        }
        setNote('');
        if (lastPainted) paintRobot(lastPainted);
    }
    /** A setting's answer: an ack (in effect, or about to be in the robot's report) or a refusal in the robot's words. */
    function settingResult(m) {
        const s = settingIds.get(m.id);
        if (!s) return false;
        settingIds.delete(m.id);
        const pending = pendingSet.get(s.name);
        if (m.result === 'ack') {
            if (s.value === undefined) setNote('Done.');
            else {
                confirmed.set(s.name, s.value);
                const reported = lastPainted && lastPainted.ready && lastPainted.ready.settings && lastPainted.ready.settings[s.name] !== undefined;
                if (pending && !reported) { clearTimeout(pending.timer); pendingSet.delete(s.name); }
            }
        } else {
            if (pending) { clearTimeout(pending.timer); pendingSet.delete(s.name); }
            setNote(m.result === 'nack' ? (nackText(m.reason) || 'The robot refused that.') : (m.reason || m.code || 'That was refused.'));
        }
        if (lastPainted) paintRobot(lastPainted);
        return true;
    }
    if (robotEl) robotEl.addEventListener('click', (e) => {
        const option = e.target.closest('[data-option]');
        const action = e.target.closest('[data-set-action]');
        if (option && !option.disabled) pickSetting(option.closest('[data-set]').dataset.set, JSON.parse(option.dataset.option));
        else if (action && !action.disabled) pickSetting(action.dataset.setAction, undefined);
    });

    // ── The turn queue strip (a `queue` robot's signed-in non-member) ─────────────────────────────────
    const turnEl = $('[data-turn]');
    const turnStateEl = $('[data-turn-state]');
    const turnMetaEl = $('[data-turn-meta]');
    let turnTimer = null;
    const stopTurnTimer = () => { if (turnTimer) { clearInterval(turnTimer); turnTimer = null; } };
    const turnGiveEl = $('[data-turn-give]');
    const turnLeaveEl = $('[data-turn-leave]');
    if (turnGiveEl) turnGiveEl.addEventListener('click', () => raw({ type: 'give_back' }));
    /**
     * Paint the queue view from a state frame's `queue`: the active turn's countdown, a place in line, a turn paused by
     * an owner takeover (the holder's time is kept; an owner or operator sees it with "Give back now"), or hidden.
     */
    function paintTurn(queue) {
        stopTurnTimer();
        if (!turnEl) return;
        const controller = myRole === 'owner' || myRole === 'operator';
        // A robot that cannot move holds the line (its own report: not armed, its STOP, remote driving off, offline): the
        // turn in progress keeps its time and no new one starts.
        const robotHold = queue && queue.paused && queue.paused.by === 'robot' ? queue.paused : queue && queue.held ? queue.held : null;
        if (robotHold && (queue.active || queue.position > 0)) {
            turnEl.hidden = false;
            if (turnGiveEl) turnGiveEl.hidden = true;
            turnStateEl.textContent = queue.active ? 'Your turn is paused' : `You're #${queue.position} in line`;
            turnMetaEl.textContent = `Turns wait while ${robotHold.words || 'the robot is not ready'}.${queue.active ? ' Your time is kept.' : ''}`;
            return;
        }
        const paused = queue && queue.paused && queue.paused.by !== 'robot' ? queue.paused : null;
        if (turnGiveEl) turnGiveEl.hidden = !(paused && controller);
        if (turnLeaveEl) turnLeaveEl.hidden = !!(controller && !(queue && queue.active));
        if (!queue || (!queue.active && !(queue.position > 0) && !(paused && controller))) { turnEl.hidden = true; return; }
        turnEl.hidden = false;
        if (paused) {
            const idle = Math.round((paused.resumes_after_idle_ms || 15000) / 1000);
            if (controller && !queue.active) {
                turnStateEl.textContent = 'You have control';
                turnMetaEl.textContent = `The queue's turn is paused and keeps its time. It resumes ${idle}s after your last command.`;
            } else if (queue.active) {
                turnStateEl.textContent = 'Your turn is paused';
                turnMetaEl.textContent = `The ${paused.by === 'operator' ? 'operator' : 'owner'} is driving. Your time is kept and resumes when they stop.`;
            } else {
                turnStateEl.textContent = `You're #${queue.position} in line`;
                turnMetaEl.textContent = `Paused while the ${paused.by === 'operator' ? 'operator' : 'owner'} drives`;
            }
            return;
        }
        if (queue.active) {
            const ends = queue.turn_ends_at ? new Date(queue.turn_ends_at).getTime() : null;
            const paintLeft = () => {
                const left = ends != null ? Math.max(0, Math.ceil((ends - Date.now()) / 1000)) : null;
                turnStateEl.textContent = 'Your turn';
                // Presses are buttons and clicks on the video; the stick never counts (a held stick resends every 150 ms).
                const presses = allowed.includes('button') || allowed.includes('point') ? ` · ${queue.used} of ${queue.budget} presses` : '';
                turnMetaEl.textContent = `${left == null ? '—' : `${left}s`} left${presses}`;
            };
            paintLeft();
            if (ends != null) turnTimer = setInterval(paintLeft, 1000);
        } else {
            turnStateEl.textContent = `You're #${queue.position} in line`;
            // The owner's fast lane (followers, subscribers go first).
            turnMetaEl.textContent = queue.lane === 2 ? 'Subscriber lane: you go before others' : queue.lane === 1 ? 'Follower lane: you go before others' : '';
        }
    }

    // ── A guest's turn (11-23): a signed-out viewer of a queue robot whose owner lets guests take turns ──────────────
    let guestTurn = false;
    const guestLeaveEl = $('[data-guest-leave]');
    if (guestLeaveEl) guestLeaveEl.addEventListener('click', () => { keepPlace(null); raw({ type: 'leave_turn' }); });
    let guestOffered = false;
    // A signed-out viewer of a robot everyone drives at once (crowd control with guests, "Everyone at once"): /watch
    // already lets them steer, so there is nothing to sign in for (the owner, 11-30: the panel still said "Sign in on
    // OpenVibe.Live to drive the robot" beside a Drive button, so nobody knew they could).
    const placeKey = `ovbot-guest-${ROBOT_ID}`;
    const keptPlace = () => { try { return sessionStorage.getItem(placeKey); } catch { return null; } };
    const keepPlace = (token) => { try { if (token) sessionStorage.setItem(placeKey, token); else sessionStorage.removeItem(placeKey); } catch { /* a place for this page only */ } };
    function paintGuest(m) {
        guestTurn = !!m.guest;
        guestOffered = !!m.guest_turns;
        crowdGuest = watcher && !m.guest && m.role === 'watcher' && (m.allowed_commands || []).includes('drive');
        if (m.guest && m.guest_token) keepPlace(m.guest_token);
        // A reload (or a reconnect) of a guest who had a place: ask for that place again.
        if (!m.guest && m.guest_turns && watcher && keptPlace()) raw({ type: 'take_turn', token: keptPlace() });
        for (const b of $$('[data-drive]')) {
            b.hidden = guestTurn || crowdGuest;
            const words = b.querySelector('span');
            if (words) words.textContent = guestOffered ? 'Take a turn' : 'Drive';
        }
        if (guestLeaveEl) guestLeaveEl.hidden = !guestTurn;
    }

    // The stage (public/stage-view.js): its elements and game draw over the video; it sends through this socket.
    if (window.OVStage) window.OVStage.connect((f) => raw(f));
    // The socket closed: the stage's answers still awaited on it are lost (a Leave waits on the next stage frame).
    function stageClosed() { if (window.OVStage && typeof window.OVStage.closed === 'function') window.OVStage.closed(); }
    function onFrame(m) {
        if (window.OVStage && (m.type === 'stage' || m.type === 'stage_view' || m.type === 'stage_result' || m.type === 'robot_state')) {
            window.OVStage.onFrame(m);
            if (m.type !== 'robot_state') return;
        }
        if (m.type === 'joined') {
            // In a Live channel's frame, a watcher asks the page once, quietly, for its person's control ticket (12-01:
            // the owner, on a robot everyone drives, was a crowd guest: no lights, and "in a crowd you steer …").
            if (framed && m.role === 'watcher' && !silentAsked && !ticket) {
                silentAsked = true;
                for (const origin of PARENTS) {
                    try { window.parent.postMessage({ type: 'ov-bot-ticket-request', robot_id: ROBOT_ID, silent: true }, origin); } catch { /* not that origin */ }
                }
            }
            paintGuest(m);
            joined = true; retry = 0;
            allowed = m.allowed_commands || [];
            if (hlBox) hlBox.hidden = !allowed.includes('headlight');
            if (m.ticket) ticket = m.ticket;
            const label = $('[data-role-label]');
            myRole = m.role || myRole;
            if (label && m.role) label.textContent = crowdGuest ? 'Everyone drives' : ({ owner: 'Owner', mod: 'Mod', operator: 'Operator', viewer: 'Viewer', watcher: 'Watching', queue: 'In the queue', crowd: 'In the crowd' }[m.role] || m.role);
            notice('');
            enableControls();
            paint(m.state);
            for (const pad of lookPads) pad.sync(m.look);
            if (m.operators) paintOperators(m.operators);
            paintTurn(m.state && m.state.queue);
        } else if (m.type === 'robot_state') {
            paint(m.state);
            paintTurn(m.state && m.state.queue);
        } else if (m.type === 'look') {
            for (const pad of lookPads) pad.sync(m.look);
        } else if (m.type === 'play_by_play') {
            pbpAt = Date.now();
            paintPlayByPlay(m);
        } else if (m.type === 'moderate_result') {
            notice(m.ok ? '' : (m.reason || m.code || 'That time-out was refused.'));
            if (m.ok) closePbpMenus();
        } else if (m.type === 'operators_state') {
            paintOperators(m.operators);
        } else if (m.type === 'operators_result') {
            if (!m.ok) notice(m.reason || m.code || 'That change was refused.');
            else notice('');
        } else if (m.type === 'crowd_tick') {
            paintCrowd(m);
            // bot.crowd-tick@1: while the owner, a Mod or an Operator drives, the crowd's steering waits for them.
            if (myRole === 'crowd' && m.paused && m.override) notice(`${{ owner: 'The owner', mod: 'A Mod', operator: 'An Operator' }[m.override.role] || 'Someone'} is driving: the crowd waits`);
        } else if (m.type === 'command_result') {
            roundTrip(m.id, m.result);
            if (m.id && headlightIds.delete(m.id)) { headlightAck(m); return; }
            if (m.id && settingResult(m)) return;
            if (m.result === 'refused' && m.code !== 'bot.cooldown') notice(m.reason || m.code);
            else if (m.result === 'nack') { const t = nackText(m.reason); if (t) notice(t); }
            else if (m.result === 'ack') notice('');
            // Crowd control: a drive is mixed with everyone else's (server/crowd/). Said once per change, not per input.
            else if (m.result === 'mixed') {
                const others = Math.max(0, (Number(m.steering) || 1) - 1);
                notice(others ? `Steering together with ${others} other${others === 1 ? '' : 's'}` : 'Steering');
            }
        } else if (m.type === 'error' && (m.code === 'bot.one_place' || m.code === 'bot.sign_in' || m.code === 'bot.place_gone') && watcher) {
            if (m.code === 'bot.place_gone' || m.code === 'bot.sign_in') keepPlace(null);
            notice(m.detail || m.code);
        } else if (m.type === 'error') {
            if (m.code === 'bot.not_an_operator' || m.code === 'bot.robot_not_found') { gone = true; joined = false; enableControls(); }
            notice(m.detail || m.code);
        }
    }

    // /try's rover lives in the page (public/try-device.js): its socket answers /control's frames locally.
    const LOCAL = main.dataset.transport === 'local' ? window.OVBotLocalSocket : null;
    function connect() {
        const path = watcher ? '/watch' : '/control';
        if (LOCAL) {
            ws = new LOCAL(wsUrl(path));
            ws.onopen = () => raw({ type: 'join', robot_id: ROBOT_ID });
            ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onFrame(m); };
            ws.onclose = () => { releaseAll(); joined = false; enableControls(); stageClosed(); };
            return;
        }
        if (driving && ticket) {
            ws = new WebSocket(wsUrl(path), ['ov.ticket', `ov.ticket.${ticket}`]);
            ticket = null;
        } else if (driving) {
            stopDriving('Press Drive to take the controls again.');
            ws = new WebSocket(wsUrl('/watch'));
        } else {
            ws = new WebSocket(wsUrl(path));
        }
        ws.onopen = () => raw({ type: 'join', robot_id: ROBOT_ID });
        ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onFrame(m); };
        ws.onclose = (e) => {
            releaseAll();
            stageClosed();
            stopTurnTimer();
            joined = false;
            enableControls();
            setOnline('disconnected', 'Reconnecting…');
            if (e.code === 4002 && driving) { overlayPresence(null); stopDriving('Press Drive to take the controls again.'); setTimeout(connect, 0); return; }
            if (e.code === 4002) { setOnline('disconnected', 'Signed out'); notice('Sign in again to drive this robot.'); overlaySignedOut('Sign in again to drive this robot.'); return; }
            overlayPresence(null);   // no word from the robot: the same 10 s before the controls go, and nothing said of it
            if (!gone) setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
        };
    }
    // ── The embed's Drive ─────────────────────────────────────────────────────────────────────────────
    function stopDriving(text) {
        driving = false; watcher = true; ticket = null;
        announceControls();
        const label = $('[data-role-label]');
        if (label) label.textContent = 'Watching';
        const bar = $('[data-drive-bar]');
        if (bar) bar.hidden = false;
        if (text) notice(text);
    }
    // Framed by an allowed page (a Live channel the robot is bound to, data-parent-origins), Drive first asks that page:
    // the person is signed in there, so it gets the ticket for them with no popup or second sign-in. It answers with
    // the ticket, or with why not (`ov-bot-ticket-none`: sign in, or the owner decides who drives). No answer in time
    // and the next Drive opens the popup as before.
    const PARENTS = String(main.dataset.parentOrigins || '').split(' ').filter(Boolean);
    const framed = window.parent !== window && PARENTS.length > 0;
    // The page around the frame (OpenVibe.Live) sets the panel's colours and gets its height: public/embed-frame.js.
    if (framed && window.EmbedFrame) window.EmbedFrame.start({ parents: PARENTS, robotId: ROBOT_ID });
    // The overlay's "more" asks the page for the full panel (Live switches the card to under the video).
    for (const el of $$('[data-bot-more]')) {
        el.addEventListener('click', () => {
            for (const origin of PARENTS) {
                try { window.parent.postMessage({ type: 'ov-bot-open-panel', robot_id: ROBOT_ID }, origin); } catch { /* not that origin */ }
            }
        });
    }
    let parentSilent = false;
    let asked = null;
    let silentAsked = false;
    let popup = null;
    const openPopup = () => {
        popup = window.open(`/panel/${encodeURIComponent(ROBOT_ID)}/drive`, 'ov-bot-drive', 'popup,width=440,height=560');
        if (!popup) window.open(`/panel/${encodeURIComponent(ROBOT_ID)}`, '_blank', 'noopener');
    };
    for (const btn of $$('[data-drive]')) {
        btn.addEventListener('click', () => {
            if (guestOffered && !guestTurn && (!framed || parentSilent)) { raw({ type: 'take_turn' }); return; }
            if (!framed || parentSilent) return openPopup();
            for (const origin of PARENTS) {
                try { window.parent.postMessage({ type: 'ov-bot-ticket-request', robot_id: ROBOT_ID }, origin); } catch { /* not that origin */ }
            }
            notice('Asking for the controls…');
            clearTimeout(asked);
            asked = setTimeout(() => { parentSilent = true; notice('Press Drive again to sign in on openvibe.bot.'); }, 2500);
        });
    }
    window.addEventListener('message', (e) => {
        // The popup this panel opened (this origin), or the allowed page around the frame; for this robot only.
        const fromPopup = e.origin === location.origin && popup && e.source === popup;
        const fromParent = framed && e.source === window.parent && PARENTS.includes(e.origin);
        if (!fromPopup && !fromParent) return;
        const d = e.data || {};
        // The page says the pointer moved on it (the empty parts of the overlay are click-through there): wake.
        if (fromParent && d.type === 'ov-bot-activity') { botWake(); return; }
        // How much of the picture's foot the page's own controls cover (ov-bot-safe, as the stage reads it): the pads,
        // the line and "Robot offline" keep above it.
        if (fromParent && d.type === 'ov-bot-safe' && (d.robot_id == null || d.robot_id === ROBOT_ID)) {
            main.style.setProperty('--bot-keep-b', `${Math.max(0, Math.min(240, Math.round(Number(d.bottom) || 0)))}px`);
            return;
        }
        // The page's keys and gamepad while this panel drives (announceControls): the same handlers as this frame's own.
        // A key's release always goes through, so nothing stays held when driving ends between press and release.
        if (fromParent && d.robot_id === ROBOT_ID && d.type === 'ov-bot-key' && typeof d.code === 'string') {
            if (d.down && !((driving || crowdGuest) && joined)) return;
            const ev = { code: d.code.slice(0, 40), key: typeof d.key === 'string' ? d.key.slice(0, 20) : '', repeat: d.repeat === true,
                remote: true, target: document.body, preventDefault() {} };
            if (d.down) onKeyDown(ev); else onKeyUp(ev);
            return;
        }
        if (fromParent && d.robot_id === ROBOT_ID && d.type === 'ov-bot-pad') {
            if (!((driving || crowdGuest) && joined)) return;
            const unit = (v) => (Number.isFinite(Number(v)) ? Math.max(-1, Math.min(1, Number(v))) : 0);
            remotePad = { id: typeof d.id === 'string' ? d.id.slice(0, 200) : 'remote', mapping: d.mapping === 'standard' ? 'standard' : '', axes: (Array.isArray(d.axes) ? d.axes.slice(0, 10) : []).map(unit),
                buttons: (Array.isArray(d.buttons) ? d.buttons.slice(0, 20) : []).map((b) => b === true), at: performance.now() };
            padStart();
            return;
        }
        if (fromParent && d.type === 'ov-bot-ticket-none' && d.robot_id === ROBOT_ID) {
            clearTimeout(asked);
            if (silentAsked && !asked) return;   // the quiet ask on joining: signed out or no role, nothing to say
            if (guestOffered && !guestTurn) { notice(''); raw({ type: 'take_turn' }); return; }
            if (crowdGuest) { notice(''); return; }   // signed out, and steering already: nothing to sign in for
            notice(typeof d.message === 'string' ? d.message.slice(0, 200) : 'You cannot drive this robot from here.');
            return;
        }
        if (d.type !== 'ov-bot-ticket' || d.robot_id !== ROBOT_ID || typeof d.ticket !== 'string') return;
        clearTimeout(asked);
        ticket = d.ticket; driving = true; watcher = false; gone = false;
        const bar = $('[data-drive-bar]');
        if (bar) bar.hidden = true;
        notice('');
        if (ws) { ws.onclose = null; try { ws.close(); } catch { /* already closed */ } }
        releaseAll(); joined = false; enableControls();
        connect();
    });

    enableControls();
    connect();
})();
