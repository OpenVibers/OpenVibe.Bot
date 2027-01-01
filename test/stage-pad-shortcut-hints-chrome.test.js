'use strict';
// Presentation only: the browser draws an inert game frame, not a robot or
// connected service. Normal input has at most six buttons; an extra label
// must never advertise a keyboard shortcut that onKey cannot recognize.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { cleanInput, MAX_BUTTONS } = require('../server/stage/catalog');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const options = Array.from({ length: 8 }, (_, i) => ({ key: 'choice' + (i + 1), label: 'Choice ' + (i + 1) }));
assert.equal(MAX_BUTTONS, 6);
assert.deepEqual(cleanInput({ buttons: options }).buttons, options.slice(0, 6), 'the supported metadata has six buttons');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required for shortcut labels');
    console.log('stage-pad-shortcut-hints-chrome: skipped (no Chrome)'); process.exit(0);
}
const css = read('panel.css');
const script = source => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
const draw = (theme, count) => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    const frame = { type: 'stage', you: 'fixture', elements: [], game: { element: 'fixture-game', name: 'Choices', join: 'Play', picker: 'none', can_play: true, running: true, playing: true, tick_hz: 10, n: 0, input: { tap: false, aim: false, keys: [], buttons: options.slice(0, count) }, controls: { bar: 'bottom' }, view: { sprites: [] } } };
    return '<!doctype html><html class="embed-page" data-ov-motion="off" style="' + vars + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; connect-src \'none\'; form-action \'none\'">'
        + '<style>' + css + '</style></head><body class="embed-page"><main id="panel" class="bot-surface" tabindex="0" data-stage><div class="bot-overlay" data-bot-overlay></div></main>'
        + script(read('stage-art.js')) + script(read('stage-view.js'))
        + script('window.fetch=()=>{throw Error("No external requests")}; OVStage.connect(()=>true); OVStage.onFrame(' + JSON.stringify(frame) + ');')
        + '</body></html>';
};
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    let cases = 0;
    try {
        for (const width of [1280, 390]) for (const theme of ['paper', 'vibe']) for (const count of [5, 6, 7, 8]) {
            const ctx = await browser.newContext(), p = await h.openPage(browser,ctx,{width,height:900,block:['http://*','https://*']});
            try {
                await p.send('Emulation.setTouchEmulationEnabled', {enabled:width===390,maxTouchPoints:1});
                await p.goto('data:text/html;base64,' + Buffer.from(draw(theme,count)).toString('base64'));
                await h.eventually(async()=>assert.equal(await p.evaluate('document.querySelectorAll(".stage-pad-key[data-btn]").length'),count));
                const info = await p.evaluate(`(()=>({coarse:matchMedia('(pointer: coarse)').matches, buttons:[...document.querySelectorAll('.stage-pad-key[data-btn]')].map(b=>({label:b.getAttribute('aria-label'),hint:b.querySelector('kbd')?.textContent||null,w:b.getBoundingClientRect().width,h:b.getBoundingClientRect().height})),overflow:document.documentElement.scrollWidth>innerWidth}))()`);
                const label = width + ' ' + theme + ' count=' + count;
                assert.equal(info.coarse,width===390,label+' pointer kind');
                assert.deepEqual(info.buttons.map(b=>b.label),options.slice(0,count).map(b=>b.label),label+' every label remains');
                assert.deepEqual(info.buttons.map(b=>b.hint),options.slice(0,count).map((_,i)=>width===1280&&i<6?String(i+1):null),label+' only real keyboard shortcuts are shown');
                assert.ok(info.buttons.every(b=>b.w>=44&&b.h>=44),label+' at least 44 px');
                assert.ok(!info.overflow,label+' no sideways scrolling');
                cases++;
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { await browser.close(); }
    assert.equal(cases,16);
    console.log('stage-pad-shortcut-hints-chrome: '+cases+' neutral render cases passed (5/6/7/8 buttons, desktop/touch, both themes)');
})().catch(e=>{console.error(e);process.exitCode=1});
