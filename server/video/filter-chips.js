'use strict';

const { html } = require('../render/html');

// One rail, used by Video's home, category pages and search. Counts are metadata, never visible chip copy.
function categoryChips({ categories = [], selected = 'all', allHref = '/', categoryHref, extras = [], home = false, pending = false, currentValue = 'page' }) {
    const seen = new Set();
    const ordered = categories.filter(c => c && c.slug && (c.count == null || Number(c.count) > 0) && !seen.has(c.slug) && seen.add(c.slug))
        .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0) || a.slug.localeCompare(b.slug));
    const rows = [{ key: 'all', label: 'All', icon: 'grid', href: allHref },
        ...ordered.map(c => ({ key: `category:${c.slug}`, label: c.label, icon: c.icon, href: categoryHref(c.slug),
            title: c.count == null ? null : `${Number(c.count).toLocaleString('en-US')} ${Number(c.count) === 1 ? 'recording' : 'recordings'}` })), ...extras];
    return html`<nav class="ovv-filter-bar" data-ovv-filter-bar aria-label="Video filters"${home ? html` data-ovv-home-filters data-no-boost` : ''}${pending ? html` data-ovv-pending` : ''}>
<button class="ovv-filter-edge ovv-filter-prev" type="button" data-ovv-filter-prev aria-label="Scroll filters left" hidden><i data-ov-icon="arrow-left" aria-hidden="true"></i></button>
<div class="ovv-filter-scroll" data-ovv-filter-scroll>${rows.map(c => html`<a class="ovv-filter-chip" data-ovv-chip="${c.key}" href="${c.href}"${c.title ? html` title="${c.title}"` : ''}${selected === c.key ? html` aria-current="${currentValue}"` : ''}><i class="ovv-filter-icon ovg-fill" data-ov-icon="${c.icon}" aria-hidden="true"></i><span>${c.label}</span></a>`)}</div>
<button class="ovv-filter-edge ovv-filter-next" type="button" data-ovv-filter-next aria-label="Scroll filters right" hidden><i data-ov-icon="arrow-right" aria-hidden="true"></i></button></nav>`;
}

module.exports = { categoryChips };
