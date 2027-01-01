'use strict';
// A toast must stay clear of the visible sheet head and its button. Only the production toast renderer/placer
// and panel.css are mounted here: neutral test markup, no Stage engine, device, poll or network requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stage-toast-keeps-sheet-head-chrome: skipped (no Chrome)'); process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'stage-view.js'), 'utf8');
const first = src.indexOf('    let toastTimer = 0;');
const last = src.indexOf('    // ── The other elements:', first);
assert.ok(first >= 0 && last > first && src.slice(first,last).includes('function placeToast()'), 'use the page’s actual toast and placer');
const toastCode = src.slice(first,last);
const page = (theme, layout) => `<!doctype html><html data-ov-motion="off" data-theme-mode="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sheet and notice</title>
<link rel="icon" href="data:,"><link rel="stylesheet" href="/panel.css">
<style>:root{color-scheme:${theme};--surface:${theme==='light'?'#fff':'#151c26'};--text:${theme==='light'?'#172535':'#eee'};--line:${theme==='light'?'#b9c2cc':'#485665'}} body{margin:0;background:var(--surface);color:var(--text)}#surface{position:relative;width:100%;height:240px;background:#34536a}.fixture-content{height:190px;flex:none}</style>
<body><main id="surface"><div class="stage-layer ${layout==='short'?'is-overlay is-short':''}"${layout==='short'?' style="--stage-safe-b:70px"':''}><div class="stage-chrome">
<div class="stage-sheet ${layout==='short'?'stage-picker':''}" role="dialog" aria-label="Example sheet" data-bot-hit>
<div class="stage-sheet-head"><strong>Example sheet with a readable heading</strong><button class="stage-x" type="button" aria-label="Close">×</button></div>
${layout==='short'?'<div class="stage-styles"><button class="stage-style" type="button">Example</button></div><button class="stage-go" type="button">Choose</button>':'<div class="fixture-content">Ordinary sheet content</div>'}
</div></div></div></main><script>
const doc=document,layer=document.querySelector('.stage-layer'),chrome=layer.querySelector('.stage-chrome'),hit=null;
const wake=()=>{},el=(tag,name,attrs)=>{const x=document.createElement(tag);x.className=name;for(const [k,v] of Object.entries(attrs))x.setAttribute(k,v);return x};
${toastCode}
window.pressed=0;document.querySelector('.stage-x').addEventListener('click',()=>pressed++);
window.showNotice=()=>toast('The example is closed.');
window.readBoxes=()=>{const s=document.querySelector('.stage-sheet'),t=document.querySelector('.stage-toast'),head=s.querySelector('.stage-sheet-head'),close=s.querySelector('.stage-x');
const rect=n=>{const r=n.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
return {toast:rect(t),heads:head.getClientRects().length?[rect(head)]:[...head.children].map(rect),close:rect(close),body:getComputedStyle(document.body).backgroundColor,
pointer:getComputedStyle(t).pointerEvents,wide:document.documentElement.scrollWidth>innerWidth};};
window.showNotice();
</script></body></html>`;
const server=http.createServer((req,res)=>{
    const u=new URL(req.url,'http://fixture');
    if(u.pathname==='/panel.css'){res.writeHead(200,{'content-type':'text/css'});return res.end(fs.readFileSync(path.join(__dirname,'..','public','panel.css')));}
    if(u.pathname==='/'){res.writeHead(200,{'content-type':'text/html'});return res.end(page(u.searchParams.get('theme')==='light'?'light':'dark',u.searchParams.get('layout')==='short'?'short':'full'));}
    res.writeHead(404);res.end();
});
const overlaps=(a,b)=>a.right>b.left&&a.left<b.right&&a.bottom>b.top&&a.top<b.bottom;
(async()=>{
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const base='http://127.0.0.1:'+server.address().port;
    let browser;
    try {
        browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280])for(const theme of ['light','dark'])for(const layout of ['full','short']){
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:844,block:['https://*']});
            const label=`${width} ${theme} ${layout}`;
            try {
                if(width===390)await p.send('Emulation.setTouchEmulationEnabled',{enabled:true});
                await p.goto(base+'/?theme='+theme+'&layout='+layout);
                await p.evaluate('showNotice();1');
                const m=await p.evaluate('readBoxes()');
                assert.equal(m.body,theme==='light'?'rgb(255, 255, 255)':'rgb(21, 28, 38)',label+' actual theme');
                assert.ok(m.heads.every(r=>r.width>0&&r.height>0),label+' real sheet head boxes');
                assert.ok(m.heads.every(r=>!overlaps(m.toast,r)),label+' toast never covers the sheet head '+JSON.stringify(m));
                assert.ok(m.toast.top>=0&&m.toast.bottom<=240&&!m.wide,label+' notice inside stage, no sideways scroll');
                assert.equal(m.pointer,'none',label+' no pointer interception');
                assert.ok(m.close.width>=44&&m.close.height>=44,label+' close stays a thumb target');
                if(width===390){
                    const x=(m.close.left+m.close.right)/2,y=(m.close.top+m.close.bottom)/2;
                    assert.equal(await p.evaluate(`document.elementFromPoint(${x},${y}).closest('.stage-x')!==null`),true,label+' target visible');
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                }else{
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                    assert.equal(await p.evaluate("document.activeElement.matches('.stage-x')"),true,label+' keyboard focus');
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                }
                await h.eventually(async()=>assert.equal(await p.evaluate('pressed'),1,label+' local button activates once'));
                await p.evaluate("window.savedSheet=document.querySelector('.stage-sheet');savedSheet.remove();placeToast();1");
                assert.equal(await p.evaluate("document.querySelector('.stage-toast').style.top"),'10px',label+' without sheet returns to the usual top');
                // The same existing notice is re-placed after a sheet appears, not recreated.
                await p.evaluate("chrome.prepend(savedSheet);placeToast();1");
                const late=await p.evaluate('readBoxes()');
                assert.ok(late.heads.every(r=>!overlaps(late.toast,r)),label+' a sheet opened after the notice also keeps its heading clear');
                console.log(label+': heading clear '+JSON.stringify({toast:[m.toast.top,m.toast.bottom],head:m.heads.map(r=>[r.top,r.bottom])})+', close accessible, no overflow');
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{if(browser)await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
