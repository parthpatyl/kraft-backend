import { Router } from 'express';
import { requirePermission } from '../middleware/requireRole.js';
import {
  createDatabaseBackup,
  listBackups,
  resolveBackupFilePath,
} from '../src/services/backupService.js';

const router = Router();

// GET /api/backups — List available database snapshots (Admin only)
router.get('/', requirePermission('write:settings'), (req, res, next) => {
  try {
    const backups = listBackups();
    res.json({ backups });
  } catch (error) {
    next(error);
  }
});

// POST /api/backups — Trigger an immediate database snapshot (Admin only)
router.post('/', requirePermission('write:settings'), async (req, res, next) => {
  try {
    const result = await createDatabaseBackup({
      source: `Manual Admin Backup (${req.user?.email || 'admin'})`,
    });
    res.status(201).json({
      message: 'Database backup created successfully',
      backup: {
        filename: result.filename,
        exportedAt: result.exportedAt,
        sizeBytes: result.sizeBytes,
        counts: result.counts,
        prunedCount: result.pruned.length,
      },
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/backups/:filename/download — Download a specific JSON snapshot (Admin only)
router.get('/:filename/download', requirePermission('write:settings'), (req, res, next) => {
  try {
    const filePath = resolveBackupFilePath(req.params.filename);
    if (!filePath) {
      return res.status(404).json({ error: 'Backup snapshot not found' });
    }
    res.download(filePath, req.params.filename);
  } catch (error) {
    next(error);
  }
});

export default router;
