'use strict';
/**
 * "Use my public posts for AI training" (OpenVibe.Network) on OpenVibe.Pics. When a picture's uploader turned it off,
 * the picture's page (/i/<slug>), their album pages (/a/<slug>) and the picture's files (/i/<slug>.<ext>, its sizes
 * /i/<slug>/w/…, its thumbnail) say no to AI training: X-Robots-Tag noai, noimageai, and the same words in the page's
 * robots meta (openvibe-shared shell.page({ train: false })). Nothing is hidden or noindexed: a published picture stays
 * `index, follow`, in the gallery and in the sitemap. /llms-full.txt names no picture at all.
 *
 * The reader is openvibe-sdk/ai-training: one kept answer per person, the newest revision from a check or an event, so
 * a late or repeated event changes nothing, and it fails closed (Network down, a timeout, no token: off).
 *
 *   page   mayTrain(owner): may wait for one Network check (one per person at a time, kept for 5 minutes)
 *   file   mayTrain(owner, { wait: false }): only the answer already kept. While a check is on its way (a person not
 *          known yet, or the 5-minute recheck) the last answer stands, and with none it is off; a file never waits.
 *   event  applyEvent(network.ai_training.changed@1), from POST /internal/events (server/account.js)
 *
 * owner is the row's owner (`user:usr_…`), or null for a signed-out upload (nobody's switch: unchanged).
 *
 * Off unless MEDIAHUB_PICS_AI_TRAINING_SIGNALS=1. Grant: media-hub network.ai_training.read, audience
 * openvibe.network. Off, nothing changes and Network is never asked.
 */
const { createAiTraining } = require('openvibe-sdk/ai-training');
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const EVENT_TYPE = 'network.ai_training.changed';
const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_PEOPLE = 50_000;

// A kept answer settles in microtasks; a Network check needs I/O, so it is still on its way at the next turn.
const NOT_YET = Symbol('not yet');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve, NOT_YET));

/** The Network subject a row's owner names, null for nobody, undefined for an owner that is not a person we can read. */
function subjectOf(owner) {
    if (owner == null || owner === '') return null;
    const m = /^user:(.+)$/.exec(String(owner));
    return m && USER.test(m[1]) ? m[1] : undefined;
}

function createPicsAiTraining({ config, fetchImpl = globalThis.fetch, log = console, now } = {}) {
    const enabled = Boolean(config.pics && config.pics.aiTrainingSignals);
    if (!enabled) {
        return { enabled, EVENT_TYPE, mayTrain: async () => true, applyEvent: () => 'off' };
    }
    const tokens = config.oauth.clientSecret ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'network.ai_training.read', fetch: fetchImpl,
    }) : null;
    // No service secret: no token, so the reader answers off for every person (it fails closed).
    const newReader = () => createAiTraining({
        networkUrl: config.networkInternalUrl, fetch: fetchImpl, log, ...(now ? { now } : {}),
        token: () => (tokens ? tokens.getToken() : null),
    });
    const reader = newReader();
    // Keep only decisions for overlapping Markdown reads, not a second long-lived preference cache.
    const twinReads = new Set();
    function remember(read, subject, decision) {
        if (!read.subjects.has(subject) || !decision) return;
        const old = read.seen.get(subject);
        if (!old || decision.revision > old.revision || (decision.revision === old.revision && decision.useForTraining === false)) read.seen.set(subject, decision);
    }
    const inflight = new Map();   // subject -> the one check on its way for them
    // subject -> what the reader last answered, for files while a recheck is on its way. An applied "off" event moves
    // it at once; an "on" comes only from the reader's own answer.
    const lastSaid = new Map();
    function said(subject, yes) {
        lastSaid.delete(subject);
        lastSaid.set(subject, yes);
        while (lastSaid.size > MAX_PEOPLE) lastSaid.delete(lastSaid.keys().next().value);
    }
    function ask(subject) {
        let p = inflight.get(subject);
        if (!p) {
            p = reader.allowed(subject).catch(() => false).then((yes) => { said(subject, yes === true); return yes === true; })
                .finally(() => { if (inflight.get(subject) === p) inflight.delete(subject); });
            inflight.set(subject, p);
        }
        return p;
    }

    /** May this owner's pictures be used for AI training? True for nobody's (a signed-out upload). */
    async function mayTrain(owner, { wait = true } = {}) {
        const subject = subjectOf(owner);
        if (subject === null) return true;
        if (subject === undefined) return false;
        const p = ask(subject);
        if (wait) return p;
        const got = await Promise.race([p, nextTurn()]);
        return got === NOT_YET ? lastSaid.get(subject) === true : got === true;
    }

    /** Fresh decision for all the people on one open Markdown gallery page. Anonymous pictures keep their existing policy. */
    async function trainable(owners) {
        if (!enabled) return new Set(owners);
        const subjects = [...new Set(owners.map(subjectOf).filter(s => typeof s === 'string'))];
        let yes = new Set();
        if (subjects.length) {
            // The SDK's ordinary reader retains its last answer on a failed refresh. That is right for a
            // picture's file, but not for a new open training feed. Use a fresh instance of the same reader:
            // an unsuccessful check cannot return a previously kept yes.
            const read = { subjects: new Set(subjects), seen: new Map() };
            for (const subject of subjects) remember(read, subject, reader.known(subject));
            twinReads.add(read);
            const fresh = newReader();
            try {
                const allowed = await fresh.filter(subjects, { refresh: true });
                for (const subject of subjects) {
                    remember(read, subject, reader.known(subject));
                    const current = fresh.known(subject);
                    remember(read, subject, current);
                    if (current) for (const other of twinReads) if (other !== read) remember(other, subject, current);
                }
                yes = new Set(allowed.filter(subject => {
                    const seen = read.seen.get(subject), current = fresh.known(subject);
                    return current && seen && current.revision === seen.revision && seen.useForTraining === true;
                }));
            } catch { /* no fresh answer: leave those people out */ }
            finally { twinReads.delete(read); }
        }
        return new Set(owners.filter(owner => { const subject = subjectOf(owner); return subject === null || (typeof subject === 'string' && yes.has(subject)); }));
    }

    /** Apply a verified Events delivery. → 'applied' | 'stale' | 'invalid'. */
    function applyEvent(event) {
        const outcome = reader.onEvent(event);
        const p = event && typeof event === 'object' && event.payload && typeof event.payload === 'object' ? event.payload : {};
        if (outcome === 'applied') {
            if (p.use_for_training === false) said(p.subject_id, false);
            for (const read of twinReads) remember(read, p.subject_id, reader.known(p.subject_id));
        }
        return outcome;
    }

    return { enabled, EVENT_TYPE, mayTrain, trainable, applyEvent };
}

/** A file's X-Robots-Tag: the route's own (noindex), with noai, noimageai added when the uploader said no. */
const robots = (base, train) => (train ? base : require('openvibe-shared/seo').noAi(base));

module.exports = { createPicsAiTraining, subjectOf, robots, EVENT_TYPE };
