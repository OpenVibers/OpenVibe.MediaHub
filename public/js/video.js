/* OpenVibe.Video — seek helpers for the watch pages (no inline handlers). */
(function () {
    'use strict';

    function startSeconds() {
        const m = /[?&]t=(\d+(?:\.\d+)?)/.exec(window.location.search);
        if (!m) return null;
        const n = Number(m[1]);
        return Number.isFinite(n) && n >= 0 ? n : null;
    }

    function seek(video, seconds) {
        if (!video || !Number.isFinite(seconds) || seconds < 0) return;
        const apply = function () { video.currentTime = seconds; };
        if (video.readyState >= 1) apply();
        else video.addEventListener('loadedmetadata', apply, { once: true });
    }

    function setT(seconds) {
        const u = new URL(window.location.href);
        u.searchParams.set('t', String(seconds));
        window.history.replaceState(null, '', u.pathname + '?' + u.searchParams.toString());
    }

    // One safe plane for the recording's optional picture layers. The
    // Shared bar's gradient is not a control; measure the actual content
    // below its top padding, including a late-mounted timeline or wrapped row.
    // Without the element interface there is no plane, and the chat, seek and
    // resume wiring that follows still registers (as followShape does).
    function overlayPlane(video) {
        const wrap = typeof video.closest === 'function' ? video.closest('.ovv-player-wrap') : null;
        if (!wrap) return null;
        const player = video.closest('.ov-player') || wrap;
        const bar = player.querySelector('.ov-player-bar');
        if (bar) {
            const measure = function () {
                const style = getComputedStyle(bar);
                const height = Math.ceil(bar.offsetHeight - (parseFloat(style.paddingTop) || 0)) + 8;
                if (height > 8 && wrap.style.getPropertyValue('--ovv-controls-space') !== height + 'px') {
                    wrap.style.setProperty('--ovv-controls-space', height + 'px');
                }
            };
            measure();
            if (typeof ResizeObserver === 'function') {
                const observer = new ResizeObserver(function () {
                    if (!wrap.isConnected) { observer.disconnect(); return; }
                    measure();
                });
                observer.observe(bar);
                observer.observe(player);
            } else window.addEventListener('resize', measure);
        }
        if (!wrap.querySelector('[data-ovv-agent], [data-ovv-stage], [data-ovv-pips]')) return null;
        const layer = document.createElement('div');
        layer.className = 'ovv-overlay-plane';
        player.appendChild(layer);
        return layer;
    }

    function agentOverlay(video, layer) {
        const box = document.querySelector('[data-ovv-agent]');
        if (!box || !video) return;
        if (layer) layer.appendChild(box);
        let steps;
        try { steps = JSON.parse(box.getAttribute('data-ovv-agent')); } catch { return; }
        if (!Array.isArray(steps) || !steps.length) { box.hidden = true; return; }
        const current = box.querySelector('.ovv-agent-current');
        const timeline = box.querySelector('.ovv-agent-ticks');
        const meta = box.querySelector('.ovv-agent-meta');
        let shown = -2;
        function sync() {
            let index = -1;
            for (let i = 0; i < steps.length; i++) {
                if (steps[i].at <= video.currentTime + .25) index = i;
                else break;
            }
            const step = index >= 0 ? steps[index] : null;
            const parts = [];
            if (step && step.tests) parts.push(step.tests.passed + ' of ' + (step.tests.passed + step.tests.failed) + ' passing');
            if (step && Number.isFinite(Number(step.cost))) parts.push('$' + Number(step.cost).toFixed(2));
            parts.push('worked ' + Math.round(video.currentTime / 60) + ' min');
            const line = parts.join(' · ');
            if (meta && meta.textContent !== line) meta.textContent = line;
            if (index === shown) return;
            shown = index;
            // Nothing to say before the first step: the picture stays free.
            box.hidden = !step;
            current.textContent = step ? step.title : '';
            current.setAttribute('data-status', step ? step.status : 'started');
            timeline.replaceChildren();
            steps.slice(Math.max(0, index - 11), index + 1).forEach(function (item) {
                const tick = document.createElement('span');
                tick.className = 'ovv-agent-tick';
                tick.setAttribute('data-status', item.status);
                tick.title = item.title;
                timeline.appendChild(tick);
            });
        }
        video.addEventListener('timeupdate', sync);
        video.addEventListener('seeked', sync);
        sync();
    }

    // Media's segment timeline (HLS) when the recording has one: native where the browser plays HLS (Safari, iOS),
    // otherwise hls.js (self-hosted, loaded only then). The file in src stays the fallback: a playlist that fails
    // falls back to it once, at the same position.
    function loadScript(src) {
        return new Promise(function (resolve, reject) {
            const s = document.createElement('script');
            s.src = src;
            s.onload = resolve;
            s.onerror = reject;
            document.head.appendChild(s);
        });
    }

    // The player takes the picture's shape once it plays (2026-10-26): an upright recording opens into an upright box,
    // and one that turns mid-stream (OpenVibe.Media cuts it in one part per shape) eases from one to the other. A size
    // change that keeps the ratio within 3% (a lowered resolution) moves nothing. Until playback starts the box stays
    // 16:9, so loading the page shifts nothing below it; video.css caps the height so the title stays on screen.
    function followShape(video) {
        // The page may already know it (pages.js startAspect, from Live's stream history): then nothing moves on play.
        let current = Number(video.getAttribute('data-ovv-ar')) || 0;
        let on = false;
        // An upright picture is marked on its frame: a phone pins a wide player under the bar, never an upright one.
        const frame = video.closest ? video.closest('.ovv-player-wrap') : null;
        const mark = function () { if (frame) frame.classList.toggle('is-upright', current > 0 && current < 1); };
        mark();
        const update = function () {
            const w = video.videoWidth;
            const h = video.videoHeight;
            if (!(w > 0 && h > 0)) return;
            // Before playback: with no shape from the page the box waits (loading shifts nothing); with one, the file's own
            // size corrects it at once should Live's history have been wrong, and a match moves nothing.
            if (!on && !current) return;
            const r = Math.min(3.2, Math.max(0.4, w / h));
            if (current && Math.abs(Math.log(r / current)) < 0.03) return;
            current = r;
            video.style.setProperty('--ovv-ar', r.toFixed(4));
            mark();
        };
        video.addEventListener('playing', function () { on = true; update(); });
        video.addEventListener('resize', update);
    }

    function attachSource(video) {
        // A video can be given a new source (a PIP swapped with the main view): the old hls.js instance must stop.
        if (video._ovvHls) { try { video._ovvHls.destroy(); } catch (_) { /* already gone */ } video._ovvHls = null; }
        // So must the last source's fallback to its own file: left on, an error of the new source would play the old one.
        if (video._ovvFallback) { video.removeEventListener('error', video._ovvFallback); video._ovvFallback = null; }
        const hlsUrl = video.getAttribute('data-ovv-hls');
        const fileUrl = video.getAttribute('src');
        if (!hlsUrl || !fileUrl) return Promise.resolve('file');
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
            // Native HLS (Safari, iOS, and Chrome since it plays HLS itself) fetches segments as the element does. A
            // segment Media moved to its object store redirects to another origin, which plays only in CORS mode: in
            // no-cors mode Chrome could not parse it (VOD 5925 stopped at 1:23:35 on 2026-10-23). Media and its store
            // both answer CORS. A private recording's signed playlist (?exp&sig) is served without CORS on purpose, so it
            // stays in no-cors mode. If the playlist still fails, the file plays from the same position, without CORS
            // (its edge sends no CORS header), once.
            if (!/[?&]sig=/.test(hlsUrl)) video.crossOrigin = 'anonymous';
            else video.removeAttribute('crossorigin');
            video.src = hlsUrl;
            video.addEventListener('error', video._ovvFallback = function fallback() {
                video.removeEventListener('error', fallback);
                video._ovvFallback = null;
                const at = video.currentTime || 0;
                video.removeAttribute('crossorigin');
                video.src = fileUrl;
                if (at > 0) seek(video, at);
            });
            return Promise.resolve('hls');
        }
        if (!window.MediaSource) return Promise.resolve('file');
        return loadScript(video.getAttribute('data-ovv-hls-lib')).then(function () {
            if (typeof window.Hls === 'undefined' || !window.Hls.isSupported()) return 'file';
            const hls = new window.Hls({ enableWorker: true, backBufferLength: 60 });
            video._ovvHls = hls;
            let failed = false;
            hls.on(window.Hls.Events.ERROR, function (_event, data) {
                if (!data || !data.fatal || failed) return;
                failed = true;
                const at = video.currentTime || 0;
                hls.destroy();
                video._ovvHls = null;
                video.src = fileUrl;
                if (at > 0) seek(video, at);
            });
            hls.loadSource(hlsUrl);
            hls.attachMedia(video);
            return 'hls';
        }, function () { return 'file'; });
    }

    function clockOf(seconds) {
        const n = Math.max(0, Math.floor(seconds || 0));
        const h = Math.floor(n / 3600);
        const m = Math.floor((n % 3600) / 60);
        const s = String(n % 60).padStart(2, '0');
        return h ? h + ':' + String(m).padStart(2, '0') + ':' + s : m + ':' + s;
    }

    // The page's menus (Download, Save, Clip, More and each panel's corner menu): <details>, usable without this. They
    // close on a click elsewhere, on Escape, on a close button and once a file is chosen; opening one closes the
    // others; each stays inside the window (above its button when only that fits). On a phone the action row's menus
    // are sheets from the bottom over a dimmed page; a panel's corner menu stays a small popover.
    function menus() {
        const all = Array.prototype.slice.call(document.querySelectorAll('[data-ovv-dl], [data-ovv-menu]'));
        if (!all.length) return;
        const panelOf = function (d) { return d.querySelector(':scope > :not(summary)'); };
        const sheet = function (d) { return window.innerWidth <= 600 && !d.classList.contains('ovv-mini'); };
        const close = function (d, focus) {
            if (!d.open) return;
            d.open = false;
            if (focus) d.querySelector('summary').focus();
        };
        all.forEach(function (d) {
            d.classList.add(d.classList.contains('ovv-dl') ? 'ovv-dl--js' : d.classList.contains('ovv-mini') ? 'ovv-mini--js' : 'ovv-pop--js');
            const panel = panelOf(d);
            if (!panel) return;
            d.addEventListener('toggle', function () {
                panel.style.transform = '';
                d.classList.remove('ovv-dl--up', 'ovv-pop--up', 'ovv-mini--up');
                if (!d.open) return;
                all.forEach(function (o) { if (o !== d && !o.contains(d)) close(o, false); });
                if (sheet(d)) return;
                if (d.closest('.ovv-actions-shell')) {
                    const button = d.querySelector('summary').getBoundingClientRect();
                    const width = Math.min(panel.offsetWidth, window.innerWidth - 24);
                    const left = Math.max(12, Math.min(button.left, window.innerWidth - width - 12));
                    const below = window.innerHeight - button.bottom;
                    panel.style.position = 'fixed';
                    panel.style.left = left + 'px';
                    panel.style.right = 'auto';
                    panel.style.width = width + 'px';
                    panel.style.top = below >= panel.offsetHeight + 12 ? button.bottom + 8 + 'px' : 'auto';
                    panel.style.bottom = below >= panel.offsetHeight + 12 ? 'auto' : window.innerHeight - button.top + 8 + 'px';
                    return;
                }
                const vw = document.documentElement.clientWidth;
                const r = panel.getBoundingClientRect();
                if (r.right > vw - 12) panel.style.transform = 'translateX(' + Math.round(vw - 12 - r.right) + 'px)';
                else if (r.left < 12) panel.style.transform = 'translateX(' + Math.round(12 - r.left) + 'px)';
                const button = d.querySelector('summary').getBoundingClientRect();
                const tall = r.height + 16;
                const below = window.innerHeight - button.bottom;
                const up = d.classList.contains('ovv-dl') ? 'ovv-dl--up' : d.classList.contains('ovv-mini') ? 'ovv-mini--up' : 'ovv-pop--up';
                if (tall > below && button.top > below && button.top >= tall) d.classList.add(up);
                else if (tall > below) panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            });
            const x = d.querySelector('[data-ovv-dl-close]');
            if (x) x.addEventListener('click', function () { close(d, true); });
            panel.addEventListener('click', function (e) {
                if (e.target.closest('a[download], a[href^="#"]')) setTimeout(function () { close(d, false); }, 150);
            });
        });
        document.addEventListener('click', function (e) {
            all.forEach(function (d) {
                const panel = panelOf(d);
                if (d.open && panel && !panel.contains(e.target) && !d.querySelector('summary').contains(e.target)) close(d, false);
            });
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') all.forEach(function (d) { if (d.open) close(d, true); });
        });
        // More's Download row (on a phone Download's own button leaves the row, 11-17): More closes and the download
        // sheet opens in its place, without the click that opened it also closing it, and without scrolling the page.
        document.querySelectorAll('[data-ovv-more-dl]').forEach(function (a) {
            a.addEventListener('click', function (e) {
                const dl = document.getElementById('download');
                if (!dl) return;
                e.preventDefault();
                e.stopPropagation();
                const more = a.closest('details');
                if (more) more.open = false;
                setTimeout(function () {
                    dl.open = true;
                    const first = dl.querySelector('.ovv-dl-menu a, .ovv-dl-menu button');
                    if (first) first.focus({ preventScroll: true });
                }, 0);
            });
        });
    }

    // Follow (11-18): the viewer's state and the count from Network's follow graph, toggled in place. Without this script
    // the button is a link to the channel's page, where following works too.
    function followButtons() {
        document.querySelectorAll('[data-ovv-follow]').forEach(function (button) {
            const name = button.getAttribute('data-ovv-follow');
            const count = document.querySelector('[data-ovv-followers="' + name + '"]');
            const word = button.querySelector('.ovv-follow-w');
            const paint = function (s) {
                button.setAttribute('aria-pressed', String(!!s.following));
                button.classList.toggle('is-on', !!s.following);
                if (word) word.textContent = s.following ? 'Following' : 'Follow';
                if (count && typeof s.followers === 'number') { count.hidden = false; count.textContent = ' · ' + s.followers.toLocaleString('en-US') + (s.followers === 1 ? ' follower' : ' followers'); }
            };
            fetch('/watch/follow?channel=' + encodeURIComponent(name), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
                .then(function (r) { return r.ok ? r.json() : null; })
                // A link until the script knows the state; then a toggle button (11-28, axe on Run's check: aria-pressed
                // is not allowed on a plain link, so the page markup carries none). Space presses it like a button.
                .then(function (s) { if (s) { button.dataset.ready = '1'; button.setAttribute('role', 'button'); paint(s); } })
                .catch(function () { /* the link still works */ });
            button.addEventListener('keydown', function (e) {
                if (e.key === ' ' && button.dataset.ready === '1') { e.preventDefault(); button.click(); }
            });
            button.addEventListener('click', async function (e) {
                if (button.dataset.ready !== '1') return;
                e.preventDefault();
                if (button.dataset.busy) return;
                button.dataset.busy = '1';
                try {
                    const on = button.getAttribute('aria-pressed') !== 'true';
                    const r = await fetch('/watch/follow', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ channel: name, follow: on ? '1' : '0' }) });
                    if (r.status === 401) { location.href = '/auth/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
                    if (!r.ok) throw new Error('follow');
                    paint(await r.json());
                    if (on) { button.classList.remove('ovv-follow--pop'); void button.offsetWidth; button.classList.add('ovv-follow--pop'); }
                } catch (_) { button.title = 'The follow was not saved. Try again.'; }
                finally { delete button.dataset.busy; }
            });
        });
    }

    // Pin to profile (plan 196): shown only when Network says this is one of your public items and pins are on; any
    // failure keeps it hidden. A press saves through Network's own setting; a press while one is on its way is ignored.
    function pinButtons() {
        document.querySelectorAll('[data-ovv-pin]').forEach(function (button) {
            const ref = button.getAttribute('data-ovv-pin').split(':');
            const word = button.querySelector('.ovv-pin-w');
            const paint = function (s) {
                button.hidden = !s.on;
                button.setAttribute('aria-pressed', String(!!s.pinned));
                button.classList.toggle('is-on', !!s.pinned);
                if (word) word.textContent = s.pinned ? 'Pinned' : 'Pin to profile';
                // unpin: false: Network can not clear only this pin yet, so the account hub unpins it, not this page.
                const locked = !!s.pinned && s.unpin === false;
                if (locked) button.setAttribute('aria-disabled', 'true'); else button.removeAttribute('aria-disabled');
                button.title = locked ? 'Shown first on your profile. Unpin it in your account hub on OpenVibe.Network.' : s.pinned ? 'Shown first on your profile. Press to unpin it.' : 'Show it first on your profile';
                button.setAttribute('aria-label', s.pinned ? 'Pinned to your profile' : 'Pin to your profile');
            };
            fetch('/watch/pin?kind=' + encodeURIComponent(ref[0]) + '&id=' + encodeURIComponent(ref[1]), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (s) { if (s) paint(s); })
                .catch(function () { /* stays hidden */ });
            button.addEventListener('click', async function () {
                if (button.dataset.busy || button.getAttribute('aria-disabled') === 'true') return;
                button.dataset.busy = '1';
                try {
                    const on = button.getAttribute('aria-pressed') !== 'true';
                    const r = await fetch('/watch/pin', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ kind: ref[0], id: ref[1], pin: on ? '1' : '0' }) });
                    if (r.status === 401) { location.href = '/auth/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
                    const s = await r.json().catch(function () { return null; });
                    if (!r.ok && s && s.unpin === false) { paint(s); button.title = s.error; return; }
                    if (!r.ok || !s) throw new Error((s && s.error) || 'Not saved. Try again.');
                    paint(s);
                } catch (e) { button.title = e.message || 'Not saved. Try again.'; if (word) word.textContent = 'Not saved'; }
                finally { delete button.dataset.busy; }
            });
        });
    }

    function watchActions() {
        document.querySelectorAll('[data-ovv-like]').forEach(function (button) {
            const count = button.querySelector('.ovv-like-count');
            button.addEventListener('click', async function () {
                if (button.disabled) return;
                const ref = button.getAttribute('data-ovv-like').split(':');
                button.disabled = true;
                try {
                    const response = await fetch('/watch/like', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ kind: ref[0], id: ref[1] }) });
                    if (response.status === 401) { location.href = '/auth/login?next=' + encodeURIComponent(location.pathname + location.search); return; }
                    if (!response.ok) throw new Error('Like failed');
                    const state = await response.json();
                    button.setAttribute('aria-pressed', String(state.liked));
                    if (count) count.textContent = String(state.count);
                    if (state.liked) {
                        button.classList.remove('ovv-like--pop');
                        void button.offsetWidth;
                        button.classList.add('ovv-like--pop');
                    }
                } catch (_) { button.title = 'Could not save the like. Try again.'; }
                finally { button.disabled = false; }
            });
        });
        document.querySelectorAll('[data-ovv-copy-time]').forEach(function (button) {
            button.addEventListener('click', async function () {
                const video = document.querySelector('.ovv-player');
                const url = new URL(button.getAttribute('data-ovv-copy-time'), location.origin);
                const now = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
                // With a wall-clock map the copied link uses ?t=<ISO> at the exact position (plan-dvr §1, 20:41);
                // without one (uploads, unknown stream start) it stays plain elapsed seconds -- a missing
                // map must never become a 1970 timestamp.
                const mapRaw = button.getAttribute('data-ovv-copy-time-map');
                const segs = mapRaw ? mapRaw.split(',').map((seg) => seg.split(':').map(Number)).filter((pr) => pr.length === 3 && Number.isFinite(pr[0]) && Number.isFinite(pr[1]) && Number.isFinite(pr[2])) : [];
                const nowMs = now * 1000;
                const seg = segs.find((pr) => pr[0] <= nowMs && (pr[1] < 0 || nowMs < pr[1])) || null;
                if (now > 0 && seg) url.searchParams.set('t', new Date(seg[2] + (nowMs - seg[0])).toISOString());
                else if (now > 0) url.searchParams.set('t', String(Math.floor(now)));
                try {
                    await navigator.clipboard.writeText(url.href);
                    const label = button.innerHTML;
                    button.textContent = 'Copied';
                    setTimeout(function () { button.innerHTML = label; }, 1800);
                } catch (_) { location.href = url.href; }
            });
        });
        const video = document.querySelector('video[data-ovv-video]');
        const pip = document.querySelector('[data-ovv-pip]');
        if (video && pip && document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
            const ready = function () { if (video.readyState >= 1) pip.hidden = false; };
            ready();
            video.addEventListener('loadedmetadata', ready, { once: true });
            pip.addEventListener('click', async function () {
                try {
                    if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
                    else await video.requestPictureInPicture();
                    pip.closest('details').open = false;
                } catch (_) { pip.title = 'Picture in picture is unavailable for this video.'; }
            });
        }
    }

    // "Copy for YouTube": the chapters' text on the clipboard, where the browser lets a page write it.
    function copyButtons() {
        if (!navigator.clipboard || !window.fetch) return;
        document.querySelectorAll('[data-ovv-copy]').forEach(function (b) {
            b.hidden = false;
            const wrap = b.closest('[data-ovv-copy-wrap]');
            if (wrap) wrap.hidden = false;
            const label = b.innerHTML;
            const say = function (title, hint) {
                b.innerHTML = '<i class="ovg-fill" data-ov-icon="check" aria-hidden="true"></i><span><b></b><small></small></span>';
                b.querySelector('b').textContent = title;
                b.querySelector('small').textContent = hint;
                setTimeout(function () { b.innerHTML = label; }, 2200);
            };
            b.addEventListener('click', function () {
                fetch(b.getAttribute('data-ovv-copy'), { credentials: 'same-origin' })
                    .then(function (r) { return r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status)); })
                    .then(function (text) { return navigator.clipboard.writeText(text); })
                    .then(function () { say('Copied', 'Paste it into the description'); }, function () { say('Could not copy', 'Use the Text download instead'); });
            });
        });
    }

    // 11-14 (the owner on a phone: "More from moosely, maybe it should be in a tab … think about how YouTube does it"): on a
    // phone or a tablet, More from the channel and the stream's clips move into a More tab beside the chapters and the
    // transcript; on a computer they stay the column beside the player.
    function moreTab() {
        if (!window.matchMedia || !window.matchMedia('(max-width: 1000px)').matches) return;
        const box = document.querySelector('.ovv-watch [data-ovv-tabs]');
        const list = box && box.querySelector('[data-ovv-tablist]');
        const moved = Array.prototype.slice.call(document.querySelectorAll('.ovv-watch .ovv-also, .ovv-watch .ovv-clips'));
        if (!box || !list || !moved.length || box.querySelector('[data-ovv-tp="more"]')) return;
        const count = moved.reduce(function (n, s) { return n + s.querySelectorAll('.ovv-card').length; }, 0);
        const b = document.createElement('button');
        b.type = 'button'; b.setAttribute('role', 'tab'); b.id = 'ovv-tab-more'; b.setAttribute('aria-controls', 'ovv-tp-more');
        b.setAttribute('aria-selected', 'false'); b.tabIndex = -1; b.setAttribute('data-ovv-tab', 'more');
        b.append('Videos ');
        const n = document.createElement('span'); n.className = 'ovv-tab-count'; n.textContent = String(count); b.append(n);
        const panel = document.createElement('section');
        panel.className = 'ovv-tp ovv-tp--more'; panel.id = 'ovv-tp-more'; panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', 'ovv-tab-more'); panel.setAttribute('data-ovv-tp', 'more'); panel.hidden = true;
        const body = document.createElement('div'); body.className = 'ovv-tp-body ovv-more-body';
        moved.forEach(function (s) { body.appendChild(s); });
        panel.appendChild(body);
        list.appendChild(b); box.appendChild(panel);
    }

    // Chat replay, chapters and the transcript as tabs (the server lists them one after another). The tab chosen last
    // opens first on the next page.
    function tabs() {
        document.querySelectorAll('[data-ovv-tabs]').forEach(function (box) {
            const list = box.querySelector('[data-ovv-tablist]');
            if (!list) return;
            const buttons = Array.prototype.slice.call(list.querySelectorAll('[data-ovv-tab]'));
            const panels = Array.prototype.slice.call(box.querySelectorAll('[data-ovv-tp]'));
            const select = function (key, focus) {
                buttons.forEach(function (b) {
                    const on = b.getAttribute('data-ovv-tab') === key;
                    b.setAttribute('aria-selected', on ? 'true' : 'false');
                    b.tabIndex = on ? 0 : -1;
                    if (on && focus) b.focus();
                });
                panels.forEach(function (p) { p.hidden = p.getAttribute('data-ovv-tp') !== key; });
            };
            let saved = null;
            try { saved = window.localStorage.getItem('ovv-tab'); } catch (e) { saved = null; }
            list.hidden = false;
            box.classList.add('ovv-companion--tabs');
            select(buttons.some(function (b) { return b.getAttribute('data-ovv-tab') === saved; }) ? saved : buttons[0].getAttribute('data-ovv-tab'), false);
            buttons.forEach(function (b, i) {
                b.addEventListener('click', function () {
                    const key = b.getAttribute('data-ovv-tab');
                    select(key, false);
                    try { window.localStorage.setItem('ovv-tab', key); } catch (e) { /* private mode */ }
                });
                b.addEventListener('keydown', function (e) {
                    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
                    let to = null;
                    if (step) to = buttons[(i + step + buttons.length) % buttons.length];
                    else if (e.key === 'Home') to = buttons[0];
                    else if (e.key === 'End') to = buttons[buttons.length - 1];
                    if (!to) return;
                    e.preventDefault();
                    select(to.getAttribute('data-ovv-tab'), true);
                });
            });
        });
    }

    // Shared scrollbars (chat-overhaul §4): the companion lists are this page's scrollers — overlay
    // thumb plus jump-to-end on the long ones (R1220-0803-1). Guarded: ov-scroll.js arrives with the
    // kit's default loader (openvibe-shared #918 in flight); until then the lists keep native bars.
    function companionScroll() {
        // Chapters only get the overlay while their list is the scroller: at ≤1000px/coarse
        // video.css lets the list grow visible and the page scrolls instead, so a pinned Jump
        // would be clipped with nothing to scroll (review round on #762). Re-evaluated live on
        // width/pointer changes: detaching also drops the attribute, or ov-scroll's own
        // mutation scan would re-attach it at phone widths.
        const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1000px), (pointer: coarse)') : null;
        const chaptersOverlayNow = function () { return !mq || !mq.matches; };
        document.querySelectorAll('.ovv-watch .ovv-tp-body').forEach(function (el) {
            if (!chaptersOverlayNow() && el.classList.contains('ovv-chapter-list')) return;
            if (!el.hasAttribute('data-ov-scroll')) el.setAttribute('data-ov-scroll', 'overlay end');
        });
        if (window.OpenVibeScroll) window.OpenVibeScroll.scan(document.querySelector('.ovv-watch') || document);
        const applyChapters = function () {
            const el = document.querySelector('.ovv-watch .ovv-chapter-list');
            if (!el) return;
            if (chaptersOverlayNow()) {
                if (!el.hasAttribute('data-ov-scroll')) el.setAttribute('data-ov-scroll', 'overlay end');
                // attach, not scan: since Shared 4.490 a scan leaves a list alone that was detached on purpose (below, at phone width).
                if (window.OpenVibeScroll) window.OpenVibeScroll.attach(el);
            } else {
                const jump = el.querySelector(':scope > .ovs-end');
                const jumpHadFocus = jump && document.activeElement === jump;
                if (window.OpenVibeScroll) window.OpenVibeScroll.detach(el);
                el.removeAttribute('data-ov-scroll');
                // Chapter links survive the change; only replace focus lost with a removed Jump.
                if (jumpHadFocus && !jump.isConnected && document.activeElement === document.body) {
                    if (el.tabIndex < 0) el.tabIndex = -1;
                    el.focus({ preventScroll: true });
                }
            }
        };
        if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', applyChapters);
        else if (mq && mq.addListener) mq.addListener(applyChapters);
        // The Jump button is opacity-0 whenever the list is at its end, but stays tabbable;
        // keep its tab stop in step with .ovs-away here until Shared syncs it inside place()
        // (then this observer can go).
        document.querySelectorAll('.ovv-watch .ovv-tp-body').forEach(function (el) {
            if (el.dataset.ovJumpTabSync) return;
            el.dataset.ovJumpTabSync = '1';
            const syncJump = function () {
                const j = el.querySelector('.ovs-end');
                if (!j) return;
                const away = el.classList.contains('ovs-away');
                j.tabIndex = away ? 0 : -1;
                // Keyboard activation sends the list to its end and hides the Jump under the
                // focus: park focus on the scroller itself (review round on #762).
                if (!away && document.activeElement === j) {
                    if (el.tabIndex < 0) el.tabIndex = -1;
                    el.focus({ preventScroll: true });
                }
            };
            syncJump();
            if (typeof MutationObserver === 'function') new MutationObserver(syncJump).observe(el, { attributes: true, attributeFilter: ['class'] });
            el.addEventListener('scroll', syncJump, { passive: true });
        });
    }

    // Links that open a folded panel on this page (More → Manage), and the same for an address that names one.
    function openers(restored) {
        const open = function (id, skipFocus) {
            const d = document.getElementById(id);
            if (!d || d.tagName !== 'DETAILS') return false;
            d.open = true;
            d.scrollIntoView({ block: 'start', behavior: 'smooth' });
            const first = Array.prototype.find.call(d.querySelectorAll('input, textarea, select'), function (el) {
                return el.type !== 'hidden' && !el.disabled && !el.hidden;
            });
            if (first && !skipFocus) {
                // The keyboard or pointer may move focus before the panel's delayed focus (Tab into Delete, Escape
                // restoring its summary, moving focus away, or a direct-link #manage load where the body owned
                // focus): only move focus when nothing has taken it since this open.
                const owner = document.activeElement;
                let moved = false;
                const track = function () { if (document.activeElement !== owner) moved = true; };
                document.addEventListener('focusin', track, true);
                setTimeout(function () {
                    document.removeEventListener('focusin', track, true);
                    if (!d.open || moved || document.activeElement !== owner) return;
                    first.focus({ preventScroll: true });
                }, 300);
            }
            return true;
        };
        document.querySelectorAll('[data-ovv-open]').forEach(function (a) {
            a.addEventListener('click', function (e) { if (open(a.getAttribute('data-ovv-open'))) e.preventDefault(); });
        });
        if (window.location.hash.length > 1) {
            const id = window.location.hash.slice(1);
            open(id, restored && id === 'manage');
        }
    }

    // A processing upload refresh keeps only its signed-in editor's unsaved work. A form submission
    // is not a save: wait for the matching response and clear just the fields that response confirms.
    function manageDrafts() {
        if (typeof document.getElementById !== 'function') return false;
        const d = document.getElementById('manage');
        const scope = d && d.getAttribute('data-ovv-draft-scope');
        if (!scope) return false;
        let store;
        try { store = window.sessionStorage; } catch (e) { return false; }
        const key = 'ovv-manage-draft:v3:' + scope;
        const controls = Array.from(d.querySelectorAll('input, textarea, select'));
        const editable = function (el) {
            return el.name && !el.disabled && !['hidden', 'submit', 'button', 'reset', 'file', 'image'].includes(el.type);
        };
        const action = (form) => form ? form.getAttribute('action') || '' : '';
        const checked = (el) => el.type === 'radio' || el.type === 'checkbox';
        const fieldKey = (el) => JSON.stringify([action(el.form), el.name, el.type, checked(el) ? el.value : '']);
        const revision = controls.find((el) => el.type === 'hidden' && el.name === 'aud_rev');
        const serverRevision = revision && revision.value;
        // Upload renders either visibility radios or the Specific people select. Draft the
        // audience as one setting, independent of which widget the next response renders.
        const audienceFields = revision ? controls.filter((el) => editable(el) && el.form === revision.form
            && (el.name === 'visibility' || el.name === 'audience')) : [];
        const audienceKey = audienceFields.length ? JSON.stringify([action(revision.form), 'audience']) : null;
        const audienceValue = (value) => value === 'unlisted' ? 'link' : value;
        const activeAudience = () => audienceFields.find((el) => !checked(el) || el.checked);
        const audience = () => activeAudience() ? audienceValue(activeAudience().value) : null;
        const serverAudience = audience();
        const audienceDraft = (value) => ({ key: audienceKey, name: 'audience', value });
        const previousAudience = (key) => {
            if (!audienceKey || !key || key === audienceKey) return null;
            try {
                const [url, name, type, option] = JSON.parse(key);
                if (url === action(revision.form) && (name === 'visibility' || name === 'audience')) return { type, option };
            } catch (e) { /* ignore unrecognized draft keys */ }
            return null;
        };
        // v3 drafts already in this tab may have saved an unchecked/checked pair or a raw select value.
        const normalizeFields = (draft) => (Array.isArray(draft) ? draft : []).flatMap((f) => {
            if (!f || typeof f.key !== 'string') return [];
            const old = previousAudience(f.key);
            if (!old) return [f];
            if (old.type === 'radio' && f.value !== true) return [];
            return [audienceDraft(audienceValue(old.type === 'radio' ? old.option : f.value))];
        });
        const fields = new Map(controls.filter((el) => editable(el) && !audienceFields.includes(el)).map((el) => [fieldKey(el), el]));
        const value = (el) => checked(el) ? el.checked : el.value;
        const baseline = new Map(Array.from(fields, ([k, el]) => [k, value(el)]));
        const summary = d.querySelector(':scope > summary');
        const editor = document.querySelector('.ovv-ownerbar .ovv-btn--edit[data-ovv-open="manage"]');
        const remove = document.querySelector('.ovv-deleter > summary');
        const buttons = Array.from(d.querySelectorAll('form button[type="submit"]'));
        const sameButton = (el, f) => action(el.form) === f.action && el.textContent.trim() === f.label;
        const focusState = function () {
            const el = document.activeElement;
            if (!el || el === document.body) return null;
            if (audienceFields.includes(el)) return { field: audienceKey };
            if (fields.get(fieldKey(el)) === el) {
                return { field: fieldKey(el), start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection };
            }
            if (el === remove || (remove && remove.parentElement.contains(el))) return { remove: true };
            if (el === summary) return { summary: true };
            if (el === editor) return { editor: true };
            if (buttons.includes(el)) return { action: action(el.form), label: el.textContent.trim() };
            return el.id ? { id: el.id } : null;
        };
        const changes = () => {
            const draft = Array.from(fields, ([k, el]) => ({ key: k, name: el.name, value: value(el) }))
                .filter((f) => baseline.get(f.key) !== f.value);
            const selected = audience();
            if (selected !== null && selected !== serverAudience) draft.push(audienceDraft(selected));
            return draft;
        };
        const hasAudienceDraft = (draft) => draft.some((f) => f.key === audienceKey);
        let pending = [];
        const save = function () {
            if (!d.open) return;
            const draft = changes();
            // Metadata and chapter edits never own the audience revision. Reverting an audience edit
            // also lets the next edit start from the current server revision without another reload.
            if (revision && !hasAudienceDraft(draft)) revision.value = serverRevision;
            try {
                store.setItem(key, JSON.stringify({ open: true, fields: draft, focus: focusState(),
                    revision: revision && revision.value, pending }));
            } catch (e) { /* storage unavailable */ }
        };
        let data;
        try { data = JSON.parse(store.getItem(key) || 'null'); } catch (e) { /* unavailable or malformed */ }
        // A fresh explicit #manage link still gets its normal focus if there is no unsaved work.
        // A reload, address change without that explicit opener, or return from a save keeps the working focus.
        const navigation = window.performance.getEntriesByType('navigation')[0];
        const explicitOpen = window.location.hash === '#manage' && navigation && navigation.type === 'navigate';
        const restored = data && data.open === true && (!explicitOpen || (Array.isArray(data.fields) && data.fields.length));
        if (restored) {
            let draft = normalizeFields(data.fields);
            pending = Array.isArray(data.pending) ? data.pending.slice(-4)
                .filter((s) => s && typeof s.id === 'string').map((s) => ({ id: s.id, fields: normalizeFields(s.fields) })) : [];
            const url = new URL(window.location.href);
            const id = url.searchParams.get('ovv_saved');
            const names = (url.searchParams.get('ovv_fields') || '').split(',');
            const sent = id && pending.find((s) => s.id === id);
            if (sent) {
                draft = draft.filter((f) => !(names.includes(f.name) || (f.key === audienceKey && names.includes('visibility')))
                    || !sent.fields.some((s) => s.key === f.key && s.value === f.value));
                pending = pending.filter((s) => s !== sent);
            }
            if (id) {
                url.searchParams.delete('ovv_saved');
                url.searchParams.delete('ovv_fields');
                window.history.replaceState(window.history.state, '', url);
            }
            for (const f of draft) {
                if (f.key === audienceKey) {
                    for (const el of audienceFields) {
                        if (el.type === 'radio' && audienceValue(el.value) === f.value) el.checked = true;
                        else if (el.options) {
                            const option = Array.from(el.options).find((o) => audienceValue(o.value) === f.value && !o.disabled);
                            if (option) el.value = option.value;
                        }
                    }
                    continue;
                }
                const el = fields.get(f.key);
                if (!el) continue;
                if (checked(el)) el.checked = f.value === true;
                else el.value = String(f.value);
            }
            // Compare against this response's baseline after applying the draft. An unrelated edit or
            // an audience already confirmed by the server must not bring back an old revision.
            if (revision && typeof data.revision === 'string' && hasAudienceDraft(changes())) revision.value = data.revision;
            d.open = true;
            const f = data.focus;
            const unrelatedAnchor = window.location.hash && window.location.hash !== '#manage';
            if (f && !unrelatedAnchor && (document.activeElement === document.body || document.activeElement === document.documentElement)) {
                const el = f.field ? ((f.field === audienceKey || previousAudience(f.field)) ? activeAudience() : fields.get(f.field))
                    : f.remove ? remove : f.summary ? summary : f.editor ? editor
                    : f.id ? document.getElementById(f.id) : buttons.find((b) => sameButton(b, f));
                if (el && !el.disabled && el.getClientRects().length) {
                    el.focus({ preventScroll: true });
                    if (typeof el.setSelectionRange === 'function' && typeof f.start === 'number' && typeof f.end === 'number') {
                        el.setSelectionRange(f.start, f.end, f.direction || 'none');
                    }
                }
            }
        }
        d.addEventListener('toggle', function () {
            if (d.open) save();
            else {
                pending = [];
                try { store.removeItem(key); } catch (e) { /* storage unavailable */ }
            }
        });
        document.addEventListener('focusin', save);
        for (const event of ['input', 'change', 'keyup', 'mouseup', 'select']) d.addEventListener(event, save);
        document.addEventListener('selectionchange', function () {
            const el = document.activeElement;
            if (el && fields.get(fieldKey(el)) === el) save();
        });
        window.addEventListener('pagehide', save);
        d.addEventListener('submit', function (event) {
            const form = event.target;
            const sent = changes().filter((f) => (f.key === audienceKey ? revision : fields.get(f.key)).form === form);
            if (sent.length && window.crypto && window.crypto.getRandomValues) {
                const id = Array.from(window.crypto.getRandomValues(new Uint8Array(16)),
                    (n) => n.toString(16).padStart(2, '0')).join('');
                let receipt = form.querySelector('input[name="ovv_draft_id"]');
                if (!receipt) {
                    receipt = document.createElement('input');
                    receipt.type = 'hidden';
                    receipt.name = 'ovv_draft_id';
                    form.appendChild(receipt);
                }
                receipt.value = id;
                pending = pending.slice(-3).concat({ id, fields: sent });
            }
            save();
        });
        if (restored) save();
        return Boolean(restored);
    }

    // The transcript follows the video (the line being said is marked and kept in view inside its panel, unless the
    // reader scrolled it lately or is searching), and its search box keeps only the lines that have the words.
    function transcript(video) {
        const body = document.querySelector('[data-ovv-transcript]');
        if (!body) return;
        const lines = Array.prototype.slice.call(body.querySelectorAll('.ovv-line'));
        const wrap = document.querySelector('[data-ovv-search-wrap]');
        const input = wrap && wrap.querySelector('[data-ovv-search]');
        const empty = body.querySelector('[data-ovv-search-empty]');
        let searching = false;
        if (wrap && input) {
            wrap.hidden = false;
            input.addEventListener('input', function () {
                const q = input.value.trim().toLowerCase();
                searching = !!q;
                let shown = 0;
                lines.forEach(function (l) {
                    const hit = !q || l.textContent.toLowerCase().indexOf(q) !== -1;
                    ((l.closest && l.closest('.ovv-line-row')) || l).hidden = !hit;
                    if (hit) shown++;
                });
                if (empty) empty.hidden = shown > 0;
                // Filtering changes the overflow, but ov-scroll only watches scroll/resize/childList;
                // re-measure so the rail and Jump follow (a filtered-to-fit list drops both).
                const h = window.OpenVibeScroll && window.OpenVibeScroll.handleOf(body);
                if (h) h.update();
            });
        }
        if (!video) return;
        let current = null;
        let userScrollUntil = 0;
        let lastAutoScroll = 0;
        body.addEventListener('scroll', function () {
            if (Date.now() - lastAutoScroll > 250) userScrollUntil = Date.now() + 5000;
        });
        video.addEventListener('timeupdate', function () {
            const t = video.currentTime;
            let at = null;
            for (let i = 0; i < lines.length; i++) {
                if (Number(lines[i].getAttribute('data-ovv-at')) <= t + 0.25) at = lines[i];
                else break;
            }
            if (at === current) return;
            if (current) current.classList.remove('is-current');
            current = at;
            if (!at) return;
            at.classList.add('is-current');
            if (searching || Date.now() < userScrollUntil || !body.offsetParent) return;
            lastAutoScroll = Date.now();
            const pr = body.getBoundingClientRect();
            const rr = at.getBoundingClientRect();
            const top = rr.top - pr.top + body.scrollTop;
            if (top < body.scrollTop || top + rr.height > body.scrollTop + body.clientHeight) body.scrollTop = Math.max(0, top - body.clientHeight / 3);
        });
    }

    document.addEventListener('DOMContentLoaded', function () {
        // A clip still being cut: look again in a few seconds (the server answers once it is ready).
        const cutting = document.querySelector('[data-ovv-reload]');
        if (cutting) {
            const wait = Math.max(3, Number(cutting.getAttribute('data-ovv-reload')) || 8) * 1000;
            setTimeout(function () { window.location.replace(window.location.pathname); }, wait);
        }

        menus();
        watchActions();
        followButtons();
        pinButtons();
        copyButtons();
        moreTab();
        tabs();
        companionScroll();
        openers(manageDrafts());

        const video = document.querySelector('video[data-ovv-video]');
        transcript(video);
        if (!video) return;
        // Views (Task 14, 12-16): the VOD and clip players call openvibe-shared's OpenVibeViews.player (4.457.0; the
        // watch pages load ov-views.js through sharedScripts). Guarded so it does nothing when the script is missing.
        // The creator's canonical subject rides on the video when the page resolved it; otherwise it is left out.
        try {
            const viewsApi = window.OpenVibeViews;
            const vKind = video.getAttribute('data-ovv-kind');
            const vId = video.getAttribute('data-ovv-id');
            if (viewsApi && typeof viewsApi.player === 'function' && (vKind === 'vod' || vKind === 'clip') && /^\d{1,15}$/.test(String(vId || ''))) {
                const ref = { service: 'media', kind: vKind, id: String(vId), site: 'video' };
                const creator = video.getAttribute('data-ovv-subject');
                if (creator && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(creator)) ref.creator = creator;
                viewsApi.player(video, ref);
                // The creator's own count opens the views sheet (12-17, M12): the page carries their real
                // numbers on the count element only when the viewer is the item's owner.
                const countEl = document.querySelector('[data-ov-view-count]');
                if (typeof viewsApi.countEl === 'function' && countEl) {
                    try { viewsApi.countEl(countEl, ref, { views: Number(countEl.getAttribute('data-ov-views')) || 0, real: JSON.parse(countEl.getAttribute('data-ov-views-real') || 'null') }); } catch (e) { /* counting is optional */ }
                }
            }
        } catch (e) { /* counting is optional */ }
        const overlay = overlayPlane(video);
        agentOverlay(video, overlay);
        // Keep one local resume point for the app home. The URL and time stay on this device.
        let lastResumeWrite = 0;
        video.addEventListener('timeupdate', function () {
            if (Date.now() - lastResumeWrite < 5000 || !Number.isFinite(video.duration)) return;
            lastResumeWrite = Date.now();
            try {
                if (video.currentTime < 5 || video.duration - video.currentTime < 5) {
                    if (video.duration - video.currentTime < 5) localStorage.removeItem('ovv-continue');
                    return;
                }
                localStorage.setItem('ovv-continue', JSON.stringify({ href: location.pathname + location.search, title: (document.querySelector('.ovv-head h1') || {}).textContent || document.title, poster: video.poster || '', at: Math.floor(video.currentTime), duration: Math.floor(video.duration), updated: Date.now() }));
            } catch { /* private browsing may disable storage */ }
        });

        // "Make a clip": opening the Clip menu starts it where the video is (owner, 2026-10-27: "it should have the
        // start/end time set based on the current timestamp the user is on rather than being at 0"): the start at the
        // current second, the end 30 s on, both inside the video. Opened again later, it follows the video again, unless
        // the person typed their own times.
        const clipper = document.querySelector('details.ovv-clipper');
        const startIn = document.querySelector('[data-ovv-clip-start]');
        const endIn = document.querySelector('[data-ovv-clip-end]');
        if (clipper && startIn && endIn) {
            let typed = false;
            [startIn, endIn].forEach(function (i) { i.addEventListener('input', function () { typed = true; }); });
            clipper.addEventListener('toggle', function () {
                if (!clipper.open || typed) return;
                const total = Number(startIn.getAttribute('data-ovv-clip-duration')) || video.duration || 0;
                let a = Math.max(0, Math.floor(video.currentTime || 0));
                let b = a + 30;
                if (total > 1 && b > total) { b = Math.floor(total); a = Math.max(0, b - 30); }
                startIn.value = clockOf(a);
                endIn.value = clockOf(b);
            });
        }
        const now = document.querySelector('[data-ovv-clip-now]');
        if (now) {
            now.hidden = false;
            now.querySelectorAll('[data-ovv-clip-mark]').forEach(function (b) {
                b.addEventListener('click', function () {
                    const which = b.getAttribute('data-ovv-clip-mark');
                    const input = document.querySelector(which === 'start' ? '[data-ovv-clip-start]' : '[data-ovv-clip-end]');
                    if (input) { input.value = clockOf(video.currentTime); input.dispatchEvent(new Event('input')); }
                    if (which === 'start') {
                        const end = document.querySelector('[data-ovv-clip-end]');
                        if (end && !end.value) end.value = clockOf(video.currentTime + 30);
                    }
                });
            });
        }

        followShape(video);
        const t = startSeconds();
        attachSource(video).then(function (source) {
            video.setAttribute('data-ovv-source', source);
            if (t != null) seek(video, t);
            // The PIPs the recording's stream had on screen play over it, in sync (public/js/vod-pip.js).
            if (window.VodPip) window.VodPip.attach(video, { attachSource: attachSource, root: overlay || undefined });
            // The robot's stage game plays over it too, in step (public/js/vod-stage.js).
            if (window.VodStage) window.VodStage.attach(video, { root: overlay || undefined });
        });

        // A view counts on OpenVibe.Live once playback starts, from this browser (so the viewer's own address is the
        // one counted, as on Live's own pages). The beacon carries no body and no answer is read.
        const viewUrl = video.getAttribute('data-ovv-view');
        if (viewUrl && navigator.sendBeacon) {
            video.addEventListener('playing', function () {
                try { navigator.sendBeacon(viewUrl); } catch (e) { /* a view that is not counted is not an error */ }
            }, { once: true });
        }

        // A playlist's watch page (?list=…) carries the next item on the player; move to it when this ends.
        const nextUrl = video.getAttribute('data-ovv-next');
        if (nextUrl) {
            video.addEventListener('ended', function () {
                window.location.href = nextUrl;
            });
        }

        document.querySelectorAll('[data-ovv-seek]').forEach(function (el) {
            el.addEventListener('click', function () {
                seek(video, Number(el.getAttribute('data-ovv-seek')));
            });
        });

        const chapters = Array.prototype.slice.call(document.querySelectorAll('[data-ovv-chapter]'));
        chapters.forEach(function (el) {
            el.addEventListener('click', function (e) {
                e.preventDefault();
                const n = Number(el.getAttribute('data-ovv-chapter'));
                seek(video, n);
                setT(n);
                const p = video.play();
                if (p && p.catch) p.catch(function () { /* autoplay refused: the seek still happened */ });
            });
        });

        // The chapter being played is marked as playback moves (aria-current for screen readers too).
        let current = null;
        video.addEventListener('timeupdate', function () {
            let at = null;
            for (let i = 0; i < chapters.length; i++) {
                if (Number(chapters[i].getAttribute('data-ovv-chapter')) <= video.currentTime + 0.25) at = chapters[i];
                else break;
            }
            if (at === current) return;
            if (current) { current.classList.remove('is-current'); current.removeAttribute('aria-current'); }
            current = at;
            if (current) { current.classList.add('is-current'); current.setAttribute('aria-current', 'true'); }
        });
        // Chat replay uses the exact video time: lookahead reveals messages early across a joined
        // recording's short parts. Keep the newest past row in view inside the panel, never the page.
        const chatBody = document.querySelector('[data-ovv-chat]');
        if (chatBody) {
            const chatRows = Array.prototype.slice.call(chatBody.querySelectorAll('[data-ovv-at]'));
            let userScrollUntil = 0;
            let lastAutoScroll = 0;
            chatBody.addEventListener('scroll', function () {
                if (Date.now() - lastAutoScroll > 250) userScrollUntil = Date.now() + 5000;
            });
            video.addEventListener('timeupdate', function () {
                const t = video.currentTime;
                let newest = null;
                for (let i = 0; i < chatRows.length; i++) {
                    const row = chatRows[i];
                    if (Number(row.getAttribute('data-ovv-at')) <= t) {
                        row.classList.add('is-past');
                        row.classList.remove('is-ahead');
                        newest = row;
                    } else {
                        row.classList.remove('is-past');
                        row.classList.add('is-ahead');
                    }
                }
                if (!newest || Date.now() < userScrollUntil) return;
                lastAutoScroll = Date.now();
                const pr = chatBody.getBoundingClientRect();
                const rr = newest.getBoundingClientRect();
                const top = rr.top - pr.top + chatBody.scrollTop;
                const bottom = top + rr.height;
                if (top < chatBody.scrollTop) chatBody.scrollTop = top;
                else if (bottom > chatBody.scrollTop + chatBody.clientHeight) chatBody.scrollTop = bottom - chatBody.clientHeight;
            });
        }
    });

    // More from the channel keeps going (12-15, the owner: "add lazy infinite scroll"): when the reader nears the end of
    // the list, the next recordings come from GET /@:username/more (data-ov-more says where), until the channel has no
    // more. Each page is the server's own cards, drawn as the page draws them.
    function moreFromChannel() {
        const grid = document.querySelector('.ovv-also [data-ov-more]');
        if (!grid || typeof IntersectionObserver !== 'function' || typeof fetch !== 'function') return;
        const sentinel = document.createElement('div');
        sentinel.className = 'ovv-more-sentinel';
        sentinel.setAttribute('aria-hidden', 'true');
        grid.after(sentinel);
        let busy = false;
        const io = new IntersectionObserver(async (entries) => {
            if (busy || !entries.some((e) => e.isIntersecting)) return;
            const url = grid.getAttribute('data-ov-more');
            if (!url) { io.disconnect(); sentinel.remove(); return; }
            busy = true;
            grid.setAttribute('aria-busy', 'true');
            try {
                const r = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
                const j = r.ok ? await r.json() : null;
                if (j && typeof j.html === 'string' && j.html) grid.insertAdjacentHTML('beforeend', j.html);
                const next = j && Number.isFinite(Number(j.next)) && j.next !== null ? url.replace(/offset=\d+/, 'offset=' + Number(j.next)) : '';
                if (next) grid.setAttribute('data-ov-more', next); else { grid.removeAttribute('data-ov-more'); io.disconnect(); sentinel.remove(); }
            } catch (e) {
                io.disconnect(); sentinel.remove();
            } finally {
                busy = false;
                grid.removeAttribute('aria-busy');
            }
        }, { rootMargin: '600px 0px' });
        io.observe(sentinel);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', moreFromChannel, { once: true });
    else moreFromChannel();
})();
