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
 *   trainable(subjects) → a Set of the people who may be trained on, asked again right now; /llms-full.txt leaves out
 *                         every recording or clip with a person not in it (the contract: open feeds leave them out).
 *   onEvent(event)      network.ai_training.changed@1 from POST /internal/events (server/account.js apply)
 *
 * The reader is openvibe-sdk/ai-training (its header is the guide): the newest revision wins, so a late or repeated
 * event changes nothing; a failed read keeps what it knew; a person it cannot read is off. Its token is this service's
 * client-credentials token for audience openvibe.network with Network's grant network.ai_training.read (OAuth client
 * media-hub). Without OV_OAUTH_CLIENT_SECRET, or while Network does not answer, everybody it does not know is off.
 *
 * `kept` holds what the last finished read said per person; a page says yes only when it said yes. An event that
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
    const reading = new Set();   // subjects with a read on its way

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
        reading.add(subject);
        Promise.resolve().then(() => getReader().allowed(subject)).then((on) => {
            kept.delete(subject);
            kept.set(subject, on === true);
            while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
        }, () => { kept.delete(subject); }).finally(() => reading.delete(subject));
    }

    function trainNow(subjects) {
        if (!enabled) return undefined;
        const list = [].concat(subjects);
        if (!list.length || !list.every((s) => typeof s === 'string' && SUBJECT_RE.test(s))) return false;
        for (const subject of list) refresh(subject);
        return list.every((subject) => kept.get(subject) === true);
    }

    /**
     * Right before an open feed for language models is built (/llms-full.txt): of these people, the ones who may be
     * trained on, asked again now ({ refresh: true }). → a Set. Every doubt (a failed read, a reader that throws, a
     * subject that is not a Network user id) leaves the person out. Callers ask only while `enabled`.
     */
    async function trainable(subjects) {
        const list = [...new Set([].concat(subjects).filter((s) => typeof s === 'string' && SUBJECT_RE.test(s)))];
        if (!enabled || !list.length) return new Set();
        try { return new Set(await getReader().filter(list, { refresh: true })); } catch { return new Set(); }
    }

    /** → 'applied' | 'stale' | 'invalid' | 'ignored:off' */
    function onEvent(event) {
        if (!enabled) return 'ignored:off';
        const out = getReader().onEvent(event);
        const subject = event && event.payload && event.payload.subject_id;
        if (out === 'applied' && typeof subject === 'string' && SUBJECT_RE.test(subject)) { kept.delete(subject); refresh(subject); }
        return out;
    }

    return { enabled, trainNow, trainable, onEvent };
}

/** A video upload's owner column (`user:usr_…`) → its Network subject, or null. */
const ownerSubject = (owner) => {
    const s = String(owner || '');
    return s.startsWith('user:') && SUBJECT_RE.test(s.slice(5)) ? s.slice(5) : null;
};

module.exports = { createAiTrainingSignals, enabledIn, ownerSubject, EVENT_TYPE };
