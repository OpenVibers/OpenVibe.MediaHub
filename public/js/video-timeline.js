/* OpenVibe.Video — the shared timeline bar under the watch/clip player (M24, plan-dvr §4):
 * ov-timeline (openvibe-shared) bound to the <video>, so hover previews, touch scrubbing and
 * the seek buttons are the same control as everywhere else. The native controls stay for
 * play/volume/fullscreen; this bar is the seek surface.
 *
 * Times are elapsed milliseconds on the media object, anchored at the video's own zero, so
 * bindVideo maps currentTime straight across. The frames index (frames-json-format-1217)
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
        let tl = null;
        let framesCache = null;
        let serverRanges = null;

        const timelineObj = (durationMs) => ({
            start: 0,
            ranges: serverRanges && serverRanges.length ? serverRanges : [{ from: 0, to: durationMs }],
            liveEdge: durationMs,
            windowEnd: durationMs,
            markers: [],
            ...(framesCache ? { frames: framesCache } : {}),
        });

        function ensureTl() {
            const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0;
            if (!durationMs) return;
            if (!tl) {
                tl = window.OpenVibeTimeline.create(barEl, {
                    mode: 'vod',
                    timeline: timelineObj(durationMs),
                    position: (video.currentTime || 0) * 1000,
                    shareUrl: (atMs) => {
                        const u = new URL(location.href);
                        u.searchParams.set('t', String(Math.round(atMs / 1000)));
                        u.hash = '';
                        return u.toString();
                    },
                    onAction: (action, atMs, extra) => {
                        if (action === 'catchup') video.playbackRate = extra ? 1.1 : 1;
                        if (action === 'golive') tl.seek(durationMs, 'button');
                    },
                });
                tl.bindVideo(video, { startMs: 0 });
                video.addEventListener('timeupdate', () => {
                    if (video.playbackRate !== 1 && video.duration && video.currentTime >= video.duration - 0.5) video.playbackRate = 1;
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
                    if (Array.isArray(body.ranges) && body.ranges.length) {
                        serverRanges = body.ranges
                            .map((r) => ({ from: +r.from_ms ?? +r.from, to: +r.to_ms ?? +r.to }))
                            .filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from);
                    }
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
