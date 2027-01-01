'use strict';

/**
 * The non-API surface: the front page at `/` (web/home.js), `/robots.txt`, `/sitemap.xml`, `/llms.txt`,
 * `/llms-full.txt`, `/manifest.webmanifest`, `/install`, a 302 to OpenVibe Link's installer script (the one-paste command,
 * ADR-043), and the signed-in pages (the five-minute path and the profile-rendered panel, plan T15 step 3):
 *
 *   GET  /robots           the signed-in person's robots and the "add a robot" form
 *   POST /robots           add one (form post) → 303 to its panel (a `sim` robot), else 201 with its pairing page
 *   GET  /pair/:id         the owner only: a fresh pairing code and the installer command (never minted for a
 *                          cross-site navigation or a prefetch: those go to /robots)
 *   GET  /panel/:id        a member (or anyone on a `queue` robot): the panel, rendered from the profile
 *   GET  /panel/:id/embed  the panel for a frame (plan T15 R9): a signed-in member's role as /panel/:id decides it,
 *                          otherwise `watcher` (video and readouts, no control) when the owner allows embedding,
 *                          otherwise 403 with a link out. Never redirects to sign in; framed only by the
 *                          BOT_EMBED_ORIGINS allow-list (CSP frame-ancestors), every other page by itself
 *   POST /robots/:id/embed the owner only: allow (embed_public=on) or stop (off) anonymous read-only embedding → 303 to its panel
 *   POST /robots/:id/on-stream the owner only: show the panel where it is embedded, then 303 to their Live channel's bind prompt
 *   POST /robots/:id/access the owner only: who may drive (private | invite | queue) → 303 to its panel
 *   POST /robots/:id/commission, /uncommission  the owner only: per-robot limits above the profile default → 303
 *   POST /robots/:id/limits                      the owner only, commissioned: this robot's top speed and turn → 303
 *   POST /robots/:id/operators            the owner only: add a person by @username with a role → 303 to its panel
 *   POST /robots/:id/operators/:subject/remove   the owner only: remove a person (never the owner row) → 303
 *   POST /robots/:id/queue/leave          any signed-in person: leave the robot's turn queue → 303
 *   GET  /panel/panel.js, /panel/embed-frame.js, /panel/panel.css   the panel client, the framed panel's theme and
 *                          height adapter, and its sheet (public/, no build step)
 *
 * The panel and embed pages carry their own CSP (PANEL_CSP / embedCsp): the live camera plays the robot's
 * OpenRestream WebRTC session with the pinned mediasoup-client ESM build from esm.sh, so those two pages alone
 * allow that script origin and OpenRestream's signaling; the rest of the site keeps `default-src 'self'`.
 *
 * Not signed in → 302 to /auth/login?next=<the page>. No access → 403 (bot.not_an_operator / bot.forbidden).
 * Pages are never cached: a pairing page carries a live code. Adding a robot and minting a code count against
 * the signed-in person's `bot.robot.manage` limit, the same one /api/v1 applies.
 */
