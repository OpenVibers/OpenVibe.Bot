'use strict';
/**
 * The stage guide for AI agents (docs/stage.md; the owner, 12-03: "make sure the docs link is easily readable by AI"):
 * written as Markdown, not a twin made from the HTML page, so an agent reads the whole game API, the kit and the
 * examples in one plain file. Served at /docs/stage.md, and at /docs/stage to a request that asks for Markdown; the
 * templates' code is served as plain text beside it (/docs/stage/templates/<id>.js), so an agent reads a whole game
 * without an account.
 */
const fs = require('fs');
const path = require('path');
const { TEMPLATES, templateCode } = require('../stage/games');

const FILE = path.join(__dirname, '..', '..', 'docs', 'stage.md');
const READER = path.join(__dirname, '..', '..', 'docs', 'stage', 'keys.js');
let cached = null, readerText = null;
/** The guide, its links on this site's own address (a test or a staging Bot links itself). */
function guide(baseUrl) {
    if (!cached) cached = fs.readFileSync(FILE, 'utf8');
    return baseUrl && baseUrl !== 'https://openvibe.bot' ? cached.split('https://openvibe.bot').join(baseUrl) : cached;
}
/** The Show keys reader (docs/stage/keys.js) as text, as it is: it names openvibe.bot, where a creator's program connects. */
const reader = () => (readerText === null ? (readerText = fs.readFileSync(READER, 'utf8')) : readerText);
/** A template's code as text, or null. */
const template = (id) => (Object.prototype.hasOwnProperty.call(TEMPLATES, id) ? templateCode(id) : null);
const wantsMarkdown = (req) => String(req.path || '').endsWith('.md') || (req.query && req.query.format === 'markdown')
    || req.accepts(['html', 'text/markdown']) === 'text/markdown';

module.exports = { guide, template, reader, wantsMarkdown, FILE, READER };
