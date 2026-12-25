'use strict';

/**
 * Files, folders, shares, reports and upload counters in OpenVibe.MediaHub's PostgreSQL database
 * (migrations/0002_mediahub.sql). Every function takes the store (server/db.js createStore) first; the clock is the
 * store's own, so a test can move time and watch a share expire.
 *
 * Two rules live here because SQL is where they cannot be raced:
 *   - a report is one per person per share (the primary key, not a read followed by a write),
 *   - the upload counter is one row per person per day (upsert).
 * Everything else (who may see what, which limits apply) is server/drive/service.js.
 */

const FILES = 'mh_files';
const FOLDERS = 'mh_folders';
const SHARES = 'mh_shares';
const REPORTS = 'mh_reports';
const USAGE = 'mh_usage';
const UPLOADS = 'mh_uploads';
const AGENT_GRANTS = 'mh_agent_grants';

// ── Files ───────────────────────────────────────────────────────────────────────────────────────────────────────

async function insertFile(s, row) {
    await s.db.query(
        `INSERT INTO ${FILES} (id, owner, object_id, name, size, content_type, sha256, folder_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [row.id, row.owner, row.object_id, row.name, row.size, row.content_type, row.sha256, row.folder_id, row.created_at]);
    return getFile(s, row.id);
}

const getFile = (s, id) => s.db.maybe(`SELECT * FROM ${FILES} WHERE id = $1`, [id]);

/** This person's live files: newest first, a page at a time, optionally one folder (null = the root). */
async function listFiles(s, owner, { folderId = null, limit = 100, before = null } = {}) {
    const values = [owner];
    const parts = ['owner = $1', 'deleted_at IS NULL', 'binned_at IS NULL'];
    if (folderId === null) parts.push('folder_id IS NULL');
    else { values.push(folderId); parts.push(`folder_id = $${values.length}`); }
    let sql = `SELECT * FROM ${FILES} WHERE ${parts.join(' AND ')}`;
    if (before) { values.push(before); sql += ` AND id < $${values.length}`; }
    values.push(limit);
    sql += ` ORDER BY id DESC LIMIT $${values.length}`;
    return s.db.many(sql, values);
}

/** Every size the person still holds — what the quota bar is drawn from. */
const storedBytes = (s, owner) => s.db.value(`SELECT coalesce(sum(size), 0) FROM ${FILES} WHERE owner = $1 AND deleted_at IS NULL`, [owner]).then(Number);

const liveFileCount = (s, owner) => s.db.value(`SELECT count(*) FROM ${FILES} WHERE owner = $1 AND deleted_at IS NULL AND binned_at IS NULL`, [owner]).then(Number);

/** Soft delete: the row stays (it is what the Media object is written from), the person stops seeing it. */
const softDeleteFile = (s, id, at) => s.db.exec(`UPDATE ${FILES} SET deleted_at = $2 WHERE id = $1 AND deleted_at IS NULL`, [id, at]);

/** The bin: the row and its bytes stay, hidden from the drive, until it is restored or purged. */
const binFile = (s, id, at) => s.db.exec(`UPDATE ${FILES} SET binned_at = $2 WHERE id = $1 AND deleted_at IS NULL AND binned_at IS NULL`, [id, at]);
const restoreFile = (s, id) => s.db.exec(`UPDATE ${FILES} SET binned_at = NULL WHERE id = $1 AND deleted_at IS NULL AND binned_at IS NOT NULL`, [id]);

/** This person's binned files, the newest deletion first. */
const listBinned = (s, owner, { limit = 200 } = {}) => s.db.many(
    `SELECT * FROM ${FILES} WHERE owner = $1 AND deleted_at IS NULL AND binned_at IS NOT NULL ORDER BY binned_at DESC, id DESC LIMIT $2`,
    [owner, limit]);
const countBinned = (s, owner) => s.db.value(`SELECT count(*) FROM ${FILES} WHERE owner = $1 AND deleted_at IS NULL AND binned_at IS NOT NULL`, [owner]).then(Number);

/** What the due purge takes, oldest first: binned before `beforeIso`, a batch at a time. */
const dueBinned = (s, beforeIso, limit = 200) => s.db.many(
    `SELECT * FROM ${FILES} WHERE deleted_at IS NULL AND binned_at IS NOT NULL AND binned_at < $1 ORDER BY binned_at ASC, id ASC LIMIT $2`,
    [beforeIso, limit]);

/** Rename or move one of the person's live files (the owner is in the WHERE: nobody else's file changes). */
const renameFile = (s, id, owner, name) => s.db.exec(`UPDATE ${FILES} SET name = $3 WHERE id = $1 AND owner = $2 AND deleted_at IS NULL AND binned_at IS NULL`, [id, owner, name]);
const moveFile = (s, id, owner, folderId) => s.db.exec(`UPDATE ${FILES} SET folder_id = $3 WHERE id = $1 AND owner = $2 AND deleted_at IS NULL AND binned_at IS NULL`, [id, owner, folderId]);
/** One update for the API's PATCH { name?, folder_id? }. */
const updateFile = (s, id, owner, { name, folderId }) => s.db.exec(
    `UPDATE ${FILES} SET name = $3, folder_id = $4 WHERE id = $1 AND owner = $2 AND deleted_at IS NULL AND binned_at IS NULL`,
    [id, owner, name, folderId]);

/** This person's live files whose name holds the words, in every folder, newest first. */
function searchFiles(s, owner, words, { limit = 100 } = {}) {
    const like = `%${String(words).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return s.db.many(`SELECT * FROM ${FILES} WHERE owner = $1 AND deleted_at IS NULL AND binned_at IS NULL AND name ILIKE $2 ORDER BY id DESC LIMIT $3`, [owner, like, limit]);
}

/**
 * This person's newest live file with exactly these bytes (Media's sha256), or null. Only the owner's own rows: a
 * file of somebody else's, one in the bin or one deleted never answers. A row without a sha256 never matches.
 */
const ownedBySha = (s, owner, sha) => s.db.maybe(
    `SELECT * FROM ${FILES} WHERE owner = $1 AND sha256 = $2 AND deleted_at IS NULL AND binned_at IS NULL ORDER BY id DESC LIMIT 1`,
    [owner, sha]);

// ── Folders ─────────────────────────────────────────────────────────────────────────────────────────────────────

async function insertFolder(s, row) {
    await s.db.query(`INSERT INTO ${FOLDERS} (id, owner, parent_id, name, created_at) VALUES ($1, $2, $3, $4, $5)`,
        [row.id, row.owner, row.parent_id, row.name, row.created_at]);
    return getFolder(s, row.id);
}

const getFolder = (s, id) => s.db.maybe(`SELECT * FROM ${FOLDERS} WHERE id = $1`, [id]);
const listFolders = (s, owner) => s.db.many(`SELECT * FROM ${FOLDERS} WHERE owner = $1 ORDER BY lower(name) ASC, id ASC`, [owner]);
const countFolders = (s, owner) => s.db.value(`SELECT count(*) FROM ${FOLDERS} WHERE owner = $1`, [owner]).then(Number);
const renameFolder = (s, id, owner, name) => s.db.exec(`UPDATE ${FOLDERS} SET name = $3 WHERE id = $1 AND owner = $2`, [id, owner, name]);
/** Whether a folder still holds a live file or a folder. A binned file does not: it is out of the drive until it is restored. */
const folderInUse = (s, id) => s.db.value(
    `SELECT EXISTS (SELECT 1 FROM ${FILES} WHERE folder_id = $1 AND deleted_at IS NULL AND binned_at IS NULL) OR EXISTS (SELECT 1 FROM ${FOLDERS} WHERE parent_id = $1)`, [id]);
const deleteFolder = (s, id, owner) => s.db.exec(`DELETE FROM ${FOLDERS} WHERE id = $1 AND owner = $2`, [id, owner]);

// ── Shares ──────────────────────────────────────────────────────────────────────────────────────────────────────

async function insertShare(s, row) {
    await s.db.query(
        `INSERT INTO ${SHARES} (slug, file_id, folder_id, owner, owner_username, expires_at, allowed_subjects, created_at, public)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
        [row.slug, row.file_id, row.folder_id, row.owner, row.owner_username || null, row.expires_at,
            row.allowed_subjects ? JSON.stringify(row.allowed_subjects) : null, row.created_at, row.public === true]);
    return getShare(s, row.slug);
}

const getShare = (s, slug) => s.db.maybe(`SELECT * FROM ${SHARES} WHERE slug = $1`, [slug]);
const listShares = (s, owner) => s.db.many(`SELECT * FROM ${SHARES} WHERE owner = $1 ORDER BY created_at DESC, slug DESC`, [owner]);

/** Live = not revoked, not suspended and not past its expiry: what the per-person share cap counts. */
const countLiveShares = (s, owner, nowIso) => s.db.value(
    `SELECT count(*) FROM ${SHARES} WHERE owner = $1 AND revoked_at IS NULL AND suspended_at IS NULL AND expires_at > $2`,
    [owner, nowIso]).then(Number);

const revokeShare = (s, slug, at) => s.db.exec(`UPDATE ${SHARES} SET revoked_at = $2 WHERE slug = $1 AND revoked_at IS NULL`, [slug, at]);
const suspendShare = (s, slug, at) => s.db.exec(`UPDATE ${SHARES} SET suspended_at = $2 WHERE slug = $1 AND suspended_at IS NULL`, [slug, at]);
const restoreShare = (s, slug) => s.db.exec(`UPDATE ${SHARES} SET suspended_at = NULL WHERE slug = $1`, [slug]);

/** One more download, counted where the row is: a shared counter cannot lose one. */
const countDownload = (s, slug) => s.db.exec(`UPDATE ${SHARES} SET downloads = downloads + 1 WHERE slug = $1`, [slug]);

const deleteSharesForFile = (s, fileId) => s.db.exec(`DELETE FROM ${SHARES} WHERE file_id = $1`, [fileId]);
const deleteSharesForFolder = (s, folderId) => s.db.exec(`DELETE FROM ${SHARES} WHERE folder_id = $1`, [folderId]);

// ── Agent grants ──────────────────────────────────────────────────────────────────────────────────────────────

async function insertAgentGrant(s, row) {
    await s.db.query(
        `INSERT INTO ${AGENT_GRANTS} (id, owner, file_id, agent_subject, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [row.id, row.owner, row.file_id, row.agent_subject, row.created_at, row.expires_at]);
    return getAgentGrant(s, row.id);
}

const getAgentGrant = (s, id) => s.db.maybe(`SELECT * FROM ${AGENT_GRANTS} WHERE id = $1`, [id]);
const listAgentGrants = (s, owner, fileId = null) => s.db.many(
    `SELECT g.*, f.name AS file_name FROM ${AGENT_GRANTS} g JOIN ${FILES} f ON f.id = g.file_id
      WHERE g.owner = $1 AND ($2::text IS NULL OR g.file_id = $2) ORDER BY g.created_at DESC`, [owner, fileId]);
const activeAgentGrant = (s, fileId, agentSubject, nowIso) => s.db.maybe(
    `SELECT g.* FROM ${AGENT_GRANTS} g JOIN ${FILES} f ON f.id = g.file_id
      WHERE g.file_id = $1 AND g.agent_subject = $2 AND g.revoked_at IS NULL AND g.expires_at > $3
        AND f.deleted_at IS NULL AND f.binned_at IS NULL`, [fileId, agentSubject, nowIso]);
const revokeAgentGrant = (s, id, owner, at) => s.db.exec(
    `UPDATE ${AGENT_GRANTS} SET revoked_at = $3 WHERE id = $1 AND owner = $2 AND revoked_at IS NULL`, [id, owner, at]);
const revokeGrantsForFile = (s, fileId, at) => s.db.exec(
    `UPDATE ${AGENT_GRANTS} SET revoked_at = $2 WHERE file_id = $1 AND revoked_at IS NULL`, [fileId, at]);

// ── Reports ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Record a report. The primary key is the truth: one per person per share, raced or not. */
async function addReport(s, { slug, reporter, reason, note, createdAt }) {
    try {
        await s.db.query(`INSERT INTO ${REPORTS} (slug, reporter, reason, note, created_at) VALUES ($1, $2, $3, $4, $5)`,
            [slug, reporter, reason, note, createdAt]);
    } catch (err) {
        if (err && err.code === '23505') return null;      // already reported by this person
        throw err;
    }
    return s.db.maybe(`SELECT * FROM ${REPORTS} WHERE slug = $1 AND reporter = $2`, [slug, reporter]);
}

const reportsFor = (s, slug) => s.db.many(`SELECT * FROM ${REPORTS} WHERE slug = $1 ORDER BY created_at ASC`, [slug]);
const reportCount = (s, slug) => s.db.value(`SELECT count(*) FROM ${REPORTS} WHERE slug = $1`, [slug]).then(Number);

/** The high-water mark of how many reports this share has had: it only ever goes up, so restoring it sticks. */
const bumpReportCount = (s, slug, count) => s.db.value(`UPDATE ${SHARES} SET report_count = greatest(report_count, $2) WHERE slug = $1 RETURNING report_count`, [slug, count]).then(Number);

/** The staff queue: every share somebody reported, the newest report first. */
function staffQueue(s, { limit = 100 } = {}) {
    return s.db.many(
        `SELECT sh.*, max(r.created_at) AS last_report_at, count(r.reporter) AS report_count
           FROM ${SHARES} sh JOIN ${REPORTS} r ON r.slug = sh.slug
          GROUP BY sh.slug
          ORDER BY max(r.created_at) DESC
          LIMIT $1`, [limit]);
}

async function staffCounts(s) {
    const [reported, suspended, revoked] = await Promise.all([
        s.db.value(`SELECT count(DISTINCT slug) FROM ${REPORTS}`),
        s.db.value(`SELECT count(*) FROM ${SHARES} WHERE suspended_at IS NOT NULL`),
        s.db.value(`SELECT count(*) FROM ${SHARES} WHERE revoked_at IS NOT NULL`),
    ]);
    return { reported: Number(reported), suspended: Number(suspended), revoked: Number(revoked) };
}

// ── Usage (uploads per person per day, UTC) ─────────────────────────────────────────────────────────────────────

/** Record one upload today, answering the new count for the day. */
async function bumpUploads(s, owner, day) {
    const row = await s.db.maybe(
        `INSERT INTO ${USAGE} (owner, day, uploads) VALUES ($1, $2, 1)
         ON CONFLICT (owner, day) DO UPDATE SET uploads = ${USAGE}.uploads + 1
         RETURNING uploads`, [owner, day]);
    return Number(row && row.uploads);
}

const uploadsToday = (s, owner, day) => s.db.value(`SELECT uploads FROM ${USAGE} WHERE owner = $1 AND day = $2`, [owner, day]).then((v) => Number(v) || 0);
const usageFor = (s, owner) => s.db.many(`SELECT * FROM ${USAGE} WHERE owner = $1 ORDER BY day DESC LIMIT 90`, [owner]);

// ── Upload sessions (a chunked upload in flight) ────────────────────────────────────────────────────────────────

async function insertUpload(s, row) {
    await s.db.query(
        `INSERT INTO ${UPLOADS} (id, owner, object_id, upload_id, name, size, content_type, folder_id, part_size, parts_expected, created_at, expires_at, drop_uploader, audience)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [row.id, row.owner, row.object_id, row.upload_id, row.name, row.size, row.content_type, row.folder_id,
            row.part_size, row.parts_expected, row.created_at, row.expires_at, row.drop_uploader || null, row.audience || 'private']);
    return getUpload(s, row.id);
}

const getUpload = (s, id) => s.db.maybe(`SELECT * FROM ${UPLOADS} WHERE id = $1`, [id]);
const setUploadFile = (s, id, fileId) => s.db.exec(`UPDATE ${UPLOADS} SET file_id = $2 WHERE id = $1`, [id, fileId]);
const dropUpload = (s, id) => s.db.exec(`DELETE FROM ${UPLOADS} WHERE id = $1`, [id]);
/** Claim the one complete of an upload still open; a claim older than `staleBefore` is taken again. -> 1 or 0. */
const claimUpload = (s, id, owner, now, staleBefore) => s.db.exec(
    `UPDATE ${UPLOADS} SET finishing_at = $3 WHERE id = $1 AND owner = $2 AND file_id IS NULL AND (finishing_at IS NULL OR finishing_at < $4)`,
    [id, owner, now, staleBefore]);
const releaseUpload = (s, id) => s.db.exec(`UPDATE ${UPLOADS} SET finishing_at = NULL WHERE id = $1 AND file_id IS NULL`, [id]);
/** The person's finished uploads past their expiry: kept only for a retry, so they go when the next one starts. */
const dropExpiredDone = (s, owner, now) => s.db.exec(`DELETE FROM ${UPLOADS} WHERE owner = $1 AND file_id IS NOT NULL AND expires_at <= $2`, [owner, now]);

module.exports = {
    insertFile, getFile, listFiles, storedBytes, liveFileCount, softDeleteFile, binFile, restoreFile, updateFile,
    listBinned, countBinned, dueBinned, renameFile, moveFile, searchFiles, ownedBySha,
    insertFolder, getFolder, listFolders, countFolders, deleteFolder, renameFolder, folderInUse,
    insertShare, getShare, listShares, countLiveShares, revokeShare, suspendShare, restoreShare, countDownload,
    deleteSharesForFile, deleteSharesForFolder,
    insertAgentGrant, getAgentGrant, listAgentGrants, activeAgentGrant, revokeAgentGrant, revokeGrantsForFile,
    addReport, reportsFor, reportCount, bumpReportCount, staffQueue, staffCounts,
    bumpUploads, uploadsToday, usageFor,
    insertUpload, getUpload, setUploadFile, dropUpload, claimUpload, releaseUpload, dropExpiredDone,
};
