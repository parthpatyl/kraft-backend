import { Router } from 'express';
import { query } from '../db/index.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

router.use(requireAuth);

router.get('/', async (req, res, next) => {
  try {
    const userId = Number.isInteger(Number(req.user?.id)) ? parseInt(req.user.id, 10) : null;
    const result = userId
      ? await query(
          'SELECT * FROM notifications WHERE user_id IS NULL OR user_id = $1 ORDER BY created_at DESC LIMIT 50',
          [userId]
        )
      : await query(
          'SELECT * FROM notifications WHERE user_id IS NULL ORDER BY created_at DESC LIMIT 50'
        );
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const { message, type, link } = req.body;
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'Message is required' });
    }
    let cleanLink = null;
    let linkType = null;
    if (link !== undefined && link !== null && String(link).trim() !== '') {
      const trimmedLink = String(link).trim();
      if (!/^(booking|client|package|approval|enquiry|tab):[a-zA-Z0-9_?=&-]+$/.test(trimmedLink)) {
        return res.status(400).json({ error: 'Invalid notification link format' });
      }
      cleanLink = trimmedLink;
      linkType = trimmedLink.split(':')[0];
    }
    const userId = Number.isInteger(Number(req.user?.id)) ? parseInt(req.user.id, 10) : null;
    const result = await query(
      'INSERT INTO notifications (message, type, user_id, link_url, link_type) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [message.slice(0, 1000), type || 'system', userId, cleanLink, linkType]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    next(err);
  }
});

router.patch('/read-all', async (req, res, next) => {
  try {
    const userId = Number.isInteger(Number(req.user?.id)) ? parseInt(req.user.id, 10) : null;
    if (userId) {
      await query('UPDATE notifications SET read = TRUE WHERE read = FALSE AND (user_id IS NULL OR user_id = $1)', [userId]);
    } else {
      await query('UPDATE notifications SET read = TRUE WHERE read = FALSE AND user_id IS NULL');
    }
    res.json({ message: 'All marked as read' });
  } catch (err) {
    next(err);
  }
});

router.delete('/clear-all', async (req, res, next) => {
  try {
    const userId = Number.isInteger(Number(req.user?.id)) ? parseInt(req.user.id, 10) : null;
    if (userId) {
      await query('DELETE FROM notifications WHERE user_id = $1', [userId]);
    }
    res.json({ message: 'All notifications cleared' });
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/read', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid notification ID' });

    const result = await query(
      'UPDATE notifications SET read = NOT read WHERE id = $1 AND (user_id IS NULL OR user_id = $2) RETURNING *',
      [id, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Notification not found or unauthorized' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid notification ID' });

    const isAdmin = req.user.role === 'admin';
    let result;
    if (isAdmin) {
      result = await query(
        'DELETE FROM notifications WHERE id = $1 RETURNING *',
        [id]
      );
    } else {
      result = await query(
        'DELETE FROM notifications WHERE id = $1 AND user_id = $2 RETURNING *',
        [id, req.user.id]
      );
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Notification not found or unauthorized' });
    }
    res.json({ message: 'Notification deleted' });
  } catch (err) {
    next(err);
  }
});

export default router;
