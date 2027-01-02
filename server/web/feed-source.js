'use strict';
/**
 * GET /api/v1/feed/public: Bot's newest listed robots for the one feed (openvibe-shared/feed-source, feed.item@1;
 * plan feed coverage v2), which Network's site-feeds.js reads from every open site. Carried over from the 12-20 draft
 * (OpenVibe.Bot #784).
 *
 * The list is domain.robots.listListed, the same rows as the /robots directory, newest listing first: only a robot its
 * owner listed is in it, and `at` is the time it was listed. Each item links to the robot's public page (/r/:id), with
 * the picture that page shares (the site's share card: the model drawings are SVG, which Network's picture proxy
 * refuses) and the model's name as its text. Nothing else about a robot (its devices, limits, queue) is in it.
 *
 * Paged like every site's list: ?limit=1..100 (Network asks 50). A list shorter than the limit is every listed robot,
 * so it says complete: then Network drops a robot its owner took out of the directory.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');
const social = require('openvibe-shared/social');
const { listProfiles } = require('../profiles');

const iso = (v) => (v instanceof Date ? v.toISOString() : v);

function robotItem(r, { origin, picture = null, modelName = null }) {
    return {
        id: String(r.id),
        type: 'robot',
        kind: 'update',
        title: String(r.name || '').trim() || 'A robot',
        ...(modelName ? { text: modelName } : {}),
        url: `${origin}/r/${encodeURIComponent(r.id)}`,
        ...(picture ? { picture } : {}),
        at: iso(r.listed_at),
        ...(r.owner_subject ? { actor: { subject: String(r.owner_subject) } } : {}),
    };
}

function createBotFeed({ domain, config = {}, log = console } = {}) {
    const origin = String(config.baseUrl || 'https://openvibe.bot').replace(/\/+$/, '');
    const card = social.url('bot');
    const picture = card ? `${origin}${card}` : null;
    return createFeedSource({
        site: 'bot',
        siteName: 'Bot',
        origin,
        log,
        list: async ({ limit }) => {
            const [rows, profiles] = await Promise.all([domain.robots.listListed({ limit }), listProfiles(domain.db)]);
            const names = new Map(profiles.map((p) => [p.id, p.profile && p.profile.name]));
            const items = rows.map((r) => robotItem(r, { origin, picture, modelName: names.get(r.profile_id) || null }));
            return { items, complete: rows.length < limit };
        },
    });
}

module.exports = { createBotFeed, FEED_PATH, robotItem };
