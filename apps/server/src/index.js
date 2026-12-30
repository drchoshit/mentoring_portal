import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

import db, { initDb, dbFilePath } from './lib/db.js';
import { requireAuth, requireStudentSyncAuth } from './lib/auth.js';
import { createAtomicSqliteBackup } from './lib/safeBackup.js';
import { cleanupOldProblemImages } from './lib/problemImageRetention.js';

import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import weekRoutes from './routes/weeks.js';
import permissionRoutes from './routes/permissions.js';
import studentRoutes from './routes/students.js';
import importRoutes from './routes/import.js';
import feedRoutes from './routes/feeds.js';
import chatRoutes from './routes/chats.js';
import mentoringRoutes from './routes/mentoring.js';
import parentRoutes from './routes/parent.js';
import parentLinkRoutes from './routes/parentLinks.js';
import penaltiesRoutes from './routes/penalties.js';
import printRoutes from './routes/print.js';
import backupRoutes from './routes/backups.js';
import settingsRoutes from './routes/settings.js';
import mentorAssignmentsRoutes from './routes/mentorAssignments.js';
import problemUploadRoutes from './routes/problemUploads.js';
import mentorBriefingsRoutes from './routes/mentorBriefings.js';

dotenv.config();

const DB_PATH = dbFilePath;
const PRIMARY_DB_PATH = (() => {
  const explicit = String(process.env.DB_PATH || '').trim();
  if (explicit) return path.isAbsolute(explicit) ? explicit : path.resolve(process.cwd(), explicit);
  if (process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.RENDER_INSTANCE_ID) return '/var/data/db.sqlite';
  const dbDir = path.dirname(DB_PATH);
  if (path.basename(dbDir) === 'backups') return path.join(path.dirname(dbDir), 'db.sqlite');
  return path.join(dbDir, 'db.sqlite');
})();
const BACKUP_DIR = process.env.BACKUP_DIR
  ? (path.isAbsolute(process.env.BACKUP_DIR) ? process.env.BACKUP_DIR : path.resolve(process.cwd(), process.env.BACKUP_DIR))
  : path.join(path.dirname(PRIMARY_DB_PATH), 'backups');
const BACKUP_KEEP_MAX = Math.max(1, Number(process.env.BACKUP_KEEP_MAX || 3));
const BACKUP_MIN_HEADROOM_BYTES = Math.max(
  32 * 1024 * 1024,
  Number(process.env.BACKUP_MIN_HEADROOM_BYTES || 64 * 1024 * 1024)
);
const PROBLEM_IMAGE_DIR = path.resolve(process.cwd(), 'data', 'problem-images');

if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
if (!fs.existsSync(PROBLEM_IMAGE_DIR)) fs.mkdirSync(PROBLEM_IMAGE_DIR, { recursive: true });

function listBackupFiles() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter((f) => f.endsWith('.sqlite'))
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return [];
  }
}

function pruneBackupFilesByCount(keepMax = BACKUP_KEEP_MAX) {
  const files = listBackupFiles();
  const targets = files.slice(keepMax);
  for (const file of targets) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, file)); } catch {}
  }
  return targets;
}

function pruneOldestHalfBackups(keepMin = 1) {
  const files = listBackupFiles();
  if (!files.length) return [];

  let deleteCount = Math.floor(files.length * 0.5);
  if (deleteCount < 1) deleteCount = 1;
  if (files.length - deleteCount < keepMin) deleteCount = Math.max(0, files.length - keepMin);
  if (deleteCount < 1) return [];

  const targets = files.slice(files.length - deleteCount); // 오래된 파일부터 삭제
  for (const file of targets) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, file)); } catch {}
  }
  return targets;
}

