/* OpenVibe.Video — the shared timeline bar under the watch/clip player (M24, plan-dvr §4):
 * ov-timeline (openvibe-shared) bound to the <video>, so hover previews, touch scrubbing and
 * the seek buttons are the same control as everywhere else. The native controls stay for
 * play/volume/fullscreen; this bar is the seek surface.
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

    function mount(barEl) {
        if (barEl.dataset.ovvTimelineMounted || !window.OpenVibeTimeline) return;
        const wrap = barEl.closest('.ovv-player-wrap');
        const video = (wrap && wrap.querySelector('video[data-ov-player]')) || document.querySelector('video[data-ov-player]');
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
        let serverRanges = null;
        let serverGaps = null;
        let serverMarkers = null;
        let serverBroadcast = null;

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
            const videoEl = wrap.querySelector('video[data-ov-player]');
            if (videoEl && videoEl.nextSibling) wrap.insertBefore(overlay, videoEl.nextSibling);
            else wrap.appendChild(overlay);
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
            ...(framesCache ? { frames: framesCache } : {}),
        });

        function ensureTl() {
            const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0;
            if (!durationMs) return;
            if (!tl) {
                // M29: resume is keyed to the broadcast (the timeline's object id, from its URL), not
                // the part — except a shared ?t= link, which always wins over the remembered place.
                const hasT = /[?&]t=/.test(location.search);
                const bcMatch = /\/timelines\/([^/?#]+)/.exec(framesUrl || '');
                tl = window.OpenVibeTimeline.create(barEl, {
                    mode: 'vod',
                    ...(bcMatch ? { broadcastId: decodeURIComponent(bcMatch[1]) } : {}),
                    timeline: timelineObj(durationMs),
                    ...(hasT ? { position: (video.currentTime || 0) * 1000 } : {}),
                    shareUrl: (atMs) => {
                        const u = new URL(location.href);
                        u.searchParams.set('t', String(Math.round(atMs / 1000)));
                        u.hash = '';
                        return u.toString();
                    },
                    onGapChange: (gap) => { currentGap = gap; ensureOverlay(); paintOverlay(); },
                    onAction: (action, atMs, extra) => {
                        if (action === 'catchup') video.playbackRate = extra ? 1.1 : 1;
                        if (action === 'golive') tl.seek(durationMs, 'button');
                    },
                });
                tl.bindVideo(video, { startMs: 0 });
                if (!hasT && tl.position() > (video.currentTime || 0) * 1000 + 1000 && tl.position() < durationMs - 2000) {
                    try { video.currentTime = tl.position() / 1000; } catch { /* metadata still settling */ }
                }
                video.addEventListener('timeupdate', () => {
                    if (video.playbackRate !== 1 && video.duration && video.currentTime >= video.duration - 0.5) video.playbackRate = 1;
                    if (currentGap) paintOverlay();
                });
            } else {
                tl.setTimeline(timelineObj(durationMs));
            }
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
                    if (frames) framesCache = absolutize(frames, framesUrl);
                    ensureTl();
                    if (retryPending && framesCache && framesCache.status === 'pending') {
                        setTimeout(() => loadFrames(false), 30000);
                    }
                })
                .catch(() => { /* no index yet: the bar stays, previews show the time */ });
        }

        video.addEventListener('loadedmetadata', ensureTl);
        video.addEventListener('durationchange', ensureTl);
        if (video.readyState >= 1) ensureTl();
        loadFrames(true);
    }

    document.querySelectorAll('[data-ovv-timeline]').forEach(mount);
})();
