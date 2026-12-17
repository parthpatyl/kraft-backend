import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pool, { migrationsReady } from '../db/index.js';
import { createDatabaseBackup, DEFAULT_BACKUP_DIR } from '../src/services/backupService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BACKUP_DIR = path.resolve(__dirname, '../db/backups');

async function backup() {
  await migrationsReady;
  const args = process.argv.slice(2);
  const remoteArg = args.find(a => a.startsWith('--remote='));
  const remoteUrl = remoteArg ? remoteArg.split('=')[1] : null;

  try {
    if (remoteUrl) {
      if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
      }
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupData = {
        exportedAt: new Date().toISOString(),
        source: `Remote API: ${remoteUrl}`,
        packages: []
      };
      console.log(`[Backup] Fetching remote data from ${remoteUrl}...`);
      const pkgRes = await fetch(`${remoteUrl}/api/packages`);
      if (pkgRes.ok) {
        backupData.packages = await pkgRes.json();
        console.log(`[Backup] Retrieved ${backupData.packages.length} packages from remote API.`);
      } else {
        console.warn(`[Backup] Could not fetch /api/packages (HTTP ${pkgRes.status})`);
      }
      const timestampFile = path.join(BACKUP_DIR, `snapshot_${timestamp}.json`);
      const latestFile = path.join(BACKUP_DIR, 'snapshot_latest.json');
      const jsonContent = JSON.stringify(backupData, null, 2);
      fs.writeFileSync(timestampFile, jsonContent, 'utf8');
      fs.writeFileSync(latestFile, jsonContent, 'utf8');
      console.log(`[Backup] Backup successfully written to:\n  - ${timestampFile}\n  - ${latestFile}`);
    } else {
      console.log('[Backup] Querying all database tables...');
      const result = await createDatabaseBackup({ backupDir: DEFAULT_BACKUP_DIR });
      console.log(`[Backup] Retrieved counts:`, result.counts);
      console.log(`[Backup] Backup successfully written to:`);
      console.log(`  - ${result.path}`);
      console.log(`  - ${result.latestPath}`);
      if (result.pruned.length > 0) {
        console.log(`[Backup] Pruned ${result.pruned.length} old snapshot(s).`);
      }
    }
  } catch (err) {
    console.error('[Backup] Backup failed:', err);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

backup();
