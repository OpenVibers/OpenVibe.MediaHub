/*
 * Video's cards and the one shared moving preview (openvibe-shared ov-card-preview.js, the owner's ask 57: one preview
 * everywhere, not one per site). The shared file does the playing; this file only:
 *   - names the vendored hls.js (data-hls-src on this script) for a live card's DVR playlist, before or after the shared
 *     file loads (it reads OVCardPreview.hlsSrc when a live card first plays);
 *   - counts a playing preview as a preview view (OpenVibeViews.preview), from the ov:card-preview event, as
 *     OpenVibe.Live does: the seconds the muted preview really played on a card that carries data-ov-view.
 */
(function () {
    'use strict';
    if (window.__ovvCards) return;
    window.__ovvCards = true;
    const me = document.currentScript;
    const hls = me && me.getAttribute('data-hls-src');
    if (hls && /^\/(?!\/)/.test(hls)) {
        const pv = window.OVCardPreview;
        if (pv && pv.stop) pv.hlsSrc = hls;
        else window.OVCardPreview = Object.assign(pv || {}, { hlsSrc: hls });
    }

    const refOf = (card) => {
        const m = /^([a-z]{1,20}):([a-z]{1,20}):([0-9]{1,15})$/.exec((card && card.getAttribute && card.getAttribute('data-ov-view')) || '');
        return m ? { service: m[1], kind: m[2], id: m[3] } : null;
    };
    // Only a looping preview that jumps from near its end to near its start came round: any other step back is a seek, and
    // played nothing (Live's card-preview-live.js counts by the same rule).
    const wrapped = (video, prev, t) => {
        const dur = Number(video.duration);
        if (!video.loop || video.paused || !Number.isFinite(dur) || dur <= 0) return false;
        const slack = Math.min(1, Math.max(0.25, dur * 0.2));
        return prev >= dur - slack && t <= slack;
    };
    let cur = null;   // { card, video, views, last, onTime }
    function end() {
        const c = cur;
        cur = null;
        if (!c) return;
        c.video.removeEventListener('timeupdate', c.onTime);
        if (c.views) { try { c.views.stop(); } catch (e) { /* counting is optional */ } }
    }
    document.addEventListener('ov:card-preview', (e) => {
        const card = e.target, d = e.detail || {};
        if (!d.on) { if (cur && cur.card === card) end(); return; }
        end();
        const video = d.video, ref = refOf(card), api = window.OpenVibeViews;
        if (!video || !ref || !api || typeof api.preview !== 'function') return;
        const c = { card, video, views: null, last: 0, onTime: null };
        c.onTime = () => {
            if (cur !== c) return;
            const t = Number(video.currentTime) || 0;
            // A still (Calm, Off, Data: Saver) is a paused video: it never opens a preview view.
            if (!c.views) {
                if (video.paused || video.seeking) return;
                const dur = Number(video.duration);
                c.views = api.preview(ref, Number.isFinite(dur) && dur > 0 ? dur : undefined);
            }
            let delta = t - c.last;
            if (delta < 0) delta = wrapped(video, c.last, t) ? t : 0;   // a loop came round: the new lap's seconds
            else if (delta > 2 || video.seeking) delta = 0;   // a jump, not played time
            c.last = t;
            if (delta > 0) { try { c.views.tick(delta); } catch (x) { /* counting is optional */ } }
        };
        video.addEventListener('timeupdate', c.onTime);
        cur = c;
    });
    window.addEventListener('pagehide', end);
})();