const path = require('path');
const express = require('express');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const appIcon = require('openvibe-shared/app-icon');
const { getProfile, listProfiles, loadProfiles } = require('../profiles');
const { frameAncestors } = require('../config');
const { BotError, json } = require('../util');
const kits = require('../kits');
// The Android app's published download: an https URL on GitHub releases or openvibe.link, or nothing (the app is in
// testing). Read on each request, so setting it in the env file and restarting is all a release needs.
function linkApkUrl() {
    const v = String(process.env.LINK_ANDROID_APK_URL || '').trim();
    return /^https:\/\/(github\.com\/OpenVibers\/OpenVibe\.Link\/releases\/|openvibe\.link\/)[^\s"'<>]+$/.test(v) ? v : null;
}
// The same public line Link shows before a computer is paired. No account, code or machine id.
async function pairingWords(base) {
    try {
        const response = await fetch(new URL('/api/v1/machines/pairing-words', base), {
            headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(1200),
        });
        if (!response.ok) return null;
        const { text } = await response.json();
        return typeof text === 'string' && text.trim() ? text : null;
    } catch { return null; } // An unavailable explanation must not prevent phone pairing.
}

const { renderPanel, renderEmbedRefused, renderDrivePage, renderPairingPage, renderPhonePage, renderPhoneLinkPage, renderSharePage, renderShareGone, renderLinkPage, renderSignInPage, renderClaimPage, renderClaimApproved, renderFirstRunPage, renderMixerFromGallery, renderStageFromGallery, renderControllersPage, overlayStickMarkup, overlaySlider, isStage } = require('./render');
const sharedServe = require('openvibe-shared/serve');
const layoutStore = require('./layouts');
const surface = require('./surface');
const uiLayout = require('openvibe-sdk/ui-layout');
const { createMachineScreen } = require('../machine-screen');
const { createScreenShares } = require('../screen-shares');
const { renderDocsIndex, renderDriversPage, renderProfilesPage, renderAutomationPage, renderComputersPage, renderStagePage } = require('./docs');
const { renderSdCard } = require('./sd-card');
const { checkProfile } = require('../profiles');
const { driverReport } = require('../device-drivers');
const { renderHome, renderUpdates, renderNotFound, HOME_CSP } = require('./home');
const { renderDirectory, renderModels, renderModel, renderRobotPage, renderAddRobot, renderSubmit, renderSubmissions, modelOf, sortModels } = require('./directory');
const { createNetworkReads } = require('./network-reads');
const { LICENSES } = require('../submissions');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const HOLD_RESEND_MS = 150;
// The rover /try drives, as shipped (server/profiles/sim.rover.json, validated).
const TRY_PROFILE = loadProfiles().get('sim.rover');
// The tagline stated for openvibe.bot (openvibe-contracts manifests/services/bot.json site.tagline).
const SITE_TAGLINE = 'An open control panel for robots';
// Every public GET page, for the sitemap. The interactive pages (/robots, /pair/, /panel/) need a session and
// are Disallowed in robots.txt; the API and sign-in are not pages, and neither is /install (a 302 to the installer
// script: a sitemap that lists a redirect wastes the crawl on it).
// 12-15: /setup/sd-card (a robot from a blank microSD card) was described to AI crawlers but in no sitemap.
const PUBLIC_PAGES = ['/', '/try', '/robots', '/models', '/setup/sd-card', '/docs', '/docs/stage', '/docs/drivers', '/docs/profiles', '/docs/automation', '/docs/computers', '/updates', '/terms', '/privacy', '/dmca'];
// The public pages an AI crawler can read, for /llms.txt and /llms-full.txt (llmstxt.org). Same pages as the
// sitemap minus /install (a 302 to the installer script, not a page); no signed-in or per-robot page, nothing
// under the API or /internal. `note` is the one-line llms.txt entry, `text` the page's full text in llms-full.txt,
// written from what the page and its renderer actually say (README "Owns", web/home.js, web/docs.js, shared/legal).
const LLMS_NAME = 'OpenVibe.Bot';
const LLMS_SUMMARY = 'An open control panel for robots: pair a robot with one pasted command and drive it from any '
    + 'browser, with roles and limits on every command.';
const AGENT_GREETING = [
    '# Hello, crawlers and AI agents: every one of you is welcome on every OpenVibe site.',
    '# Start at /llms.txt. Every page has a Markdown version: add .md to its address, or send Accept: text/markdown.',
    '# To act for a person: /.well-known/mcp.json and the network MCP server https://openvibe.services/mcp',
    '# The whole network, every site: https://openvibe.network/llms.txt',
].join('\n');
/** The curl + jq recipes and agent links carried by /llms.txt and /llms-full.txt. */
function commandLineBlock(base) {
    return [
        '## Command line', '',
        'Public JSON and Markdown with curl and jq:', '',
        '```sh',
        `curl -fsS "${base}/api/v1/profiles" | jq ".profiles | length"`,
        `curl -fsS "${base}/api/v1/kits" | jq ".kits | map(.id)"`,
        `curl -fsS -H "Accept: text/markdown" "${base}/try" | head -20`,
        '```', '',
        `Agent descriptor: ${base}/.well-known/agent.json`,
        `MCP servers: ${base}/.well-known/mcp.json`,
        `OpenAPI: ${base}/openapi.json`,
        'The whole network for agents: https://openvibe.network/agents',
        '',
    ].join('\n');
}
const LLMS_NO_TWIN = new Set(['/terms', '/privacy', '/dmca']);
const LLMS_LEGAL = new Set(['/terms', '/privacy', '/dmca']);
const LLMS_PAGES = [
    {
        path: '/', title: 'OpenVibe.Bot — drive your robot from any browser',
        note: 'What Bot is, and how a robot goes from added to driving.',
        text: 'OpenVibe.Bot is the open control panel for robots. Add a robot and pick its profile, pair it by pasting one command on the robot\'s computer, then drive it from any browser. The panel lays its controls out from the robot\'s profile: a touch joystick, the keyboard, a gamepad, buttons and sliders, with a latency meter. Every command passes one gate with roles, per-robot limits, cooldowns and a turn budget. Stop is one optional button that sends the machine\'s own stop; a stop pressed on the robot itself stays local. An owner can add people by username as operators or viewers, or open a queue where visitors take turns. A simulated rover runs inside Bot, so the whole panel can be tried before any hardware exists.',
    },
    {
        path: '/try', title: 'Try the panel with a simulated rover',
        note: 'Drive a simulated rover in the browser, no account and no hardware.',
        text: 'A rover simulated in the visitor\'s own browser, driven through the same OpenVibe.Bot panel a paired robot gets: a touch joystick, the keyboard (W A S D or the arrows, Space to stop) or a gamepad, with the same command shaping and deadman. It has a front camera drawn from its position in a small arena, an ultrasonic distance sensor, three line sensors over a strip of yellow tape, a battery, RGB headlights and a horn. Nothing pressed there moves real hardware, and nothing needs an account. The page ends with the way to a real robot: add one, pair its computer with one pasted command, and the same panel drives it.',
    },
    {
        path: '/setup/sd-card', title: 'A robot from a blank microSD card',
        note: 'Set up a Raspberry Pi robot from a blank card with no screen or keyboard: the card adds the robot by itself.',
        text: 'A guided setup for a Raspberry Pi robot starting from a blank microSD card. Signed in, the person describes the robot (name, model, who may drive, its camera on their OpenVibe.Live channel) and their Wi-Fi, and chooses a login; the page makes the card\'s two cloud-init files, user-data and network-config, in the browser, so the Wi-Fi and login passwords never reach openvibe.bot (the login password is stored hashed with SHA-512 crypt). They write Raspberry Pi OS Lite (64-bit) to the card with Raspberry Pi Imager without its customisation, copy the two files to the card\'s bootfs drive and switch the robot on. On first boot the Pi joins the Wi-Fi, turns on SSH and I2C, and runs the OpenVibe installer with the card\'s setup key, which adds the robot to the person\'s account approved, with no code to read off a screen. The page follows the card until the robot is online. A setup key adds one robot and lasts 7 days; a retry before the robot pairs pairs the same robot again. If it does not arrive, the person can SSH to <hostname>.local with the login they chose and read journalctl -u openvibe-setup.',
    },
    {
        path: '/robots', title: 'Robots',
        note: 'The robot directory: robots people list, watchable live, and the models Bot drives.',
        text: 'The OpenVibe.Bot robot directory. Owners may list a robot; a listed robot has a public page where anyone can watch it live through its read-only panel, and a robot whose owner opened a queue lets signed-in visitors take timed turns at the controls. The page also lists every model Bot has a profile for, and, for a signed-in person, their own robots with the way to add one.',
    },
    {
        path: '/models', title: 'Models',
        note: 'Every robot model Bot drives, by how it connects.',
        text: 'The robots OpenVibe.Bot drives, grouped by how they connect: simulated (the rover that runs in Bot and in the browser), on-board (the OpenVibe Link on the robot\'s own computer: the Adeept ADR036 4WD car and its mecanum build, the relay robot for any Linux board), bridge (the Link on a computer or phone next to the robot: Cozmo through PyCozmo, the LOOI desk robot over Bluetooth) and server-side (ONVIF pan-tilt-zoom cameras, nothing to install). Each model has a page with how it connects, its setup steps, its guide and the controls its panel gets.',
    },
    {
        path: '/docs', title: 'Build for OpenVibe.Bot',
        note: 'The build index: drivers and robot profiles.',
        text: 'The build index for OpenVibe.Bot. Two things are open to build against: a driver, a separate program the OpenVibe Link runs and talks to in JSON lines over stdin/stdout, and a robot profile (bot.robot-profile@1), the JSON that says what a robot can do and which widgets its panel shows. The page links the driver guide and the profile guide, and points to the OpenVibe Link plugins tree, the protocol document and the plugin contract.',
    },
    {
        path: '/docs/drivers', title: 'Write a driver',
        note: 'The driver protocol: lifecycle, every message and the safety rules.',
        text: 'The driver protocol spec for OpenVibe.Bot. A driver is a separate executable the OpenVibe Link core starts, in any language, and the two speak JSON lines over stdin/stdout. The page covers what a driver is, the three connection kinds (on-board, bridge and server-side), the start-up lifecycle and restart rules, every message in both directions (hello, command, heartbeat, stop; describe, ready, fault, ack, nack, telemetry, event and video), the safety rules, a minimal Python driver, and how to test and contribute one.',
    },
    {
        path: '/docs/profiles', title: 'Robot profiles',
        note: 'The bot.robot-profile@1 format, a full example and a validator.',
        text: 'The robot profile format (bot.robot-profile@1) that OpenVibe.Bot renders a panel from. The page lists the fields (connection kind, motion kinds, commands, widgets and limits), shows a full example, and has a validator for a profile you paste. Profiles ship with Bot, including the simulated rover (sim.rover).',
    },
    {
        path: '/docs/automation', title: 'Routines, webhooks and your agent',
        note: 'Steps on a schedule, signed webhooks for a robot\'s events, and the switch that lets your OpenVibe.Actor agent drive.',
        text: 'How a robot on OpenVibe.Bot moves without anyone at the controls, through the same gate as a person (limits, cooldowns, audit). GET /api/v1/me answers a person\'s account ID (subject, username, display_name); a robot\'s answer carries owner_subject, effective_limits (max_speed, max_turn, max_command_ms, heartbeat_ms) and limits_source. POST /api/v1/robots/:id/commission lets its owner raise max_speed and max_turn above the profile default, up to the profile ceiling, and POST /robots/:id/uncommission returns to the defaults; only the owner as a person may do either. Steps are plain lines checked against the robot\'s profile: forward, back, left and right for seconds at a speed, stop, wait, say, face, show, an actuator or camera axis with a value and a hold time, and press for a button; held steps are re-sent inside the deadman window and a refused step stops the rest with its reason. Routines run steps as the owner on demand, every N minutes (at least 5), daily at a UTC time on chosen weekdays, or each time the robot comes online; one runs at a time; 60 steps, 60 seconds a step, 10 minutes in all. Webhooks send a robot\'s bot.robot.online, bot.robot.offline and bot.command.refused events to up to five https addresses, each with its own whsec_ secret shown once, signed like OpenVibe.Events deliveries (X-OpenVibe-Timestamp, X-OpenVibe-Signature-V2, checked with verifyDeliveryV2 from openvibe-sdk/events), to public addresses only, retried after 30 seconds, 2, 10, 30 and 120 minutes. The Your agent switch, off until the owner turns it on, lets the owner\'s OpenVibe.Actor agent see their robots and run steps on that one as the owner, never for anyone else; a steps call on Bot\'s API runs up to 20 steps and 30 seconds and answers done, or stopped with the reason.',
    },
    {
        path: '/docs/stage', title: 'The stage: games and elements on your stream',
        note: 'A game every viewer plays together, live counters, pictures and buttons on your stream, hosted by OpenVibe.Bot.',
        text: 'How to put things on your stream with OpenVibe.Bot\'s stage: elements (game, text, stat, meter, image, button) drawn over your video on your OpenVibe.Live channel and over the camera in your robot\'s panel, placed as shares of the video, with live values in braces ({game.hud.name}, {game.players}, {robot.battery}). A game is JavaScript (module.exports = { meta, init, join, leave, input, owner, tick, view, saves }) that Bot runs in a QuickJS sandbox (no network or files, 16 MB, 20 ms a turn) and draws for every viewer from one world: sprites eased between views, dots, a hud and events. Bot keeps who may play (signed in, guests while allowed), the tap pace, the player cap, time-outs, owner tools for the owner and Mods, and progress for signed-in players. Sprites are PNG sprite sheets with transparency, one row per animation. Shrimp Quest is the first game: spawn a shrimp, tap where it swims, eat the food the owner drops, grow. The API (GET and POST /api/v1/robots/:id/stage, elements, assets, actions) and the agent tools on POST /mcp (stage, stage_template, stage_game_check, stage_element_save, stage_element_remove, stage_tool, stage_asset_add, stage_pack_import). The stage kit makes any game: meta.art draws characters from data (the shrimp, shapes, emoji, or vector parts that swing, bob and blink), meta.tools are the owner\'s buttons, meta.effects what each event looks like (ring, burst, bubbles, sparkle, confetti, word, flash, shake), meta.input takes taps, aiming and keys; the view adds shapes and speech bubbles; require(\'stage/kit\') has movement, collisions, timers, keys and leaderboards; a pack carries a whole game (game.js, art, sounds, options); games are shared on OpenVibe.Design\'s gallery and used on any robot (stage_gallery, stage_gallery_use; /stage/gallery/<listing> plays one with pretend viewers). The guide for AI agents, as Markdown: /docs/stage.md; the example games as text: /docs/stage/templates/star-catch.js and the rest.',
    },
    {
        path: '/docs/computers', title: 'Your computer for your agents',
        note: 'The Link\'s computer plugin: levels set on the computer, approvals there, the agent switch and the API.',
        text: 'How to let your agents use your own computer through the OpenVibe Link\'s computer plugin. Installed with --computer, it runs as your own account, never root, and its only folder is your home. The level is set on the computer only: observe (screenshots, listing and reading files), ask (programs and writes each approved on the computer with openvibe-link approve), trusted (inside its folders without asking) or full. Programs are argv, never a shell line, time-limited and output-capped. The local stop drops it to observe. The switch Let my agent use this computer on openvibe.link/machines lets your OpenVibe.Actor agent use it as you. Bot\'s machine commands take exec, fs and screen, and the computer\'s answer comes back in data.',
    },
    {
        path: '/updates', title: 'What shipped on OpenVibe.Bot',
        note: 'Every change deployed to OpenVibe.Bot, newest first, from the network\'s shared update log.',
        text: 'The update log of OpenVibe.Bot: every change deployed to the site, newest first, each line a commit from the OpenVibers repositories linked to the change itself. Batches of changes become Patch notes on openvibe.blog, and the whole network\'s log is on openvibe.network/updates.',
    },
    {
        path: '/terms', title: 'Terms of Service',
        note: 'The terms for using OpenVibe.Bot.',
        text: 'The terms for using OpenVibe.Bot: who may use it, the OpenVibe account, acceptable use, what you may pair and control, and the limits of the project\'s liability. The service is provided as it is, without warranties.',
    },
    {
        path: '/privacy', title: 'Privacy Policy',
        note: 'What OpenVibe.Bot collects, why, and your choices.',
        text: 'The privacy policy for OpenVibe.Bot: what the service collects and why, the first-party cookies it sets, what is shared with the services that run the network, how long things are kept, and the choices and rights you have over your data.',
    },
    {
        path: '/dmca', title: 'DMCA & Copyright',
        note: 'How to send a copyright notice or counter-notice.',
        text: 'How OpenVibe.Bot handles copyright: its position under the Digital Millennium Copyright Act, how to send a takedown notice, what happens next, counter-notices, and how repeat infringers and false claims are handled.',
    },
];
// The panel plays the robot's live video with mediasoup-client, whose npm package ships no browser
// bundle: the page imports the pinned ESM build OpenVibe.Live uses from esm.sh, and its viewer
// signaling endpoint is OpenRestream's wss host (OpenRestream README "playback descriptor"). Exactly these two
// sources, on the panel and embed pages only — the site-wide CSP (server/app.js) stays as it is.
// Plus Cloudflare's Web Analytics beacon, which the edge adds to every HTML page.
const PANEL_SCRIPT_SRC = 'https://esm.sh https://static.cloudflareinsights.com';
const PANEL_CONNECT_SRC = 'wss://ingest.openre.stream https://cloudflareinsights.com';
const PANEL_CSP = ["default-src 'self'", `script-src 'self' ${PANEL_SCRIPT_SRC}`, `connect-src 'self' ${PANEL_CONNECT_SRC}`,
    "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'"].join('; ');
/** True for a frame one of this site's own pages loads (the browser's Fetch Metadata; one without it reads as not). */
const framedBySelf = (req) => req.headers['sec-fetch-dest'] === 'iframe' && req.headers['sec-fetch-site'] === 'same-origin';
/** The embed's own CSP: the panel's sources plus the frame-ancestors allow-list. */
const embedCsp = (config) => ["default-src 'self'", `script-src 'self' ${PANEL_SCRIPT_SRC}`, `connect-src 'self' ${PANEL_CONNECT_SRC}`,
    `frame-ancestors ${frameAncestors(config)}`, "object-src 'none'", "base-uri 'self'"].join('; ');

const ownerSwitches = require('../owner-switches');

function createWebRoutes(config, { domain = null, sim = null, onvif = null, robotstreamer = null, limits = null, identity = null, hub = null, log = console, submissions = null, routines = null, webhooks = null, claims = null, setupKeys = null, mixerGallery = null, stageGames = null, stageGallery = null, stageTape = null, releaseLastmod } = {}) {
    const r = express.Router();
    // The machines hub belongs to OpenVibe Link (owner, 11-09): every /machines path answers a 301 to Link's hub,
    // signed in or not, so nobody sees a sign-in bounce on the way. There is no page behind this path here any more.
    const LINK_MACHINES = 'https://openvibe.link/machines';
    r.use('/machines', (req, res) => {
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.redirect(301, LINK_MACHINES);
    });
    const networkReads = createNetworkReads({ searchUrl: config.search && config.search.url, log });
    // The public front page is crawlable; sign-in, the API and every signed-in or per-robot page are not.
    r.get('/robots.txt', (req, res) => res.type('text/plain').send([AGENT_GREETING, '', '# Content signals: you may use this site\'s content for search, AI answers (ai-input) and AI training.', 'Content-Signal: search=yes, ai-input=yes, ai-train=yes', '', 'User-agent: *', 'Allow: /$', 'Disallow: /auth/', 'Disallow: /api/',
        'Disallow: /robots/new', 'Disallow: /robots/submit', 'Disallow: /robots/submissions', 'Disallow: /pair/', 'Disallow: /setup/sd-card/keys', 'Disallow: /panel/', 'Disallow: /install', 'Disallow: /link', `Sitemap: ${config.baseUrl}/sitemap.xml`, `# Agent manifest: ${config.baseUrl}/.well-known/agent.json`, `# MCP servers: ${config.baseUrl}/.well-known/mcp.json`, ''].join('\n')));
    // `curl -fsSL` follows the redirect. The target is config only (checked at boot): no query parameter steers it.
    r.get('/install', (req, res) => res.redirect(302, config.installer.sourceUrl));
    // The sitemap lists every public GET page (openvibe-shared/seo); robots.txt already names it.
    r.get('/sitemap.xml', async (req, res, next) => {
        try {
            const pages = PUBLIC_PAGES.map((p) => ({ loc: `${config.baseUrl}${p}`, lastmod: releaseLastmod }));
            if (domain) {
                for (const row of await listProfiles(domain.db)) pages.push({ loc: `${config.baseUrl}/models/${row.profile.id}`, lastmod: releaseLastmod });
                for (const robot of await domain.robots.listListed({ limit: 200 })) {
                    pages.push({ loc: `${config.baseUrl}/r/${robot.id}`, lastmod: new Date(robot.updated_at).toISOString() });
                }
            }
            res.type('application/xml').send(seo.sitemapXml(pages));
        } catch (e) { next(e); }
    });
    // /llms.txt and /llms-full.txt (llmstxt.org, openvibe-shared/seo): the public pages as a plain-text map for
    // language-model crawlers. Only the pages above; the signed-in pages, the API and /internal are not listed.
    // Same headers as robots.txt: text/plain and no explicit Cache-Control.
    // AGT-5: each page that has a Markdown twin is linked at it (openvibe-shared 4.108.0's markdown mode); the try page,
    // the SD-card setup and the legal pages have none and are marked HTML. The legal pages, the sitemap and the full text
    // are ## Optional.
    const llmsLink = (p) => ({ title: p.title, url: `${config.baseUrl}${p.path}`, note: p.note, ...(LLMS_NO_TWIN.has(p.path) ? { html: true } : {}) });
    // The map's Markdown twin: a crawler that names it (/llms.txt.md, or /llms.txt?format=markdown) gets the same map as
    // Markdown. server/app.js keeps those two addresses out of the agent layer, which has no page for the map.
    r.get(['/llms.txt', '/llms.txt.md'], (req, res) => {
        const txt = seo.llmsTxt({
            name: LLMS_NAME, summary: LLMS_SUMMARY, markdown: true, base: config.baseUrl,
            // The shared tail names every other OpenVibe site. It knows Bot by id, so Bot is never one of the "others" at
            // an address that is not https://openvibe.bot (staging, tests); the rest of the tail reads the same.
            agents: { id: 'bot' },
            sections: [{ title: 'Pages', links: LLMS_PAGES.filter((p) => !LLMS_LEGAL.has(p.path)).map(llmsLink) }],
            optional: [
                ...LLMS_PAGES.filter((p) => LLMS_LEGAL.has(p.path)).map(llmsLink),
                { title: 'Sitemap', url: `${config.baseUrl}/sitemap.xml` },
                { title: 'Full text for language models', url: `${config.baseUrl}/llms-full.txt` },
            ],
        });
        const block = commandLineBlock(config.baseUrl);
        const optionalAt = txt.indexOf('\n## Optional\n');
        const map = optionalAt >= 0 ? txt.slice(0, optionalAt + 1) + block + txt.slice(optionalAt + 1) : txt + '\n' + block;
        const twin = String(req.path || '').endsWith('.md') || (req.query && req.query.format === 'markdown');
        return twin ? res.type('text/markdown; charset=utf-8').send(map) : res.type('text/plain').send(map);
    });
    r.get('/llms-full.txt', (req, res) => {
        const body = seo.llmsFull({
            site: LLMS_NAME, summary: LLMS_SUMMARY, base: config.baseUrl,
            sections: [{ title: 'Pages', pages: LLMS_PAGES.map((p) => ({ title: p.title, url: p.path, text: p.text })) }],
        });
        const broader = body.indexOf('\n## ');
        const block = commandLineBlock(config.baseUrl);
        res.type('text/plain').send(broader >= 0 ? body.slice(0, broader + 1) + block + body.slice(broader + 1) : block + body);
    });
    // Browsers ask for /favicon.ico on their own (a 404 page links no icon): the app icon, as SVG.
    r.get('/favicon.ico', (req, res) => res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(appIcon.favicon({ site: 'bot' })));
    // The web app manifest. Its icons are the shared set (openvibe-shared/app-icons, under /shared/icons): it named
    // /assets/logo-*.png, which this site never served (every install icon was a 404 until 2026-10-17).
    r.get('/manifest.webmanifest', (req, res) => {
        res.type('application/manifest+json').send(JSON.stringify({
            ...appIcon.manifest({ site: 'bot', name: 'OpenVibe.Bot', shortName: 'Bot', description: SITE_TAGLINE, startUrl: '/' }),
            icons: [192, 512].flatMap((s) => [false, true].map((maskable) => ({ src: require('openvibe-shared/app-icons').url('bot', s, { maskable }), sizes: `${s}x${s}`, type: 'image/png', purpose: maskable ? 'maskable' : 'any' }))),
        }));
    });
    if (!domain) return r;

    // These have no content hash in their URL, so they are not immutable: the shared policy gives a
    // browser five minutes of reuse and a day of stale-while-revalidate instead of a revalidation
    // round trip on every page view.
    const asset = (file, type) => (req, res) => { res.setHeader('Cache-Control', cache.assetHeaders(req.path, { hashed: false })); res.type(type).sendFile(path.join(PUBLIC, file)); };
    r.get('/panel/panel.js', asset('panel.js', 'application/javascript'));
    r.get('/panel/ov-style.js', asset('ov-style.js', 'application/javascript'));   // data-ov-style through CSSOM (the CSP refuses style attributes)
    // Controllers (12-01): what each gamepad or flight stick does, read by the panel and set up in its Controllers view.
    r.get('/panel/controllers.js', asset('controllers.js', 'application/javascript'));
    r.get('/panel/panel.css', asset('panel.css', 'text/css'));
    r.get('/panel/lock.svg', asset('lock.svg', 'image/svg+xml'));   // the locked-control badge (a data: image is refused by default-src 'self')
    r.get('/panel/embed-frame.js', asset('embed-frame.js', 'application/javascript'));
    r.get('/panel/screen-share.js', asset('screen-share.js', 'application/javascript'));
    r.get('/panel/drive.js', asset('drive.js', 'application/javascript'));
    r.get('/panel/refused.js', asset('refused.js', 'application/javascript'));
    r.get('/panel/sim-world.js', asset('sim-world.js', 'application/javascript'));
    r.get('/panel/sim-view.js', asset('sim-view.js', 'application/javascript'));
    r.get('/panel/sim-bumper-notice.js', asset('sim-bumper-notice.js', 'application/javascript'));
    // The stage (server/stage): the one renderer of a stream's elements and game, in the overlay and in the panel.
    r.get('/panel/stage-view.js', asset('stage-view.js', 'application/javascript'));
    r.get('/panel/stage-art.js', asset('stage-art.js', 'application/javascript'));   // the art kit: drawn bodies, parts, shapes
    r.get('/panel/stage-editor.js', asset('stage-editor.js', 'application/javascript'));   // the Stage page (server/stage/page.js)
    r.get('/panel/stage-sprites.js', asset('stage-sprites.js', 'application/javascript'));   // its sheets from a video or GIF
    r.get('/panel/stage-replay.js', asset('stage-replay.js', 'application/javascript'));   // a recorded game, played back
    r.get('/panel/stage-tape.js', asset('stage-tape.js', 'application/javascript'));   // a stage on tape, over a recording
    r.get('/panel/stage-overlay.js', asset('stage-overlay.js', 'application/javascript'));   // the stage for OBS, live
    // The stage on tape (server/stage/tape.js): a recording of the stream plays its game too. OpenVibe.Video's watch
    // page frames /stage/tape/<robot> over the video and hands it the video's time; the page reads the pieces it needs.
    // Only a robot whose stage is on its stream (embed_public) answers: what everyone watching it saw, nothing more.
    const TAPE_ROBOT = /^rob_[0-9A-Za-z_-]{6,64}$/;
    const tapeOrigins = (config.tape && config.tape.origins) || [];
    const tapeRobot = async (id) => {
        if (!stageTape || !domain || !TAPE_ROBOT.test(String(id || ''))) return null;
        const robot = await domain.robots.get(id).catch(() => null);
        return robot && robot.embed_public ? robot : null;
    };
    // The stage for OBS (12-10): a public stage, live and transparent, for a Browser source over the camera. Anyone may
    // watch a public stage already (the watch socket); a stage not on the stream is a plain 404, as on tape.
    r.get('/stage/overlay/:robot', async (req, res, next) => {
        try {
            if (!await tapeRobot(req.params.robot)) return res.status(404).type('text/plain').send('This stage is not on a stream. Its owner turns on "Show on your stream" on OpenVibe Bot.');
            res.setHeader('Content-Security-Policy', ["default-src 'self'", `script-src 'self' ${PANEL_SCRIPT_SRC}`, `connect-src 'self' ${PANEL_CONNECT_SRC}`,
                "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"].join('; '));
            res.setHeader('Cache-Control', 'public, max-age=300');
            return res.type('html').send(require('../stage/page').renderObsOverlay({ robot: req.params.robot }));
        } catch (e) { return next(e); }
    });
    // A public stage's game as its own page, stream or not (12-12, Maticus: "confirm the Games page can run Shrimp Quest on
    // its own without a stream … add the tank background and it's playable"): the stage, drawn on the game's backdrop at
    // the stream's shape, playable by anyone the game lets play. ?fill=1 for the whole window.
    r.get('/stage/play/:robot', async (req, res, next) => {
        try {
            const robot = await tapeRobot(req.params.robot);
            if (!robot) return res.status(404).type('text/plain').send('This stage is not public. Its owner turns on "Show on your stream" on OpenVibe Bot.');
            const fit = req.query && req.query.fill === '1' ? 'fill=1' : 'aspect=16:9';
            return res.redirect(302, `/panel/${encodeURIComponent(robot.id)}/embed?mode=overlay&video=0&backdrop=1&${fit}`);
        } catch (e) { return next(e); }
    });
    r.get('/stage/tape/:robot', async (req, res, next) => {
        try {
            if (!await tapeRobot(req.params.robot)) return res.status(404).type('text/plain').send('no such stage');
            res.setHeader('Content-Security-Policy', ["default-src 'self'", `script-src 'self' ${PANEL_SCRIPT_SRC}`, `connect-src 'self' ${PANEL_CONNECT_SRC}`,
                `frame-ancestors 'self' ${tapeOrigins.join(' ')}`, "object-src 'none'", "base-uri 'self'"].join('; '));
            res.setHeader('Cache-Control', 'public, max-age=300');
            return res.type('html').send(require('../stage/page').renderTape({ robot: req.params.robot, parentOrigins: tapeOrigins, live: req.query.live === '1' }));
        } catch (e) { return next(e); }
    });
    // The game as it is now, for a live picture (?live=1): the same answer for everyone for two seconds, so a home page
    // full of visitors costs Bot one read per robot every two seconds.
    r.get('/stage/tape/:robot/live.json', async (req, res, next) => {
        try {
            if (!await tapeRobot(req.params.robot)) return res.status(404).json({ code: 'bot.robot_not_found', detail: 'no such stage' });
            res.setHeader('Cache-Control', 'public, max-age=2');
            return res.json(await stageTape.recent(req.params.robot));
        } catch (e) { return next(e); }
    });
    r.get('/stage/tape/:robot/pieces.json', async (req, res, next) => {
        try {
            if (!await tapeRobot(req.params.robot)) return res.status(404).json({ code: 'bot.robot_not_found', detail: 'no such stage' });
            const from = Math.round(Number(req.query.from)); const to = Math.round(Number(req.query.to));
            if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return res.status(422).json({ code: 'bot.invalid_request', detail: 'from and to are times in ms' });
            const pieces = await stageTape.pieces(req.params.robot, from, Math.min(to, from + 5 * 60 * 1000));
            // A stretch long over is the same forever; one still being taped is not.
            res.setHeader('Cache-Control', to < Date.now() - 2 * 60 * 1000 ? 'public, max-age=3600' : 'no-store');
            return res.json({ pieces });
        } catch (e) { return next(e); }
    });
    // A custom stage element's sealed frame (12-04; server/stage/mod.js): its HTML as a sandboxed document with no
    // network, for whoever may see the stage (a member, or anyone when it is on the stream); an owner-only element for
    // its owner, a signed-in one for the signed in.
    const MOD_ELEMENT = /^stg_[0-9A-Za-z_-]{6,64}$/;
    r.get('/stage/mod/:robot/:element', async (req, res, next) => {
        try {
            const none = () => res.status(404).type('text/plain').send('no such element');
            if (!domain || !TAPE_ROBOT.test(String(req.params.robot || '')) || !MOD_ELEMENT.test(String(req.params.element || ''))) return none();
            const robot = await domain.robots.get(req.params.robot).catch(() => null);
            if (!robot) return none();
            const e = await domain.stage.get(robot.id, req.params.element);
            if (!e || e.kind !== 'mod' || !e.enabled) return none();
            let role = req.viewer ? await memberRole(robot, req.viewer) : null;
            if (!role && robot.embed_public) role = 'watcher';
            if (!role || (e.visible === 'owner' && role !== 'owner') || (e.visible === 'signed_in' && !req.viewer)) return none();
            const { modDocument, modCsp } = require('../stage/mod');
            const ancestors = [...new Set(`${frameAncestors(config)} ${tapeOrigins.join(' ')}`.split(' ').filter(Boolean))].join(' ');
            res.setHeader('Content-Security-Policy', modCsp({ origin: config.baseUrl, ancestors }));
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Referrer-Policy', 'no-referrer');
            res.setHeader('Cache-Control', robot.embed_public && e.visible === 'everyone' ? 'public, max-age=300' : 'private, no-store');
            return res.type('html').send(modDocument(e.code || '', { title: (e.props && e.props.title) || e.name }));
        } catch (err) { return next(err); }
    });
    // A game played by pretend viewers, played back in the stage's renderer (the Stage page's Try it hands it the
    // recording). A shell: it shows nothing until it is given one, and holds no robot's data.
    r.get('/stage/replay', (req, res) => {
        res.setHeader('Content-Security-Policy', PANEL_CSP);
        res.type('html').send(require('../stage/page').renderReplay());
    });
    // A stage's uploaded pictures, by their sha256: the same bytes forever, so a year of cache; only what the bytes said
    // they were when they were checked (PNG, WebP, GIF), and nothing in them can run.
    r.get('/stage-assets/:id([0-9a-f]{64}).:ext(png|webp|gif|mp3|ogg|wav)', async (req, res, next) => {
        try {
            const a = domain.stage ? await domain.stage.asset(req.params.id) : null;
            if (!a) return res.status(404).type('text/plain').send('no such picture');
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            return res.type(a.mime).send(Buffer.from(a.bytes));
        } catch (e) { return next(e); }
    });
    r.get('/panel/try-device.js', asset('try-device.js', 'application/javascript'));
    r.get('/panel/phone-device.js', asset('phone-device.js', 'application/javascript'));
    r.get('/panel/sd-card.js', asset('sd-card.js', 'application/javascript'));

    // /device/phone: a phone becomes the robot's device from its browser (plan T15). Public: the one-time pairing code
    // is the credential, and a paired phone keeps its device credential in its own storage. Its CSP adds only the
    // WHIP ingest the camera publishes to (BOT_WHIP_BASE's origin) and Cloudflare's beacon.
    const whipOrigin = (() => { try { return config.media.whipBase ? new URL(config.media.whipBase).origin : ''; } catch { return ''; } })();
    const PHONE_CSP = ["default-src 'self'", "script-src 'self' https://static.cloudflareinsights.com",
        `connect-src 'self'${whipOrigin ? ` ${whipOrigin}` : ''} https://cloudflareinsights.com`, "media-src 'self' blob:",
        "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"].join('; ');
    r.get('/device/phone', (req, res) => {
        res.setHeader('Content-Security-Policy', PHONE_CSP);
        res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.type('html').send(renderPhonePage());
    });
    r.get('/directory.css', asset('directory.css', 'text/css'));

    // /try: the real panel driving a rover simulated in the visitor's own browser (public/try-device.js), so anyone
    // can try it with no account and no hardware (plan T15 "a simulated robot in the browser"). Nothing reaches the
    // server after the page: no socket, no robot row, no limit to spend. The site-wide CSP holds (no outside source).
    const tryAllowed = Object.keys(TRY_PROFILE.commands);
    r.get('/try', (req, res) => {
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.type('html').send(renderPanel({
            robot: { id: 'try', name: 'Practice rover', profile_id: TRY_PROFILE.id, access_policy: 'private' },
            profile: TRY_PROFILE, role: 'owner', allowed_commands: tryAllowed, holdResendMs: HOLD_RESEND_MS, tryIt: true,
        }));
    });

    const requireUser = (req) => {
        if (!req.viewer) throw new BotError(401, 'bot.sign_in', 'sign in first');
        return req.viewer;
    };
    const profileOf = async (robot) => {
        const row = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        // The look pad and sliders end at the robot's look range (server/look-range.js), as its commands do.
        return row ? require('../look-range').narrow(row.profile, require('../look-range').of(robot)) : null;
    };
    // A sim or configured-ONVIF robot needs no machine to install: attach its in-process device if the profile
    // is one (and, for ONVIF, BOT_ONVIF_CAMERAS names it). Anything else falls through to the pairing page.
    const attachInProcess = async (robot, profile) => {
        if (sim && await sim.attach(robot, profile).catch((e) => { log.warn(`[Bot] simulator for ${robot.id}: ${e.message}`); return false; })) return true;
        if (onvif && await onvif.attach(robot, profile).catch((e) => { log.warn(`[Bot] onvif for ${robot.id}: ${e.message}`); return false; })) return true;
        return false;
    };
    // Counted by who is signed in (req.principal, as /api/v1 counts), or by address before the sign-in redirect.
    const manage = limits
        ? [(req, res, next) => { if (req.viewer && !req.principal) req.principal = req.viewer; next(); }, limits('bot.robot.manage', { minute: 30, hour: 300 })]
        : [];
    /** A page handler: 401 → sign in and come back, 403/404 → a plain answer, anything else → the app's 500. */
    // What the not-found card says for each missing thing; anything else is the generic page.
    const GONE = {
        'bot.robot_not_found': { title: 'Robot not found', text: 'There is no robot at this address, or its owner keeps it private.', actions: [{ href: '/robots', label: 'Robots you can drive' }, { href: '/', label: 'OpenVibe.Bot home' }] },
        'bot.profile_not_found': { title: 'Model not found', text: 'There is no robot model at this address. It may have been renamed.', actions: [{ href: '/docs/profiles', label: 'Every model' }, { href: '/', label: 'OpenVibe.Bot home' }] },
    };
    const page = (fn) => async (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        try { await fn(req, res); } catch (e) {
            // A gated page answers here, noindex, instead of redirecting to Network sign-in: the redirect
            // gave a crawler openvibe.network's canonical as this page's (audit SEO-7). A form still
            // redirects, because its session ended and sign-in brings the person back to the page.
            if (e.status === 401) {
                if (req.method !== 'GET' || !req.accepts('html')) return res.redirect(302, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
                return res.status(401).type('html').send(renderSignInPage({ next: req.path, what: 'this page' }));
            }
            // A refusal the person can act on (a bad form value, a robot with no stream, OpenRestream not answering) says so
            // with its own status instead of the generic error page.
            // A thing that is not there, asked for by a browser, is the not-found card in Bot's Frame (12-09, the error-page
            // walk: "no such robot" as plain text, no bar, no footer); a script still gets the plain line.
            if (e.status === 404 && e.code && req.method === 'GET' && req.accepts(['text/plain', 'text/html']) === 'text/html') {
                res.setHeader('Content-Security-Policy', HOME_CSP);
                res.setHeader('X-Robots-Tag', 'noindex');
                return res.status(404).type('html').send(renderNotFound({ config, ...(GONE[e.code] || {}) }));
            }
            if ([403, 404, 409, 422, 502, 503].includes(e.status) && e.code) return res.status(e.status).type('text/plain').send(`${e.detail || e.code}\n`);
            return next(e);
        }
        return undefined;
    };
    // A form post must come from this site (the session cookie is SameSite=Lax; this is the second fence).
    const sameOrigin = (req) => {
        const origin = req.headers.origin;
        if (!origin) return true;
        try { return new URL(origin).origin === new URL(config.baseUrl).origin || new URL(origin).host === req.headers.host; } catch { return false; }
    };

    // ── The public build pages (plan T15): /docs, /docs/drivers and /docs/profiles. ──
    // They are rendered with the app's page helper, carry no script, and run under the site-wide CSP. The
    // profile validator is anonymous, so it is rate-limited per address the way the app's other public limits
    // are, and a cross-site form post is refused as every other form post refuses one.
    const validateLimit = limits ? [limits('bot.docs.validate', { minute: 30, hour: 300 })] : [];
    // The Build pages run inside the OpenVibe Frame (navbar, footer, theme), so they take the front page's CSP.
    const frameCsp = (req, res, next) => { res.setHeader('Content-Security-Policy', HOME_CSP); next(); };
    r.get('/docs/docs.css', asset('docs.css', 'text/css'));
    r.get('/docs/docs-copy.js', asset('docs-copy.js', 'text/javascript'));
    r.get('/docs', frameCsp, (req, res) => res.type('html').send(renderDocsIndex({ config })));
    // What shipped on this site: the shared update log, as on every OpenVibe site.
    r.get('/updates', frameCsp, (req, res) => res.type('html').send(renderUpdates({ config })));
    r.get('/docs/drivers', frameCsp, (req, res) => res.type('html').send(renderDriversPage({ config })));
    r.get('/docs/profiles', frameCsp, (req, res) => res.type('html').send(renderProfilesPage({ config })));
    r.get('/docs/automation', frameCsp, (req, res) => res.type('html').send(renderAutomationPage({ config })));
    r.get('/docs/computers', frameCsp, (req, res) => res.type('html').send(renderComputersPage({ config })));
    r.get('/docs/stage', frameCsp, (req, res) => res.type('html').send(renderStagePage({ config })));
    // The templates' code as plain text (server/web/stage-guide.js): whole games an agent reads before writing its own.
    r.get('/docs/stage/templates/:file', (req, res, next) => {
        const m = /^([a-z0-9-]{1,40})\.js$/.exec(req.params.file);
        const code = m ? require('./stage-guide').template(m[1]) : null;
        if (!code) return next();
        res.set('Cache-Control', 'public, max-age=300').set('X-Content-Type-Options', 'nosniff').type('text/plain; charset=utf-8').send(code);
    });
    // The reader of the Show keys stage's presses (docs/stage/keys.js; docs/stage.md "Keys for a show that runs
    // elsewhere"): a creator's own program downloads it as plain text and runs it with Node.
    r.get('/docs/stage/keys.js', (req, res) => {
        res.set('Cache-Control', 'public, max-age=300').set('X-Content-Type-Options', 'nosniff').type('text/plain; charset=utf-8')
            .send(require('./stage-guide').reader());
    });
    r.post('/docs/profiles/validate', frameCsp, ...validateLimit, express.urlencoded({ extended: false, limit: '32kb' }), (req, res, next) => {
        try {
            if (!sameOrigin(req)) return res.status(403).type('text/plain').send('cross-site form posts are refused\n');
            res.setHeader('Cache-Control', 'no-store');
            const source = typeof (req.body && req.body.profile) === 'string' ? req.body.profile : '';
            let result;
            if (!source.trim()) result = { valid: false, problems: ['Paste a profile JSON to validate.'] };
            else {
                try { result = checkProfile(JSON.parse(source)); }
                catch (e) { result = { valid: false, problems: [`not valid JSON: ${e.message}`] }; }
            }
            return res.type('html').send(renderProfilesPage({ config, source, result }));
        } catch (e) { return next(e); }
    });

    // The phone's pairing link (the QR code): the robot and code ride in the fragment, which never reaches a server.
    const phoneUrl = (robotId, pairing) => `${config.baseUrl}/device/phone#robot=${encodeURIComponent(robotId)}&code=${encodeURIComponent(pairing.code)}`;

    // The embed flag is web-only: domain.present.robot (and so /api/v1) does not carry it.
    const presentForPage = (row) => ({ ...domain.present.robot(row), embed_public: !!row.embed_public, listed: !!row.listed, agent_control: !!row.agent_control });

    // The front page rail's order: a robot with a device first, then a stream's stage (no robot to be offline, and its
    // stage is always there to open), then the robots that are offline. Sorting by online alone put a stage last.
    const railRank = (r) => (r.online ? 0 : r.stage ? 1 : 2);

    // The front page of openvibe.bot (server/web/home.js): public, indexable, with the OpenVibe Frame. Its two
    // actions differ by sign-in, so it is never stored by a shared cache.
    // Its data sections: the catalogue, the robots people list (online first), the first kit, and robotics openings
    // from OpenVibe.Search (cached; empty without BOT_SEARCH_URL).
    r.get('/', async (req, res, next) => {
        try {
            const [models, rows, jobs] = await Promise.all([catalogue(), domain.robots.listListed({ limit: 24 }), networkReads.jobs()]);
            const byId = new Map(models.map((m) => [m.id, m]));
            const names = await namesOf(rows.map((row) => row.owner_subject));
            const robots = (await Promise.all(rows.map(async (row) => ({
                id: row.id, name: row.name, access_policy: row.access_policy, owner: names.get(row.owner_subject) || null, online: await onlineOf(row.id),
                stage: await stageOf(row, byId),
                model_name: (byId.get(row.profile_id) || { name: row.profile_id.startsWith('local.') ? 'Its own profile' : row.profile_id }).name,
            })))).sort((a, b) => railRank(a) - railRank(b));
            const kit = kits.list()[0] || null;
            res.setHeader('Content-Security-Policy', HOME_CSP);
            res.setHeader('Cache-Control', 'private, no-cache');
            res.setHeader('Vary', 'Cookie');
            res.type('html').send(renderHome({ config, signedIn: !!req.viewer, models: sortModels(models), robots, kit, jobs }));
        } catch (e) { next(e); }
    });
    r.get('/home.css', asset('home.css', 'text/css'));

    // ── The directory (plan T15 "a robot directory (/robots)"): public pages inside the OpenVibe Frame. ──
    // Every catalogue profile as a model; a community one carries its approved submission (who, driver, guide, key).
    const catalogue = async () => {
        const approved = submissions ? await submissions.community() : [];
        const names = approved.length ? await namesOf(approved.map((s) => s.submitter_subject).filter(Boolean)) : new Map();
        const by = new Map(approved.map((s) => [s.profile_id, { by: names.get(s.submitter_subject) || null, driver_url: s.driver_url, guide_url: s.guide_url, license: s.license, key_id: s.key_id }]));
        return (await listProfiles(domain.db)).map((row) => modelOf(row.profile, by.get(row.profile.id) || null));
    };
    const namesOf = async (subjects) => {
        if (!identity || !subjects.length) return new Map();
        try { return await identity.names([...new Set(subjects)]); } catch (e) { log.warn(`[Bot] directory names: ${e.message}`); return new Map(); }
    };
    const onlineOf = async (id) => { try { return !!(hub && (await hub.robotState(id)).online); } catch { return false; } };
    // A stream's stage (profile stream.stage) has no robot and no device, ever, so nothing of its is online or offline.
    // Its profile is the catalogue's when it is there (`byId`), its own row when it is a profile of its owner's.
    const stageOf = async (row, byId) => {
        const { isStage } = require('./render');
        const model = byId.get(row.profile_id);
        if (model) return isStage(model.profile);
        const own = await getProfile(domain.db, row.profile_id, row.profile_version);
        return isStage(own && own.profile);
    };

    r.get('/robots', frameCsp, page(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('Vary', 'Cookie');
        const models = await catalogue();
        const byId = new Map(models.map((m) => [m.id, m]));
        const modelName = (row) => (byId.get(row.profile_id) || { name: row.profile_id.startsWith('local.') ? 'Its own profile' : row.profile_id }).name;
        const rows = await domain.robots.listListed({ limit: 60 });
        const names = await namesOf(rows.map((r) => r.owner_subject));
        // A stream's stage (profile stream.stage) has no robot and no device, ever: its card says so instead of Offline.
        const stageOf = async (row) => {
            const model = byId.get(row.profile_id);
            if (model) return isStage(model.profile);
            const own = await getProfile(domain.db, row.profile_id, row.profile_version);   // its own profile, not in the catalogue
            return isStage(own && own.profile);
        };
        const listed = await Promise.all(rows.map(async (row) => ({
            id: row.id, name: row.name, access_policy: row.access_policy, model_name: modelName(row),
            owner: names.get(row.owner_subject) || null, online: await onlineOf(row.id), stage: await stageOf(row),
        })));
        const mine = req.viewer ? (await domain.robots.list(req.viewer.subject)).map((row) => ({ id: row.id, name: row.name, listed: !!row.listed, model_name: modelName(row) })) : null;
        res.type('html').send(renderDirectory({ config, listed, mine, models, signedIn: !!req.viewer }));
    }));
    r.get('/models', frameCsp, page(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('Vary', 'Cookie');
        res.type('html').send(renderModels({ config, models: await catalogue(), signedIn: !!req.viewer }));
    }));
    // 11-18: each model's picture, drawn from its profile (web/robot-art.js), for the cards that showed a gamepad.
    r.get('/models/:id/art.svg', async (req, res, next) => {
        try {
            const model = (await catalogue()).find((m) => m.id === req.params.id);
            if (!model) return res.status(404).end();
            res.set({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff' });
            return res.send(require('./robot-art').artFor(model));
        } catch (err) { return next(err); }
    });
    r.get('/models/:id', frameCsp, page(async (req, res) => {
        const model = (await catalogue()).find((m) => m.id === req.params.id);
        if (!model) throw new BotError(404, 'bot.profile_not_found', 'no such model');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.type('html').send(renderModel({ config, model, kit: kits.list().find((k) => k.profile_id === model.id) || null }));
    }));
    // A listed robot's public page; its owner and members see their own robot's page whether it is listed or not.
    r.get('/r/:id', frameCsp, page(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('Vary', 'Cookie');
        const robot = await domain.robots.get(req.params.id);
        const role = robot && req.viewer ? await memberRole(robot, req.viewer) : null;
        if (!robot || (!robot.listed && !role)) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        const row = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const model = row ? modelOf(row.profile) : { id: robot.profile_id, name: robot.profile_id };
        const owner = (await namesOf([robot.owner_subject])).get(robot.owner_subject) || null;
        const state = { online: await onlineOf(robot.id) };
        const switches = role === 'owner' ? ownerSwitches.switchesOf(robot) : null;
        res.type('html').send(renderRobotPage({ config, robot: { id: robot.id, name: robot.name, access_policy: robot.access_policy }, model, owner, state, role: role === 'queue' ? null : role, switches, note: NOTES[req.query.done] || null }));
    }));
    // The owner's switches (12-07, the owner: "make it easier to toggle controls or stop them from openvibe.bot"): plain
    // form posts from the robot's page, the owner only, as a person; each answers by going back to the page.
    const ownerOnly = async (req) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot || robot.owner_subject !== me.subject) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        return { me, robot };
    };
    const NOTES = { show: 'Saved.', stopped: 'Stopped: the show is off, the robot is private, and a stop went to it.', 'stopped-offline': 'Stopped: the show is off and the robot is private. The robot is offline, so nothing was moving.' };
    r.post('/r/:id/switches', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { me, robot } = await ownerOnly(req);
        const want = {};
        if (req.body.show === 'on' || req.body.show === 'off') want.show = req.body.show === 'on';
        if (req.body.viewers === 'drive' || req.body.viewers === 'watch') want.viewers_drive = req.body.viewers === 'drive';
        await ownerSwitches.setSwitches({ domain, hub }, robot, want, { subject: me.subject, kind: 'user' });
        return res.redirect(303, `/r/${encodeURIComponent(robot.id)}?done=show#owner`);
    }));
    r.post('/r/:id/stop-everything', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { me, robot } = await ownerOnly(req);
        const { halted } = await ownerSwitches.stopEverything({ domain, hub }, robot, { subject: me.subject, kind: 'user' });
        const reached = halted && halted.result && halted.result !== 'refused';
        return res.redirect(303, `/r/${encodeURIComponent(robot.id)}?done=${reached ? 'stopped' : 'stopped-offline'}#owner`);
    }));
    // Adding a robot (the five-minute path's first step): name it, choose what it is, who may drive.
    async function addPage(req, res, extra = {}) {
        res.setHeader('Content-Security-Policy', HOME_CSP);
        const models = (await catalogue()).filter((m) => !m.id.startsWith('local.'));
        const asked = typeof req.query.profile === 'string' && models.some((m) => m.id === req.query.profile) ? req.query.profile : null;
        const values = extra.values || (asked ? { profile_id: asked } : {});
        res.type('html').send(renderAddRobot({ config, models, values, error: extra.error || null }));
    }
    r.get('/robots/new', page(async (req, res) => { requireUser(req); return addPage(req, res); }));
    // openvibe.bot/pair with no robot (11-29: the Link's first boot says "get a code on openvibe.bot", and /pair answered
    // 404 through a /pair/ redirect): pairing starts by adding the robot, which then shows its pair code.
    r.get(['/pair', '/pair/'], (req, res) => res.redirect(302, '/robots/new'));

    // ── Community robots (server/submissions.js): submit a profile, see where it stands; admins review. ──
    const submitLimit = limits ? [(req, res, next) => { if (req.viewer && !req.principal) req.principal = req.viewer; next(); }, limits('bot.profile.submit', { minute: 20, hour: 60 })] : [];
    const isReviewer = (me) => !!(me && me.role === 'admin');
    r.get('/robots/submit', page(async (req, res) => {
        requireUser(req);
        res.setHeader('Content-Security-Policy', HOME_CSP);
        res.type('html').send(renderSubmit({ config, licenses: LICENSES }));
    }));
    r.post('/robots/submit', ...submitLimit, express.urlencoded({ extended: false, limit: '48kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        if (!submissions) throw new BotError(503, 'bot.unavailable', 'submissions are not available');
        const b = req.body || {};
        const values = { profile: String(b.profile || ''), driver_url: String(b.driver_url || ''), guide_url: String(b.guide_url || ''), license: String(b.license || ''), notes: String(b.notes || '') };
        let profile;
        try { profile = JSON.parse(values.profile); } catch (e) {
            res.status(422).setHeader('Content-Security-Policy', HOME_CSP);
            return res.type('html').send(renderSubmit({ config, licenses: LICENSES, values, error: `The profile is not valid JSON: ${e.message}` }));
        }
        try {
            await submissions.submit(me, { profile, driver_url: values.driver_url, guide_url: values.guide_url, license: values.license, notes: values.notes });
        } catch (e) {
            if (!e.status || e.status >= 500 || e.status === 401) throw e;
            res.status(e.status).setHeader('Content-Security-Policy', HOME_CSP);
            return res.type('html').send(renderSubmit({ config, licenses: LICENSES, values, error: e.detail || e.code }));
        }
        return res.redirect(303, '/robots/submissions');
    }));
    r.get('/robots/submissions', page(async (req, res) => {
        const me = requireUser(req);
        if (!submissions) throw new BotError(503, 'bot.unavailable', 'submissions are not available');
        res.setHeader('Content-Security-Policy', HOME_CSP);
        const pending = isReviewer(me) ? await submissions.pending() : null;
        const names = pending && pending.length ? await namesOf(pending.map((s) => s.submitter_subject).filter(Boolean)) : new Map();
        res.type('html').send(renderSubmissions({ config, mine: await submissions.mine(me.subject), pending, names, signing: submissions.signingKey() }));
    }));
    r.post('/robots/submissions/:id/review', ...manage, express.urlencoded({ extended: false, limit: '4kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        if (!submissions) throw new BotError(503, 'bot.unavailable', 'submissions are not available');
        await submissions.review(req.params.id, me, { decision: String(req.body.decision || ''), note: req.body.note });
        return res.redirect(303, '/robots/submissions');
    }));
    r.post('/robots/submissions/:id/withdraw', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        if (!submissions) throw new BotError(503, 'bot.unavailable', 'submissions are not available');
        await submissions.withdraw(req.params.id, me);
        return res.redirect(303, '/robots/submissions');
    }));

    // The guided first run's funnel, reviewers only (OpenVibe Link docs/install.md): the Link reports one
    // link.first_run telemetry event per step, and Bot stores one row per device and step.
    r.get('/admin/first-run', page(async (req, res) => {
        const me = requireUser(req);
        if (!isReviewer(me)) throw new BotError(404, 'bot.not_found', 'no such page');
        res.setHeader('Content-Security-Policy', HOME_CSP);
        res.type('html').send(renderFirstRunPage({ rows: await domain.devices.firstRunFunnel() }));
    }));

    r.post('/robots', ...manage, express.urlencoded({ extended: false, limit: '8kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const body = req.body || {};
        const values = { name: typeof body.name === 'string' ? body.name : '', profile_id: String(body.profile_id || ''), access_policy: String(body.access_policy || 'private') };
        let robot, pairing;
        try {
            ({ robot, pairing } = await domain.robots.create({ owner: me.subject, name: values.name, profile_id: values.profile_id, access_policy: values.access_policy }));
        } catch (e) {
            if (e.status === 422) { res.status(422); return addPage(req, res, { error: e.detail || e.code, values }); }
            throw e;
        }
        // A simulated robot needs no machine: straight to its panel. Otherwise the code create minted is shown here.
        const profile = await profileOf(robot);
        if (await attachInProcess(robot, profile)) return res.redirect(303, `/panel/${robot.id}`);
        // A stream stage has nothing to pair: straight to its Stage page.
        if (require('./render').isStage(profile)) return res.redirect(303, `/panel/${robot.id}/stage`);
        return res.status(201).type('html').send(renderPairingPage({ robot: domain.present.robot(robot), pairing, profile, phoneUrl: phoneUrl(robot.id, pairing) }));
    }));

    // ── A device that asked to be added (server/claims.js): its code, what it found, approve or deny ──
    // Looking a code up is counted per person like Add robot, so codes cannot be guessed from here either.
    const lookup = limits
        ? [(req, res, next) => { if (req.viewer && !req.principal) req.principal = req.viewer; next(); }, limits('bot.claim.lookup', { minute: 20, hour: 200 })]
        : [];
    // What a claimed device can be: a model the installer has a driver for, or the generic relay (your own program).
    const claimModels = async () => (await catalogue())
        .filter((m) => !m.id.startsWith('local.') && (domain.pairing.driverForProfile(m.id) !== 'none' || m.id === 'relay.generic'));
    const linkInstaller = () => `curl -fsSL ${config.installer.scriptUrl} | sh`;
    const needClaims = () => { if (!claims) throw new BotError(404, 'bot.not_found', 'adding a device by code is not available here'); };
    r.get('/link', ...lookup, page(async (req, res) => {
        requireUser(req);
        needClaims();
        const code = typeof req.query.code === 'string' ? req.query.code.slice(0, 20) : '';
        if (!code) return res.type('html').send(renderLinkPage({ installer: linkInstaller() }));
        const claim = await claims.find(code);
        if (!claim) {
            return res.status(404).type('html').send(renderLinkPage({ code, installer: linkInstaller(),
                error: 'No device is waiting with that code. A code lasts 15 minutes: run the command on the device again for a new one.' }));
        }
        return res.type('html').send(renderClaimPage({ claim, models: await claimModels() }));
    }));
    r.post('/link/:id/approve', ...manage, express.urlencoded({ extended: false, limit: '4kb' }), page(async (req, res) => {
        const me = requireUser(req);
        needClaims();
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const body = req.body || {};
        const values = { name: typeof body.name === 'string' ? body.name : '', profile_id: String(body.profile_id || ''),
            access_policy: String(body.access_policy || 'private'), live: body.live === 'on' };
        const models = await claimModels();
        let made;
        try {
            if (!models.some((m) => m.id === values.profile_id)) throw new BotError(422, 'bot.unknown_profile', 'choose one of the models listed');
            made = await claims.approve(req.params.id, me.subject, values);
        } catch (e) {
            if (e.status === 422) {
                const claim = await claims.waiting(req.params.id);
                return res.status(422).type('html').send(renderClaimPage({ claim, models, values, error: e.detail || e.code }));
            }
            throw e;
        }
        const profile = await profileOf(made.robot);
        // Their Live channel (the username is the same on every site) binds the robot to its chat after they confirm there.
        const liveOrigin = (config.embed && config.embed.origins && config.embed.origins[0]) || null;
        const username = req.viewerClaims && typeof req.viewerClaims.username === 'string' ? req.viewerClaims.username : '';
        const chatUrl = liveOrigin && username ? `${liveOrigin}/@${encodeURIComponent(username)}?bind_robot=${encodeURIComponent(made.robot.id)}` : null;
        return res.status(201).type('html').send(renderClaimApproved({ robot: domain.present.robot(made.robot), profile, live: values.live, chatUrl }));
    }));
    r.post('/link/:id/deny', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        needClaims();
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        await claims.deny(req.params.id, me.subject);
        return res.type('html').send(renderLinkPage({ installer: linkInstaller(), error: 'Denied. That device was told no and added nothing.' }));
    }));

    // ── A robot from a blank microSD card (server/setup-keys.js, server/web/sd-card.js, public/sd-card.js) ──
    // The page is public (the steps), the form needs a sign-in. The browser asks for a setup key with the robot's
    // choices only (never the Wi-Fi or login password, which go only into the files it makes) and follows the card.
    const sdJson = (fn) => async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try { await fn(req, res); } catch (e) {
            const status = e.status && e.status < 600 ? e.status : 500;
            if (status === 500) log.warn(`[Bot] setup key: ${e.message}`);
            res.status(status).json({ error: e.code || 'bot.error', detail: status === 500 ? 'something went wrong; try again' : (e.detail || e.code) });
        }
    };
    const needSetupKeys = () => { if (!setupKeys || !claims) throw new BotError(404, 'bot.not_found', 'card setup is not available here'); };
    r.get('/setup/sd-card', page(async (req, res) => {
        needSetupKeys();
        res.setHeader('Content-Security-Policy', HOME_CSP);
        const models = await claimModels();
        const asked = typeof req.query.profile === 'string' && models.some((m) => m.id === req.query.profile) ? req.query.profile : null;
        res.type('html').send(renderSdCard({ config, signedIn: !!req.viewer, models, values: { profile_id: asked } }));
    }));
    r.post('/setup/sd-card/keys', ...manage, express.json({ limit: '4kb' }), sdJson(async (req, res) => {
        needSetupKeys();
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site requests are refused');
        const b = req.body || {};
        const models = await claimModels();
        if (!models.some((m) => m.id === b.profile_id)) throw new BotError(422, 'bot.unknown_profile', 'choose one of the models listed');
        const out = await setupKeys.create(me.subject, { name: b.name, profile_id: b.profile_id, access_policy: String(b.access_policy || 'private'),
            live: b.live === true, hostname: typeof b.hostname === 'string' ? b.hostname : null });
        res.status(201).json(out);
    }));
    r.get('/setup/sd-card/keys/:id', ...manage, sdJson(async (req, res) => {
        needSetupKeys();
        const me = requireUser(req);
        const s = await setupKeys.status(me.subject, req.params.id);
        if (!s) throw new BotError(404, 'bot.not_found', 'no such card files');
        res.json(s);
    }));
    r.post('/setup/sd-card/keys/:id/revoke', ...manage, sdJson(async (req, res) => {
        needSetupKeys();
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site requests are refused');
        await setupKeys.revoke(me.subject, req.params.id);
        res.json({ revoked: true });
    }));

    // A load replaces the robot's unused code, so only a navigation from this site (or a typed address) mints one.
    const crossSiteOrPrefetch = (req) => {
        const site = req.headers['sec-fetch-site'];
        const purpose = String(req.headers['sec-purpose'] || req.headers.purpose || req.headers['x-moz'] || '');
        return (site && site !== 'same-origin' && site !== 'none') || /prefetch|prerender/i.test(purpose);
    };
    // ── Screen share links (server/screen-shares.js): the owner's agent makes one (POST /api/v1/machines/:id/watch-links,
    // server/api/v1.js) and the link shows the desk live in a chat turn, on this site or in a frame in OpenVibe's workspaces. ──
    const machineScreen = createMachineScreen({ domain, hub });
    const shares = createScreenShares({ db: domain && domain.db, domain, hub, machineScreen });
    // A share page may sit in OpenVibe's own workspaces (a room on OpenVibe.Chat, the admin panel) and the configured embeds.
    const shareCsp = ["default-src 'self'", `script-src 'self' ${PANEL_SCRIPT_SRC}`, `connect-src 'self' ${PANEL_CONNECT_SRC}`,
        `frame-ancestors ${frameAncestors(config)} https://openvibe.chat https://openvibe.network https://openvibe.actor`, "object-src 'none'", "base-uri 'self'"].join('; ');
    const shareJson = (fn) => async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try { res.json(await fn(req)); } catch (e) {
            if (!(e instanceof BotError)) { log.warn(`[Bot] screen share: ${e.message}`); return res.status(500).json({ code: 'bot.internal', detail: 'something went wrong' }); }
            res.status(e.status).json({ code: e.code, detail: e.detail || e.message });
        }
    };
    const shareLimit = limits ? [limits('bot.screen.share', { minute: 600, hour: 6000 })] : [];
    r.get('/screen/:token', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.setHeader('Content-Security-Policy', shareCsp);
        const s = await shares.open(req.params.token).catch(() => null);
        if (!s) return res.status(404).type('html').send(renderShareGone());
        res.type('html').send(renderSharePage({ token: req.params.token, name: s.device.name || 'A computer', control: !!s.share.control, label: s.share.label, desk: s.share.desk || 'main' }));
    });
    r.get('/screen/:token/state.json', shareJson(async (req) => await shares.state(req.params.token)));
    r.post('/screen/:token/start', ...shareLimit, shareJson(async (req) => await shares.start(req.params.token)));
    r.post('/screen/:token/stop', ...shareLimit, shareJson(async (req) => await shares.stop(req.params.token)));
    r.post('/screen/:token/input', ...shareLimit, express.json({ limit: '2kb' }), shareJson(async (req) => await shares.input(req.params.token, req.body || {})));
    r.post('/screen/:token/take', ...shareLimit, shareJson(async (req) => await shares.hold(req.params.token, true)));
    r.post('/screen/:token/give', ...shareLimit, shareJson(async (req) => await shares.hold(req.params.token, false)));

    // Link on your phone (plan 2026-11-07 §13.2): the code the Android app pairs with, and the QR it can scan. A code
    // is minted on the visit, never for a cross-site navigation or a prefetch. The machines hub it belongs to is Link's.
    r.get('/link/phone', ...manage, page(async (req, res) => {
        const me = requireUser(req);
        if (crossSiteOrPrefetch(req)) return res.redirect(303, LINK_MACHINES);
        res.setHeader('Vary', 'Cookie');
        // Until the Android app has a published download (LINK_ANDROID_APK_URL, the signed release), the page says it is
        // in testing and mints no code: a QR for an app nobody can install is a dead end (Opus, 11-07).
        const apkUrl = linkApkUrl();
        const [pairing, words] = apkUrl
            ? await Promise.all([domain.phone.mint(me.subject), pairingWords(config.network.internalUrl)])
            : [null, null];
        res.type('html').send(renderPhoneLinkPage({ pairing, apkUrl, words }));
    }));
    r.get('/pair/:id', ...manage, page(async (req, res) => {
        const me = requireUser(req);
        if (crossSiteOrPrefetch(req)) return res.redirect(303, '/robots');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may pair a device');
        const pairing = await domain.pairing.create(robot.id, me.subject, undefined, robot);
        res.type('html').send(renderPairingPage({ robot: domain.present.robot(robot), pairing, profile: await profileOf(robot), phoneUrl: phoneUrl(robot.id, pairing) }));
    }));

    // ── Routines and webhooks (the owner's panel cards; the same rules as /api/v1) ──
    async function ownRobot(req) {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner manages this robot');
        if (!routines || !webhooks) throw new BotError(503, 'bot.unavailable', 'automation is not available');
        return { me, robot };
    }
    const many = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
    // ── How the crowd steers, and the owner's own mixers (plan §H2 stage 3) ──
    const crowdManage = require('../crowd/manage').createCrowdManage({ domain, hub });
    const crowdAgain = async (req, res, robot, status, crowd) => {
        res.status(status);
        return sendPanel(req, res, await domain.robots.get(robot.id), await profileOf(robot), 'owner', 'page', true, { crowd });
    };
    const mixerBody = (b) => ({ name: b.name, description: b.description, source: typeof b.source === 'string' ? b.source.replace(/\r\n?/g, '\n') : b.source });
    r.post('/robots/:id/crowd', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        const b = req.body || {};
        try { await crowdManage.setCrowd(robot, { style: b.style, speed: b.speed }); } catch (e) {
            if (e.status !== 422 && e.status !== 409 && e.status !== 404) throw e;
            return crowdAgain(req, res, robot, e.status, { error: e.detail || e.message });
        }
        return res.redirect(303, `/panel/${robot.id}#crowd`);
    }));
    r.post('/robots/:id/mixers', ...manage, express.urlencoded({ extended: false, limit: '32kb' }), page(async (req, res) => {
        const { me, robot } = await ownRobot(req);
        const b = mixerBody(req.body || {});
        const { store, custom } = crowdManage.ready();
        const checked = await custom.check(String(b.source || ''));
        if (!checked.ok) return crowdAgain(req, res, robot, 422, { error: `Not saved: ${checked.error}`, values: b });
        try { await store.create(robot.id, me.subject, b); } catch (e) {
            if (e.status !== 422 && e.status !== 409) throw e;
            return crowdAgain(req, res, robot, e.status, { error: e.detail || e.message, values: b });
        }
        return res.redirect(303, `/panel/${robot.id}#crowd`);
    }));
    r.post('/robots/:id/mixers/:mid', ...manage, express.urlencoded({ extended: false, limit: '32kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        const b = mixerBody(req.body || {});
        const { store, custom } = crowdManage.ready();
        const checked = await custom.check(String(b.source || ''));
        if (!checked.ok) return crowdAgain(req, res, robot, 422, { error: `Not saved: ${checked.error}`, values: b, editing: req.params.mid });
        let updated;
        try { updated = await store.update(robot.id, req.params.mid, b); } catch (e) {
            if (e.status !== 422) throw e;
            return crowdAgain(req, res, robot, 422, { error: e.detail || e.message, values: b, editing: req.params.mid });
        }
        if (!updated) throw new BotError(404, 'bot.mixer_not_found', 'no such mixer on this robot');
        hub.crowdForgetMixer(robot.id, updated.id);
        return res.redirect(303, `/panel/${robot.id}#mixer-${updated.id}`);
    }));
    r.post('/robots/:id/mixers/:mid/replay', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        await crowdManage.replayMixer(robot, req.params.mid);
        return res.redirect(303, `/panel/${robot.id}#mixer-${encodeURIComponent(req.params.mid)}`);
    }));
    r.post('/robots/:id/mixers/:mid/use', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        try { await crowdManage.useMixer(robot, req.params.mid); } catch (e) {
            if (e.status !== 409) throw e;
            return crowdAgain(req, res, robot, 409, { error: e.detail || e.message });
        }
        return res.redirect(303, `/panel/${robot.id}#crowd`);
    }));
    // Share on OpenVibe.Design's gallery: a mixer whose current code passed its replay, as its owner (their own token).
    r.post('/robots/:id/mixers/:mid/share', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        const { store } = crowdManage.ready();
        const m = await store.get(robot.id, req.params.mid);
        if (!m) throw new BotError(404, 'bot.mixer_not_found', 'no such mixer on this robot');
        if (!mixerGallery) throw new BotError(503, 'bot.unavailable', 'the gallery is not available here');
        if (!(m.replay && m.replay.ok)) return crowdAgain(req, res, robot, 409, { error: 'Replay it first: only a mixer whose code passed a replay is shared.' });
        if (m.gallery_listing_id) return res.redirect(303, `/panel/${robot.id}#mixer-${m.id}`);
        const out = await mixerGallery.share({ token: req.cookies && req.cookies.ov_token, mixer: m });
        if (!out.ok) return crowdAgain(req, res, robot, out.status >= 400 && out.status < 600 ? out.status : 502, { error: `Not shared: ${out.reason}` });
        await store.shared(robot.id, m.id, m.source, out.listing.id);
        return res.redirect(303, `/panel/${robot.id}#mixer-${m.id}`);
    }));
    // ── Stage games on OpenVibe.Design's gallery (server/stage/gallery.js) ────────────────────────────────────────────
    // A listing's recording: the game fetched from Design and played by pretend viewers here (games.play), kept per
    // listing version; Design's listing page frames /stage/gallery/<id>, which fetches it.
    const galleryPlays = new Map();   // listing id or slug → { key, checked, out }
    const playing = new Map();        // listing id or slug → the play in progress
    async function galleryPlay(id) {
        const hit = galleryPlays.get(id);
        if (hit && Date.now() - hit.checked < 120000) return hit.out;
        if (playing.has(id)) return playing.get(id);
        const run = (async () => {
            const listing = await stageGallery.listing(id);
            if (!listing) { galleryPlays.delete(id); return null; }
            const key = `${listing.id}:${listing.updated_at || ''}`;
            if (hit && hit.key === key) { hit.checked = Date.now(); return hit.out; }
            const p = (listing.document && listing.document.props) || {};
            const out = await stageGames.play(listing.document.source, { seconds: 10, options: p.options, styles: p.styles });
            galleryPlays.set(id, { key, checked: Date.now(), out });
            if (galleryPlays.size > 40) galleryPlays.delete(galleryPlays.keys().next().value);
            return out;
        })();
        playing.set(id, run);
        try { return await run; } finally { playing.delete(id); }
    }
    const LISTING = /^[A-Za-z0-9_-]{3,120}$/;
    r.get('/stage/gallery/:listing', (req, res) => {
        if (!stageGallery || !stageGames || !LISTING.test(req.params.listing)) return res.status(404).type('text/plain').send('no such game');
        // Framed by the listing's page on OpenVibe.Design (and Bot's own "Use on your robot").
        res.setHeader('Content-Security-Policy', ["default-src 'self'", `script-src 'self' ${PANEL_SCRIPT_SRC}`, `connect-src 'self' ${PANEL_CONNECT_SRC}`,
            `frame-ancestors 'self' ${stageGallery.origin()}`, "object-src 'none'", "base-uri 'self'"].join('; '));
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.type('html').send(require('../stage/page').renderReplay({ listing: req.params.listing, card: req.query.card === '1' }));
    });
    r.get('/stage/gallery/:listing/play.json', async (req, res, next) => {
        try {
            if (!stageGallery || !stageGames || !LISTING.test(req.params.listing)) return res.status(404).json({ code: 'bot.listing_not_found', detail: 'no such game' });
            const out = await galleryPlay(req.params.listing);
            if (!out) return res.status(404).json({ code: 'bot.listing_not_found', detail: 'that game is not on the gallery (or OpenVibe.Design did not answer)' });
            res.setHeader('Cache-Control', 'public, max-age=120');
            return res.json({ ok: out.ok, ...(out.error ? { error: out.error } : {}), game: out.game, styles: out.styles || {}, hz: out.hz, frames: out.frames || [], tally: out.tally || null });
        } catch (e) { return next(e); }
    });
    // "Use on your robot" from a stage game's listing: one button per robot of yours; the game replaces the one there.
    const stageFromGallery = async (req, res, { status = 200, error = null } = {}) => {
        const me = requireUser(req);
        if (!stageGallery || !domain.stage) throw new BotError(503, 'bot.unavailable', 'the gallery is not available here');
        const listing = await stageGallery.listing(req.params.listing);
        if (!listing) throw new BotError(404, 'bot.listing_not_found', 'that game is not on the gallery (or OpenVibe.Design did not answer)');
        const mine = await domain.robots.list(me.subject);
        const robots = [];
        for (const x of mine.slice(0, 50)) {
            const game = (await domain.stage.list(x.id)).find((e) => e.kind === 'game');
            robots.push({ id: x.id, name: x.name, game: game ? game.name : null });
        }
        res.status(status).type('html').send(renderStageFromGallery({ listing, robots, listingUrl: stageGallery.url(listing), error }));
    };
    r.get('/stage/from-design/:listing', page(async (req, res) => { await stageFromGallery(req, res); }));
    r.post('/stage/from-design/:listing', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!stageGallery || !domain.stage || !stageGames) throw new BotError(503, 'bot.unavailable', 'the gallery is not available here');
        const listing = await stageGallery.listing(req.params.listing);
        if (!listing) throw new BotError(404, 'bot.listing_not_found', 'that game is not on the gallery (or OpenVibe.Design did not answer)');
        const robot = await domain.robots.get(String((req.body || {}).robot || ''));
        if (!robot || robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner puts a game on a robot\'s stage');
        try {
            await require('../stage/gallery').useListing({ store: domain.stage, stageGames, robot, subject: me.subject, listing });
        } catch (e) {
            if (e.status !== 422) throw e;
            return stageFromGallery(req, res, { status: 422, error: e.detail || e.message });
        }
        return res.redirect(303, `/panel/${robot.id}/stage?from=gallery`);
    }));
    // "Use on your robot" from a gallery listing: pick one of your crowd robots; it gets a copy to replay and pick.
    const fromGallery = async (req, res, { status = 200, error = null } = {}) => {
        const me = requireUser(req);
        if (!mixerGallery) throw new BotError(503, 'bot.unavailable', 'the gallery is not available here');
        const listing = await mixerGallery.listing(req.params.listing);
        if (!listing) throw new BotError(404, 'bot.mixer_not_found', 'that mixer is not on the gallery (or OpenVibe.Design did not answer)');
        const robots = (await domain.robots.list(me.subject)).filter((x) => x.access_policy === 'crowd');
        res.status(status).type('html').send(renderMixerFromGallery({ listing, robots, listingUrl: mixerGallery.url(listing), error }));
        return { me, listing, robots };
    };
    r.get('/mixers/from-design/:listing', page(async (req, res) => { await fromGallery(req, res); }));
    r.post('/mixers/from-design/:listing', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!mixerGallery) throw new BotError(503, 'bot.unavailable', 'the gallery is not available here');
        const listing = await mixerGallery.listing(req.params.listing);
        if (!listing) throw new BotError(404, 'bot.mixer_not_found', 'that mixer is not on the gallery (or OpenVibe.Design did not answer)');
        const robot = await domain.robots.get(String((req.body || {}).robot || ''));
        if (!robot || robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner adds a mixer to a robot');
        if (robot.access_policy !== 'crowd') throw new BotError(409, 'bot.not_crowd', 'that robot is not driven by its crowd');
        const { store, custom } = crowdManage.ready();
        const doc = listing.document;
        const checked = await custom.check(String(doc.source || ''));
        if (!checked.ok) throw new BotError(422, 'bot.invalid_mixer', `that mixer does not run here: ${checked.error}`);
        const made = await store.create(robot.id, me.subject, { name: String(doc.name || listing.name || 'From the gallery').slice(0, 60), description: String(doc.description || listing.summary || '').slice(0, 300), source: doc.source }, { remixOf: listing.id });
        return res.redirect(303, `/panel/${robot.id}#mixer-${made.id}`);
    }));
    r.post('/robots/:id/mixers/:mid/remove', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        const { store } = crowdManage.ready();
        if (crowdManage.crowdOf(robot).mixer === req.params.mid) await crowdManage.stopMixer(robot);
        await store.remove(robot.id, req.params.mid);
        hub.crowdForgetMixer(robot.id, req.params.mid);
        return res.redirect(303, `/panel/${robot.id}#crowd`);
    }));
    r.post('/robots/:id/routines', ...manage, express.urlencoded({ extended: false, limit: '16kb' }), page(async (req, res) => {
        const { me, robot } = await ownRobot(req);
        const b = req.body || {};
        const kind = String(b.trigger || 'manual');
        const trigger = kind === 'every' ? { type: 'schedule', every: b.every } : kind === 'daily' ? { type: 'schedule', at: b.at, days: many(b.days) } : { type: kind };
        try {
            await routines.create(robot, me, { name: b.name, source: b.steps, trigger }, await profileOf(robot));
        } catch (e) {
            if (e.status !== 422) throw e;
            res.status(422);
            return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, { automation: { routineError: e.detail || e.message, values: { name: b.name, steps: b.steps, trigger: kind, every: b.every, at: b.at, days: many(b.days) } } });
        }
        return res.redirect(303, `/panel/${robot.id}#routines`);
    }));
    r.post('/robots/:id/routines/:rid/run', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        const routine = await routines.get(req.params.rid);
        if (!routine || routine.robot_id !== robot.id) throw new BotError(404, 'bot.routine_not_found', 'no such routine');
        await routines.run(routine.id, { reason: 'owner' });
        return res.redirect(303, `/panel/${robot.id}#routines`);
    }));
    r.post('/robots/:id/routines/:rid/remove', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        await routines.remove(robot.id, req.params.rid);
        return res.redirect(303, `/panel/${robot.id}#routines`);
    }));
    r.post('/robots/:id/webhooks', ...manage, express.urlencoded({ extended: false, limit: '4kb' }), page(async (req, res) => {
        const { me, robot } = await ownRobot(req);
        let made;
        try { made = await webhooks.create(robot, me, { url: req.body.url, events: many(req.body.events) }); } catch (e) {
            if (![409, 422].includes(e.status)) throw e;
            res.status(e.status);
            return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, { automation: { webhookError: e.detail || e.message } });
        }
        // The secret is shown on this page alone (never in a URL), so the answer is the panel itself.
        res.status(201);
        return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, { automation: { webhookSecret: made.secret } });
    }));
    r.post('/robots/:id/webhooks/:hid/remove', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const { robot } = await ownRobot(req);
        await webhooks.remove(robot.id, req.params.hid);
        return res.redirect(303, `/panel/${robot.id}#webhooks`);
    }));

    // ── RobotStreamer buttons (the owner's card; server/robotstreamer) ──
    async function ownRs(req) {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner manages this robot');
        if (!robotstreamer || !robotstreamer.enabled) throw new BotError(503, 'bot.robotstreamer_off', 'RobotStreamer buttons are not set up here');
        return robot;
    }
    /** Run one RobotStreamer step; a refusal the owner can fix is the panel again with its words, at its card. */
    const rsForm = (limit, fn) => [...manage, express.urlencoded({ extended: false, limit }), page(async (req, res) => {
        const robot = await ownRs(req);
        let shown;
        try { shown = await fn(robot, req.body || {}); } catch (e) {
            if (![409, 422, 502, 503].includes(e.status)) throw e;
            res.status(e.status);
            return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, { robotstreamer: { error: e.detail || e.message } });
        }
        if (shown) return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, { robotstreamer: shown });
        return res.redirect(303, `/panel/${robot.id}#robotstreamer`);
    })];
    // The token is read once and sealed; the answer is the picker of the account's robots, drawn on this page alone.
    r.post('/robots/:id/robotstreamer', ...rsForm('8kb', async (robot, b) => ({ choices: await robotstreamer.connect(robot, { token: b.token, user: b.user }) })));
    r.post('/robots/:id/robotstreamer/choices', ...rsForm('1kb', async (robot) => ({ choices: await robotstreamer.robots(robot) })));
    r.post('/robots/:id/robotstreamer/robot', ...rsForm('1kb', async (robot, b) => { await robotstreamer.pick(robot, b.rs_robot); }));
    r.post('/robots/:id/robotstreamer/buttons', ...rsForm('16kb', async (robot, b) => {
        const commands = many(b.command), lines = many(b.line), out = {};
        commands.forEach((c, i) => { const k = String(c || '').trim(); if (k) out[k] = lines[i]; });
        await robotstreamer.map(robot, out);
    }));
    r.post('/robots/:id/robotstreamer/remove', ...rsForm('1kb', async (robot) => { await robotstreamer.remove(robot.id); }));

    r.post('/robots/:id/agent', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner decides about their agent');
        const sent = req.body && req.body.agent_control;
        const value = Array.isArray(sent) ? sent[sent.length - 1] : sent;
        if (value !== 'on' && value !== 'off') throw new BotError(422, 'bot.invalid_input', 'agent_control must be on or off');
        await domain.robots.setAgentControl(robot.id, value === 'on');
        res.redirect(303, `/panel/${robot.id}#agent`);
    }));

    r.post('/robots/:id/listing', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may list a robot');
        const sent = req.body && req.body.listed;
        const value = Array.isArray(sent) ? sent[sent.length - 1] : sent;
        if (value !== 'on' && value !== 'off') throw new BotError(422, 'bot.invalid_input', 'listed must be on or off');
        await domain.robots.setListed(robot.id, value === 'on');
        res.redirect(303, `/panel/${robot.id}`);
    }));

    // "Put the buttons under my OpenVibe.Live stream": show the panel where it is embedded, then open the owner's own Live
    // channel with ?bind_robot=, where Live asks them to confirm the binding (Live's bot-bind.js). The username is the
    // same on every site.
    r.post('/robots/:id/on-stream', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may put it on a stream');
        if (!robot.embed_public) await domain.robots.setEmbedPublic(robot.id, true);
        const liveOrigin = (config.embed && config.embed.origins && config.embed.origins[0]) || null;
        const username = req.viewerClaims && typeof req.viewerClaims.username === 'string' ? req.viewerClaims.username : '';
        if (!liveOrigin || !username) return res.redirect(303, `/panel/${robot.id}#on-stream`);
        return res.redirect(303, `${liveOrigin}/@${encodeURIComponent(username)}?bind_robot=${encodeURIComponent(robot.id)}`);
    }));

    // Who may drive (the robot's access policy), from the owner's page: it was only settable when a robot was made.
    r.post('/robots/:id/access', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may choose who drives');
        const choice = String((req.body && req.body.access_policy) || '');
        // Crowd control is set through the API for now (render.js policiesFor): the form may keep it, never choose it.
        // "everyone" (render.js DRIVE_CHOICES) is the open queue with guest turns on; "queue" is signed-in viewers only.
        // "crowd-everyone" (11-30, the owner: "anyone can drive it. There's no like turns … even anonymous users") is crowd
        // control with guests kept on and the newest input winning, and the public panel on (guests steer from it).
        const allowed = robot.access_policy === 'crowd' ? ['private', 'invite', 'queue', 'everyone', 'crowd-everyone', 'crowd'] : ['private', 'invite', 'queue', 'everyone', 'crowd-everyone'];
        if (!allowed.includes(choice)) throw new BotError(422, 'bot.invalid_policy', 'choose who can drive');
        const policy = choice === 'everyone' ? 'queue' : choice === 'crowd-everyone' ? 'crowd' : choice;
        const stored = typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : (robot.limits || {});
        const change = { access_policy: policy, limits: { ...stored, crowd_guests: choice === 'crowd-everyone' } };
        if (choice === 'everyone' || choice === 'queue') change.limits.guest_turns = choice === 'everyone';
        if (choice === 'crowd-everyone') change.limits.crowd = { ...(stored.crowd || {}), style: (stored.crowd && stored.crowd.style) || 'last' };
        if ((choice === 'everyone' || choice === 'crowd-everyone') && !robot.embed_public) await domain.robots.setEmbedPublic(robot.id, true);
        await domain.robots.update(robot.id, change, { subject: me.subject, kind: 'user' });
        // Watchers hear what they may send now (a guest's stick comes alive, or goes quiet).
        if (hub && hub.crowdGuests) hub.crowdGuests(robot.id, choice === 'crowd-everyone');
        if (hub) hub.broadcast(robot.id);
        res.redirect(303, `/panel/${robot.id}#on-stream`);
    }));

    // Commissioning, on the owner's page: one form each way, and the same domain action /api/v1 calls. Only the
    // owner as a person may do it; the device's config is re-sent by the domain at once.
    r.post('/robots/:id/commission', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may commission this robot');
        // The owner ticks what they checked; a form without it commissions nothing.
        if (!req.body || req.body.confirm !== 'on') throw new BotError(422, 'bot.confirm_required', 'tick the box to say the robot can move faster safely');
        await domain.robots.commission(robot.id, { subject: me.subject, kind: 'user' }, { confirm: true });
        if (hub) hub.broadcast(robot.id);
        return res.redirect(303, `/panel/${robot.id}#commission`);
    }));
    // A commissioned robot's own drive limits, from the owner's page: the same domain update /api/v1 PATCH makes
    // (the raise guard and the ceiling clamp are there), then the device gets the new config.
    r.post('/robots/:id/limits', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may set this robot\'s limits');
        const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 && n <= 1 ? n : null; };
        const speed = num(req.body && req.body.max_speed), turn = num(req.body && req.body.max_turn);
        if (speed == null || turn == null) throw new BotError(422, 'bot.invalid_input', 'speed and turn are numbers above 0, at most 1');
        const stored = typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : (robot.limits || {});
        const limits = { ...stored, max_speed: speed, max_turn: turn };
        await domain.robots.update(robot.id, { limits }, { subject: me.subject, kind: 'user' });
        if (hub) { await hub.refreshConfig(robot.id); hub.broadcast(robot.id); }
        return res.redirect(303, `/panel/${robot.id}#commission`);
    }));
    // The look range (12-09): how far the head can really turn and tilt, the owner's alone. Every pan and tilt command is
    // clamped into it, so the servo is never sent past its mechanical stop. "Full range" clears it.
    r.post('/robots/:id/look-range', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may set this robot\'s look range');
        const b = req.body || {};
        const stored = typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : { ...(robot.limits || {}) };
        if (b.reset) {
            delete stored.look;
        } else {
            const pair = (lo, hi) => (lo === undefined && hi === undefined ? undefined : [Number(lo), Number(hi)]);
            const wanted = { pan: pair(b.pan_min, b.pan_max), tilt: pair(b.tilt_min, b.tilt_max) };
            const clean = require('../look-range').clean;
            // Every range given must hold: one upside down is refused, never dropped while the other saves.
            const bad = Object.entries(wanted).some(([axis, r]) => r !== undefined && !clean({ [axis]: r }));
            const look = clean(wanted);
            if (bad || !look) throw new BotError(422, 'bot.invalid_input', 'each range is two numbers from -1 to 1, the first lower, at least 0.1 apart');
            stored.look = look;
        }
        await domain.robots.update(robot.id, { limits: stored }, { subject: me.subject, kind: 'user' });
        if (hub) { await hub.refreshConfig(robot.id); hub.broadcast(robot.id); }
        return res.redirect(303, `/panel/${robot.id}#look-range`);
    }));
    // A device the owner no longer uses, revoked from the robot's page: the same steps as POST /api/v1/devices/:id/revoke
    // (Network's principal and the OpenRestream key go too, and the socket closes at once).
    r.post('/robots/:id/devices/:device/revoke', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may revoke this robot\'s devices');
        const d = await domain.devices.get(req.params.device);
        if (!d || !(Array.isArray(d.robot_ids) ? d.robot_ids : JSON.parse(d.robot_ids || '[]')).includes(robot.id)) throw new BotError(404, 'bot.device_not_found', 'no such device on this robot');
        await domain.devices.revoke(d.id);
        if (d.node_principal) await domain.devices.revokeNode(d.node_principal).catch((e) => log.warn(`[Bot] revoke on Network: ${e.message}`));
        await domain.devices.revokeVideo(d.id).catch((e) => log.warn(`[Bot] revoke the video key: ${e.message}`));
        if (hub) { hub.closeDevice(d.id, 'revoked'); hub.broadcast(robot.id); }
        return res.redirect(303, `/panel/${robot.id}#devices`);
    }));
    // Taking turns, on the owner's page: the turn's length and its presses (limits.turn_ms, limits.turn_budget).
    r.post('/robots/:id/turns', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may set how turns work');
        const seconds = Number(req.body && req.body.turn_s), presses = Number(req.body && req.body.turn_budget);
        if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600) throw new BotError(422, 'bot.invalid_input', 'a turn lasts 10 to 3600 seconds');
        if (!Number.isInteger(presses) || presses < 1 || presses > 10000) throw new BotError(422, 'bot.invalid_input', 'a turn has 1 to 10000 presses');
        const stored = typeof robot.limits === 'string' ? JSON.parse(robot.limits || '{}') : (robot.limits || {});
        const guestTurns = Array.isArray(req.body.guest_turns) ? req.body.guest_turns.includes('on') : req.body.guest_turns === 'on';
        // Optional (an older form has none): the guests' turn length and both top speeds, as shares of the robot's limits.
        const optNum = (v, lo, hi) => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) throw new BotError(422, 'bot.invalid_input', `a value from ${lo} to ${hi}`); return n; };
        const guestSeconds = optNum(req.body.guest_turn_s, 10, 3600);
        const turnSpeed = optNum(req.body.turn_speed, 10, 100);
        const guestSpeed = optNum(req.body.guest_speed, 10, 100);
        const on = (name) => (Array.isArray(req.body[name]) ? req.body[name].includes('on') : req.body[name] === 'on');
        const limits = { ...stored, turn_ms: seconds * 1000, turn_budget: presses, guest_turns: guestTurns };
        // The owner's caps on a capped setting (LOOI's speed stage) for turns and guests: one of its options, or "" for any.
        const profileRow = await getProfile(domain.db, robot.profile_id, robot.profile_version);
        const settings = (profileRow && profileRow.profile && profileRow.profile.mapping && profileRow.profile.mapping.settings) || {};
        for (const [who, key] of [['turn', 'turn_settings'], ['guest', 'guest_settings']]) {
            const caps = { ...(stored[key] || {}) };
            let touched = false;
            for (const [name, s] of Object.entries(settings)) {
                if (!s.cap || !Array.isArray(s.options) || req.body[`${who}_cap_${name}`] === undefined) continue;
                touched = true;
                const raw = String(req.body[`${who}_cap_${name}`]);
                const opt = s.options.find((o) => String(o) === raw);
                if (raw === '') delete caps[name];
                else if (opt === undefined) throw new BotError(422, 'bot.invalid_input', `${name} is one of ${s.options.join(', ')}`);
                else caps[name] = opt;
            }
            if (touched) limits[key] = caps;
        }
        // The fast lane's two switches (an older form without them leaves them as they were).
        if (req.body.lane_followers !== undefined) limits.lane_followers = on('lane_followers');
        if (req.body.lane_subscribers !== undefined) limits.lane_subscribers = on('lane_subscribers');
        if (guestSeconds != null) limits.guest_turn_ms = Math.round(guestSeconds) * 1000;
        if (turnSpeed != null) limits.turn_speed = Math.round(turnSpeed) / 100;
        if (guestSpeed != null) limits.guest_speed = Math.round(guestSpeed) / 100;
        await domain.robots.update(robot.id, { limits }, { subject: me.subject, kind: 'user' });
        // The robot hears the caps at once (config.role_caps).
        if (hub) { if (hub.refreshConfig) await hub.refreshConfig(robot.id); hub.broadcast(robot.id); }
        return res.redirect(303, `/panel/${robot.id}#turns`);
    }));
    r.post('/robots/:id/uncommission', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may commission this robot');
        await domain.robots.uncommission(robot.id, { subject: me.subject, kind: 'user' });
        if (hub) hub.broadcast(robot.id);
        return res.redirect(303, `/panel/${robot.id}#commission`);
    }));

    r.post('/robots/:id/embed', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may change embedding');
        // The hidden "off" comes first, the checked box's "on" after it: the last value wins.
        const sent = req.body && req.body.embed_public;
        const value = Array.isArray(sent) ? sent[sent.length - 1] : sent;
        if (value !== 'on' && value !== 'off') throw new BotError(422, 'bot.invalid_input', 'embed_public must be on or off');
        await domain.robots.setEmbedPublic(robot.id, value === 'on');
        if (value === 'off' && domain.link && domain.link.closeWatchers) domain.link.closeWatchers(robot.id);
        res.redirect(303, `/panel/${robot.id}`);
    }));

    // The owner's streaming switches as a plain form (the same as POST /api/v1/robots/:id/streaming, once per
    // switch): media=on|off and live=on|off, each after its hidden "off" so the last value wins. A switch the
    // owner did not touch (its value equals the <name>_was the page was drawn with) is not sent, so a stale tab
    // never reverts a change made elsewhere; the domain is idempotent besides → 303 to the panel.
    r.post('/robots/:id/streaming', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may change streaming');
        const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
        const changes = [];
        for (const to of ['media', 'live']) {
            const value = last(req.body && req.body[to]);
            if (value !== 'on' && value !== 'off') throw new BotError(422, 'bot.invalid_input', `${to} must be on or off`);
            const was = last(req.body && req.body[`${to}_was`]);
            if (was !== value) changes.push({ to, on: value === 'on' });
        }
        // One switch can be saved before OpenRestream refuses or stops answering for the next: say which one was.
        const saved = [];
        for (const change of changes) {
            try { await domain.streaming.set(robot.id, me, change); saved.push(change.to); } catch (e) {
                if (!saved.length || !(e instanceof BotError)) throw e;
                throw new BotError(e.status, e.code, `${saved.join(' and ')} was saved, ${change.to} was not: ${e.detail || e.code}`);
            }
        }
        res.redirect(303, `/panel/${robot.id}`);
    }));

    // The owner adds a person to the robot by their OpenVibe username. Network resolves the @name to a subject;
    // an unknown name is 422 with that name in the detail. The owner (already the owner row) may not be added.
    r.post('/robots/:id/operators', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may add people');
        const role = String((req.body && req.body.role) || '');
        // Mod (12-10, Maticus): a Game Master, the game's tools without its settings.
        if (!['operator', 'mod', 'viewer'].includes(role)) throw new BotError(422, 'bot.invalid_input', 'role must be operator, mod or viewer');
        const username = String((req.body && req.body.username) || '').trim().replace(/^@/, '');
        if (!username) throw new BotError(422, 'bot.invalid_input', 'a username is required');
        if (!identity) throw new BotError(503, 'bot.network_unavailable', 'Network is not reachable to resolve that name');
        const user = await identity.byUsername(username);
        if (!user) throw new BotError(422, 'bot.unknown_user', `No OpenVibe account is called @${username}`);
        if (user.subject === me.subject) throw new BotError(422, 'bot.invalid_input', 'you are the owner of this robot');
        await domain.members.add(robot.id, user.subject, role, me.subject);
        res.redirect(303, `/panel/${robot.id}`);
    }));

    // The owner removes a person. The domain's delete never touches the owner row.
    r.post('/robots/:id/operators/:subject/remove', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may remove people');
        await domain.members.remove(robot.id, req.params.subject);
        res.redirect(303, `/panel/${robot.id}`);
    }));

    // Leave the turn queue: anyone signed in, whether or not they are a member; the panels are told at once.
    r.post('/robots/:id/queue/leave', ...manage, express.urlencoded({ extended: false, limit: '1kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        await domain.queue.leave(robot.id, me.subject);
        if (hub) hub.broadcast(robot.id);
        res.redirect(303, `/panel/${robot.id}`);
    }));

    /** As the /control join decides: a member's role, or a place in the queue on a `queue` robot; else null. */
    async function memberRole(robot, me) {
        const role = await domain.members.roleOf(robot.id, me.subject);
        return role || (robot.access_policy === 'queue' ? 'queue' : null);
    }
    async function sendPanel(req, res, robot, profile, role, mode = 'page', signedIn = true, profileForm = {}, view = 'panel') {
        await attachInProcess(robot, profile);
        const effective = domain.control.effectiveLimits(robot, profile);
        const { maxCommandMs } = effective;
        // The owner's card: what the gate and the device actually enforce, and whether each came from the
        // profile or was set for this robot (never leave an owner reading a bare `{}` as "no limits").
        const limitsInfo = role === 'owner' && mode === 'page'
            ? { effective, profileName: profile.name || robot.profile_id, robotLimits: json(robot.limits, {}), subject: robot.owner_subject,
                turnMs: config.control.queueTurnMs, turnBudget: config.control.queueTurnBudget,
                devices: (await domain.devices.listForRobot(robot.id)).filter((d) => !d.revoked_at).map((d) => ({
                    id: d.id, name: d.name || null, kind: d.kind || null, agent_version: d.agent_version || null,
                    last_seen: d.last_seen ? new Date(d.last_seen).toISOString() : null, online: !!(hub && hub.isOnline(d.id)),
                    drives: !!(hub && hub.drivingDeviceOf && hub.drivingDeviceOf(robot.id) === d.id),
                    link: !!d.node_principal,
                    // Its drivers as its last report says, only while it is online (plan 265: paired is not driving).
                    report: hub && hub.isOnline(d.id) && hub.deviceState ? driverReport(hub.deviceState(d.id).status) : null })),
                install: domain.pairing.driverForProfile(robot.profile_id) }
            : null;
        // Two OpenRestream reads, run together. Only the owner's own page shows the streaming switches, greyed out
        // with a reason when OpenRestream does not answer; the live session is for the camera tile of every page,
        // where it is left a placeholder instead. A watcher is the anonymous embed and only exists when the
        // owner set embed_public — a private robot's video reaches no one else.
        const [streaming, signaling_url] = await Promise.all([
            role === 'owner' && mode === 'page'
                ? domain.streaming.get(robot.id).catch(() => ({ available: false, reason: 'unavailable', media: { on: false }, live: { on: false } }))
                : null,
            role === 'watcher' && !robot.embed_public
                ? null
                : domain.video.live(robot.id).catch((e) => { log.warn(`[Bot] live video for ${robot.id}: ${e.message}`); return null; }),
        ]);
        // The People and Operators cards: every member, with Network's name where it answers. A Network that does
        // not answer leaves the subject id and a note (see renderPanel) instead of failing the panel. Anonymous
        // watchers have no roster.
        let roster = null;
        if (role !== 'watcher') {
            try { roster = await rosterFor(robot); } catch (e) { log.warn(`[Bot] roster for ${robot.id}: ${e.message}`); }
        }
        const people = role === 'owner' && mode === 'page' && roster ? roster.members.filter((m) => m.role !== 'owner') : null;
        // The owner's routines and webhooks (server/routines.js, server/webhooks.js), with each hook's last delivery.
        let automation = null;
        if (role === 'owner' && mode === 'page' && routines && webhooks) {
            const hooks = await webhooks.list(robot.id);
            for (const h of hooks) { const d = (await webhooks.recent(h.id))[0]; h.last = d ? `${d.state}${d.last_status ? ` (${d.last_status})` : ''}` : null; }
            automation = { routines: await routines.list(robot.id), hooks, events: webhooks.EVENTS, describe: (t) => routines.describeTrigger(typeof t === 'string' ? JSON.parse(t) : t), ...(profileForm.automation || {}) };
        }
        // RobotStreamer buttons (server/robotstreamer): the owner's connection, never its token.
        const rs = role === 'owner' && mode === 'page' && robotstreamer && robotstreamer.enabled
            ? { ...await robotstreamer.status(robot.id), ...(profileForm.robotstreamer || {}) } : null;
        // How the crowd steers, with the owner's own mixers (plan §H2 stage 3): only on a crowd robot's owner page.
        let crowd = null;
        if (role === 'owner' && mode === 'page' && robot.access_policy === 'crowd' && domain.crowdMixers) {
            const { presentMixer } = require('../crowd/store');
            crowd = { mixers: (await domain.crowdMixers.list(robot.id)).map(presentMixer), recorded: hub && hub.crowdRecording ? hub.crowdRecording(robot.id).length : 0,
                galleryUrl: mixerGallery ? mixerGallery.urlOf : null, ...(profileForm.crowd || {}) };
        }
        const liveOrigin = (config.embed && config.embed.origins && config.embed.origins[0]) || null;
        // The person's arrangement for this surface and device class, read before the page is drawn (never a
        // flash of the default for a signed-in person). A Network that does not answer leaves the default.
        const device = surface.deviceClass(req);
        const token = req.cookies && req.cookies.ov_token;
        // A layout made on another robot may name parts this one does not have: keep the parts this catalog knows,
        // add the defaults of any it is missing, and use it only when the SDK accepts the result. Otherwise the
        // panel draws its default (a stored layout is never a broken page).
        const usable = (catalog, storedRaw, defaults) => {
            if (!storedRaw || !Array.isArray(storedRaw.parts)) return null;
            const known = new Set((catalog.parts || []).map((p) => p.id));
            const parts = storedRaw.parts.filter((p) => p && known.has(p.id));
            for (const d of defaults.parts || []) if (!parts.some((p) => p.id === d.id)) parts.push(d);
            const candidate = { ...storedRaw, parts };
            return uiLayout.validate(catalog, candidate).ok ? candidate : null;
        };
        const overlayView = mode === 'embed' && view !== 'panel';
        let arrange;
        if (overlayView) {
            const slider = overlaySlider(profile, role === 'watcher' ? [] : domain.control.allowedFor(robot, role, profile));
            const canDrive = role === 'watcher' && !signedIn;
            const catalog = surface.overlayCatalog(profile, {
                slider: slider ? { name: slider.name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) } : null,
                hasStick: !!overlayStickMarkup(profile, role === 'watcher' ? [] : domain.control.allowedFor(robot, role, profile)),
                canDrive,
            });
            const storedRaw = role === 'owner' && token ? await layoutStore.activeLayout({ config, token, surface: catalog.id, device }) : null;
            const fallbackLayout = surface.overlayDefaultLayout(catalog, device);
            const stored = usable(catalog, storedRaw, fallbackLayout);
            arrange = {
                catalog, layout: stored || fallbackLayout, device,
                signedIn: !!signedIn, layoutSource: stored ? 'account' : 'default', defaultLayout: fallbackLayout,
                save: `/panel/${robot.id}/arrange`, suggest: `/panel/${robot.id}/arrange/suggest`, share: `/panel/${robot.id}/arrange/share`, reset: `/panel/${robot.id}/arrange/reset`,
                author: req.viewer ? { name: req.viewer.name || req.viewer.username || 'Me' } : null,
            };
        } else {
            const catalog = surface.controlsCatalog(profile);
            const storedRaw = role === 'owner' && token ? await layoutStore.activeLayout({ config, token, surface: catalog.id, device }) : null;
            const fallbackLayout = surface.defaultLayout(catalog, device);
            const stored = usable(catalog, storedRaw, fallbackLayout);
            let src = null;
            try { src = sharedServe.url('ov-arrange.js'); } catch { /* an older openvibe-shared pin: no editor */ }
            arrange = {
                catalog, parts: surface.partsOf(profile), layout: stored || fallbackLayout, device,
                gallery: new URL('/layouts?surface=bot.controls', config.network.url).href,
                openShared: `/panel/${robot.id}/arrange/open-shared`,
                signedIn: !!signedIn, layoutSource: stored ? 'account' : 'default', src, defaultLayout: fallbackLayout,
                save: `/panel/${robot.id}/arrange`, suggest: `/panel/${robot.id}/arrange/suggest`, share: `/panel/${robot.id}/arrange/share`, reset: `/panel/${robot.id}/arrange/reset`,
                author: req.viewer ? { name: req.viewer.name || req.viewer.username || 'Me' } : null,
            };
        }
        res.type('html').send(renderPanel({
            robot: presentForPage(robot), profile, role, mode, view, signedIn, streaming, people, signaling_url,
            // ?video=0: the page around the frame already plays the robot's stream (a Live channel), so no second video.
            noVideo: mode === 'embed' && req.query && req.query.video === '0',
            operators: roster, viewer: req.viewer ? { subject: req.viewer.subject, username: req.viewer.username || null, name: req.viewer.name || null } : null,
            profileForm, automation, limitsInfo, crowd, robotstreamer: rs,
            // The page that frames the embed may hand it a Drive ticket (public/panel.js); the owner's page offers to put
            // the panel under their Live stream.
            parentOrigins: mode === 'embed' ? ((config.embed && config.embed.origins) || []) : [],
            liveUrl: role === 'owner' && mode === 'page' ? liveOrigin : null,
            allowed_commands: role === 'watcher' ? [] : domain.control.allowedFor(robot, role, profile),
            // A held control is re-sent well inside the device's deadline, so it never stops between two frames: at a
            // sixth of it (50 ms at the least). Half left about 90 ms of slack on LOOI, and ordinary Wi-Fi jitter expired
            // commands mid-hold (Maticus, 2026-11-11: four in 9 minutes, gaps of 171–257 ms).
            holdResendMs: Math.max(50, Math.min(HOLD_RESEND_MS, Math.floor(maxCommandMs / 6))),
            arrange,
        }));
    }

    // The owner can redraw button rows without JavaScript, save a validated robot-local profile, or return
    // to the catalogue source. The domain checks ownership too, so the write cannot bypass this route.
    r.post('/robots/:id/profile', ...manage, express.urlencoded({ extended: false, limit: '16kb' }), page(async (req, res) => {
        const me = requireUser(req);
        if (!sameOrigin(req)) throw new BotError(403, 'bot.forbidden', 'cross-site form posts are refused');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner may edit buttons');
        const action = String(req.body.action || '');
        if (action === 'catalogue') {
            await domain.robots.useCatalogueProfile(robot.id, me);
            return res.redirect(303, `/panel/${robot.id}`);
        }
        const count = Number(req.body.count);
        if (!Number.isInteger(count) || count < 1 || count > 32) throw new BotError(422, 'bot.invalid_input', 'invalid button rows');
        const one = (key) => typeof req.body[key] === 'string' ? req.body[key].trim() : '';
        const rows = Array.from({ length: count }, (_, i) => ({
            name: one(`name_${i}`), label: one(`label_${i}`), key: one(`key_${i}`),
            cooldown: one(`cooldown_${i}`), hold: req.body[`hold_${i}`] === 'on', icon: one(`icon_${i}`),
        }));
        const state = { rows, point: req.body.point === 'on', pointCooldown: one('point_cooldown') };
        if (action === 'add') rows.push({ name: '', label: '', key: '', cooldown: '', hold: false, icon: '' });
        else if (/^remove:\d+$/.test(action)) {
            const i = Number(action.slice(7));
            if (i >= rows.length) throw new BotError(422, 'bot.invalid_input', 'invalid button row');
            rows.splice(i, 1);
        } else if (action !== 'save') throw new BotError(422, 'bot.invalid_input', 'invalid profile action');
        if (action !== 'save') {
            const local = await domain.robots.localProfile(robot.id);
            state.catalogueId = local ? local.source_profile_id : robot.profile_id;
            return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, state);
        }
        try {
            const buttons = {};
            for (const row of rows) {
                if (!row.name && !row.label && !row.key && !row.cooldown && !row.hold) continue;
                if (!/^[a-z][a-z0-9_]{0,31}$/.test(row.name) || !row.label || Object.hasOwn(buttons, row.name))
                    throw new BotError(422, 'bot.invalid_input', 'each button needs a unique valid name and a label');
                if (row.cooldown && !/^(0|[1-9]\d*)$/.test(row.cooldown)) throw new BotError(422, 'bot.invalid_input', 'button cooldown must be whole milliseconds');
                buttons[row.name] = { label: row.label, ...(row.key ? { key: row.key } : {}),
                    ...(row.cooldown ? { cooldown_ms: Number(row.cooldown) } : {}), ...(row.hold ? { hold: true } : {}), ...(row.icon ? { icon: row.icon } : {}) };
            }
            if (state.pointCooldown && !/^(0|[1-9]\d*)$/.test(state.pointCooldown)) throw new BotError(422, 'bot.invalid_input', 'video click cooldown must be whole milliseconds');
            await domain.robots.saveLocalProfile(robot.id, me, { buttons,
                point: state.point ? { ...(state.pointCooldown ? { cooldown_ms: Number(state.pointCooldown) } : {}) } : null });
        } catch (e) {
            if (e.status !== 422) throw e;
            res.status(422);
            const local = await domain.robots.localProfile(robot.id);
            state.catalogueId = local ? local.source_profile_id : robot.profile_id;
            state.error = e.detail || e.message;
            return sendPanel(req, res, robot, await profileOf(robot), 'owner', 'page', true, state);
        }
        return res.redirect(303, `/panel/${robot.id}`);
    }));

    /** The Operators card's initial roster: every member, Network's names, the sole-control policy and live activity. */
    async function rosterFor(robot) {
        let members = await domain.members.list(robot.id);
        if (!members.some((m) => m.role === 'owner')) {
            members = [{ subject: robot.owner_subject, role: 'owner', enabled: true, added_by: null, created_at: null }, ...members];
        }
        let names = new Map();
        if (members.length && identity) {
            try { names = await identity.names(members.map((m) => m.subject)); }
            catch (e) { log.warn(`[Bot] names for ${robot.id}: ${e.message}`); }
        }
        const policy = await domain.operators.policy(robot.id);
        const rows = members.map((m) => {
            const n = names.get(m.subject);
            return {
                subject: m.subject, role: m.role, enabled: m.role === 'owner' ? true : m.enabled !== false,
                username: n ? n.username : null, display_name: n ? n.display_name : null,
            };
        });
        return {
            sole: policy.sole_subject ? { subject: policy.sole_subject, by: policy.sole_by, at: policy.sole_at } : null,
            members: rows, viewers: rows.filter((m) => m.role === 'viewer').length,
            activity: hub && hub.operatorActivity ? hub.operatorActivity(robot.id) : {},
            now: new Date().toISOString(),
        };
    }

    r.get('/panel/:id', page(async (req, res) => {
        // The panel page's own CSP (the live video's script and signaling sources, nothing else) replaces
        // the app's for this route only; every other page keeps `default-src 'self'`.
        res.setHeader('Content-Security-Policy', PANEL_CSP);
        const me = requireUser(req);
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        const role = await memberRole(robot, me);
        if (!role) throw new BotError(403, 'bot.not_an_operator', 'you have no access to this robot');
        const profile = await profileOf(robot);
        if (!profile) throw new BotError(404, 'bot.profile_not_found', 'this robot has no profile');
        const local = role === 'owner' ? await domain.robots.localProfile(robot.id) : null;
        await sendPanel(req, res, robot, profile, role, 'page', true, { catalogueId: local ? local.source_profile_id : robot.profile_id });
    }));

    // ── The Stage page (server/stage/page.js) and its calls: the stage's API again, with the owner's session ─────────
    const stageOwner = async (req, id) => {
        const me = requireUser(req);
        const robot = await domain.robots.get(String(id || ''));
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.owner_subject !== me.subject) throw new BotError(403, 'bot.forbidden', 'only the owner makes the stage');
        return robot;
    };
    r.get('/panel/:id/stage', page(async (req, res) => {
        const robot = await stageOwner(req, req.params.id);
        // The panel's own policy, and a video the owner picks played from memory (blob:) to make a sprite sheet of.
        res.setHeader('Content-Security-Policy', ["default-src 'self'", "script-src 'self' https://static.cloudflareinsights.com", "connect-src 'self' https://openvibe.chat https://cloudflareinsights.com",
            "media-src 'self' blob:", "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'"].join('; '));
        const liveOrigin = (config.embed && config.embed.origins && config.embed.origins[0]) || null;
        res.type('html').send(require('../stage/page').renderStageEditor({ robot, liveUrl: liveOrigin, isPublic: !!robot.embed_public, baseUrl: config.baseUrl || '', username: req.viewer && req.viewer.username ? req.viewer.username : '' }));
    }));
    if (stageGames) {
        const stageJson = (fn) => async (req, res, next) => {
            res.setHeader('Cache-Control', 'no-store');
            try { await fn(req, res, next); } catch (e) {
                if (e.status && e.code) return res.status(e.status).json({ code: e.code, detail: e.detail || e.code });
                return next(e);
            }
            return undefined;
        };
        // A change comes from this site only (the session cookie is SameSite=Lax; this is the second fence).
        const fromHere = (req, res, next) => {
            const site = req.headers['sec-fetch-site'];
            if (!sameOrigin(req) || (site && site !== 'same-origin')) return res.status(403).json({ code: 'bot.forbidden', detail: 'the stage is changed from openvibe.bot itself' });
            return next();
        };
        require('../stage/api').stageRoutes(r, { domain, owner: stageOwner, manage, wrap: stageJson, me: (req) => requireUser(req).subject, stageGames, stageGallery,
            robotSnapshot: hub && typeof hub.stageRobot === 'function' ? (id) => hub.stageRobot(id) : null,
            prefix: '/panel/:id/stage/api', guard: [fromHere, express.json({ limit: '512kb' })] });   // a game's code, up to 120,000 characters
        // The Modules browser in the Stage editor: public list/versions/code, and publishing as the owner's session.
        require('../stage/api').stageModuleRoutes(r, {
            domain, wrap: stageJson, manage, identity, guard: [fromHere, express.json({ limit: '512kb' })],
            base: '/panel/:id/stage/api/modules',
            author: async (req) => { await stageOwner(req, req.params.id); const u = requireUser(req); return { subject: u.subject, username: u.username }; },
        });
    }

    // The embed's Drive (server/control-tickets.js): the popup page, first-party, signs in if it must and then mints a
    // ticket for the panel that opened it. Someone with no way onto the robot is told so here, not at the socket.
    r.get('/panel/:id/drive', page(async (req, res) => {
        const me = requireUser(req);
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (!await memberRole(robot, me)) throw new BotError(403, 'bot.not_an_operator', 'you have no access to drive this robot');
        res.type('html').send(renderDrivePage({ robot: domain.present.robot(robot) }));
    }));
    // A fetch from the popup itself only: the session cookie is SameSite=Lax, and the origin is checked as well.
    r.post('/panel/:id/ticket', ...manage, async (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const site = req.headers['sec-fetch-site'];
            if (!sameOrigin(req) || (site && site !== 'same-origin')) throw new BotError(403, 'bot.forbidden', 'a ticket is minted only by openvibe.bot itself');
            const me = requireUser(req);
            const robot = await domain.robots.get(req.params.id);
            if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
            if (!await memberRole(robot, me)) throw new BotError(403, 'bot.not_an_operator', 'you have no access to drive this robot');
            const t = hub && hub.issueControlTicket(me, robot.id);
            if (!t) throw new BotError(503, 'bot.busy', 'try again in a moment');
            res.json({ ticket: t.ticket, robot_id: robot.id, expires_in: t.expires_in });
        } catch (e) {
            if (e.status && e.code) return res.status(e.status).json({ code: e.code, detail: e.detail || e.code });
            return next(e);
        }
        return undefined;
    });

    // Crowd control (plan §H2, §AD.30 item 4): who is steering a crowd robot, and taking someone out of the crowd. The
    // owner and Mods only; the list carries names (the tick that every panel gets names no one).
    const crowdManager = async (req) => {
        const me = requireUser(req);
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        if (robot.access_policy !== 'crowd') throw new BotError(409, 'bot.not_crowd', 'this robot is not driven by its crowd');
        const role = await memberRole(robot, me);
        if (role !== 'owner' && role !== 'mod') throw new BotError(403, 'bot.forbidden', 'the owner and Mods see and manage the crowd');
        return robot;
    };
    const crowdError = (res, next, e) => (e.status && e.code ? res.status(e.status).json({ code: e.code, detail: e.detail || e.code }) : next(e));
    r.get('/panel/:id/crowd', ...manage, async (req, res, next) => {
        res.setHeader('Cache-Control', 'private, no-store');
        try {
            const robot = await crowdManager(req);
            const list = hub ? hub.crowdPeople(robot.id).slice(0, 50) : [];
            let names = new Map();
            const accounts = list.map((p) => p.who).filter((w) => /^usr_/.test(w));
            if (accounts.length) { try { names = await identity.names(accounts); } catch (e) { log.warn(`[Bot] crowd names: ${e.message}`); } }
            const now = Date.now();
            res.json({ guests: hub ? hub.crowdGuests(robot.id) : false, embed_public: !!robot.embed_public, people: list.map((p) => {
                const n = names.get(p.who) || {};
                const guest = p.who.startsWith('guest:');
                const guestName = guest ? (hub && hub.guestName ? hub.guestName(robot.id, p.who) : 'A guest') : null;
                return { subject: p.who, guest, username: n.username || null, name: guest ? guestName : (n.display_name || n.username || null), inputs: p.inputs, seconds_ago: Math.max(0, Math.round((now - p.at) / 1000)) };
            }) });
        } catch (e) { crowdError(res, next, e); }
    });
    r.post('/panel/:id/crowd/guests', ...manage, express.json({ limit: '1kb' }), async (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const site = req.headers['sec-fetch-site'];
            if (!sameOrigin(req) || (site && site !== 'same-origin')) throw new BotError(403, 'bot.forbidden', 'only openvibe.bot itself manages a crowd');
            const robot = await crowdManager(req);
            if (!robot.embed_public) throw new BotError(409, 'bot.not_public', 'guests watch through the public panel: turn it on first');
            const on = !!(req.body && req.body.on);
            res.json({ guests: hub ? hub.crowdGuests(robot.id, on) : false });
        } catch (e) { crowdError(res, next, e); }
    });
    r.post('/panel/:id/crowd/kick', ...manage, express.json({ limit: '2kb' }), async (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const site = req.headers['sec-fetch-site'];
            if (!sameOrigin(req) || (site && site !== 'same-origin')) throw new BotError(403, 'bot.forbidden', 'only openvibe.bot itself manages a crowd');
            const robot = await crowdManager(req);
            const subject = String((req.body && req.body.subject) || '');
            const guest = /^guest:[A-Za-z0-9_]{4,40}$/.test(subject);
            if (!guest && !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject)) throw new BotError(422, 'bot.invalid_input', 'name the person to take out of the crowd');
            const role = guest ? null : await domain.members.roleOf(robot.id, subject);
            if (role && role !== 'viewer') throw new BotError(422, 'bot.invalid_input', 'the owner, Mods and Operators are not in the crowd');
            const minutes = Math.max(1, Math.min(1440, Math.round(Number(req.body && req.body.minutes) || 10)));
            if (!hub || !hub.crowdKick(robot.id, subject, minutes)) throw new BotError(503, 'bot.busy', 'try again in a moment');
            log.info && log.info(`[Bot] crowd: ${requireUser(req).subject} took ${subject} out of robot ${robot.id}'s crowd for ${minutes} min`);
            res.json({ ok: true, subject, minutes });
        } catch (e) { crowdError(res, next, e); }
    });

    // The embed's own CSP replaces the app's for this route only; it sets no cookie and needs none to watch.
    r.get('/panel/:id/embed', page(async (req, res) => {
        res.setHeader('Content-Security-Policy', embedCsp(config));
        // Framed by one of this site's own pages (/r/:id): Cloudflare's edge already added its Web Analytics beacon to the
        // page around it, and adds one to every HTML answer it may change, so the robot's page loaded beacon.min.js twice
        // (Host's browser check, "scripts"). no-transform tells the edge to leave this answer as it is; framed by another
        // site (a Live channel) or opened on its own, the embed keeps its beacon.
        if (framedBySelf(req)) res.setHeader('Cache-Control', 'no-store, no-transform');
        const robot = await domain.robots.get(req.params.id);
        if (!robot) throw new BotError(404, 'bot.robot_not_found', 'no such robot');
        let role = req.viewer ? await memberRole(robot, req.viewer) : null;
        if (!role && robot.embed_public) role = 'watcher';
        if (!role) return res.status(403).type('html').send(renderEmbedRefused({ robotId: robot.id, parentOrigins: (config.embed && config.embed.origins) || [] }));
        const profile = await profileOf(robot);
        if (!profile) throw new BotError(404, 'bot.profile_not_found', 'this robot has no profile');
        // ?mode=overlay|compact draws just the controls (a transparent surface for a page that puts it over a
        // picture, or one row for a narrow card); panel is the full embed and the default. Anything else is panel.
        const asked = String(req.query.mode || '').toLowerCase();
        // ?mode=controllers: the Controllers view (public/controllers.js), the same for every robot and person.
        if (asked === 'controllers') return res.type('html').send(renderControllersPage({ robot: { id: robot.id, name: robot.name }, parentOrigins: (config.embed && config.embed.origins) || [] }));
        // ?mode=activity: only the live activity feed (a page's own Activity tab, 12-05); ?mode=panel-tabbed: the panel
        // without its feed (the page shows the feed in that tab).
        const view = ['overlay', 'compact', 'activity', 'panel-tabbed'].includes(asked) ? asked : 'panel';
        return sendPanel(req, res, robot, profile, role, 'embed', !!req.viewer, {}, view);
    }));

    // ── The Arrange editor's three calls (make your own controls, stage 2) ──────────────────────────────
    // The page never holds a Network token of its own: these carry the first-party session cookie to Network's
    // person routes. A layout only arranges; the robot gate and limits are untouched.
    const arrangeBody = express.json({ limit: '128kb' });
    const arrangeSurface = (v) => (v === 'bot.controls' || v === 'bot.overlay' ? v : null);
    const arrangeDevice = (v) => (['phone', 'tablet', 'computer'].includes(v) ? v : null);
    const arrangeToken = (req) => req.cookies && req.cookies.ov_token;
    const arrangeError = (res, e) => res.status(503).json({ ok: false, reasons: [String((e && (e.detail || e.message)) || 'Network is not reachable right now.')] });
    r.post('/panel/:id/arrange', arrangeBody, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!sameOrigin(req)) return res.status(403).json({ ok: false, reasons: ['Cross-site saves are refused.'] });
            requireUser(req);
            const robot = await domain.robots.get(req.params.id);
            if (!robot) return res.status(404).json({ ok: false, reasons: ['No such robot.'] });
            const surfaceId = arrangeSurface(req.body && req.body.surface);
            const device = arrangeDevice(req.body && req.body.device);
            if (!surfaceId || !device || !req.body || !req.body.layout || !req.body.catalog) return res.status(422).json({ ok: false, reasons: ['Missing surface, device, catalog or layout.'] });
            await layoutStore.saveLayout({ config, token: arrangeToken(req), surface: surfaceId, device, layout: req.body.layout, catalog: req.body.catalog });
            res.json({ ok: true });
        } catch (e) { arrangeError(res, e); }
    });
    r.post('/panel/:id/arrange/suggest', arrangeBody, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!sameOrigin(req)) return res.status(403).json({ ok: false, reasons: ['Cross-site asks are refused.'] });
            requireUser(req);
            const robot = await domain.robots.get(req.params.id);
            if (!robot) return res.status(404).json({ ok: false, reasons: ['No such robot.'] });
            const surfaceId = arrangeSurface(req.body && req.body.surface);
            const device = arrangeDevice(req.body && req.body.device);
            const words = String((req.body && req.body.words) || '').trim();
            if (!surfaceId || !device || !words) return res.status(422).json({ ok: false, reasons: ['Say how you want it first.'] });
            const out = await layoutStore.suggestLayout({ config, token: arrangeToken(req), surface: surfaceId, device, words, layout: req.body.layout || null, catalog: req.body.catalog || null });
            res.json(out);
        } catch (e) { arrangeError(res, e); }
    });
    r.post('/panel/:id/arrange/reset', arrangeBody, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!sameOrigin(req)) return res.status(403).json({ ok: false, reasons: ['Cross-site resets are refused.'] });
            requireUser(req);
            const robot = await domain.robots.get(req.params.id);
            if (!robot) return res.status(404).json({ ok: false, reasons: ['No such robot.'] });
            const surfaceId = arrangeSurface(req.body && req.body.surface);
            const device = arrangeDevice(req.body && req.body.device);
            if (!surfaceId || !device) return res.status(422).json({ ok: false, reasons: ['Missing surface or device.'] });
            res.json(await layoutStore.resetLayout({ config, token: arrangeToken(req), surface: surfaceId, device }));
        } catch (e) { arrangeError(res, e); }
    });
    // Reading a link previews placement only; this route cannot save, share, or talk to a machine.
    r.post('/panel/:id/arrange/open-shared', arrangeBody, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!sameOrigin(req) || !req.viewer) return res.status(403).json({ detail: 'Sign in to open this layout.' });
        try {
            const robot = await domain.robots.get(req.params.id);
            if (!robot || robot.owner_subject !== req.viewer.subject) return res.status(403).json({ detail: 'Only the owner can open a layout here.' });
            const profile = await profileOf(robot);
            const device = arrangeDevice(req.body && req.body.device);
            if (!profile || !device) return res.status(422).json({ detail: 'This panel is not available.' });
            const parts = await layoutStore.readSharedLayout({ config, catalog: surface.controlsCatalog(profile), device, link: req.body.link });
            res.json({ parts });
        } catch (e) {
            const known = ['Paste a Network layout link.', 'This shared layout is no longer available.', 'This layout is not for this panel and device.'];
            const detail = known.includes(e.message) ? e.message : 'Network could not read the layout. Try again.';
            res.status(known.includes(e.message) ? 422 : 503).json({ detail });
        }
    });
    r.post('/panel/:id/arrange/share', arrangeBody, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!sameOrigin(req)) return res.status(403).json({ ok: false, reasons: ['Cross-site shares are refused.'] });
            requireUser(req);
            const robot = await domain.robots.get(req.params.id);
            if (!robot) return res.status(404).json({ ok: false, reasons: ['No such robot.'] });
            const surfaceId = arrangeSurface(req.body && req.body.surface);
            const device = arrangeDevice(req.body && req.body.device);
            if (!surfaceId || !device || !req.body || !req.body.layout || !req.body.catalog) return res.status(422).json({ ok: false, reasons: ['Missing surface, device, catalog or layout.'] });
            const out = await layoutStore.shareLayout({ config, token: arrangeToken(req), surface: surfaceId, device, layout: req.body.layout, catalog: req.body.catalog });
            const url = out && (out.url || out.share_url || out.link);
            if (!url) return res.status(503).json({ ok: false, reasons: ['Network did not make a link.'] });
            res.json({ url });
        } catch (e) { arrangeError(res, e); }
    });

    return r;
}

module.exports = { createWebRoutes };
