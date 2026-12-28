/* OpenVibe.Video — player preferences on the watch/clip player (M25): OVPlayerPrefs (openvibe-shared)
 * applied to the <video> and watched both ways — a choice made here (volume, mute, quality, captions) is the
 * choice on the next video and, signed in, on every site. The speed and the captions are the one player's prefs and
 * captions parts (ov-player-core.js), both Video's own, below; without ov-player-core.js they mount here directly.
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
        applyQuality(video);
    }

    function mount(video) {
        if (video._ovvPrefs) return;
        video._ovvPrefs = true;
        const wrap = video.closest('.ovv-player-wrap') || video.parentElement;
        apply(video);
        // ov-player-core.js did not load (video-timeline.js builds no player): the same parts, on the video itself.
        if (!window.OVPlayer) { speedPart({ media: video }); captionsPart({ media: video, box: wrap, player: null }); }
        window.OVPlayerPrefs.on((k) => {
            if (k === 'volume' || k === 'mute' || k === 'quality') apply(video);
            // A speed chosen on another tab or site (the speed part applies it once, at the start).
            if (k === 'rate' && Math.abs((video.playbackRate || 1) - window.OVPlayerPrefs.get('rate')) > 0.01) video.playbackRate = window.OVPlayerPrefs.get('rate');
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
    }

    // The one player's prefs part on this page: the saved speed applies at the start, and only a speed the person
    // picks is stored. Applying a saved speed (or one adopted from another tab or the account) fires ratechange too;
    // storing that again would stamp the old value as the newest choice, so a newer speed chosen on another device
    // would lose to it when the account's copy arrives, and be overwritten there. Shared's own part (4.565.0) does.
    function speedPart(ctx) {
        const video = ctx.media, prefs = window.OVPlayerPrefs;
        try {
            const r = prefs.get('rate');
            if (Math.abs((video.playbackRate || 1) - r) > 0.01) video.playbackRate = r;
        } catch { /* */ }
        const onRate = () => {
            const r = video.playbackRate;
            if (Math.abs(r * 4 - Math.round(r * 4)) < 0.01 && Math.abs(prefs.get('rate') - r) > 0.01) prefs.set('rate', r);
        };
        video.addEventListener('ratechange', onRate);
        return () => video.removeEventListener('ratechange', onRate);
    }

    // The one player's captions part on this page (OVPlayer.create in video-timeline.js): the shared ov-captions
    // renderer on the player, attached once a track has real cues, and given the same renderer when another track
    // loads. Empty, failed or not-yet-loaded tracks draw no layer and no CC button. Every captions/subtitles
    // TextTrack counts, not only <track> elements: an in-band (HLS) or script-added track has no element but real cues.
    function captionsPart(ctx) {
        const video = ctx.media, wrap = ctx.box, offs = [];
        const on = (t, type, f) => { t.addEventListener(type, f); offs.push(() => t.removeEventListener(type, f)); };
        let captions = null, observer = null;
        let shownKey = '';
        const watched = new WeakSet();
        const refreshCaptions = () => {
            if (!window.OVCaptions || !wrap) return;
            const tracks = [];
            const nodes = [...video.querySelectorAll('track')];
            for (const track of video.textTracks || []) {
                if (track.kind !== 'captions' && track.kind !== 'subtitles') continue;
                if (!watched.has(track)) {
                    watched.add(track);
                    const node = nodes.find((n) => n.track === track);
                    if (node) on(node, 'load', refreshCaptions);
                    // Cues added later (an in-band track fills as it plays).
                    on(track, 'cuechange', refreshCaptions);
                    // Setting mode hidden requests the cues without creating a
                    // second native caption layer over Shared's controls.
                    try { if (track.mode !== 'hidden') track.mode = 'hidden'; } catch { /* */ }
                }
                const cues = [];
                try {
                    for (const c of track.cues || []) {
                        const text = String(c.text || '').replace(/<[^>]+>/g, '').trim();
                        if (text) cues.push({ from: c.startTime * 1000, to: c.endTime * 1000, text });
                    }
                } catch { /* not loaded yet */ }
                if (cues.length) tracks.push({ lang: track.language || 'und', label: track.label || 'Captions', cues });
            }
            if (!tracks.length) return;
            // cuechange fires on every cue boundary: rebuild only when the cues changed.
            const key = JSON.stringify(tracks);
            if (key === shownKey) return;
            shownKey = key;
            if (captions) captions.setTracks(tracks);
            else {
                captions = window.OVCaptions.attach(ctx.player || wrap, { video, tracks });
                const lines = captions && captions.element.querySelector('.ovc-lines');
                if (lines && typeof ResizeObserver === 'function') {
                    const measure = function () {
                        const padding = parseFloat(getComputedStyle(lines).paddingBottom) || 0;
                        const height = Math.max(0, Math.ceil(lines.offsetHeight - padding));
                        if (wrap.style.getPropertyValue('--ovv-caption-space') !== height + 'px') wrap.style.setProperty('--ovv-caption-space', height + 'px');
                        const controls = parseFloat(getComputedStyle(wrap).getPropertyValue('--ovv-controls-space')) || 84;
                        const centreSize = wrap.clientWidth <= 600 ? 44 : 68;
                        // The small picture can be almost all caption text.
                        // Keep the bar's Play, but don't paint the redundant
                        // centre Play on top of it when there is no safe room.
                        const full = height > 0 && wrap.clientHeight - controls - height < centreSize + 8;
                        if (full && document.activeElement === wrap.querySelector('.ov-player-big')) {
                            const play = wrap.querySelector('.ov-player-play');
                            if (play) play.focus({ preventScroll: true });
                        }
                        wrap.classList.toggle('ovv-captions-fill-picture', full);
                    };
                    observer = new ResizeObserver(function () {
                        if (!wrap.isConnected) { observer.disconnect(); return; }
                        measure();
                    });
                    observer.observe(lines);
                    observer.observe(wrap);
                    measure();
                }
            }
        };
        on(video, 'loadedmetadata', refreshCaptions);
        try { if (video.textTracks) on(video.textTracks, 'addtrack', refreshCaptions); } catch { /* */ }
        refreshCaptions();
        return { api: { get captions() { return captions; } }, destroy() {
            offs.splice(0).forEach((off) => off());
            if (observer) observer.disconnect();
            if (captions) captions.destroy();
        } };
    }
    if (window.OVPlayer) window.OVPlayer.use('prefs', { files: ['player-prefs.js'], mount: speedPart });
    if (window.OVPlayer) window.OVPlayer.use('captions', { files: ['player-prefs.js', 'ov-captions.js'], mount: captionsPart });

    function init() {
        document.querySelectorAll('video[data-ov-player]').forEach(mount);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
