'use strict';
/**
 * A file from a URL someone else chose (a stage's picture, sound or pack an owner or their agent points at): HTTPS only,
 * every hop's host checked to resolve to public addresses only (openvibe-shared/egress, the socket connecting to the
 * checked address), at most 3 redirects, MAX bytes and TIMEOUT_MS. → { bytes, type } or throws an Error with a reason.
 */
const https = require('https');
const egress = require('openvibe-shared/egress');

function fetchPublic(url, { maxBytes = 1024 * 1024, timeoutMs = 15_000, lookup = egress.safeLookup, userAgent = 'OpenVibe.Bot (stage assets)', hops = 3 } = {}) {
    return (async () => {
        const u = await egress.assertPublicUrl(url, { protocols: ['https:'], ...(lookup !== egress.safeLookup ? { lookup } : {}) });
        return new Promise((resolve, reject) => {
            const req = https.get(u, { lookup, timeout: timeoutMs, headers: { 'User-Agent': userAgent, Accept: '*/*' } }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    if (hops <= 0) return reject(new Error('too many redirects'));
                    const next = new URL(res.headers.location, u).toString();
                    return resolve(fetchPublic(next, { maxBytes, timeoutMs, lookup, userAgent, hops: hops - 1 }));
                }
                if (res.statusCode !== 200) { res.resume(); return reject(new Error(`the address answered ${res.statusCode}`)); }
                const declared = Number(res.headers['content-length']);
                if (Number.isFinite(declared) && declared > maxBytes) { res.destroy(); return reject(new Error(`the file is over ${Math.round(maxBytes / 1024)} KB`)); }
                const chunks = []; let seen = 0;
                res.on('data', (c) => {
                    seen += c.length;
                    if (seen > maxBytes) { res.destroy(); reject(new Error(`the file is over ${Math.round(maxBytes / 1024)} KB`)); return; }
                    chunks.push(c);
                });
                res.on('end', () => resolve({ bytes: Buffer.concat(chunks), type: String(res.headers['content-type'] || '').split(';')[0].trim() }));
                res.on('error', reject);
            });
            req.on('timeout', () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)));
            req.on('error', (e) => reject(e.code === 'EGRESS_DENIED' ? new Error('that address is not a public one') : e));
        });
    })().catch((e) => { throw e && e.code === 'EGRESS_DENIED' ? new Error(`that address is not allowed: ${e.message}`) : e; });
}

module.exports = { fetchPublic };
