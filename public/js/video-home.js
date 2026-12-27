/* Video's public filter rail and the private, local continue-watching card. */
(function () {
    'use strict';
    const ready = new WeakSet();
    const root = () => document.querySelector('[data-ovv-home]');
    const railOf = el => el && el.querySelector('[data-ovv-filter-bar]');
    const feedOf = el => el && el.querySelector('[data-ovv-home-feed]');
    let generation = 0, request = null;

    function continueWatching() {
        const mount = document.getElementById('continue-watching');
        if (!mount) return;
        if (feedOf(root())?.dataset.ovvSelected !== 'all') { mount.hidden = true; return; }
        if (mount.firstElementChild) { mount.hidden = false; return; }
        let saved;
        try { saved = JSON.parse(localStorage.getItem('ovv-continue') || 'null'); } catch { return; }
        if (!saved || typeof saved.href !== 'string' || !/^\/(watch|v|c|u)(\/|\?)/.test(saved.href) || !Number.isFinite(saved.at) || saved.at < 5 || Date.now() - saved.updated > 30 * 86400000) return;
        const heading = document.createElement('h2'); heading.textContent = 'Continue watching';
        const link = document.createElement('a'); link.className = 'ovv-continue-card';
        const url = new URL(saved.href, location.origin); url.searchParams.set('t', String(saved.at)); link.href = url.pathname + url.search;
        if (typeof saved.poster === 'string' && /^https:\/\//.test(saved.poster)) {
            const img = document.createElement('img'); img.src = saved.poster; img.alt = ''; img.loading = 'lazy'; link.appendChild(img);
        }
        const copy = document.createElement('span'); copy.className = 'ovv-continue-copy';
        const title = document.createElement('strong'); title.textContent = saved.title || 'Keep watching'; copy.appendChild(title);
        const progress = document.createElement('span'); progress.textContent = Math.floor(saved.at / 60) + ':' + String(saved.at % 60).padStart(2, '0') + ' of ' + Math.floor(saved.duration / 60) + ':' + String(saved.duration % 60).padStart(2, '0'); copy.appendChild(progress);
        link.appendChild(copy); mount.appendChild(heading); mount.appendChild(link); mount.hidden = false;
    }
    const behavior = () => document.documentElement.dataset.ovMotion === 'off' || document.documentElement.dataset.ovMotion === 'calm' || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    function initRail(bar) {
        if (!bar || ready.has(bar)) return;
        ready.add(bar);
        const rail = bar.querySelector('[data-ovv-filter-scroll]'), left = bar.querySelector('[data-ovv-filter-prev]'), right = bar.querySelector('[data-ovv-filter-next]');
        if (!rail || !left || !right) return;
        const update = () => {
            const start = rail.scrollLeft > 2, end = rail.scrollLeft + rail.clientWidth < rail.scrollWidth - 2;
            left.hidden = !start; right.hidden = !end;
            bar.toggleAttribute('data-ovv-more-left', start); bar.toggleAttribute('data-ovv-more-right', end);
        };
        const reveal = chip => {
            if (!chip) return;
            const r = rail.getBoundingClientRect(), c = chip.getBoundingClientRect();
            const a = r.left + (left.hidden ? 0 : left.offsetWidth + 3), b = r.right - (right.hidden ? 0 : right.offsetWidth + 3);
            const delta = c.left < a ? c.left - a : c.right > b ? c.right - b : 0;
            if (delta) rail.scrollLeft += delta;
            update();
        };
        const step = sign => rail.scrollBy({ left: sign * Math.max(100, rail.clientWidth * .72), behavior: behavior() });
        left.addEventListener('click', () => step(-1)); right.addEventListener('click', () => step(1));
        rail.addEventListener('scroll', update, { passive: true });
        rail.addEventListener('wheel', e => {
            if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || e.ctrlKey || !e.deltaY) return;
            const before = rail.scrollLeft, scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rail.clientWidth : 1;
            rail.scrollLeft += e.deltaY * scale;
            if (rail.scrollLeft !== before) e.preventDefault();
        }, { passive: false });
        let drag = null, suppress = false;
        rail.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse' && e.button === 0) { suppress = false; drag = { id: e.pointerId, x: e.clientX, left: rail.scrollLeft, moved: false }; } });
        rail.addEventListener('pointermove', e => {
            if (!drag || drag.id !== e.pointerId) return;
            if (!drag.moved && Math.abs(e.clientX - drag.x) > 6) { drag.moved = true; rail.setPointerCapture(e.pointerId); bar.classList.add('is-dragging'); }
            if (drag.moved) { rail.scrollLeft = drag.left - (e.clientX - drag.x); e.preventDefault(); }
        });
        const stop = () => { if (drag?.moved) { suppress = true; setTimeout(() => { suppress = false; }, 0); } drag = null; bar.classList.remove('is-dragging'); };
        rail.addEventListener('pointerup', stop); rail.addEventListener('pointercancel', stop); rail.addEventListener('lostpointercapture', stop);
        rail.addEventListener('pointerleave', () => { if (drag && !drag.moved) drag = null; });
        rail.addEventListener('click', e => { if (suppress) { suppress = false; e.preventDefault(); e.stopPropagation(); } }, true);
        rail.addEventListener('keydown', e => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
            const chips = Array.from(rail.querySelectorAll('a[href]')), i = chips.indexOf(document.activeElement);
            const next = e.key === 'Home' ? chips[0] : e.key === 'End' ? chips.at(-1) : chips[i + (e.key === 'ArrowLeft' ? -1 : 1)];
            if (next) { e.preventDefault(); next.focus({ preventScroll: true }); reveal(next); }
        });
        rail.addEventListener('focusin', e => { if (e.target.matches('a[href]')) reveal(e.target); });
        if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => { if (!bar.isConnected) { ro.disconnect(); return; } update(); });
            ro.observe(rail); ro.observe(bar);
        } else window.addEventListener('resize', update, { passive: true });
        const active = rail.querySelector('[aria-current]'); update(); reveal(active);
        document.fonts?.ready.then(() => { if (bar.isConnected) { update(); reveal(rail.querySelector('[aria-current]')); } });
    }
    function enhance(el) {
        try { window.OVGlyphs?.swap(el); } catch { /* glyphs also enhance their own mounts */ }
        try { window.OpenVibeKitWeb?.enhance(el); } catch { /* the server's controls work without enhancement */ }
    }
    function replaceRail(old, next) {
        const focused = old.contains(document.activeElement) ? document.activeElement?.dataset.ovvChip : null;
        old.replaceWith(next); enhance(next); initRail(next);
        if (focused) Array.from(next.querySelectorAll('[data-ovv-chip]')).find(a => a.dataset.ovvChip === focused)?.focus({ preventScroll: true });
    }
    async function finishRail(bar, mine) {
        if (!bar?.hasAttribute('data-ovv-pending')) return;
        try {
            const url = new URL('/home/filter-bar', location.origin); url.search = location.search;
            const reply = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html' }, redirect: 'error' });
            if (!reply.ok || mine !== generation || !bar.isConnected) return;
            const doc = new DOMParser().parseFromString(await reply.text(), 'text/html'), replacement = doc.querySelector('[data-ovv-home-filters]');
            if (replacement && mine === generation && bar.isConnected) replaceRail(bar, document.importNode(replacement, true));
        } catch { /* keep the available server-drawn chips */ }
    }
    async function switchFeed(url, push) {
        const home = root(), oldFeed = feedOf(home), oldRail = railOf(home);
        if (!home || !oldFeed || !oldRail) { location.assign(url.href); return; }
        const mine = ++generation; request?.abort(); request = new AbortController();
        oldFeed.setAttribute('aria-busy', 'true');
        try {
            const reply = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html' }, redirect: 'error', signal: request.signal });
            if (!reply.ok) throw Error('Filter unavailable');
            const doc = new DOMParser().parseFromString(await reply.text(), 'text/html');
            const nextRail = doc.querySelector('[data-ovv-home-filters]'), nextFeed = doc.querySelector('[data-ovv-home-feed]');
            if (mine !== generation || !home.isConnected) return;
            if (!nextRail || !nextFeed) throw Error('Filter unavailable');
            const bar = document.importNode(nextRail, true), feed = document.importNode(nextFeed, true);
            if (push) history.pushState({ ...(history.state || {}), ovvHome: true }, '', url.pathname + url.search);
            replaceRail(railOf(home), bar); oldFeed.replaceWith(feed); feed.classList.add('ovv-filter-enter'); enhance(feed); continueWatching();
            finishRail(bar, mine);
            doc.documentElement.replaceChildren();
        } catch (err) { if (mine === generation && err.name !== 'AbortError') location.assign(url.href); }
        finally { if (mine === generation) { request = null; oldFeed.removeAttribute('aria-busy'); } }
    }
    document.addEventListener('click', e => {
        const a = e.target.closest?.('[data-ovv-home-filters] a[href]');
        if (!a || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const u = new URL(a.href, location.href); if (u.origin !== location.origin || u.pathname !== '/') return;
        e.preventDefault();
        if (u.href !== location.href) switchFeed(u, true);
        // The address says so already, but another filter is still drawn: Back has asked for this one and its answer is on the way.
        else if (!a.hasAttribute('aria-current')) { if (!request) switchFeed(u, false); }
        else if (request) { // Choosing the still-visible filter cancels an unanswered change too.
            ++generation; request.abort(); request = null;
            feedOf(root())?.removeAttribute('aria-busy'); finishRail(railOf(root()), generation);
        }
    });
    window.addEventListener('popstate', () => { if (root() && location.pathname === '/') switchFeed(new URL(location.href), false); });
    document.addEventListener('ovk:page', e => { if (e.detail?.added) e.target.closest('[data-ovv-home-feed]')?.querySelector('[data-ovv-feed-empty]')?.remove(); });
    function init() {
        document.querySelectorAll('[data-ovv-filter-bar]').forEach(initRail);
        const navbar = document.getElementById('navbar-mount');
        if (navbar && typeof ResizeObserver === 'function') {
            const size = () => document.documentElement.style.setProperty('--ovv-filter-top', Math.ceil(navbar.getBoundingClientRect().height || 52) + 'px');
            new ResizeObserver(size).observe(navbar); size();
        }
        continueWatching(); finishRail(railOf(root()), generation);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
