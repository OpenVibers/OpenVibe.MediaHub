/* vod-stage.js — a robot's stage game, played over its stream's recording (Maticus, 12-04: "stage games are missing
 * from VODs").
 *
 * OpenVibe.Bot keeps a running game on tape (its server/stage/tape.js); OpenVibe.Live's VOD answer names the tape's
 * player and how the video's seconds map to the time it was live: stage_tape { url, segments: [{ from, to, at }] }
 * (MediaHub server/video/pages.js stageTag puts it beside the player as a JSON block). This file frames the player
 * over the video (see-through, taps pass through to the player) and tells it, a few times a second and at once on a
 * seek, a pause or a speed change:
 *   { type: 'ov-stage-time', at: <epoch ms the video shows>, playing, rate }   and   { type: 'ov-bot-video', width, height }
 * Outside every segment it sends at: 0 (nothing on tape then), so the game hides between parts.
 *
 * The pure mapping is exported (window.VodStage / module.exports) for tests: tapeTimeAt(segments, t).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
    root.VodStage = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const TICK_MS = 250;

    /** The epoch ms the video shows at second `t`, or 0 outside every segment ([from, to); an open `to` runs on). */
    function tapeTimeAt(segments, t) {
        if (!Array.isArray(segments) || !Number.isFinite(t)) return 0;
        for (const s of segments) {
            const from = Number(s && s.from); const to = s && s.to != null ? Number(s.to) : Infinity; const at = Number(s && s.at);
            if (Number.isFinite(from) && Number.isFinite(at) && t >= from && t < to) return Math.round(at + (t - from) * 1000);
        }
        return 0;
    }

    /** Put the stage over `main` (the page's video[data-ovv-video]); null without a tape. */
    function attach(main, options) {
        const o = options || {};
        if (!main || typeof document === 'undefined') return null;
        let tape = o.data;
        if (!tape) {
            const holder = document.querySelector('[data-ovv-stage]');
            try { tape = holder ? JSON.parse(holder.textContent) : null; } catch (e) { tape = null; }
        }
        if (!tape || typeof tape.url !== 'string' || !Array.isArray(tape.segments) || !tape.segments.length) return null;
        let origin;
        try { origin = new URL(tape.url).origin; } catch (e) { return null; }
        const host = o.root || main.closest('.ov-player') || main.parentNode;
        if (!host) return null;
        const frame = document.createElement('iframe');
        frame.className = 'ovv-stage-tape';
        frame.title = 'The stream\'s game, played over the recording';
        frame.src = tape.url;
        frame.setAttribute('tabindex', '-1');
        frame.setAttribute('aria-hidden', 'true');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        // Above the picture, under the player's own controls (they come later in the frame) where it can.
        const after = main.nextSibling;
        if (main.parentNode === host) host.insertBefore(frame, after); else host.appendChild(frame);

        const post = function (msg) { try { if (frame.contentWindow) frame.contentWindow.postMessage(msg, origin); } catch (e) { /* not loaded yet */ } };
        const shape = function () { if (main.videoWidth && main.videoHeight) post({ type: 'ov-bot-video', width: main.videoWidth, height: main.videoHeight }); };
        const tell = function () {
            post({ type: 'ov-stage-time', at: tapeTimeAt(tape.segments, Number(main.currentTime)), playing: !main.paused && !main.ended && main.readyState >= 2, rate: main.playbackRate || 1 });
        };
        ['play', 'playing', 'pause', 'seeked', 'seeking', 'ratechange', 'waiting', 'ended'].forEach(function (ev) { main.addEventListener(ev, tell); });
        main.addEventListener('loadedmetadata', shape);
        main.addEventListener('resize', shape);
        const onMessage = function (e) {
            if (e.origin !== origin || e.source !== frame.contentWindow) return;
            if (e.data && e.data.type === 'ov-stage-tape-ready') { shape(); tell(); }
        };
        window.addEventListener('message', onMessage);
        const timer = setInterval(function () { if (!main.paused) tell(); }, TICK_MS);
        return {
            frame: frame,
            destroy: function () { clearInterval(timer); window.removeEventListener('message', onMessage); frame.remove(); },
        };
    }

    return { attach: attach, tapeTimeAt: tapeTimeAt };
});
