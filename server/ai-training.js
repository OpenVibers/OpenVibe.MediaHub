'use strict';
/**
 * A person's "Use my public posts for AI training" switch (OpenVibe.Network), for the OpenVibe.Video pages about them:
 * the watch page of their stream recording, clip or upload (/watch?v=…, /v/:id, /c/:id, /u/:id), its Markdown twin,
 * and their own page /@name. Off means the page says noai, noimageai (robots meta and X-Robots-Tag) and its twin says
 * ai-train=no (openvibe-shared 4.505.0 `train: false`, docs/agent-layer.md "No AI training, per person"). The pages
 * stay public and indexed: this never adds noindex.
 *
 *   trainNow(subjects)  → undefined while MEDIAHUB_AI_TRAINING_SIGNALS is not on (pages say nothing new), else true
 *                         only when every person named is known to have the switch on. At once, from the answer kept
 *                         here: a page never waits on Network. A person not known yet is off and is asked in the
 *                         background, one read per person at a time. No person (an owner lookup that failed, a row
 *                         with no Network subject) is off too.
 *   trainable(subjects) → a Set of the people who may be trained on, asked again right now; /llms.txt,
 *                         /llms-full.txt, /feed.xml and /feed.atom leave out every item with a person not in it (the
 *                         contract: open feeds leave them out). Not the JSON site feed /api/v1/feed/public: Network
 *                         builds the people-facing OpenVibe feed from it, and a `withdrawn` entry there deletes the
 *                         card for every viewer.
 *   onEvent(event)      network.ai_training.changed@1 from POST /internal/events (server/account.js apply, beside Pics'
 *                       reader through eachAiTraining)
 *
 * The reader is openvibe-sdk/ai-training (its header is the guide): the newest revision wins, so a late or repeated
 * event changes nothing; a failed read keeps what it knew; a person it cannot read is off. Its token is this service's
 * client-credentials token for audience openvibe.network with Network's grant network.ai_training.read (OAuth client
 * media-hub). Without OV_OAUTH_CLIENT_SECRET, or while Network does not answer, everybody it does not know is off.
 *
 * `kept` holds what the last finished read said per person; a page says yes only when it said yes and the reader's
 * newest answer (shared with /llms-full.txt and the events) is still on. An event that
 * changed something drops the person's kept answer at once (so an "off" wins on the next page) and asks the reader
 * again, so an "on" is believed only once the reader itself answers it. A read that was on its way when the event
 * came reads the reader's newest answer only after Network replied, so it cannot bring the older one back.
 */
const { createAiTraining } = require('openvibe-sdk/ai-training');
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_KEPT = 50_000;
const EVENT_TYPE = 'network.ai_training.changed';

/** MEDIAHUB_AI_TRAINING_SIGNALS=on turns it on; anything else (unset by default) leaves every page as it was. */
const enabledIn = (env) => String((env || {}).MEDIAHUB_AI_TRAINING_SIGNALS || '').trim().toLowerCase() === 'on';

