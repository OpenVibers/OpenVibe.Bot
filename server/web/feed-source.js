'use strict';
/**
 * GET /api/v1/feed/public — Bot's newest publicly listed robots for the one feed
 * (openvibe-shared/feed-source), from domain.listListed: the /robots directory list,
 * newest listing first. Only robots the owner listed (listed = true, listed_at set)
 * appear; everything else about a robot stays behind its panel.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');

const iso = (v) => (v instanceof Date ? v.toISOString() : v);

function robotItem(r, origin) {
    return {
        id: String(r.id),
        type: 'robot',
        kind: 'update',
        title: String(r.name || '').trim() || 'A robot',
        url: `${origin}/r/${encodeURIComponent(r.id)}`,
        at: iso(r.listed_at),
        ...(r.owner_subject ? { actor: { subject: String(r.owner_subject) } } : {}),
    };
}

function createBotFeed({ domain, config = {}, log = console } = {}) {
    const origin = String(config.baseUrl || 'https://openvibe.bot').replace(/\/+$/, '');
    return createFeedSource({
        site: 'bot',
        siteName: 'Bot',
        origin,
        log,
        list: async ({ limit }) => (await domain.robots.listListed({ limit })).map((r) => robotItem(r, origin)),
    });
}

module.exports = { createBotFeed, FEED_PATH, robotItem };
