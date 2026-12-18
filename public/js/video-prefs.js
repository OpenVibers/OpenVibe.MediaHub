/* OpenVibe.Video — player preferences on the watch/clip player (M25): OVPlayerPrefs (openvibe-shared)
 * applied to the <video> and watched both ways — a choice made here (volume, mute, speed, quality,
 * captions) is the choice on the next video and, signed in, on every site. Captions render through
 * ov-captions on the video's own captions track when it has one.
 */
(function () {
    'use strict';
    if (!window.OVPlayerPrefs) return;

    // The saved quality is a height cap: pick the best eligible level at or under it, whichever order the
    // manifest lists them in (a <secret:10> one starts at the top rendition). No level fits under the cap:
    // leave the player on auto rather than forcing the first (highest) one.
    function applyQuality(video) {
        const h = video._ovvHls;
        if (!h || !h.levels || !h.levels.length) return;
        const q = window.OVPlayerPrefs.get('quality');
        if (q === 'auto') { h.currentLevel = -1; return; }
        let best = -1;
        h.levels.forEach((l, i) => {
            const lh = Number(l.height) || 0;
            if (!lh || lh > q) return;
            if (best < 0) { best = i; return; }
            const bh = Number(h.levels[best].height) || 0;
            if (lh > bh || (lh === bh && (Number(l.bitrate) || 0) > (Number(h.levels[best].bitrate) || 0))) best = i;
        });
        h.currentLevel = best;
    }

    function apply(video) {
        try { video.volume = window.OVPlayerPrefs.get('volume'); } catch { /* */ }
        try { video.muted = !!window.OVPlayerPrefs.get('mute'); } catch { /* */ }
        try {
            const r = window.OVPlayerPrefs.get('rate');
            if (Math.abs((video.playbackRate || 1) - r) > 0.01) video.playbackRate = r;
        } catch { /* */ }
        applyQuality(video);
    }

    function mount(video) {
        if (video._ovvPrefs) return;
        video._ovvPrefs = true;
        const wrap = video.closest('.ovv-player-wrap') || video.parentElement;
        apply(video);
        window.OVPlayerPrefs.on((k) => {
            if (k === 'volume' || k === 'mute' || k === 'rate' || k === 'quality') apply(video);
        });
        // Native controls write back (debounced; only real differences stamp a change).
        let volTimer = 0;
        video.addEventListener('volumechange', () => {
            clearTimeout(volTimer);
            volTimer = setTimeout(() => {
                if (Math.abs(window.OVPlayerPrefs.get('volume') - video.volume) > 0.005) window.OVPlayerPrefs.set('volume', video.volume);
                if (window.OVPlayerPrefs.get('mute') !== !!video.muted) window.OVPlayerPrefs.set('mute', !!video.muted);
            }, 300);
        });
        video.addEventListener('ratechange', () => {
            const r = video.playbackRate;
            if (Math.abs(r * 4 - Math.round(r * 4)) < 0.01 && Math.abs(window.OVPlayerPrefs.get('rate') - r) > 0.01) window.OVPlayerPrefs.set('rate', r);
        });
        // Quality applies whenever HLS shows up — and again when the player is rebuilt around the same
        // <video> (a PIP swap replaces the instance): the watch follows the instance identity, not the
        // first one seen, and stops giving up after 30 s only if no instance ever appeared. (Native HLS
        // has no level API; the pref still stores.)
        let seenHls = null;
        let hlsTries = 0;
        const hlsWatch = setInterval(() => {
            if (!video.isConnected) { clearInterval(hlsWatch); return; }
            const h = video._ovvHls;
            if (h && h !== seenHls) {
                seenHls = h;
                applyQuality(video);
                try {
                    if (window.Hls && !h.__ovvPrefsBound) {
                        h.__ovvPrefsBound = true;
                        h.on(window.Hls.Events.MANIFEST_PARSED, () => { if (video._ovvHls === h) applyQuality(video); });
                    }
                } catch { /* */ }
                return;
            }
            if (!seenHls && ++hlsTries > 60) clearInterval(hlsWatch);
        }, 500);
        // Captions through the shared renderer once the video carries a captions track.
        let capTried = false;
        const tryCaptions = () => {
            if (capTried || !window.OVCaptions || !wrap) return;
            const has = [...(video.textTracks || [])].some((t) => t.kind === 'captions' || t.kind === 'subtitles');
            if (!has) return;
            capTried = true;
            window.OVCaptions.attach(wrap, { video });
        };
        video.addEventListener('loadedmetadata', tryCaptions);
        try { if (video.textTracks) video.textTracks.addEventListener('addtrack', tryCaptions); } catch { /* */ }
        tryCaptions();
    }

    function init() {
        document.querySelectorAll('video[data-ov-player]').forEach(mount);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
