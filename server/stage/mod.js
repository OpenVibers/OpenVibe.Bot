'use strict';
/**
 * A custom stage element's sealed frame (12-04, the owner: "a modular, moddable system … anyone can add elements"):
 * GET /stage/mod/:robot/:element answers the element's own HTML (its <style> and <script> included) as a document the
 * browser seals by its Content-Security-Policy:
 *   - sandbox allow-scripts: an opaque origin, so no cookies, no storage of Bot's, no reach into the page around it,
 *     no top navigation, no popups, no forms;
 *   - connect-src 'none' (and default-src 'none'): no fetch, XHR, WebSocket or beacon; pictures and sounds only from
 *     data:, blob: and the stage's own uploads (/stage-assets/…);
 *   - frame-ancestors: only Bot's own pages and the sites that may frame the stage.
 * The overlay (public/stage-view.js) hands it the live values its element names ({ type: 'ov-stage-mod', values }) and
 * takes back a press ({ type: 'ov-stage-mod-press', name, args }) only for a game action the owner allowed.
 *
 * In the frame, the code has `stage`:
 *   stage.values               the latest values, by name (game.hud.food → 12)
 *   stage.on(fn)               fn(values) now and on every change
 *   stage.press(name, args)    a game action the owner allowed (props.presses)
 * and a `stagevalues` event on window with the values as its detail.
 */
const BRIDGE = `(function(){var v={},fns=[],parent=window.parent;
function emit(){for(var i=0;i<fns.length;i++){try{fns[i](v);}catch(e){console.error(e);}}try{window.dispatchEvent(new CustomEvent('stagevalues',{detail:v}));}catch(e){}}
window.addEventListener('message',function(ev){if(ev.source!==parent)return;var d=ev.data;if(!d||d.type!=='ov-stage-mod'||typeof d.values!=='object'||!d.values)return;v=d.values;window.stage.values=v;emit();});
window.stage={values:v,on:function(fn){if(typeof fn==='function'){fns.push(fn);try{fn(v);}catch(e){console.error(e);}}},
press:function(name,args){parent.postMessage({type:'ov-stage-mod-press',name:String(name||''),args:args&&typeof args==='object'?args:{}},'*');}};
parent.postMessage({type:'ov-stage-mod-ready'},'*');})();`;

/** The document: a transparent page, the bridge, then the owner's HTML. */
function modDocument(code, { title = '' } = {}) {
    const safeTitle = String(title || 'Custom element').replace(/[<&>"]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '>': '&gt;', '"': '&quot;' }[c]));
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>`
        + '<meta name="color-scheme" content="light"><style>:root{color-scheme:light}html,body{margin:0;height:100%;background:transparent;color:#fff;font:14px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}</style>'
        + `<script>${BRIDGE}</script></head><body>${String(code || '')}</body></html>`;
}

/** The sealing policy: the page's origin for its uploads, and who may frame it. */
function modCsp({ origin, ancestors }) {
    const own = String(origin || '').replace(/\/+$/, '');
    return [
        'sandbox allow-scripts',
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        `img-src data: blob: ${own}/stage-assets/`,
        `media-src data: blob: ${own}/stage-assets/`,
        'font-src data:',
        "connect-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        `frame-ancestors ${ancestors}`,
    ].join('; ');
}

module.exports = { modDocument, modCsp, BRIDGE };
