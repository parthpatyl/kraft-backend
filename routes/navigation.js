import { Router } from 'express';
import { query } from '../db/index.js';
import { requirePermission } from '../middleware/requireRole.js';
import { DEFAULT_NAVIGATION_MENU } from '../data/defaultNavigation.js';

const router = Router();

// GET /api/navigation - Public endpoint for customer site & admin
router.get('/', async (req, res, next) => {
  try {
    const [result, depRes] = await Promise.all([
      query("SELECT value FROM settings WHERE key = 'navigation_menu'"),
      Promise.resolve(query(
        `SELECT gd.id, gd.package_id, gd.title, p.name AS package_name, p.region AS package_region
         FROM group_departures gd
         JOIN packages p ON p.id = gd.package_id
         WHERE p.is_published IS NOT FALSE
         ORDER BY gd.departure_date ASC`
      )).catch(() => null),
    ]);

    let menu = (result.rows && result.rows.length > 0 && result.rows[0].value)
      ? result.rows[0].value
      : null;

    if (!menu) {
      await query(
        `INSERT INTO settings (key, value)
         VALUES ('navigation_menu', $1)
         ON CONFLICT (key) DO NOTHING`,
        [JSON.stringify(DEFAULT_NAVIGATION_MENU)]
      );
      menu = DEFAULT_NAVIGATION_MENU;
    }

    if (depRes && Array.isArray(depRes.rows) && Array.isArray(menu)) {
      const liveHighlights = depRes.rows.map((d) => ({
        id: `gd-${d.id}`,
        title: d.title || d.package_name,
        region: d.package_region || 'All',
        destination: d.package_name || d.title,
        active: true,
      }));
      const liveLinks = liveHighlights.map((h) => ({
        label: h.title,
        page: 'destinations',
        region: h.region,
        search: h.destination,
      }));
      menu = menu.map((item) =>
        item.id === 'group_tours'
          ? {
              ...item,
              tourHighlights: liveHighlights,
              columns: [{ heading: item.columns?.[0]?.heading || 'Popular Group Expeditions', links: liveLinks }],
            }
          : item
      );
    }

    res.json(menu);
  } catch (error) {
    next(error);
  }
});

// PUT /api/navigation - Update navigation hierarchy (admin/manager with write:settings)
router.put('/', requirePermission('write:settings'), async (req, res, next) => {
  try {
    let newMenu = Array.isArray(req.body) ? req.body : req.body?.menu;
    if (!Array.isArray(newMenu)) {
      return res.status(400).json({ error: 'Navigation menu data must be an array' });
    }

    // If tourHighlights / highlights were passed at top level in an object wrapper, embed them into dropdown item (e.g. group_tours)
    const rootHighlights = req.body?.tourHighlights || req.body?.highlights;
    if (!Array.isArray(req.body) && Array.isArray(rootHighlights)) {
      newMenu = newMenu.map((item) => {
        if (item.id === 'group_tours' || item.type === 'dropdown') {
          return { ...item, tourHighlights: rootHighlights };
        }
        return item;
      });
    }

    const result = await query(
      `INSERT INTO settings (key, value)
       VALUES ('navigation_menu', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       RETURNING value`,
      [JSON.stringify(newMenu)]
    );

    res.json(result.rows[0].value);
  } catch (error) {
    next(error);
  }
});

// POST /api/navigation/reset - Reset navigation menu back to original defaults
router.post('/reset', requirePermission('write:settings'), async (req, res, next) => {
  try {
    const result = await query(
      `INSERT INTO settings (key, value)
       VALUES ('navigation_menu', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       RETURNING value`,
      [JSON.stringify(DEFAULT_NAVIGATION_MENU)]
    );

    res.json(result.rows[0].value);
  } catch (error) {
    next(error);
  }
});

const DEFAULT_DESTINATION_CAROUSEL = [];

