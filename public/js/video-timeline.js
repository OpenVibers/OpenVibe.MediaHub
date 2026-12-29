/* OpenVibe.Video — the watch and clip player is the one shared player (openvibe-shared ov-player-core.js):
 * OVPlayer.create(wrap, { preset: 'recording' | 'clip' }) mounts its parts (prefs, player, captions, timeline).
 * The timeline part here is Video's: the Shared timeline takes the Shared scrubber's place in the player's bar,
 * with its actions in an options menu, the current chapter, and the reconnecting chip over a gap. Its hover
 * pictures, ranges, gaps and markers come from Media's snapshot (data-ovv-frames-url) through OVSeekPreview;
 * the pictures only while the player may show them (labels and age gate). Times are elapsed milliseconds on the
 * media object. If a script is missing, the Shared scrubber (or the native one) stays the seek control.
 */
(function () {
    'use strict';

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

    function chaptersOf(barEl) {
        try {
            const parsed = JSON.parse(barEl.getAttribute('data-ovv-chapters') || '[]');
            return Array.isArray(parsed) ? parsed.filter((c) => c && Number.isFinite(+c.at_ms) && typeof c.title === 'string').map((c) => ({ at_ms: +c.at_ms, title: c.title.slice(0, 120) })) : [];
        } catch { return []; }
    }

    /** The timeline part: ctx is OVPlayer's (media, box = the .ovv-player-wrap, player, data.bar = the served mount). */
    function mountTimeline(ctx, o) {
        const barEl = ctx.data.bar, video = ctx.media, wrap = ctx.box;
        if (!barEl || barEl.dataset.ovvTimelineMounted || !window.OpenVibeTimeline) return null;
        barEl.dataset.ovvTimelineMounted = '1';
        // Served in a hidden fold after the player wrap (#767), or inside the wrap.
        const fold = barEl.closest('.ovv-timeline-fold');
        const framesUrl = ctx.data.framesUrl || '';
        const chapterList = o.chapters === false ? [] : ctx.data.chapters || [];
        let tl = null;
        // The snapshot's answer (OVSeekPreview): ranges, gaps, markers, broadcast, and its pictures.
        const snap = {};
        let pictures = null, preview = null, epoch = null;
        let showChapter = null, chapterStops = [];
        let placed = false, styleWait = false, gone = false;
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
            // Inside the Shared player, so it covers fullscreen too.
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
            ranges: snap.ranges || [{ from: 0, to: durationMs }],
            liveEdge: durationMs,
            windowEnd: durationMs,
            ...(snap.gaps && snap.gaps.length ? { gaps: snap.gaps } : {}),
            ...(snap.broadcast ? { broadcast: snap.broadcast } : {}),
            markers: snap.markers || [],
            ...(chapterList.length ? { chapters: chapterList } : {}),
            ...(pictures && mayShowStoryboard(wrap) ? pictures : {}),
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
            if (gone || !durationMs || barEl.dataset.ovvTimelineState === 'basic') return;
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

        // One look at the snapshot per gate decision. Its ranges, gaps and markers are time, read whatever the
        // gate says; its storyboard and sheets are pictures, asked for only while this player may show them: a
        // closed gate answers the storyboard with nothing, aborts one in flight, and decodes no sheet.
        function look() {
            if (preview) preview.stop();
            if (epoch) epoch.abort();
            preview = null;
            if (!framesUrl || !window.OVSeekPreview || gone) return;
            const mine = epoch = new AbortController();
            const open = mayShowStoryboard(wrap);
            const allowed = () => open && epoch === mine && barEl.isConnected && mayShowStoryboard(wrap);
            preview = window.OVSeekPreview.load(framesUrl, {
                fetch: (url, init) => (url === framesUrl ? fetch(url, init)
                    : allowed() ? fetch(url, { ...init, signal: mine.signal })
                        : Promise.resolve({ ok: true, text: async () => '' })),
                Image: function GatedImage() { return allowed() ? new Image() : {}; },
                onChange: (r) => {
                    if (epoch !== mine) return;
                    for (const k of ['ranges', 'gaps', 'markers', 'broadcast']) if (r[k]) snap[k] = r[k];
                    if (r.frames || r.thumbs) pictures = { ...(r.frames ? { frames: r.frames } : {}), ...(r.thumbs ? { thumbs: r.thumbs } : {}) };
                    ensureTl();
                },
            });
        }

        let previewAllowed;
        function syncGate() {
            const allowed = mayShowStoryboard(wrap);
            if (allowed === previewAllowed) return;
            previewAllowed = allowed;
            barEl.classList.toggle('is-storyboard-covered', !allowed);
            if (!allowed) {
                // setTimeline controls the next gesture, not an already-open preview.
                const thumb = barEl.querySelector('.ovtl-thumb');
                if (thumb) { thumb.style.removeProperty('background-image'); thumb.classList.add('is-empty'); }
            }
            // Every decision starts a new look (look() stops the last one and aborts its picture requests). A closed
            // one still reads the time: a snapshot still on its way, or between a failed answer and its retry, when
            // the gate closed would otherwise never put its ranges, gaps and markers on the bar.
            look();
            ensureTl();
        }

        video.addEventListener('loadedmetadata', ensureTl);
        video.addEventListener('durationchange', ensureTl);
        syncGate();
        let watch = null;
        if (wrap && typeof MutationObserver === 'function') {
            watch = new MutationObserver(syncGate);
            watch.observe(wrap, { attributes: true, attributeFilter: ['data-ov-labels', 'data-ov-labels-state', 'data-ov-gate', 'data-ov-gate-state'] });
        }
        return { api: { get timeline() { return tl; } }, destroy() {
            gone = true;
            if (watch) watch.disconnect();
            if (preview) preview.stop();
            if (epoch) epoch.abort();
            if (tl) tl.destroy();
        } };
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

    /** One player per watch wrap: a clip page's is preset clip, every other is recording. */
    function create(video) {
        const wrap = video.closest('.ovv-player-wrap');
        if (!wrap || video.__ovvPlayer) return;
        const next = wrap.nextElementSibling;
        const bar = wrap.querySelector('[data-ovv-timeline]') || (next && next.matches('.ovv-timeline-fold') ? next.querySelector('[data-ovv-timeline]') : null);
        // Its captions part is video-prefs.js's (it attaches once a track has cues); its timeline part is the one below.
        video.__ovvPlayer = window.OVPlayer.create(wrap, {
            preset: wrap.closest('.ovv-watch--clip') ? 'clip' : 'recording',
            controls: { timeline: !!bar },
            data: bar ? { bar, framesUrl: bar.getAttribute('data-ovv-frames-url') || '', chapters: chaptersOf(bar) } : {},
        });
    }
    const mountAll = () => {
        bindFolds();
        if (!window.OVPlayer) return;   // the Shared player's own scrubber stays
        window.OVPlayer.use('timeline', { files: ['ov-seek-preview.js', 'ov-timeline.js'], mount: mountTimeline });
        document.querySelectorAll('.ovv-player-wrap video[data-ov-player]').forEach(create);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountAll, { once: true });
    else mountAll();
})();
