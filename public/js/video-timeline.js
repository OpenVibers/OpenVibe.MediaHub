/* OpenVibe.Video — one seek surface in the watch/clip player:
 * keep the Shared player's other controls, but replace its basic scrubber with the richer
 * Shared timeline. If enhancement is unavailable, the native or basic scrubber still works.
 *
 * Times are elapsed milliseconds on the media object, anchored at the video's own zero, so
 * bindVideo maps currentTime straight across. The D17 timeline snapshot behind the same URL
 * (M27) also carries the gaps and markers the bar draws (restart ticks, gap reasons), and the
 * page's own chapters ride a data attribute; when the playhead sits in a gap the wrapper shows
 * its reconnecting chip over the last frame. The frames index (frames-json-format-1217)
 * comes from the data-ovv-frames-url the page renders (Media's GET /v1/timelines/<objectId>,
 * once those land; until then or on any fetch failure the bar draws the duration range and
 * previews show the time on the quiet glyph). One pending retry: an index still being built
 * usually answers ready on the next look.
 */
(function () {
    'use strict';

        // A WebVTT storyboard (image#xywh cues) -> Shared ov-timeline sheets.
        function storyboardFrames(text, vttUrl) {
            const ts = (v) => {
                const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(String(v).trim());
                return m ? (((+m[1] || 0) * 3600 + (+m[2]) * 60 + (+m[3])) * 1000 + (+(m[4] || 0))) : null;
            };
            const byUrl = new Map();
            for (const block of String(text || '').split(/\r?\n\r?\n/)) {
                const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                const tLine = lines.find((l) => l.includes('-->'));
                const imgLine = lines.find((l) => l.includes('#xywh='));
                if (!tLine || !imgLine) continue;
                const at = ts(tLine.split('-->')[0]);
                const m = /^(.*)#xywh=(\d+),(\d+),(\d+),(\d+)$/.exec(imgLine);
                if (at == null || !m) continue;
                let url;
                try { url = new URL(m[1], vttUrl).toString(); } catch { continue; }
                if (!byUrl.has(url)) byUrl.set(url, []);
                byUrl.get(url).push({ at, x: +m[2], y: +m[3], w: +m[4], h: +m[5] });
            }
            const sheets = [];
            for (const [url, cues] of byUrl) {
                cues.sort((a, b) => a.at - b.at);
                const tile_w = cues[0].w || 160;
                const tile_h = cues[0].h || 90;
                const cols = Math.max(...cues.map((c) => Math.round(c.x / tile_w))) + 1;
                const rows = Math.max(...cues.map((c) => Math.round(c.y / tile_h))) + 1;
                sheets.push({
                    url, tile_w, tile_h, cols, rows,
                    // The explicit sprite coordinates, not cue order (08:26): a skipped tile
                    // keeps its hole, and a cue's grid slot is where the sheet actually is.
                    // x/y ride along so the sheet can be re-indexed once its true size is
                    // measured (measureSheets): the guess below is only the first paint.
                    tiles: cues.map((c) => ({ index: Math.round(c.y / tile_h) * cols + Math.round(c.x / tile_w), at_ms: c.at, x: c.x, y: c.y })),
                });
            }
            return sheets.length ? { status: 'ready', sheets, recent: [] } : null;
        }

    function absolutize(frames, base) {
        if (!frames || !base) return frames;
        const fix = (u) => {
            if (!u || /^(https?:|data:|blob:)/i.test(u)) return u;
            try { return new URL(u, base).toString(); } catch { return u; }
        };
        for (const sh of frames.sheets || []) sh.url = fix(sh.url);
        for (const fr of frames.recent || []) fr.url = fix(fr.url);
        frames.frame_url_template = fix(frames.frame_url_template);
        return frames;
    }

    // Only a bare same-timeline storyboard asset on Media's origin may get a retry cache key.
    // Any query, signed/opaque route, or external asset keeps its exact URL on every attempt.
    function sheetRetryUrl(src, storyboard, timeline, attempt) {
        if (!attempt) return src;
        try {
            const endpoints = [src, storyboard, timeline].map((url) => new URL(url));
            const [asset, , snapshot] = endpoints;
            const dir = snapshot.pathname.replace(/\/$/, '') + '/';
            if (!/^https?:$/.test(asset.protocol) || endpoints.some((u) =>
                u.origin !== snapshot.origin || u.username || u.password || /[?#]/.test(u.href))) return src;
            if (!asset.pathname.startsWith(dir) || !/^[a-z0-9_-]+\.(?:jpe?g|png|webp|avif)$/i.test(asset.pathname.slice(dir.length))) return src;
            asset.searchParams.set('mv', String(attempt));
            return asset.href;
        } catch { return src; }
    }

    // Plan-dvr §1/§4: Share at this moment copies a wall-clock ?t=<ISO> link when the page carries the verified
    // copy-time map (M71's "mediaFromMs:mediaToMs:wallBaseMs[, …]" triples); outside every bounded range or with
    // no map (uploads, unknown stream start) it keeps the plain elapsed-seconds link, never inventing a 1970 time.
    function parseTimeMap(raw) {
        if (typeof raw !== 'string' || !raw.trim()) return [];
        const out = [];
        for (const seg of raw.split(',')) {
            const parts = seg.split(':').map(Number);
            if (parts.length === 3 && parts.every(Number.isFinite)) out.push(parts);
        }
        return out;
    }
    function wallClockAt(raw, elapsedMs) {
        const ms = Number(elapsedMs);
        if (!Number.isFinite(ms)) return null;
        const seg = parseTimeMap(raw).find((pr) => pr[0] <= ms && (pr[1] < 0 || ms < pr[1]));
        if (!seg) return null;
        const wall = new Date(seg[2] + (ms - seg[0]));
        return Number.isFinite(wall.getTime()) ? wall.toISOString() : null;
    }
    function shareMomentUrl(href, elapsedMs, mapRaw) {
        let u;
        try { u = new URL(String(href)); } catch { return null; }
        const iso = wallClockAt(mapRaw, elapsedMs);
        if (iso) {
            u.searchParams.set('t', iso);
            // Keep the ISO colons readable in the copied link (?t=2026-12-17T07:40:12Z), as plan-dvr §1 writes it.
            u.search = u.search.replace(/%3A/gi, ':');
        } else {
            u.searchParams.set('t', String(Math.round((Number(elapsedMs) || 0) / 1000)));
        }
        u.hash = '';
        return u.toString();
    }
    // The map rides the More menu's Copy link at time button (pages.js watchMore). It is read when Share is pressed,
    // never at mount: whatever that lookup returns (no button on uploads, a node without attributes) means "no map",
    // so the share helper can never stop the timeline -- and the storyboard gates it carries -- from mounting.
    function copyTimeMapOf(doc) {
        try {
            const el = doc && typeof doc.querySelector === 'function' ? doc.querySelector('[data-ovv-copy-time-map]') : null;
            const raw = el && typeof el.getAttribute === 'function' ? el.getAttribute('data-ovv-copy-time-map') : '';
            return typeof raw === 'string' ? raw : '';
        } catch { return ''; }
    }
    if (typeof window !== 'undefined') window.OpenVibeVideoTimeline = { parseTimeMap, wallClockAt, shareMomentUrl, copyTimeMapOf };

    function playerControls(video) {
        const player = video.closest('.ov-player');
        const basic = player && player.querySelector('.ov-player-bar > .ov-player-scrub');
        const row = player && player.querySelector('.ov-player-bar > .ov-player-row');
        return basic && row ? { basic, row } : null;
    }

    // ov-timeline.js injects ov-timeline.css itself (a runtime <link>, so it blocks nothing). Until that sheet
    // applies the timeline's slider has no height, so the Shared scrubber must stay until it does.
    function timelineStyled(host) {
        const track = host.querySelector('.ovtl-track');
        // A hidden host still reports the computed height: 28px with the sheet, 'auto' without it.
        return !!track && parseFloat(getComputedStyle(track).height) > 0;
    }

    function placeTimeline(host, slot) {
        const actions = host.querySelector('.ovtl-controls');
        const remaining = host.querySelector('.ovtl-behind');
        const slider = host.querySelector('.ovtl-track');
        if (!actions || !remaining || !slider) return null;

        const status = document.createElement('div');
        status.className = 'ovv-timeline-status';
        const currentChapter = document.createElement('span');
        currentChapter.className = 'ovv-timeline-chapter';
        currentChapter.hidden = true;
        status.append(currentChapter, remaining);
        host.prepend(status);

        // Retain the timeline's own handlers, disabled states, and copy/share feedback.
        const menu = document.createElement('details');
        menu.className = 'ovv-timeline-menu';
        const summary = document.createElement('summary');
        summary.setAttribute('aria-label', 'Timeline options');
        summary.title = 'Timeline options';
        const icon = document.createElement('span');
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = '⋯';
        summary.appendChild(icon);
        actions.setAttribute('aria-label', 'Timeline actions');
        actions.setAttribute('role', 'group');
        menu.append(summary, actions);
        menu.addEventListener('keydown', (event) => {
            // The player handles Space and arrows globally; native details/buttons own them here.
            if (event.key === 'Escape' && menu.open) {
                event.preventDefault();
                menu.open = false;
                summary.focus();
            }
            event.stopPropagation();
        });
        // Already handled by ov-timeline. Do not let Shared player seek again on the same key.
        host.addEventListener('keydown', (event) => { if (event.defaultPrevented) event.stopPropagation(); });

        // The options open upward inside the player, which clips its content. On a short (ultrawide) player the
        // list gets the room between the player's top and the summary's row, and scrolls inside it, instead of
        // its first actions being cut off above the top edge with nothing to scroll.
        const player = slot.row.closest('.ov-player');
        const fit = () => {
            if (!player || !menu.isConnected) return;
            const room = slot.row.getBoundingClientRect().top - player.getBoundingClientRect().top - 6 - 4;
            menu.style.setProperty('--ovv-timeline-room', `${Math.max(44, Math.floor(room))}px`);
        };
        menu.addEventListener('toggle', fit);
        if (typeof ResizeObserver === 'function' && player) new ResizeObserver(fit).observe(player);
        else window.addEventListener('resize', fit);

        const wasFocused = document.activeElement === slot.basic;
        slot.row.insertBefore(menu, slot.row.querySelector('.ov-player-spacer'));
        slot.basic.replaceWith(host);
        host.hidden = false;
        fit();
        if (wasFocused) slider.focus();
        return (label) => {
            currentChapter.textContent = label ? `Chapter: ${label}` : '';
            currentChapter.title = currentChapter.textContent;
            currentChapter.hidden = !label;
        };
    }

    // The fold scrolls outside the player, but the player still decides whether to show its frames.
    // A missing decision for labelled media is not permission, including before Shared starts.
    function mayShowStoryboard(wrap) {
        const gate = wrap?.getAttribute('data-ov-gate-state');
        if (gate === 'locked') return false;
        const labels = wrap?.getAttribute('data-ov-labels');
        if (!labels) return true;
        const state = wrap.getAttribute('data-ov-labels-state');
        if (state !== 'show' && state !== 'shown') return false;
        if (!labels.split(',').map((x) => x.trim()).includes('18+') || gate === 'open') return true;
        // Shared does not add an age gate to the maker's own media.
        const owner = wrap.getAttribute('data-ov-labels-owner');
        const user = window.OpenVibeNavbar?.session?.user;
        const subject = user && (user.subject_id || user.subject);
        const name = user?.username && '@' + String(user.username).toLowerCase();
        return Boolean(!wrap.hasAttribute('data-ov-gate') && owner
            && ((subject && owner === subject) || (name && owner.toLowerCase() === name)));
    }

    function mount(barEl) {
        if (barEl.dataset.ovvTimelineMounted || !window.OpenVibeTimeline || !window.OpenVibePlayer) return;
        // Served in a hidden fold after the player wrap (#767), or inside the wrap; either way only this player's video.
        const fold = barEl.closest('.ovv-timeline-fold');
        const sibling = fold?.previousElementSibling;
        const wrap = barEl.closest('.ovv-player-wrap') || (sibling?.matches('.ovv-player-wrap') ? sibling : null);
        const video = wrap && wrap.querySelector('video[data-ov-player]');
        if (!video) return;
        barEl.dataset.ovvTimelineMounted = '1';
        const framesUrl = barEl.getAttribute('data-ovv-frames-url') || '';
        let chapterList = [];
        try {
            const parsed = JSON.parse(barEl.getAttribute('data-ovv-chapters') || '[]');
            if (Array.isArray(parsed)) chapterList = parsed.filter((c) => c && Number.isFinite(+c.at_ms) && typeof c.title === 'string').map((c) => ({ at_ms: +c.at_ms, title: c.title.slice(0, 120) }));
        } catch { chapterList = []; }
        let tl = null;
        let framesCache = null;
        let storyboardUrl = null, storyboardLoad = null;
        let serverRanges = null;
        let serverGaps = null;
        let serverMarkers = null;
        let serverBroadcast = null;
        let showChapter = null, chapterStops = [];
        let placed = false, styleWait = false;
        function paintChapter() {
            if (!showChapter || !tl) return;
            const at = tl.position();
            let i = chapterStops.length - 1;
            while (i >= 0 && chapterStops[i].at > at) i--;
            showChapter(i >= 0 ? chapterStops[i].label : '');
        }

        // The reconnecting chip over the last frame (M27): shown while the playhead sits in a
        // snapshot gap, naming the reason and the wait left in it. Created once per player.
        let overlay = null, overlayText = null, currentGap = null;
        function ensureOverlay() {
            if (overlay || !wrap) return;
            overlay = document.createElement('div');
            overlay.className = 'ovv-reconnecting';
            overlay.setAttribute('role', 'status');
            overlay.hidden = true;
            const chip = document.createElement('p');
            overlayText = document.createElement('span');
            chip.textContent = 'Reconnecting… ';
            chip.appendChild(overlayText);
            overlay.appendChild(chip);
            // Shared wraps video before this runs; the next sibling belongs to that player,
            // not the outer MediaHub wrapper. Keeping it inside also covers fullscreen.
            video.after(overlay);
        }
        const GAP_WORDS = { restart: 'Stream restarted', network: 'Network lost', away: 'Unreachable', unavailable: 'No recording there' };
        function paintOverlay() {
            if (!overlay) return;
            if (!currentGap) { overlay.hidden = true; return; }
            const left = Math.max(0, currentGap.to - (tl ? tl.position() : 0));
            const secs = Math.round(left / 1000);
            overlayText.textContent = `${GAP_WORDS[currentGap.reason] || 'Gap in the stream'} · back in ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
            overlay.hidden = false;
        }

        const timelineObj = (durationMs) => ({
            start: 0,
            // A snapshot that answered with ranges (even an empty list: nothing watchable yet) is
            // authoritative; only a snapshot not yet loaded falls back to the file's own span.
            ranges: serverRanges !== null ? serverRanges : [{ from: 0, to: durationMs }],
            liveEdge: durationMs,
            windowEnd: durationMs,
            ...(serverGaps && serverGaps.length ? { gaps: serverGaps } : {}),
            ...(serverBroadcast ? { broadcast: serverBroadcast } : {}),
            markers: serverMarkers || [],
            ...(chapterList.length ? { chapters: chapterList } : {}),
            ...(framesCache && mayShowStoryboard(wrap) ? { frames: framesCache } : {}),
        });

        // Without the timeline's stylesheet (or the Shared player's bar) the Shared scrubber stays the seek control.
        function keepBasic() {
            if (tl) { tl.destroy(); tl = null; }
            barEl.hidden = true;
            barEl.dataset.ovvTimelineState = 'basic';
        }

        function place() {
            if (styleWait) return false;
            if (!timelineStyled(barEl)) {
                const link = document.getElementById('ovt-timeline-css');
                // No sheet on its way (absent, or loaded without the timeline's rules): keep the scrubber.
                if (!link || link.sheet) { keepBasic(); return false; }
                styleWait = true;
                const settle = () => {
                    link.removeEventListener('load', settle);
                    link.removeEventListener('error', settle);
                    styleWait = false;
                    if (timelineStyled(barEl)) ensureTl();
                    else keepBasic();
                };
                link.addEventListener('load', settle);
                link.addEventListener('error', settle);
                return false;
            }
            const slot = playerControls(video);
            showChapter = slot && placeTimeline(barEl, slot);
            if (!showChapter) { keepBasic(); return false; }
            // The timeline left its served fold for the player's bar: the empty fold (and its toggle) goes too.
            if (fold && !fold.contains(barEl)) fold.remove();
            placed = true;
            barEl.dataset.ovvTimelineState = 'on';
            const durationMs = video.duration * 1000;
            tl.bindVideo(video, { startMs: 0 });
            if (!/[?&]t=/.test(location.search) && tl.position() > (video.currentTime || 0) * 1000 + 1000 && tl.position() < durationMs - 2000) {
                try { video.currentTime = tl.position() / 1000; } catch { /* metadata still settling */ }
            }
            // The live-oriented timeline defaults to the far edge without an explicit position.
            // Before a paused VOD's first timeupdate, its chapter and remaining time must already be correct.
            tl.setPosition((video.currentTime || 0) * 1000);
            video.addEventListener('timeupdate', () => {
                paintChapter();
                if (video.playbackRate !== 1 && video.duration && video.currentTime >= video.duration - 0.5) video.playbackRate = 1;
                if (currentGap) paintOverlay();
            });
            return true;
        }

        function ensureTl() {
            const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0;
            if (!durationMs || barEl.dataset.ovvTimelineState === 'basic') return;
            if (!tl) {
                if (!playerControls(video)) return; // No second seek bar alongside the native or basic player.
                // M29: resume is keyed to the broadcast (the timeline's object id, from its URL), not
                // the part — except a shared ?t= link, which always wins over the remembered place.
                const hasT = /[?&]t=/.test(location.search);
                const bcMatch = /\/timelines\/([^/?#]+)/.exec(framesUrl || '');
                tl = window.OpenVibeTimeline.create(barEl, {
                    mode: 'vod',
                    ...(bcMatch ? { broadcastId: decodeURIComponent(bcMatch[1]) } : {}),
                    timeline: timelineObj(durationMs),
                    ...(hasT ? { position: (video.currentTime || 0) * 1000 } : {}),
                    shareUrl: (atMs) => shareMomentUrl(location.href, atMs, copyTimeMapOf(document)) || location.href,
                    onGapChange: (gap) => { currentGap = gap; ensureOverlay(); paintOverlay(); },
                    onAction: (action, atMs, extra) => {
                        if (action === 'catchup') video.playbackRate = extra ? 1.1 : 1;
                        if (action === 'golive') tl.seek(durationMs, 'button');
                    },
                });
            } else {
                tl.setTimeline(timelineObj(durationMs));
            }
            if (!placed && !place()) return;
            chapterStops = tl.chapters();
            paintChapter();
        }

        // A sheet's true grid comes from the image itself (08:35): guessing cols from the
        // occupied cells shrinks the painted sheet, and Shared's scale then shows pixels
        // from the wrong column. The synth is withheld until every sheet has decoded and
        // been measured (08:49) -- installing guessed dimensions first let the wrong crop
        // reach the already-open hover, which a bar redraw does not repaint. Until decode
        // the preview stays on its placeholder (the time on the quiet glyph).
        function measureSheets(frames, storyboard, allowed, done) {
            const sheets = (frames && frames.sheets) || [];
            let pending = sheets.length;
            const settled = () => { if (--pending <= 0) done(frames); };
            if (!pending) { done(frames); return; }
            for (const sh of sheets) {
                const original = sh.url;
                let attempt = 0;
                const tryLoad = () => {
                    if (!allowed()) return;
                    const src = sheetRetryUrl(original, storyboard, framesUrl, attempt);
                    const im = new Image();
                    im.onload = () => {
                        if (!allowed()) return;
                        const cols = Math.round(im.naturalWidth / sh.tile_w);
                        const rows = Math.round(im.naturalHeight / sh.tile_h);
                        if (cols >= 1 && rows >= 1) {
                            sh.cols = cols; sh.rows = rows;
                            for (const t of sh.tiles || []) {
                                if (Number.isFinite(t.x) && Number.isFinite(t.y)) t.index = Math.round(t.y / sh.tile_h) * cols + Math.round(t.x / sh.tile_w);
                            }
                            // Keep the exact decoded variant. The first URI may still be failing or negatively cached.
                            sh.url = src;
                            sh.verified = true;
                        }
                        settled();
                    };
                    // A transient failure retries; a sheet that never decodes stays unverified
                    // and is dropped at publish time -- never painted at guessed dimensions.
                    im.onerror = () => { if (++attempt < 3) tryLoad(); else settled(); };
                    im.src = src;
                };
                tryLoad();
            }
        }

        function stopStoryboard() {
            if (storyboardLoad) storyboardLoad.abort();
            storyboardLoad = null;
        }

        function loadStoryboard() {
            if (!storyboardUrl || framesCache || storyboardLoad || !mayShowStoryboard(wrap)) return;
            const request = new AbortController();
            storyboardLoad = request;
            const url = storyboardUrl;
            const allowed = () => storyboardLoad === request && barEl.isConnected && mayShowStoryboard(wrap);
            const finish = () => { if (storyboardLoad === request) storyboardLoad = null; };
            fetch(url, { credentials: 'same-origin', signal: request.signal })
                .then((r) => (r.ok && allowed() ? r.text() : ''))
                .then((txt) => {
                    if (!allowed()) { finish(); return; }
                    const synth = storyboardFrames(txt, url);
                    if (!synth) { finish(); return; }
                    measureSheets(synth, url, allowed, (fr) => {
                        if (allowed()) {
                            const verified = (fr.sheets || []).filter((sh) => sh.verified);
                            if (verified.length) { fr.sheets = verified; framesCache = fr; }
                            ensureTl();
                        }
                        finish();
                    });
                })
                .catch(finish); // only preview media failed; the bar still seeks
        }

        let previewAllowed;
        function syncStoryboardGate() {
            const allowed = mayShowStoryboard(wrap);
            if (allowed === previewAllowed) return;
            previewAllowed = allowed;
            barEl.classList.toggle('is-storyboard-covered', !allowed);
            if (allowed) loadStoryboard();
            else {
                stopStoryboard();
                // setTimeline controls the next gesture, not an already-open preview.
                const thumb = barEl.querySelector('.ovtl-thumb');
                if (thumb) { thumb.style.removeProperty('background-image'); thumb.classList.add('is-empty'); }
            }
            ensureTl();
        }

        function loadFrames(retryPending) {
            if (!framesUrl) return;
            fetch(framesUrl, { credentials: 'same-origin', headers: { accept: 'application/json' } })
                .then((r) => (r.ok ? r.json() : null))
                .then((body) => {
                    if (!body) return;
                    const frames = body.frames || null;
                    if (Array.isArray(body.ranges)) {
                        serverRanges = body.ranges
                            .map((r) => ({ from: Number.isFinite(+r.from_ms) ? +r.from_ms : +r.from, to: Number.isFinite(+r.to_ms) ? +r.to_ms : +r.to }))
                            .filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from);
                    }
                    if (Array.isArray(body.gaps)) {
                        serverGaps = body.gaps
                            .map((g) => ({ from: +g.from_ms, to: +g.to_ms, ...(g.reason ? { reason: String(g.reason) } : {}) }))
                            .filter((g) => Number.isFinite(g.from) && Number.isFinite(g.to) && g.to > g.from);
                    }
                    if (Array.isArray(body.markers)) {
                        serverMarkers = body.markers
                            .filter((m) => m && Number.isFinite(+m.at_ms))
                            .map((m) => ({ at_ms: +m.at_ms, ...(m.kind ? { kind: String(m.kind) } : {}), ...(m.label || m.title ? { label: String(m.label || m.title) } : {}), ...(m.id ? { id: String(m.id) } : {}) }));
                    }
                    if (body.broadcast && typeof body.broadcast === 'object') serverBroadcast = body.broadcast;
                    if (frames) {
                        stopStoryboard();
                        storyboardUrl = null;
                        framesCache = absolutize(frames, framesUrl);
                    } else if (body.thumbnails && body.thumbnails.vtt_url) {
                        storyboardUrl = new URL(body.thumbnails.vtt_url, framesUrl).toString();
                        loadStoryboard();
                    }
                    ensureTl();
                    if (retryPending && framesCache && framesCache.status === 'pending') {
                        setTimeout(() => loadFrames(false), 30000);
                    }
                })
                .catch(() => { /* no index yet: the bar stays, previews show the time */ });
        }

        video.addEventListener('loadedmetadata', ensureTl);
        video.addEventListener('durationchange', ensureTl);
        syncStoryboardGate();
        if (wrap && typeof MutationObserver === 'function') {
            new MutationObserver(syncStoryboardGate).observe(wrap, { attributes: true, attributeFilter: [
                'data-ov-labels', 'data-ov-labels-state', 'data-ov-gate', 'data-ov-gate-state',
            ] });
        }
        loadFrames(true);
    }

    // Polish V1: the fold's button (collapsed by default in the markup). The fold is served hidden and only
    // carries the timeline until it takes the Shared scrubber's place, so this toggles nothing a person sees today.
    const bindFolds = () => document.querySelectorAll('[data-ovv-timeline-toggle]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const fold = btn.closest('.ovv-timeline-fold');
            if (!fold) return;
            const folded = fold.classList.toggle('is-folded');
            btn.setAttribute('aria-expanded', String(!folded));
        });
    });
    const mountAll = () => {
        bindFolds();
        document.querySelectorAll('[data-ovv-timeline]').forEach(mount);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountAll, { once: true });
    else mountAll();
})();
