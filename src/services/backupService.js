import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { query } from '../../db/index.js';
import logger from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_BACKUP_DIR = path.resolve(__dirname, '../../db/backups');
export const DEFAULT_RETENTION_COUNT = 7;

const BACKUP_TABLES = [
  { key: 'packages', sql: 'SELECT * FROM packages ORDER BY created_at ASC' },
  { key: 'specialityCategories', sql: 'SELECT * FROM speciality_categories ORDER BY sort_order ASC' },
  { key: 'packageSpecialityCategories', sql: 'SELECT * FROM package_speciality_categories' },
  { key: 'groupDepartures', sql: 'SELECT * FROM group_departures ORDER BY departure_date ASC' },
  { key: 'corporatePackages', sql: 'SELECT * FROM corporate_packages ORDER BY display_order ASC' },
  { key: 'corporateClients', sql: 'SELECT * FROM corporate_clients ORDER BY display_order ASC' },
  { key: 'corporateLeads', sql: 'SELECT * FROM corporate_leads ORDER BY created_at ASC' },
  { key: 'clients', sql: 'SELECT * FROM clients ORDER BY created_at ASC' },
  { key: 'bookings', sql: 'SELECT * FROM bookings ORDER BY created_at ASC' },
  { key: 'enquiries', sql: 'SELECT * FROM enquiries ORDER BY created_at ASC' },
  { key: 'testimonials', sql: 'SELECT * FROM testimonials ORDER BY id ASC' },
  { key: 'settings', sql: 'SELECT * FROM settings' },
  { key: 'navigation', sql: 'SELECT * FROM navigation' },
  { key: 'approvals', sql: 'SELECT * FROM approvals ORDER BY created_at ASC' },
  { key: 'notifications', sql: 'SELECT * FROM notifications ORDER BY created_at ASC' },
  { key: 'users', sql: 'SELECT id, name, email, role, is_active, created_at FROM users ORDER BY created_at ASC' },
];

/**
 * Removes older timestamped snapshots beyond `retentionCount`, keeping `snapshot_latest.json` untouched.
 */
export function pruneOldBackups(backupDir = DEFAULT_BACKUP_DIR, retentionCount = DEFAULT_RETENTION_COUNT) {
  if (!fs.existsSync(backupDir)) return [];
  const files = fs.readdirSync(backupDir)
    .filter((name) => /^snapshot_\d{4}-.*\.json$/.test(name))
    .sort()
    .reverse();

  const removed = [];
  for (const oldFile of files.slice(retentionCount)) {
    try {
      fs.unlinkSync(path.join(backupDir, oldFile));
      removed.push(oldFile);
    } catch (err) {
      logger.warn('Failed to prune old backup snapshot', { file: oldFile, error: err.message });
    }
  }
  return removed;
}

/**
 * Queries all core tables and writes a timestamped JSON snapshot + `snapshot_latest.json`.
 */
export async function createDatabaseBackup({
  backupDir = DEFAULT_BACKUP_DIR,
  retentionCount = DEFAULT_RETENTION_COUNT,
  source = 'PostgreSQL Database'
} = {}) {
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const now = new Date();
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  const backupData = {
    exportedAt: now.toISOString(),
    source,
  };

  const results = await Promise.all(
    BACKUP_TABLES.map(({ sql }) =>
      query(sql).catch(() => ({ rows: [] }))
    )
  );

  const counts = {};
  BACKUP_TABLES.forEach(({ key }, idx) => {
    const rows = results[idx]?.rows || [];
    backupData[key] = rows;
    counts[key] = rows.length;
  });

  const filename = `snapshot_${timestamp}.json`;
  const timestampFile = path.join(backupDir, filename);
  const latestFile = path.join(backupDir, 'snapshot_latest.json');
  const jsonContent = JSON.stringify(backupData, null, 2);

  fs.writeFileSync(timestampFile, jsonContent, 'utf8');
  fs.writeFileSync(latestFile, jsonContent, 'utf8');

  const pruned = pruneOldBackups(backupDir, retentionCount);
  const stats = fs.statSync(timestampFile);

  return {
    filename,
    path: timestampFile,
    latestPath: latestFile,
    exportedAt: backupData.exportedAt,
    sizeBytes: stats.size,
    counts,
    pruned,
  };
}

/**
 * Lists available backup snapshots sorted newest-first.
 */
export function listBackups(backupDir = DEFAULT_BACKUP_DIR) {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((name) => /^snapshot_.*\.json$/.test(name))
    .map((name) => {
      const fullPath = path.join(backupDir, name);
      const stat = fs.statSync(fullPath);
      return {
        filename: name,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        isLatest: name === 'snapshot_latest.json',
      };
    })
    .sort((a, b) => {
      if (a.isLatest) return -1;
      if (b.isLatest) return 1;
      return b.filename.localeCompare(a.filename);
    });
}

/**
 * Resolves a safe backup file path, rejecting directory traversal.
 */
export function resolveBackupFilePath(filename, backupDir = DEFAULT_BACKUP_DIR) {
  if (!filename || typeof filename !== 'string' || !/^snapshot_[a-zA-Z0-9._-]+\.json$/.test(filename)) {
    return null;
  }
  const resolved = path.resolve(backupDir, filename);
  const baseResolved = path.resolve(backupDir);
  if (!resolved.startsWith(baseResolved + path.sep)) {
    return null;
  }
  return fs.existsSync(resolved) ? resolved : null;
}
