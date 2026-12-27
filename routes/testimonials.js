import { Router } from 'express';
import { query } from '../db/index.js';
import requireAuth from '../middleware/requireAuth.js';
import { requirePermission } from '../middleware/requireRole.js';
import { validateName, validateRating } from '../src/utils/validation.js';
import { appCache } from '../src/utils/cache.js';
import { parsePagination, buildPaginatedResponse } from '../src/utils/pagination.js';

const router = Router();

function sanitizeReviewVideos(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v) => v && typeof v === 'object' && typeof v.videoUrl === 'string' && v.videoUrl.trim())
    .map((v, idx) => ({
      id: typeof v.id === 'string' && v.id.trim() ? v.id.trim() : `rv-${Date.now()}-${idx}`,
      videoUrl: v.videoUrl.trim(),
      posterUrl: typeof v.posterUrl === 'string' ? v.posterUrl.trim() : '',
      guestName: typeof v.guestName === 'string' ? v.guestName.trim().slice(0, 120) : '',
      caption: typeof v.caption === 'string' ? v.caption.trim().slice(0, 180) : '',
    }));
}

// GET 9:16 review videos (public)
router.get('/videos', async (req, res, next) => {
  try {
    const cached = appCache.get('testimonials:videos');
    if (cached !== undefined) {
      return res.json(cached);
    }
    const result = await query("SELECT value FROM settings WHERE key = 'review_videos'");
    const videos = sanitizeReviewVideos(result.rows[0]?.value);
    const payload = { videos };
    appCache.set('testimonials:videos', payload, 120_000);
    return res.json(payload);
  } catch (err) {
    next(err);
  }
});

// PUT 9:16 review videos (admin/staff with write:testimonials)
router.put('/videos', requirePermission('write:testimonials'), async (req, res, next) => {
  try {
    if (!Array.isArray(req.body?.videos)) {
      return res.status(400).json({ error: 'videos must be an array' });
    }
    const videos = sanitizeReviewVideos(req.body.videos);
    await query(
      `INSERT INTO settings (key, value)
       VALUES ('review_videos', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(videos)]
    );
    appCache.invalidate('testimonials:videos');
    return res.json({ videos });
  } catch (err) {
    next(err);
  }
});

// GET all testimonials
router.get('/', async (req, res, next) => {
  try {
    const { type, role, status } = req.query;
    const pagination = parsePagination(req.query);
    const authHeader = req.headers.authorization;
    const hasAuth = Boolean(authHeader && authHeader.startsWith('Bearer '));
    const cacheKey = !hasAuth
      ? `testimonials:public:${type || ''}:${role || ''}:${status || ''}:${pagination.enabled ? `${pagination.page}:${pagination.limit}` : 'all'}`
      : null;

    if (cacheKey) {
      const cached = appCache.get(cacheKey);
      if (cached !== undefined) {
        return res.json(cached);
      }
    }

    let whereSql = ' WHERE 1=1';
    const params = [];

    if (type) {
      params.push(type);
      whereSql += ` AND type = $${params.length}`;
    }
    if (role) {
      params.push(role);
      whereSql += ` AND role = $${params.length}`;
    }
    if (status) {
      params.push(status);
      whereSql += ` AND status = $${params.length}`;
    } else if (!hasAuth) {
      // Unauthenticated public calls only see approved testimonials
      whereSql += ` AND (status = 'approved' OR status IS NULL)`;
    }

    let payload;
    if (pagination.enabled) {
      const [result, countRes] = await Promise.all([
        query(`SELECT * FROM testimonials${whereSql} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, pagination.limit, pagination.offset]),
        query(`SELECT COUNT(*)::int AS total FROM testimonials${whereSql}`, params)
      ]);
      payload = buildPaginatedResponse(result.rows, countRes.rows[0]?.total ?? result.rows.length, pagination);
    } else {
      const result = await query(`SELECT * FROM testimonials${whereSql} ORDER BY id DESC`, params);
      payload = result.rows;
    }

    if (cacheKey) {
      appCache.set(cacheKey, payload, 120_000);
    }
    res.json(payload);
  } catch (error) {
    next(error);
  }
});

