'use strict';
/**
 * Pin to profile (plan 196): the owner of a public recording, clip or upload pins it as the featured item on their
 * openvibe.network/@name page straight from its watch page. It is the account hub's own setting on Network
 * (OpenVibe.Network#1646): GET /api/auth/profile/featured says whether pins are on, the pin now and what the person may
 * pin; PUT /api/auth/profile { public_page_featured } saves it. Both go as the person (their Network token as a Bearer,
 * through sso.asViewer), so Network alone decides what is theirs; this file never trusts its own idea of ownership.
 *
 * Network keeps the address its feed holds (/watch?v=…, /v/N, /c/N or /u/id), so the item is matched against the
 * person's choices by each address it can have, and the pin sends Network's own spelling back.
 *
 * An unpin is a compare-and-clear, never a plain clear: it sends { public_page_featured: null,
 * public_page_featured_was: <the pin it read> } and Network clears only while the pin is still that one (409 when it is
 * not). It is sent only when Network's GET says it honours that field (conditional_clear: true); a Network that does not
 * would ignore the field and clear a newer pin made in its account hub, so without it this page does not unpin at all.
 *
 * Off until MEDIAHUB_VIDEO_PROFILE_PIN=1. Off, no page shows the button and both routes answer 404.
 */
const { html } = require('../render/html');

const WATCH_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** One comparable spelling of a watch address: host without www, the path, and only ?v= on /watch. */
function addressKey(raw) {
    let u;
    try { u = new URL(String(raw || '')); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    const host = u.host.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    if (path === '/watch') return WATCH_ID_RE.test(u.searchParams.get('v') || '') ? `${host}/watch?v=${u.searchParams.get('v')}` : null;
    return `${host}${path}`;
}

/** Every address Network's feed may hold for this item (Live's videoUrl, MediaHub's feed-source). */
function addressesOf(base, { kind, id, watchId, uploadId }) {
    const root = String(base || '').replace(/\/+$/, '');
    const out = [];
    if (WATCH_ID_RE.test(String(watchId || ''))) out.push(`${root}/watch?v=${watchId}`);
    if (kind === 'vod') out.push(`${root}/v/${id}`);
    if (kind === 'clip') out.push(`${root}/c/${id}`);
    if (kind === 'upload' && uploadId) out.push(`${root}/u/${encodeURIComponent(uploadId)}`);
    return new Set(out.map(addressKey).filter(Boolean));
}

/** The owner's button, hidden until the script hears that this item may be pinned. */
const pinButton = (kind, id) => html`<button class="ovv-btn ovv-pin" type="button" data-ovv-pin="${kind}:${id}" aria-pressed="false" title="Show it first on your profile" hidden><i class="ovg-fill" data-ov-icon="tack" aria-hidden="true"></i> <span class="ovv-pin-w">Pin to profile</span></button>`;

function createProfilePin({ config, fetchImpl }) {
    const doFetch = fetchImpl || globalThis.fetch;
    const network = String(config.networkInternalUrl || config.networkUrl || '').replace(/\/+$/, '');
    const fail = (status) => Object.assign(new Error(`Network answered ${status}`), { status });

    /** { on, pinned, url, current, conditionalClear } for this item, as Network says now. Any failure throws: unknown
     *  is never "not pinned". current is the pin exactly as Network stores it (what a compare-and-clear names). */
    async function state(token, addresses) {
        const res = await doFetch(`${network}/api/auth/profile/featured`, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw fail(res.status);
        const j = await res.json();
        if (!j || typeof j !== 'object' || typeof j.on !== 'boolean' || !Array.isArray(j.choices)) throw fail('a shape it does not know');
        const off = { on: false, pinned: false, url: null, current: null, conditionalClear: false };
        if (!j.on) return off;
        const mine = j.choices.find((c) => c && addresses.has(addressKey(c.url)));
        // The pin now counts even when it is no longer among the newest choices: it can still be unpinned here.
        const pinned = typeof j.current === 'string' && addresses.has(addressKey(j.current));
        if (!mine && !pinned) return off;
        return { on: true, pinned, url: mine ? String(mine.url) : null, current: pinned ? j.current : null, conditionalClear: j.conditional_clear === true };
    }

    async function save(token, body) {
        const res = await doFetch(`${network}/api/auth/profile`, { method: 'PUT', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
        if (!res.ok) throw fail(res.status);
    }

    // Each account's read-and-write also runs one at a time here (one process serves openvibe.video), so two presses
    // from two tabs never send two writes for one read. That alone does not cover Network's own account hub, which
    // writes the same setting: the clear itself carries the pin it read, and Network checks it in the same UPDATE.
    const turns = new Map();
    function inTurn(account, fn) {
        const key = String(account || '');
        const run = (turns.get(key) || Promise.resolve()).then(fn);
        const tail = run.then(() => {}, () => {});
        turns.set(key, tail);
        tail.then(() => { if (turns.get(key) === tail) turns.delete(key); });
        return run;
    }

    /** Pin (on) or unpin this item for this account. Read fresh first, in the account's turn: a second press writes
     *  nothing, and unpin clears only the pin it read, on Network, atomically. A save whose answer was lost (or whose
     *  compare-and-clear found a newer pin) is read back, so the answer is what Network holds. */
    function set(token, addresses, on, account) {
        if (!account) return Promise.reject(fail(400));
        return inTurn(account, () => setNow(token, addresses, on));
    }

    async function setNow(token, addresses, on) {
        const now = await state(token, addresses);
        if (!now.on) throw fail(409);
        if (now.pinned === on) return { on: true, pinned: on };
        if (on && !now.url) throw fail(409);
        // No compare-and-clear on Network: refuse rather than send a clear that could remove a newer pin.
        if (!on && !now.conditionalClear) throw fail(428);
        try { await save(token, on ? { public_page_featured: now.url } : { public_page_featured: null, public_page_featured_was: now.current }); }
        catch (err) {
            const after = await state(token, addresses).catch(() => null);
            if (after && after.on && after.pinned === on) return { on: true, pinned: on };
            // Network's 409 here is "the pin is no longer the one read" (or no longer yours): not saved, read again.
            throw err.status === 409 ? fail(502) : err;
        }
        return { on: true, pinned: on };
    }

    return { state, set };
}

module.exports = { createProfilePin, addressesOf, addressKey, pinButton };