const LEGACY_CAROUSEL_IMAGE_MAP = {
  '/assets/unsplash-swiss-alps.webp': 'https://images.unsplash.com/photo-1531366936337-7c912a4589a7?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-dubai.webp': 'https://images.unsplash.com/photo-1512453979798-5ea266f8880c?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-bali.webp': 'https://images.unsplash.com/photo-1537996194471-e657df975ab4?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-greece.webp': 'https://images.unsplash.com/photo-1570077188670-e3a8d69ac5ff?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-amalfi.webp': 'https://images.unsplash.com/photo-1533658280853-e4a10c25a30d?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-kashmir.webp': 'https://images.unsplash.com/photo-1595815771614-ade9d652a65d?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-african-safari.webp': 'https://images.unsplash.com/photo-1516426122078-c23e76319801?auto=format&fit=crop&w=600&q=80',
  '/assets/unsplash-pkg-card.webp': 'https://images.unsplash.com/photo-1528127269322-539801943592?auto=format&fit=crop&w=600&q=80',
};

function normalizeCarouselItem(item, publishedPackages = null) {
  const rawImg = typeof item?.image === 'string' ? item.image.trim() : '';
  const image = LEGACY_CAROUSEL_IMAGE_MAP[rawImg] || rawImg;

  if (!Array.isArray(publishedPackages)) {
    return { ...item, image };
  }

  const term = String(item?.search || item?.name || '').trim().toLowerCase();
  const count = term
    ? publishedPackages.filter((p) => {
        const hay = `${p.name || ''} ${p.region || ''} ${p.description || ''}`.toLowerCase();
        return hay.includes(term);
      }).length
    : 0;

  const tourCount = count === 0 ? 'Coming soon' : `${count} ${count === 1 ? 'tour' : 'tours'}`;
  return { ...item, image, tourCount, _matchCount: count };
}

// GET /api/navigation/carousel - Destination carousel items
router.get('/carousel', async (req, res, next) => {
  try {
    const [result, pkgRes] = await Promise.all([
      query("SELECT value FROM settings WHERE key = 'destination_carousel'"),
      Promise.resolve(query('SELECT name, region, description, card_image FROM packages WHERE is_published IS NOT FALSE')).catch(() => null),
    ]);
    const pkgs = pkgRes?.rows || null;
    if (result.rows && result.rows.length > 0 && Array.isArray(result.rows[0].value)) {
      const normalized = result.rows[0].value.map((item) => normalizeCarouselItem(item, pkgs));
      if (!Array.isArray(pkgs)) {
        return res.json(normalized);
      }
      const matched = normalized
        .filter((item) => item._matchCount > 0)
        .map(({ _matchCount, ...rest }) => rest);

      // Ensure every live package region has at least one carousel card
      for (const p of pkgs) {
        const reg = (p.region || '').trim();
        if (!reg) continue;
        const alreadyCovered = matched.some(
          (m) => (m.region || '').toLowerCase() === reg.toLowerCase()
            || (p.name || '').toLowerCase().includes((m.search || m.name || '').toLowerCase())
        );
        if (!alreadyCovered) {
          const regionCount = pkgs.filter((x) => (x.region || '').toLowerCase() === reg.toLowerCase()).length;
          matched.push({
            id: reg.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            name: reg,
            image: p.card_image || LEGACY_CAROUSEL_IMAGE_MAP['/assets/unsplash-african-safari.webp'],
            region: reg,
            search: reg,
            isActive: true,
            tourCount: `${regionCount} ${regionCount === 1 ? 'tour' : 'tours'}`,
          });
        }
      }
      return res.json(matched);
    }
    res.json(DEFAULT_DESTINATION_CAROUSEL);
  } catch (error) {
    next(error);
  }
});

// PUT /api/navigation/carousel - Update destination carousel items (admin/manager with write:settings)
router.put('/carousel', requirePermission('write:settings'), async (req, res, next) => {
  try {
    const items = Array.isArray(req.body) ? req.body : req.body?.items;
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: 'Destination carousel data must be an array' });
    }

    const sanitizedItems = items.map((item) => normalizeCarouselItem(item));

    const result = await query(
      `INSERT INTO settings (key, value)
       VALUES ('destination_carousel', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       RETURNING value`,
      [JSON.stringify(sanitizedItems)]
    );

    res.json(result.rows[0].value);
  } catch (error) {
    next(error);
  }
});

export default router;
