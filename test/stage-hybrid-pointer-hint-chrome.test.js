'use strict';
// Only the game's descriptive hint is under test. No Stage session, device, media or control code runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome is required');
    console.log('stage-hybrid-pointer-hint-chrome: skipped (no Chrome)'); process.exit(0);
}
const source = fs.readFileSync(path.join(__dirname,'../public/stage-view.js'),'utf8');
const coarse = source.match(/^\s*const coarse = .*;$/m)[0];
const start = source.indexOf('    function hintOf(game) {'), end = source.indexOf('    function renderPad() {', start);
assert.ok(start >= 0 && end > start);
const hint = source.slice(start,end);
const page = theme => {
    const t = BUILTIN_THEMES.find(x=>x.id===theme), vars=Object.entries(t.variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme-mode="${t.mode}" data-ov-motion="off" style="${vars}"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'"><style>body{background:var(--bg-primary);color:var(--text-primary)}</style><p id="tip" role="status"></p><script>
window.drawTip=({primary,any,game,keys,touchKeys,deskKeys,buttons,missingMedia})=>{
    const win=missingMedia?{}:{matchMedia:q=>({matches:q==='(pointer: coarse)'?primary:q==='(any-pointer: coarse)'?any:false})};
    const padKeys=touch=>(touch?(touchKeys??keys):(deskKeys??keys))?['dummy']:[],buttonsOf=()=>buttons?['dummy']:[];
    ${coarse}
    ${hint}
    const tip=document.getElementById('tip');tip.textContent=hintOf(game);return {text:tip.textContent,primaryCoarse:coarse()};
};</script></html>`;
};
const game = { tap:'Keyboard example', tap_touch:'Touch example' };
const cases = [
    ['hybrid has touch words', {primary:false,any:true,game,keys:true}, 'Touch example'],
    ['mouse only', {primary:false,any:false,game,keys:true}, 'Keyboard example'],
    ['touch primary', {primary:true,any:true,game,keys:true}, 'Touch example'],
    ['primary match on older browser', {primary:true,any:false,game,keys:true}, 'Touch example'],
    ['hybrid with desk keys and no explicit words', {primary:false,any:true,game:{tap:'Keyboard example'},deskKeys:true}, 'Use the keys below.'],
    ['hybrid with only touch-mode keys (no rendered pad)', {primary:false,any:true,game:{tap:'Keyboard example'},touchKeys:true,deskKeys:false}, 'Keyboard example'],
    ['hybrid with buttons and no explicit words', {primary:false,any:true,game:{tap:'Keyboard example'},buttons:true}, 'Use the keys below.'],
    ['mouse-only with keys and no explicit words', {primary:false,any:false,game:{tap:'Keyboard example'},keys:true}, 'Keyboard example'],
    ['touch with keys and no explicit words', {primary:true,any:true,game:{tap:'Keyboard example'},keys:true}, 'Use the keys below.'],
    ['touch with buttons and no explicit words', {primary:true,any:true,game:{tap:'Keyboard example'},buttons:true}, 'Use the keys below.'],
    ['touch without controls or touch words', {primary:true,any:true,game:{tap:'Keyboard example'}}, 'Keyboard example'],
    ['no matchMedia', {missingMedia:true,primary:false,any:false,game}, 'Keyboard example'],
    ['no game', {primary:false,any:true,game:null}, ''],
];
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const c=await browser.newContext(),p=await h.openPage(browser,c,{width,height:850,block:['http://*','https://*']});
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(page(theme)).toString('base64'));
                for(const [label,input,want] of cases){
                    const got=await p.evaluate(`drawTip(${JSON.stringify(input)})`);
                    assert.equal(got.text,want,`${width}/${theme} ${label}`);
                    assert.equal(got.primaryCoarse,!!(input.primary&&!input.missingMedia),`${width}/${theme} ${label}: mode helper unchanged`);
                }
                console.log(`${width}/${theme}: ${cases.length} inert descriptions and primary-mode controls`);
            } finally { await p.close(); await c.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
