'use strict';
// One additive signal for files and Search, from the reader's existing kept answer only.
const { noTraining } = require('openvibe-shared/agent-layer');
const { ownerSubject } = require('../ai-training');

const subject = (value) => typeof value === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(value) ? value : null;
function peopleFor(kind, item, source = null) {
    if (kind === 'upload') return [ownerSubject(item && item.owner)];
    const maker = subject(item && item.creator_subject_id);
    if (kind !== 'clip') return [maker];
    const hasStreamer = Boolean(item && (item.source_streamer_username || item.channel_subject_id || item.vod_id) || source);
    const streamers = [...new Set([subject(item && item.channel_subject_id), subject(source && source.creator_subject_id)].filter(Boolean))];
    return hasStreamer ? [maker, ...(streamers.length ? streamers : [null])] : [maker];
}
function keptFor(reader, people) {
    if (!reader || !reader.enabled) return undefined;
    try { return typeof reader.trainKept === 'function' && reader.trainKept(people) === true; }
    catch { return false; }
}
function setTrainingHeader(res, train) {
    if (train === false) noTraining(res);
    return res;
}
module.exports = { peopleFor, keptFor, setTrainingHeader };
