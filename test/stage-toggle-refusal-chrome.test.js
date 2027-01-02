'use strict';
// Presentation only: an invented game frame and local fake replies. No robot,
// account, game runner, service connection or network requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const script = source => '<script>' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
const frame = { type: 'stage', you: 'fixture', elements: [], game: {
    element: 'fixture-game', name: 'Choices', join: 'Play', picker: 'none',
    can_play: true, running: true, playing: true, tick_hz: 10, n: 0,
    input: { tap: false, aim: false, keys: [], buttons: [
        { key: 'map', label: 'Map', toggle: true }, { key: 'lamp', label: 'Lamp', toggle: true },
        { key: 'mark', label: 'Mark' },
    ] }, controls: { bar: 'bottom' }, view: { sprites: [] },
} };
const draw = theme => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return '<!doctype html><html class="embed-page" data-ov-motion="off" style="' + vars + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; connect-src \'none\'; form-action \'none\'">'
        + '<style>' + read('panel.css') + '</style></head><body class="embed-page"><main id="panel" class="bot-surface" tabindex="0" data-stage><div class="bot-overlay" data-bot-overlay></div></main>'
        + script(read('stage-art.js')) + script(read('stage-view.js'))
        + script('window.fetch=()=>{throw Error("No external requests")}; window.sent=[]; window.canSend=true; OVStage.connect(m=>{if(m.input?.type==="button"){if(!canSend)return false;sent.push(m)}return true}); OVStage.onFrame(' + JSON.stringify(frame) + ');')
        + '</body></html>';
};
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required for toggle display');
    console.log('stage-toggle-refusal-chrome: skipped (no Chrome)'); process.exit(0);
}
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    let cases = 0;
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const ctx = await browser.newContext(), p = await h.openPage(browser,ctx,{width,height:900,block:['http://*','https://*']});
            const label = width + ' ' + theme;
            try {
                await p.send('Emulation.setTouchEmulationEnabled', {enabled:width===390,maxTouchPoints:1});
                await p.goto('data:text/html;base64,' + Buffer.from(draw(theme)).toString('base64'));
                await h.eventually(async()=>assert.equal(await p.evaluate('document.querySelectorAll(".stage-pad-key.is-toggle").length'),2));
                const info = await p.evaluate(`(()=>({buttons:[...document.querySelectorAll('.stage-pad-key.is-toggle')].map(b=>({key:b.dataset.btn,w:b.getBoundingClientRect().width,h:b.getBoundingClientRect().height})),overflow:document.documentElement.scrollWidth>innerWidth}))()`);
                assert.ok(info.buttons.every(b=>b.w>=44&&b.h>=44),label+' at least 44 px');
                assert.ok(!info.overflow,label+' no sideways scroll');
                const display = key => p.evaluate(`(()=>{const b=document.querySelector('[data-btn="${key}"]');return [b.getAttribute('aria-pressed'),b.classList.contains('is-on')]})()`);
                const state = async (on, text, key='map') => assert.deepEqual(await display(key),[String(on),on],label+' '+text);
                const press = async (key='map') => {
                    const n = key === 'map' ? 1 : 2;
                    if (width === 390) {
                        const point = await p.evaluate(`(()=>{const r=document.querySelector('[data-btn="${key}"]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                        await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...point,id:1}]});
                        await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    } else {
                        const code = 'Digit'+n, k=String(n);
                        await p.send('Input.dispatchKeyEvent',{type:'rawKeyDown',code,key:k,windowsVirtualKeyCode:48+n});
                        await p.send('Input.dispatchKeyEvent',{type:'keyUp',code,key:k,windowsVirtualKeyCode:48+n});
                    }
                };
                const reply = (i, ok) => p.evaluate(`OVStage.onFrame({type:'stage_result',id:sent[${i}].id,ok:${ok},error:'Too fast: wait a moment.'})`);
                await state(false,'initial off');
                await press(); await state(true,'optimistic on');
                await reply(0,false); await state(false,'refused on returns to off');
                assert.equal(await p.evaluate('document.querySelector(".stage-pad-line").textContent'),'Too fast: wait a moment.',label+' existing status');
                await press(); await reply(1,true); await state(true,'accepted on stays lit');
                await press(); await state(false,'optimistic off');
                await reply(2,false); await state(true,'refused off restores on');
                // A late refusal cannot undo a newer accepted choice.
                await press(); await press(); await reply(4,true); await reply(3,false);
                await state(true,'late refusal cannot undo newer accepted choice');
                // If both choices are refused in reverse reply order, restore the last accepted choice.
                await press(); await press(); await reply(6,false); await state(false,'earlier outstanding choice remains');
                await reply(5,false); await state(true,'both refused restore accepted choice');
                await press('lamp'); await reply(7,false); await state(false,'other toggle restores its own state','lamp');
                await state(true,'other toggle does not alter map');
                await p.evaluate('canSend=false'); await press(); await state(true,'unsent choice leaves state alone');
                await p.evaluate('canSend=true');
                await press(); await state(false,'waiting choice before close');
                await p.evaluate('OVStage.closed()'); await state(true,'close drops the unconfirmed light');
                await reply(8,true); await state(true,'late reply after close ignored');
                const reset = async () => {
                    await p.evaluate('OVStage.onFrame(' + JSON.stringify({...frame,game:{...frame.game,playing:false}}) + ')');
                    await p.evaluate('OVStage.onFrame(' + JSON.stringify(frame) + ')');
                    await state(false,'new pad starts off');
                };
                await reset();
                await press(); await state(true,'pending on before new pad');
                await reset(); await reply(9,true); await state(false,'old pad reply cannot relight new pad');
                await press(); await state(true,'pending on before game stops');
                await p.evaluate('OVStage.onFrame({type:"stage",elements:[]})');
                await p.evaluate('OVStage.onFrame(' + JSON.stringify(frame) + ')');
                await reply(10,true); await state(false,'old game reply cannot relight new game');
                await press(); await state(true,'waiting choice before pending limit');
                await p.evaluate(`for(let i=0;i<49;i++)document.querySelector('[data-btn="lamp"]').click()`);
                await state(true,'still in pending limit');
                await p.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit3'}))`);
                await state(false,'ordinary held button evicts pending light at limit');
                await p.evaluate(`document.dispatchEvent(new KeyboardEvent('keyup',{code:'Digit3'}))`);
                await reply(11,true); await state(false,'evicted reply ignored');
                await p.evaluate('OVStage.closed()');
                // When the game says which switches are on, that state is still the displayed truth.
                await p.evaluate('OVStage.onFrame({type:"stage_view",view:{sprites:[]},you:{on:[]}})');
                await state(false,'authoritative empty list is off');
                await p.evaluate('OVStage.onFrame({type:"stage_view",view:{sprites:[]},you:{on:["map"]}})');
                await state(true,'authoritative map is on');
                assert.equal(await p.evaluate('sent.length'),63,label+' no duplicate sends by display handling');
                cases++;
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { await browser.close(); }
    assert.equal(cases,4);
    console.log('stage-toggle-refusal-chrome: '+cases+' neutral game display cases passed (390 touch, 1280 keyboard, Paper/Vibe)');
})().catch(e=>{console.error(e);process.exitCode=1});
