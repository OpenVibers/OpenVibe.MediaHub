/* OpenVibe.Video — player preferences on the watch/clip player (M25): OVPlayerPrefs (openvibe-shared)
 * applied to the <video> and watched both ways — a choice made here (volume, mute, speed, quality,
 * captions) is the choice on the next video and, signed in, on every site. Captions render through
 * ov-captions on the video's own captions track when it has one.
 */
(function () {
    'use strict';
    if (!window.OVPlayerPrefs) return;

    function applyQuality(video) {
        const h = video._ovvHls;
        if (!h || !h.levels || !h.levels.length) return;
        const q = window.OVPlayerPrefs.get('quality');
        if (q === 'auto') { h.currentLevel = -1; return; }
        let best = 0;
        h.levels.forEach((l, i) => {
            if (l.height && l.height <= q && (!h.levels[best] || (h.levels[best].height || 0) < l.height)) best = i;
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
        // Quality applies whenever HLS shows up (native HLS has no level API; the pref still stores).
        let tries = 0;
        const hlsWatch = setInterval(() => {
            if (video._ovvHls) {
                clearInterval(hlsWatch);
                applyQuality(video);
                try { if (window.Hls) video._ovvHls.on(window.Hls.Events.MANIFEST_PARSED, () => applyQuality(video)); } catch { /* */ }
                return;
            }
            if (++tries > 60) clearInterval(hlsWatch);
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
