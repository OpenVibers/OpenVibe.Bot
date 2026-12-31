'use strict';
// Simulated-panel presentation only. Keep a received short bumper receipt visible long enough to read.
(() => {
    const places = [...document.querySelectorAll('[data-sim-bumper-notice]')];
    if (!places.length) return;
    const words = 'Simulator: drive stopped by the bumper.';
    let timer;
    function show(text) {
        for (const place of places) if (place.textContent !== text) place.textContent = text;
    }
    function clear() {
        clearTimeout(timer);
        timer = undefined;
        show('');
    }
    window.addEventListener('ov-bot-state', (event) => {
        const state = event.detail || {};
        if (state.online === false) { clear(); return; }
        if (state.telemetry?.sim?.bumped !== true) return;
        clearTimeout(timer);
        show(words);
        timer = setTimeout(clear, 3000);
    });
})();
