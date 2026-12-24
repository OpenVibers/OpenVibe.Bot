'use strict';
/**
 * The Stage page (/panel/:id/stage): where a robot's owner makes what their stream shows (design
 * ~/openvibe/research-2026-12-03/stage.md). The page is a shell; public/stage-editor.js builds it from the stage's own
 * calls (server/stage/api.js, mounted at /panel/:id/stage/api with the owner's session) and shows the stage live, in
 * the robot's own overlay over a stand-in for the video.
 */
const { page, esc } = require('../web/render');

function renderStageEditor({ robot, liveUrl = null, isPublic = false, baseUrl = '', username = '' }) {
    const id = esc(robot.id);
    const body = `<main id="main" class="stage-editor" data-stage-editor data-robot="${id}" data-user="${esc(username)}"${liveUrl ? ` data-live="${esc(liveUrl)}"` : ''}>
<header class="se-head">
<a class="se-back" href="/panel/${id}">${esc(robot.name)}</a>
<h1>Stage</h1>
<p class="se-lede">What your viewers see and play over your stream: a game everyone plays together, live counts, pictures, buttons.</p>
${isPublic ? '' : `<form class="se-warn" method="post" action="/robots/${id}/on-stream"><span>Only its members see the stage until you show it on your stream.</span><button class="se-btn is-primary" type="submit">Show on your stream</button></form>`}
</header>
<section class="se-preview" aria-label="Live preview">
<div class="se-screen"><iframe title="Your stage, live" src="/panel/${id}/embed?mode=overlay&amp;video=0&amp;backdrop=1" loading="lazy"></iframe></div>
<p class="se-hint">Live: this is your stage as viewers get it. Play it here, drop food, try your buttons.${liveUrl ? ` <a href="${esc(liveUrl)}" rel="noopener">Open your channel</a>` : ''}</p>
${isPublic ? `<div class="se-obs"><label for="se-obs-url">In OBS or any restream: add a Browser source with this link over your camera (1920 × 1080). The game draws live on a clear background.</label>
<div class="se-obs-row"><input id="se-obs-url" class="se-obs-url" type="text" readonly value="${esc(`${baseUrl}/stage/overlay/${robot.id}?fill=1`)}" data-se-obs><button class="se-btn" type="button" data-se-obs-copy>Copy</button></div>
<p class="se-hint">The game fills the whole source (fill=1). For a shape of its own instead, end the link with ?aspect=16:9, ?aspect=9:16 for a phone stream, or ?aspect=4:3.</p>
<label for="se-play-url">Anyone can play it here too, stream or not, on its background (the Look tab):</label>
<div class="se-obs-row"><input id="se-play-url" class="se-obs-url" type="text" readonly value="${esc(`${baseUrl}/stage/play/${robot.id}`)}" data-se-obs><button class="se-btn" type="button" data-se-obs-copy>Copy</button></div></div>` : ''}
</section>
<section class="se-block" aria-labelledby="se-on"><h2 id="se-on">On your stage</h2><div class="se-list" data-se-list><p class="se-empty">Loading…</p></div></section>
<section class="se-block" aria-labelledby="se-add"><h2 id="se-add">Add</h2><div class="se-add" data-se-add></div></section>
<section class="se-block se-modules-sec" aria-labelledby="se-modules-h">
<div class="se-modules-head"><div><h2 id="se-modules-h">Modules</h2><p class="se-sub">Versioned pieces of game code people published. Copy <code>require('@owner/name@N')</code> into a game, or publish your own.</p></div>
<div class="se-modules-actions"><button class="se-btn se-modules-browse" type="button" data-se-modules-browse>Browse modules</button><button class="se-btn is-primary se-modules-new" type="button" data-se-modules-new hidden>Publish a module</button></div></div>
<div class="se-modules-inline" data-se-modules><p class="se-empty">Loading modules…</p></div>
</section>
<section class="se-block" aria-labelledby="se-pics"><h2 id="se-pics">Pictures and sounds</h2><p class="se-sub">Sprite sheets and images (PNG, WebP or GIF, up to 1 MB) and short sounds for the game's moments (MP3, OGG or WAV, up to 512 KB).</p><div class="se-pictures" data-se-pictures></div></section>
<section class="se-block se-ai" aria-labelledby="se-ai"><h2 id="se-ai">Make it with AI</h2>
<p>Your agent has the stage as tools: ask it "put a high-score board top right" or "make a game where viewers race crabs". <a href="/docs/stage">How games work</a></p>
<p class="se-sub">Any AI can make a whole game, art and all: give it <a href="/docs/stage.md">openvibe.bot/docs/stage.md</a> and your idea, then load what it makes here (Add, A pack) or paste its code in the game's Code tab.</p>
<p><a class="se-btn" data-se-codes href="https://openvibe.codes/" rel="noopener">Make a game with Codes</a></p>
<div class="se-art" data-se-art aria-live="polite"></div></section>
<div class="se-sheet-host" data-se-sheet></div>
</main>`;
    // stage-view.js first: the Look tab draws each style as the game does.
    // stage-sprites.js: a sheet from a video or GIF, made in the owner's browser (the Look tab's "From a video or GIF").
    return page(`Stage · ${robot.name}`, body, { scripts: ['/panel/stage-art.js', '/panel/stage-view.js', '/panel/stage-sprites.js', '/panel/stage-editor.js'], bodyClass: 'stage-editor-body', robots: 'noindex' });
}