// POST public submission (unauthenticated customer & employee story upload)
router.post('/public', async (req, res, next) => {
  try {
    const { name, location, avatar, rating, text, images, package: pkg, type, role, company } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (text && text.length > 2000) {
      return res.status(400).json({ error: 'Review text must be 2000 characters or fewer' });
    }
    if (rating !== undefined && rating !== null && rating !== '') {
      const ratingCheck = validateRating(rating);
      if (!ratingCheck.isValid) {
        return res.status(400).json({ error: 'Rating must be between 1 and 5' });
      }
    }

    const result = await query(
      `INSERT INTO testimonials (name, location, avatar, rating, text, images, package, type, role, company, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        name.trim(),
        location || '',
        avatar || '',
        rating || 5,
        text || '',
        JSON.stringify(images || []),
        pkg || '',
        type || 'consumer',
        role || 'Customer',
        company || '',
        'approved' // Auto-approved for immediate display, admin can moderate in dashboard
      ]
    );
    appCache.invalidatePrefix('testimonials:');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

// POST create a testimonial (admin endpoint)
router.post('/', requirePermission('write:testimonials'), async (req, res, next) => {
  try {
    const { name, location, avatar, rating, text, images, package: pkg, type, role, company, status } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (text && text.length > 2000) {
      return res.status(400).json({ error: 'Review text must be 2000 characters or fewer' });
    }
    if (rating !== undefined && rating !== null && rating !== '') {
      const ratingCheck = validateRating(rating);
      if (!ratingCheck.isValid) {
        return res.status(400).json({ error: 'Rating must be between 1 and 5' });
      }
    }
    const result = await query(
      `INSERT INTO testimonials (name, location, avatar, rating, text, images, package, type, role, company, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        name.trim(),
        location || '',
        avatar || '',
        rating || 5,
        text || '',
        JSON.stringify(images || []),
        pkg || '',
        type || 'consumer',
        role || 'Customer',
        company || '',
        status || 'approved'
      ]
    );
    appCache.invalidatePrefix('testimonials:');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

// PUT update a testimonial
router.put('/:id', requirePermission('write:testimonials'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, location, avatar, rating, text, images, package: pkg, type, role, company, status } = req.body;

    if (text && text.length > 2000) {
      return res.status(400).json({ error: 'Review text must be 2000 characters or fewer' });
    }
    if (rating !== undefined && rating !== null && rating !== '') {
      const ratingCheck = validateRating(rating);
      if (!ratingCheck.isValid) {
        return res.status(400).json({ error: 'Rating must be between 1 and 5' });
      }
    }

    const current = await query('SELECT * FROM testimonials WHERE id = $1', [id]);
    if (current.rows.length === 0) {
      return res.status(404).json({ error: 'Testimonial not found' });
    }

    const result = await query(
      `UPDATE testimonials SET
        name = $1,
        location = $2,
        avatar = $3,
        rating = $4,
        text = $5,
        images = $6,
        package = $7,
        type = $8,
        role = $9,
        company = $10,
        status = $11
       WHERE id = $12
       RETURNING *`,
      [
        name !== undefined ? name : current.rows[0].name,
        location !== undefined ? location : current.rows[0].location,
        avatar !== undefined ? avatar : current.rows[0].avatar,
        rating !== undefined ? rating : current.rows[0].rating,
        text !== undefined ? text : current.rows[0].text,
        images !== undefined ? JSON.stringify(images) : current.rows[0].images,
        pkg !== undefined ? pkg : current.rows[0].package,
        type !== undefined ? type : current.rows[0].type,
        role !== undefined ? role : (current.rows[0].role || 'Customer'),
        company !== undefined ? company : current.rows[0].company,
        status !== undefined ? status : (current.rows[0].status || 'approved'),
        id
      ]
    );
    appCache.invalidatePrefix('testimonials:');
    res.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

// DELETE a testimonial
router.delete('/:id', requirePermission('write:testimonials'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await query('DELETE FROM testimonials WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Testimonial not found' });
    }
    appCache.invalidatePrefix('testimonials:');
    res.json({ message: 'Testimonial deleted successfully', testimonial: result.rows[0] });
  } catch (error) {
    next(error);
  }
});

export default router;
