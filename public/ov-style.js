'use strict';
/**
 * The layout the server drew (server/web/surface.js: a surface's grid, each part's cells, size and opacity) arrives as
 * data-ov-style, because the panel's Content-Security-Policy (default-src 'self') refuses style attributes: drawn as
 * style="…" they were never applied, and the browser said so on every panel ("Applying inline style violates …").
 * Set here through CSSOM, which the policy allows, before anything else on the page measures the layout.
 */
(function () {
    const apply = (root) => {
        for (const el of root.querySelectorAll('[data-ov-style]')) el.style.cssText += `;${el.getAttribute('data-ov-style')}`;
    };
    apply(document);
    window.OVStyle = { apply };
})();