function isPathWithin(baseDir, targetPath) {
  const base = path.resolve(String(baseDir || ''));
  const target = path.resolve(String(targetPath || ''));
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function getDiskFreeBytes(targetPath) {
  try {
    const stat = fs.statfsSync(targetPath);
    const blockSize = Number(stat?.bsize || stat?.frsize || 0);
    const blocks = Number(stat?.bavail ?? stat?.bfree ?? 0);
    if (!Number.isFinite(blockSize) || !Number.isFinite(blocks) || blockSize <= 0 || blocks < 0) return null;
    return blockSize * blocks;
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return 'unknown';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getStorageHealth() {
  const backupFiles = listBackupFiles();
  const fileSize = (filePath) => {
    try { return Number(fs.statSync(filePath).size || 0); } catch { return 0; }
  };
  const pageSize = Number(db.pragma('page_size', { simple: true }) || 0);
  const pageCount = Number(db.pragma('page_count', { simple: true }) || 0);
  const freePageCount = Number(db.pragma('freelist_count', { simple: true }) || 0);
  return {
    free_bytes: getDiskFreeBytes(BACKUP_DIR),
    database_bytes: fileSize(DB_PATH),
    database_page_bytes: pageSize * pageCount,
    database_reclaimable_bytes: pageSize * freePageCount,
    backup_count: backupFiles.length,
    backup_bytes: backupFiles.reduce((sum, file) => sum + fileSize(path.join(BACKUP_DIR, file)), 0),
    backup_keep_max: BACKUP_KEEP_MAX
  };
}

function resolveBackupSourceCandidates() {
  const candidates = Array.from(new Set([DB_PATH, PRIMARY_DB_PATH].filter(Boolean))).filter((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  const outsideBackup = candidates.filter((p) => !isPathWithin(BACKUP_DIR, p));
  return outsideBackup.length ? [...outsideBackup, ...candidates.filter((p) => isPathWithin(BACKUP_DIR, p))] : candidates;
}

function ensureBackupSpaceForSource(sourcePath) {
  const src = String(sourcePath || '').trim();
  if (!src) return;
  const srcBytes = Number(fs.statSync(src).size || 0);
  const required = srcBytes + BACKUP_MIN_HEADROOM_BYTES;
  let free = getDiskFreeBytes(BACKUP_DIR);
  if (free != null && free < required) {
    pruneOldestHalfBackups(1);
    free = getDiskFreeBytes(BACKUP_DIR);
  }
  if (free != null && free < required) {
    const err = new Error(
      `ENOSPC not enough space for interval backup (required=${formatBytes(required)}, free=${formatBytes(free)}, source=${src})`
    );
    err.code = 'ENOSPC';
    throw err;
  }
}

function isSqliteFullError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return code === 'SQLITE_FULL' || /database or disk is full/i.test(msg);
}

pruneBackupFilesByCount(BACKUP_KEEP_MAX);

try {
  initDb();
} catch (e) {
  if (!isSqliteFullError(e)) throw e;
  const removed = pruneOldestHalfBackups(1);
  console.error(`[startup] SQLITE_FULL detected. Removed ${removed.length} backup file(s), then retrying initDb.`);
  if (!removed.length) throw e;
  initDb();
}

// One-time operational change. The input contains only individually salted
// bcrypt digests, bound to this service and this specific release.
function rotateExistingStaff20261230() {
  const input = process.env.MENTOR_STAFF_ROTATION_20261230;
  delete process.env.MENTOR_STAFF_ROTATION_20261230;
  if (!input) return;
  const { service, release, expires, digests } = JSON.parse(input);
  if (!service || service !== process.env.RENDER_SERVICE_ID ||
      !release || release !== process.env.RENDER_GIT_COMMIT ||
      !Number.isSafeInteger(expires) || expires <= Date.now() ||
      DB_PATH !== '/var/data/db.sqlite' || DB_PATH !== PRIMARY_DB_PATH) {
    throw new Error('scope');
  }

  const key = 'migration:staff_rotation_20261230';
  const apply = db.transaction(() => {
    if (db.prepare('SELECT 1 FROM app_settings WHERE key=?').get(key)) return { alreadyApplied: true };
    const director = db.prepare("SELECT id FROM users WHERE username='admin' AND role='director'").get();
    if (!director) throw new Error('director');
    // Exclude family-linked IDs even when legacy data has an incorrect role.
    const eligible = `
      role IN ('lead','mentor','admin')
      AND lower(trim(username)) <> 'admin' AND trim(username) <> ''
      AND trim(coalesce(display_name,'')) <> '원장'
      AND NOT EXISTS (SELECT 1 FROM parent_links WHERE parent_user_id = users.id)
      AND NOT EXISTS (SELECT 1 FROM parent_credentials pc
                      WHERE pc.user_id = users.id OR pc.username = users.username)
      AND NOT EXISTS (SELECT 1 FROM students s WHERE s.external_id = trim(users.username))
    `;
    const byId = db.prepare(`SELECT id,role,is_active FROM users WHERE ${eligible} ORDER BY id`);
    const targets = byId.all();
    const expected = db.prepare("SELECT count(*) AS n FROM users WHERE role IN ('lead','mentor','admin')").get().n;
    const hashes = digests.split(',').map(part => '$2b$10$' + part);
    if (!targets.length || targets.length > hashes.length ||
        new Set(hashes).size !== hashes.length ||
        hashes.some(h => !/^\$2b\$10\$[./a-zA-Z0-9]{53}$/.test(h))) throw new Error('input');
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const start = changes();
    const update = db.prepare(`UPDATE users SET password_hash=?, updated_at=datetime('now')
      WHERE id=? AND role=? AND ${eligible}`);
    const check = db.prepare('SELECT 1 FROM users WHERE id=? AND password_hash=? AND role=? AND is_active IS ?');
    const audit = db.prepare(`INSERT INTO audit_logs (user_id,action,entity,entity_id,details_json)
        VALUES (?, 'password_rotation', 'user', ?, ?)`);
    const counts = { lead: 0, mentor: 0, admin: 0, inactive: 0, excluded: expected - targets.length };
    for (const [i, u] of targets.entries()) {
      if (update.run(hashes[i], u.id, u.role).changes !== 1) throw new Error('row');
      audit.run(u.id, u.id, JSON.stringify({ source: key, role: u.role }));
      counts[u.role]++;
      if (u.is_active !== 1) counts.inactive++;
    }
    db.prepare("INSERT INTO app_settings(key,value_json,updated_at) VALUES(?,?,datetime('now'))")
      .run(key, JSON.stringify(counts));
    // Reject unexpected side effects, including writes made by triggers.
    if (changes() - start !== targets.length * 2 + 1 ||
        !targets.every((u,i) => check.get(u.id,hashes[i],u.role,u.is_active))) throw new Error('verification');
    return { ...counts, verified: targets.length };
  });
  console.info('[staff-rotation-20261230] committed', JSON.stringify(apply.immediate()));
}

try {
  rotateExistingStaff20261230();
} catch (error) {
  const safe = ['scope','director','input','row','verification'].includes(error.message);
  console.error('[staff-rotation-20261230] aborted', safe ? error.message : (error.code || 'invalid'));
}

const app = express();
app.use(express.json({ limit: '10mb' }));

function normalizeOrigin(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

const originList = String(process.env.WEB_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((s) => normalizeOrigin(s))
  .filter(Boolean);

const allowedOrigins = new Set(originList);
const corsOptions = {
  origin(origin, callback) {
    // Allow non-browser requests (no Origin header)
    if (!origin) return callback(null, true);
    return callback(null, allowedOrigins.has(origin));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

let startupProblemImageCleanup = { status: 'pending' };
app.get('/api/health', (req, res) => res.json({
  ok: true,
  release: String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
  problem_image_cleanup: startupProblemImageCleanup,
  storage: getStorageHealth()
}));
app.use('/uploads/problem-images', express.static(PROBLEM_IMAGE_DIR));
app.use('/api/problem-upload', problemUploadRoutes(db));
app.use('/api/mentor-briefings', mentorBriefingsRoutes(db));

try {
  const cleanup = cleanupOldProblemImages(db);
  startupProblemImageCleanup = { status: 'ok', ...cleanup };
  if (cleanup.deleted_wrong_answer_images > 0) {
    console.log(
      `[startup] Removed ${cleanup.deleted_wrong_answer_images} problem image(s) ` +
      `(${formatBytes(cleanup.deleted_image_bytes)}) outside the latest ${cleanup.keep_recent_weeks} weeks.`
    );
  }
} catch (error) {
  startupProblemImageCleanup = { status: 'failed' };
  console.error(`[startup] Problem image retention cleanup failed: ${String(error?.message || error)}`);
}

app.use('/api/auth', authRoutes(db));
app.use('/api/users', requireAuth(db), userRoutes(db));
app.use('/api/weeks', requireAuth(db), weekRoutes(db));
app.use('/api/permissions', requireAuth(db), permissionRoutes(db));
app.use('/api/students', requireStudentSyncAuth(db), studentRoutes(db));
app.use('/api/import', requireAuth(db), importRoutes(db));
app.use('/api/feeds', requireAuth(db), feedRoutes(db));
app.use('/api/chats', requireAuth(db), chatRoutes(db));
app.use('/api/mentoring', requireAuth(db), mentoringRoutes(db));
app.use('/api/parent', requireAuth(db), parentRoutes(db));
app.use('/api/parent-links', requireAuth(db), parentLinkRoutes(db));
app.use('/api/penalties', requireAuth(db), penaltiesRoutes(db));
app.use('/api/print', requireAuth(db), printRoutes(db));
app.use('/api/backups', requireAuth(db), backupRoutes(db));
app.use('/api/settings', requireAuth(db), settingsRoutes(db));
app.use('/api/mentor-assignments', requireAuth(db), mentorAssignmentsRoutes(db));

// ---- Backups (best-effort) ----
async function backupNow(reason = 'interval') {
  try {
    const sources = resolveBackupSourceCandidates();
    if (!sources.length) {
      console.error(`[backup] skip ${reason}: no source DB found (active=${DB_PATH}, primary=${PRIMARY_DB_PATH})`);
      return null;
    }
    const source = sources[0];
    if (reason === 'interval' && isPathWithin(BACKUP_DIR, source)) {
      console.error(`[backup] skip ${reason}: source is already in backup dir (${source})`);
      return null;
    }
    ensureBackupSpaceForSource(source);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(BACKUP_DIR, `db-${stamp}-${reason}.sqlite`);
    await createAtomicSqliteBackup(db, out);
    pruneBackupFilesByCount(BACKUP_KEEP_MAX);
    return out;
  } catch (e) {
    console.error(`[backup] ${reason} failed: ${String(e?.message || e)}`);
    return null;
  }
}

setInterval(() => {
  backupNow('interval').catch((error) => console.error(`[backup] interval crashed: ${String(error?.message || error)}`));
}, 30 * 60 * 1000);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(1), 50000);
  forceExit.unref?.();
  try {
    // Render's persistent disk already contains every committed SQLite page.
    // A multi-GB shutdown copy can exceed the platform termination window, so
    // rely on the non-blocking interval/manual backups there. Preserve the
    // previous shutdown-backup convenience for local installations.
    if (String(process.env.RENDER || '').toLowerCase() !== 'true') {
      await backupNow(signal.toLowerCase());
    }
    try { db.close(); } catch {}
  } finally {
    clearTimeout(forceExit);
    process.exit(0);
  }
}
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

const port = Number(process.env.PORT || 3001);
app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
  console.log(`Allowed web origin(s): ${originList.join(', ')}`);
});