function createAiTrainingSignals({ config, fetchImpl = globalThis.fetch, log = console, enabled = false, reader: given = null, now } = {}) {
    let reader = given;
    const kept = new Map();      // subject → boolean, oldest first
    const reading = new Map();   // subject → its read on its way

    function getReader() {
        if (reader) return reader;
        const network = String(config.networkInternalUrl).replace(/\/+$/, '');
        let tokens = null;
        reader = createAiTraining({
            networkUrl: network,
            fetch: fetchImpl,
            log,
            ...(now ? { now } : {}),
            token: async () => {
                if (!config.oauth.clientSecret) throw new Error('OV_OAUTH_CLIENT_SECRET is not set');
                if (!tokens) {
                    tokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
                        audience: 'openvibe.network', scope: 'network.ai_training.read', fetch: fetchImpl });
                }
                return tokens.getToken();
            },
        });
        return reader;
    }

    /** Ask the reader behind the page (it calls Network only when it has to); one read per person at a time. */
    function refresh(subject) {
        if (reading.has(subject)) return;
        const read = Promise.resolve().then(() => getReader().allowed(subject)).then((on) => {
            kept.delete(subject);
            kept.set(subject, on === true);
            while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
        }, () => { kept.delete(subject); }).finally(() => reading.delete(subject));
        reading.set(subject, read);
    }

    /** Resolves once the reads behind the pages that are on their way now are done (tests wait on it, not a clock). */
    const idle = () => Promise.all([...reading.values()]).then(() => undefined);

    /**
     * A kept "yes" counts only while the reader's newest answer for the person is still on: the reader is shared with
     * /llms-full.txt and the events, so a "no" it learned anywhere (a feed refresh, then a same-revision event that is
     * 'stale') wins on the next page at once. A reader that no longer knows the person: no.
     */
    function newestOn(subject) {
        if (kept.get(subject) !== true) return false;
        const had = getReader().known(subject);
        return !!had && had.useForTraining === true;
    }

    // A file or Search document just carries the already-kept answer; it never starts a new read.
    function trainKept(subjects) {
        if (!enabled) return undefined;
        const list = [].concat(subjects);
        if (!list.length || !list.every((s) => typeof s === 'string' && SUBJECT_RE.test(s))) return false;
        return list.every((subject) => newestOn(subject));
    }

    function trainNow(subjects) {
        if (!enabled) return undefined;
        const list = [].concat(subjects);
        if (!list.length || !list.every((s) => typeof s === 'string' && SUBJECT_RE.test(s))) return false;
        for (const subject of list) refresh(subject);
        return list.every((subject) => newestOn(subject));
    }

    /**
     * Right before an open feed is built: of these people, the ones who may be
     * trained on, asked again now ({ refresh: true }). → a Set. Every doubt (a failed read, a reader that throws, a
     * subject that is not a Network user id) leaves the person out. Callers ask only while `enabled`.
     */
    async function trainable(subjects) {
        const list = [...new Set([].concat(subjects).filter((s) => typeof s === 'string' && SUBJECT_RE.test(s)))];
        if (!enabled || !list.length) return new Set();
        let yes;
        try { yes = new Set(await getReader().filter(list, { refresh: true })); } catch { return new Set(); }
        // The pages share what the feed just learned: a person it left out loses a kept "yes" now.
        for (const subject of list) if (!yes.has(subject)) kept.delete(subject);
        return yes;
    }

    /** → 'applied' | 'stale' | 'invalid' | 'off' (the outcome server/pics/ai-training.js gives while it is off) */
    function onEvent(event) {
        if (!enabled) return 'off';
        const out = getReader().onEvent(event);
        const subject = event && event.payload && event.payload.subject_id;
        if (out === 'applied' && typeof subject === 'string' && SUBJECT_RE.test(subject)) { kept.delete(subject); refresh(subject); }
        return out;
    }

    return { enabled, trainNow, trainKept, trainable, onEvent, applyEvent: onEvent, idle };
}

/**
 * One network.ai_training.changed for every reader that is on (Video's here, Pics' in server/pics/ai-training.js); each
 * keeps its own newest revision, so each is told. This is the `aiTraining` server/account.js takes.
 * → 'off' when none is on; else 'applied' when any applied it, 'stale' when any already had it, else what the first said.
 */
function eachAiTraining(...readers) {
    const on = readers.filter((r) => r && r.enabled);
    return {
        enabled: on.length > 0,
        applyEvent(event) {
            const outs = on.map((r) => r.applyEvent(event));
            if (!outs.length) return 'off';
            for (const o of ['applied', 'stale']) if (outs.includes(o)) return o;
            return outs[0];
        },
    };
}

/** A video upload's owner column (`user:usr_…`) → its Network subject, or null. */
const ownerSubject = (owner) => {
    const s = String(owner || '');
    return s.startsWith('user:') && SUBJECT_RE.test(s.slice(5)) ? s.slice(5) : null;
};

/** Subjects for the three public video-card kinds, matching the existing full-text feed's choice.
 * The Live list and content feed name the auto-generated flag differently. A missing owner stays unknown.
 */
function videoPeople(item, kind) {
    if (!item || typeof item !== 'object') return [null];
    if (kind === 'upload') return [ownerSubject(item.owner)];
    if (kind === 'vod') return [item.creator_subject_id || null];
    return item.ai === true || item.auto_generated === true ? [item.channel_subject_id || null]
        : [item.creator_subject_id || null, item.channel_subject_id || null];
}

/** A single public-feed build, using the existing batched, fresh choice reader. No content or account state is written.
 * Every card needs every named person's yes; missing/unknown people are not a yes. While the switch is off,
 * return the original rows unchanged and never ask the reader.
 */
async function filterTrainingRows(aiTraining, rows, peopleOf) {
    if (!aiTraining || !aiTraining.enabled || !rows.length) return rows;
    const people = rows.map(peopleOf);
    const subjects = [...new Set(people.flat().filter((s) => typeof s === 'string' && SUBJECT_RE.test(s)))];
    let yes = new Set();
    if (subjects.length) {
        try { yes = new Set(await aiTraining.trainable(subjects)); } catch { /* leave every unconfirmed card out */ }
    }
    return rows.filter((_, i) => people[i].length && people[i].every(s => s && yes.has(s)));
}

module.exports = { createAiTrainingSignals, eachAiTraining, enabledIn, ownerSubject, videoPeople, filterTrainingRows, EVENT_TYPE };