/**
 * A recorded game played back (games.play; public/stage-replay.js): the overlay's renderer over a plain backdrop. With
 * a listing (a stage game on OpenVibe.Design's gallery) it fetches that game's recording itself.
 */
function renderReplay({ listing = null, card = false } = {}) {
    // card: a gallery card's moving picture (Design's list), without the words.
    const body = `<div data-bot-overlay hidden${listing ? ` data-listing="${esc(listing)}"` : ''}></div>
${card ? '' : '<p class="stage-replay-tag" data-replay-status>Played by pretend viewers</p>'}`;
    return page('A game, played', body, { scripts: ['/panel/stage-art.js', '/panel/stage-view.js', '/panel/stage-replay.js'], bodyClass: `stage-replay-body${card ? ' is-card' : ''}`, robots: 'noindex' });
}

/**
 * A robot's stage on tape (server/stage/tape.js; public/stage-tape.js) over a recording of its stream: transparent, it
 * draws the game as it was at the time the page around it hands it (OpenVibe.Video's watch page: ov-stage-time), and
 * sizes it to that video (ov-bot-video).
 */
/**
 * The stage for OBS (12-10, Maticus: Shrimp Quest was missing from his Kick restream): a Browser source over the camera
 * draws the game live and transparent, with nothing to press (public/stage-overlay.js on the watch socket). Only for a
 * stage shown on a stream (embed_public), which anyone may watch already.
 */
function renderObsOverlay({ robot }) {
    const body = `<main id="panel" class="stage-tape-host stage-obs-host" data-robot-id="${esc(robot)}"><div data-bot-overlay hidden></div></main>`;
    return page('Stage overlay', body, { scripts: ['/panel/stage-art.js', '/panel/stage-view.js', '/panel/stage-overlay.js'], bodyClass: 'stage-replay-body is-tape is-obs', htmlClass: 'is-tape', colorScheme: 'light', robots: 'noindex' });
}

function renderTape({ robot, parentOrigins = [], live = false }) {
    // live: the game as it is now (a channel's card on OpenVibe.Live's home), not a recording's time.
    const body = `<main id="panel" class="stage-tape-host" data-robot-id="${esc(robot)}" data-tape="${esc(robot)}"${live ? ' data-live' : ''} data-parent-origins="${esc(parentOrigins.join(' '))}"><div data-bot-overlay hidden></div></main>`;
    // See-through over the video: Chrome shows the page behind a frame only when the frame and its document use the
    // same colour scheme, and a frame left `normal` takes its page's (dark on OpenVibe.Video). So both say light: the
    // watch page gives its frame `color-scheme: light` (the game draws in its own colours either way).
    return page('A game, on tape', body, { scripts: ['/panel/stage-art.js', '/panel/stage-view.js', '/panel/stage-tape.js'], bodyClass: 'stage-replay-body is-tape', htmlClass: 'is-tape', colorScheme: 'light', robots: 'noindex' });
}

module.exports = { renderObsOverlay, renderStageEditor, renderReplay, renderTape };
