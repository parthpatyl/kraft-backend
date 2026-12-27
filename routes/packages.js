import { Router } from 'express';
import { query } from '../db/index.js';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { requirePermission } from '../middleware/requireRole.js';
import { roleHas } from '../middleware/permissions.js';
import { notifyAll } from '../middleware/notify.js';
import { appCache } from '../src/utils/cache.js';
import { parsePagination, buildPaginatedResponse } from '../src/utils/pagination.js';

const router = Router();

function tryDecodeUser(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7);
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    return jwt.verify(token, secret);
  } catch {
    return null;
  }
}

const SUPPORTED_CURRENCIES = new Set(['INR', 'USD', 'EUR']);

function normalizeCurrency(val) {
  const upper = typeof val === 'string' ? val.trim().toUpperCase() : 'INR';
  return SUPPORTED_CURRENCIES.has(upper) ? upper : 'INR';
}

function normalizeCities(val) {
  if (!Array.isArray(val)) return [];
  const seen = new Set();
  const result = [];
  for (const item of val) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function convertToInrAndUsd(rawPrice, currency, { inrToUsdRate = 0, eurToInrRate = 0 } = {}) {
  const round2 = (n) => Math.round(n * 100) / 100;
  if (currency === 'USD') {
    const inr = inrToUsdRate > 0 ? round2(rawPrice * inrToUsdRate) : rawPrice;
    return { inr, usd: rawPrice };
  }
  if (currency === 'EUR') {
    const inr = eurToInrRate > 0 ? round2(rawPrice * eurToInrRate) : rawPrice;
    const usd = (eurToInrRate > 0 && inrToUsdRate > 0) ? round2(inr / inrToUsdRate) : undefined;
    return { inr, usd };
  }
  const usd = inrToUsdRate > 0 ? round2(rawPrice / inrToUsdRate) : undefined;
  return { inr: rawPrice, usd };
}

function mapPackageToFrontend(row, { admin = false, financials = false, inrToUsdRate = 0, eurToInrRate = 0 } = {}) {
  const rawPrice = Number(row.base_price);
  const compareAtPrice = row.compare_at_price !== null && row.compare_at_price !== undefined ? Number(row.compare_at_price) : null;
  const costPrice = row.cost_price ? Number(row.cost_price) : null;
  const taxRate = row.tax_rate !== null && row.tax_rate !== undefined ? Number(row.tax_rate) : null;
  const currency = normalizeCurrency(row.currency);
  const { inr: convertedInr, usd: convertedUsd } = convertToInrAndUsd(rawPrice, currency, { inrToUsdRate, eurToInrRate });

  const base = {
    id: row.id,
    name: row.name,
    duration: row.duration,
    days: row.days ?? null,
    nights: row.nights ?? null,
    region: row.region,
    state: row.state ?? '',
    country: row.country ?? '',
    cities: Array.isArray(row.cities) ? row.cities : [],
    slots: { booked: row.slots_booked, total: row.slots_total },
    trend: row.trend,
    inclusionsSelection: row.inclusions_selection,
    heroImage: row.hero_image,
    cardImage: row.card_image,
    description: row.description,
    highlights: row.highlights ?? [],
    inclusions: row.inclusions ?? [],
    exclusions: row.exclusions ?? [],
    itinerary: row.itinerary ?? [],
    bestMonth: row.best_month ?? '',
    ctaBadge: row.cta_badge ?? '',
    year: row.year ?? '',
    compareAtPrice,
    isBespoke: row.is_bespoke ?? false,
    isPublished: row.is_published !== false,
    weatherCity: row.weather_city ?? '',
    category: row.category ?? 'standard',
    categoryIds: row.category_ids || [],
    currency,
    specialNotes: row.special_notes ?? '',
    taxRate,
    taxInclusive: row.tax_inclusive ?? true,
    termsAndConditions: row.terms_and_conditions ?? ''
  };

  const rate = inrToUsdRate > 0 ? inrToUsdRate : 0;

  if (financials) {
    return {
      ...base,
      basePrice: rawPrice,
      costPrice,
      ...(convertedUsd !== undefined ? {
        usdBasePrice: convertedUsd,
        usdCostPrice: costPrice && currency === 'INR' && rate ? Math.round(costPrice / rate * 100) / 100 : (currency === 'USD' ? costPrice : null)
      } : {})
    };
  }

  if (admin) {
    return {
      ...base,
      basePrice: rawPrice,
      costPrice,
      ...(convertedUsd !== undefined ? { usdBasePrice: convertedUsd } : {})
    };
  }

  return {
    ...base,
    price: rawPrice
  };
}

function validatePrice(val, name) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'number' || isNaN(val) || val < 0) {
    return new Error(`"${name}" must be a non-negative number`);
  }
  return null;
}

// GET all packages (optional ?category= and ?region= filters)
router.get('/', async (req, res, next) => {
  try {
    const user = tryDecodeUser(req);
    const isAdmin = !!user;
    const canViewFinancials = user ? roleHas(user.role, 'read:financials') : false;
    const { category, region, published } = req.query;
    const pagination = parsePagination(req.query);
    const cacheKey = !isAdmin
      ? `packages:public:${category || ''}:${region || ''}:${pagination.enabled ? `${pagination.page}:${pagination.limit}` : 'all'}`
      : null;

    if (cacheKey) {
      const cached = appCache.get(cacheKey);
      if (cached !== undefined) {
        return res.json(cached);
      }
    }

    let whereClause = '';
    const params = [];
    const conditions = [];

    if (!isAdmin) {
      conditions.push('p.is_published IS NOT FALSE');
    } else if (published === 'true') {
      conditions.push('p.is_published IS NOT FALSE');
    } else if (published === 'false') {
      conditions.push('p.is_published IS FALSE');
    }

    if (category) {
      params.push(category);
      conditions.push(`p.category = $${params.length}`);
    }
    if (region) {
      params.push(region);
      conditions.push(`p.region = $${params.length}`);
    }

    if (conditions.length > 0) {
      whereClause = ' WHERE ' + conditions.join(' AND ');
    }

    let sql = `
      SELECT p.*, COALESCE(
        (SELECT json_agg(category_id) FROM package_speciality_categories WHERE package_id = p.id),
        '[]'::json
      ) AS category_ids 
      FROM packages p${whereClause} ORDER BY p.created_at DESC
    `;

    let pkgResult, settingsResult, countResult;
    if (pagination.enabled) {
      const dataParams = [...params, pagination.limit, pagination.offset];
      sql += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      [pkgResult, settingsResult, countResult] = await Promise.all([
        query(sql, dataParams),
        query("SELECT value FROM settings WHERE key = 'agency_settings'"),
        query(`SELECT COUNT(*)::int AS total FROM packages p${whereClause}`, params)
      ]);
    } else {
      [pkgResult, settingsResult] = await Promise.all([
        query(sql, params),
        query("SELECT value FROM settings WHERE key = 'agency_settings'")
      ]);
    }

    const inrToUsdRate = settingsResult.rows[0]?.value?.inrToUsdRate || 0;
    const eurToInrRate = settingsResult.rows[0]?.value?.eurToInrRate || 0;
    const mapped = pkgResult.rows.map((row) =>
      mapPackageToFrontend(row, {
        admin: isAdmin,
        financials: canViewFinancials,
        inrToUsdRate,
        eurToInrRate
      })
    );

    const payload = pagination.enabled
      ? buildPaginatedResponse(mapped, countResult.rows[0]?.total ?? mapped.length, pagination)
      : mapped;

    if (cacheKey) {
      appCache.set(cacheKey, payload, 60_000);
    }
    res.json(payload);
  } catch (error) {
    next(error);
  }
});

// GET single package by ID (case-insensitive)
router.get('/:id', async (req, res, next) => {
  try {
    const user = tryDecodeUser(req);
    const isAdmin = !!user;
    const canViewFinancials = user ? roleHas(user.role, 'read:financials') : false;
    const { id } = req.params;

    const sql = `
      SELECT p.*, COALESCE(
        (SELECT json_agg(category_id) FROM package_speciality_categories WHERE package_id = p.id),
        '[]'::json
      ) AS category_ids 
      FROM packages p
      WHERE LOWER(p.id) = LOWER($1)
      LIMIT 1
    `;

    const [pkgResult, settingsResult] = await Promise.all([
      query(sql, [id]),
      query("SELECT value FROM settings WHERE key = 'agency_settings'")
    ]);

    if (pkgResult.rows.length === 0) {
      return res.status(404).json({ error: 'Package not found' });
    }
    if (!isAdmin && pkgResult.rows[0].is_published === false) {
      return res.status(404).json({ error: 'Package not found' });
    }

    const inrToUsdRate = settingsResult.rows[0]?.value?.inrToUsdRate || 0;
    const eurToInrRate = settingsResult.rows[0]?.value?.eurToInrRate || 0;
    const mapped = mapPackageToFrontend(pkgResult.rows[0], {
      admin: isAdmin,
      financials: canViewFinancials,
      inrToUsdRate,
      eurToInrRate
    });

    res.json(mapped);
  } catch (error) {
    next(error);
  }
});

// POST a new package
router.post('/', requirePermission('create:packages'), async (req, res, next) => {
  try {
    const {
      name,
      duration,
      basePrice,
      compareAtPrice,
      costPrice,
      taxRate,
      taxInclusive,
      region,
      state,
      country,
      category,
      slots,
      trend,
      inclusionsSelection,
      heroImage,
      cardImage,
      description,
      highlights,
      inclusions,
      exclusions,
      itinerary,
      bestMonth,
      ctaBadge,
      isBespoke,
      weatherCity,
      termsAndConditions,
      currency,
      specialNotes,
      isPublished,
      days,
      nights,
      categoryIds,
      cities,
      year
    } = req.body;

    const err = validatePrice(basePrice, 'basePrice')
      || validatePrice(compareAtPrice, 'compareAtPrice')
      || validatePrice(costPrice, 'costPrice')
      || validatePrice(taxRate, 'taxRate');
    if (err) return res.status(400).json({ error: err.message });

    const id = req.body.id || `PKG-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
    const settingsRes = await query("SELECT value FROM settings WHERE key = 'agency_settings'");
    const inrToUsdRate = settingsRes.rows[0]?.value?.inrToUsdRate || 0;
    const eurToInrRate = settingsRes.rows[0]?.value?.eurToInrRate || 0;

    const slots_booked = slots?.booked || 0;
    const slots_total = slots?.total || 10;

    const queryText = `
      INSERT INTO packages (id, name, duration, base_price, cost_price, tax_rate, tax_inclusive, region, state, country, category, slots_booked, slots_total, trend, inclusions_selection, hero_image, card_image, description, highlights, inclusions, exclusions, itinerary, best_month, cta_badge, is_bespoke, weather_city, terms_and_conditions, currency, special_notes, is_published, days, nights, cities, year, compare_at_price)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $32, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $33, $34, $35)
      RETURNING *
    `;

    const result = await query(queryText, [
      id,
      name,
      duration,
      basePrice ?? 0,
      costPrice ?? null,
      taxRate ?? null,
      taxInclusive ?? true,
      region ?? null,
      (region === 'India' && state) ? String(state).trim() : (state ? String(state).trim() : null),
      category ?? 'standard',
      slots_booked,
      slots_total,
      trend ?? null,
      inclusionsSelection ? JSON.stringify(inclusionsSelection) : null,
      heroImage ?? null,
      cardImage ?? null,
      description ?? null,
      highlights ?? [],
      inclusions ?? [],
      exclusions ?? [],
      itinerary ? JSON.stringify(itinerary) : null,
      bestMonth ?? null,
      ctaBadge ?? null,
      isBespoke ?? false,
      weatherCity ?? null,
      termsAndConditions ?? null,
      normalizeCurrency(currency),
      specialNotes ?? null,
      isPublished !== undefined ? Boolean(isPublished) : true,
      days != null ? Number(days) : null,
      nights != null ? Number(nights) : null,
      country ? String(country).trim() : null,
      normalizeCities(cities),
      typeof year === 'string' && year.trim() ? year.trim().slice(0, 20) : (typeof year === 'number' ? String(year).slice(0, 20) : null),
      compareAtPrice != null && compareAtPrice > 0 ? compareAtPrice : null
    ]);

    // Sync categories in a single batch query (avoids N+1)
    if (Array.isArray(categoryIds) && categoryIds.length > 0) {
      await query(
        `INSERT INTO package_speciality_categories (package_id, category_id)
         SELECT $1, unnest($2::text[])
         ON CONFLICT DO NOTHING`,
        [id, categoryIds]
      );
    }
    appCache.invalidatePrefix('packages:');

    const packageRow = result.rows[0];
    packageRow.category_ids = categoryIds || [];

    res.status(201).json(mapPackageToFrontend(packageRow, { admin: true, financials: true, inrToUsdRate, eurToInrRate }));
  } catch (error) {
    next(error);
  }
});

// PUT update a package
router.put('/:id', requirePermission('write:packages'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      name,
      duration,
      basePrice,
      compareAtPrice,
      costPrice,
      taxRate,
      taxInclusive,
      region,
      state,
      country,
      category,
      slots,
      trend,
      inclusionsSelection,
      heroImage,
      cardImage,
      description,
      highlights,
      inclusions,
      exclusions,
      itinerary,
      bestMonth,
      ctaBadge,
      isBespoke,
      weatherCity,
      termsAndConditions,
      currency,
      specialNotes,
      isPublished,
      days,
      nights,
      categoryIds,
      cities,
      year
    } = req.body;

    const err = validatePrice(basePrice, 'basePrice')
      || validatePrice(compareAtPrice, 'compareAtPrice')
      || validatePrice(costPrice, 'costPrice')
      || validatePrice(taxRate, 'taxRate');
    if (err) return res.status(400).json({ error: err.message });

    const currentPkgRes = await query('SELECT * FROM packages WHERE id = $1', [id]);
    if (currentPkgRes.rows.length === 0) {
      return res.status(404).json({ error: 'Package not found' });
    }

    const current = currentPkgRes.rows[0];

    // Pricing change detection — operations changes need approval
    // Skip null values (unpopulated form fields sent as null by frontend)
    const PRICING_FIELDS = ['basePrice', 'compareAtPrice', 'costPrice', 'taxRate'];
    const dbCol = (f) => f === 'basePrice' ? 'base_price' : f === 'costPrice' ? 'cost_price' : 'tax_rate';
    const hasPricingChange = PRICING_FIELDS.some(f =>
      req.body[f] !== undefined && req.body[f] !== null
      && Number(req.body[f]) !== Number(current[dbCol(f)])
    );
    if (hasPricingChange && !roleHas(req.user.role, 'write:packages.pricing')) {
      const after = {};
      const before = {};
      PRICING_FIELDS.forEach(f => {
        before[f] = current[dbCol(f)];
        if (req.body[f] !== undefined && req.body[f] !== null) {
          after[f] = req.body[f];
        } else {
          after[f] = current[dbCol(f)];
        }
      });

      const approvalPayload = {
        kind: 'change:package.pricing',
        entityId: id,
        before,
        after,
        note: req.body.notes || ''
      };

      const aprId = `APR-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
      await query(
        `INSERT INTO approvals (id, action, entity_type, entity_id, requested_by, payload, reason)
         VALUES ($1, 'change:package.pricing', 'package', $2, $3, $4, $5)`,
        [aprId, id, req.user.id, JSON.stringify(approvalPayload), 'Pricing change requires admin approval']
      );

      const adminUsers = await query("SELECT id, email, name FROM users WHERE role = 'admin'");
      await Promise.allSettled(
        adminUsers.rows.map((admin) =>
          notifyAll({
            userId: admin.id,
            userEmail: admin.email,
            message: `Operations user requested pricing change on package ${id}. Review in Approvals panel.`,
            subject: `Approval Needed — Package ${id} Pricing Change`,
            link: 'tab:approvals?status=pending'
          })
        )
      );

      return res.status(202).json({
        approvalPending: true,
        approvalId: aprId,
        message: 'Pricing change requires admin approval. An approval request has been submitted.'
      });
    }

    const settingsRes = await query("SELECT value FROM settings WHERE key = 'agency_settings'");
    const inrToUsdRate = settingsRes.rows[0]?.value?.inrToUsdRate || 0;
    const eurToInrRate = settingsRes.rows[0]?.value?.eurToInrRate || 0;

    const slots_booked = slots ? slots.booked : current.slots_booked;
    const slots_total = slots ? slots.total : current.slots_total;

    const queryText = `
      UPDATE packages SET
        name = $1,
        duration = $2,
        base_price = $3,
        cost_price = $4,
        tax_rate = $5,
        tax_inclusive = $6,
        region = $7,
        state = $31,
        country = $32,
        category = $8,
        slots_booked = $9,
        slots_total = $10,
        trend = $11,
        inclusions_selection = $12,
        hero_image = $13,
        card_image = $14,
        description = $15,
        highlights = $16,
        inclusions = $17,
        exclusions = $18,
        itinerary = $19,
        best_month = $20,
        cta_badge = $21,
        is_bespoke = $22,
        weather_city = $23,
        terms_and_conditions = $24,
        currency = $25,
        special_notes = $26,
        is_published = $27,
        days = $28,
        nights = $29,
        cities = $33,
        year = $34,
        compare_at_price = $35
      WHERE id = $30
      RETURNING *
    `;

    const result = await query(queryText, [
      name !== undefined ? name : current.name,
      duration !== undefined ? duration : current.duration,
      basePrice !== undefined ? basePrice : current.base_price,
      costPrice != null ? costPrice : current.cost_price,
      taxRate != null ? taxRate : current.tax_rate,
      taxInclusive !== undefined ? taxInclusive : current.tax_inclusive,
      region !== undefined ? region : current.region,
      category ?? current.category ?? 'standard',
      slots_booked,
      slots_total,
      trend !== undefined ? trend : current.trend,
      inclusionsSelection !== undefined ? JSON.stringify(inclusionsSelection) : (current.inclusions_selection ? JSON.stringify(current.inclusions_selection) : null),
      heroImage !== undefined ? heroImage : current.hero_image,
      cardImage !== undefined ? cardImage : current.card_image,
      description !== undefined ? description : current.description,
      highlights !== undefined ? highlights : current.highlights,
      inclusions !== undefined ? inclusions : current.inclusions,
      exclusions !== undefined ? exclusions : current.exclusions,
      itinerary !== undefined ? JSON.stringify(itinerary) : (current.itinerary ? JSON.stringify(current.itinerary) : null),
      bestMonth !== undefined ? bestMonth : current.best_month,
      ctaBadge !== undefined ? ctaBadge : current.cta_badge,
      isBespoke !== undefined ? isBespoke : current.is_bespoke,
      weatherCity !== undefined ? weatherCity : current.weather_city,
      termsAndConditions !== undefined ? termsAndConditions : current.terms_and_conditions,
      currency !== undefined ? normalizeCurrency(currency) : normalizeCurrency(current.currency),
      specialNotes !== undefined ? specialNotes : current.special_notes,
      isPublished !== undefined ? Boolean(isPublished) : (current.is_published !== false),
      days !== undefined ? (days != null ? Number(days) : null) : current.days,
      nights !== undefined ? (nights != null ? Number(nights) : null) : current.nights,
      id,
      req.body.state !== undefined ? (req.body.state ? String(req.body.state).trim() : null) : (current.state ?? null),
      req.body.country !== undefined ? (req.body.country ? String(req.body.country).trim() : null) : (current.country ?? null),
      req.body.cities !== undefined ? normalizeCities(req.body.cities) : (current.cities ?? []),
      req.body.year !== undefined ? (typeof req.body.year === 'string' && req.body.year.trim() ? req.body.year.trim().slice(0, 20) : (typeof req.body.year === 'number' ? String(req.body.year).slice(0, 20) : null)) : (current.year ?? null),
      req.body.compareAtPrice !== undefined ? (req.body.compareAtPrice != null && req.body.compareAtPrice > 0 ? req.body.compareAtPrice : null) : (current.compare_at_price ?? null)
    ]);

    // Sync categories in a single batch query (avoids N+1)
    if (Array.isArray(categoryIds)) {
      await query('DELETE FROM package_speciality_categories WHERE package_id = $1', [id]);
      if (categoryIds.length > 0) {
        await query(
          `INSERT INTO package_speciality_categories (package_id, category_id)
           SELECT $1, unnest($2::text[])
           ON CONFLICT DO NOTHING`,
          [id, categoryIds]
        );
      }
    }
    appCache.invalidatePrefix('packages:');

    const packageRow = result.rows[0];
    packageRow.category_ids = categoryIds !== undefined ? categoryIds : (
      await query('SELECT category_id FROM package_speciality_categories WHERE package_id = $1', [id])
    ).rows.map(r => r.category_id);

    res.json(mapPackageToFrontend(packageRow, { admin: true, financials: true, inrToUsdRate, eurToInrRate }));
  } catch (error) {
    next(error);
  }
});

// PATCH /api/packages/:id/visibility — toggle published/archived state without triggering pricing approval
router.patch('/:id/visibility', requirePermission('write:packages'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { isPublished } = req.body;
    if (typeof isPublished !== 'boolean') {
      return res.status(400).json({ error: 'isPublished boolean is required' });
    }

    const [result, settingsRes] = await Promise.all([
      query('UPDATE packages SET is_published = $1 WHERE id = $2 RETURNING *', [isPublished, id]),
      query("SELECT value FROM settings WHERE key = 'agency_settings'")
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Package not found' });
    }

    const inrToUsdRate = settingsRes.rows[0]?.value?.inrToUsdRate || 0;
    const eurToInrRate = settingsRes.rows[0]?.value?.eurToInrRate || 0;
    appCache.invalidatePrefix('packages:');
    res.json(mapPackageToFrontend(result.rows[0], { admin: true, financials: true, inrToUsdRate, eurToInrRate }));
  } catch (error) {
    next(error);
  }
});

// DELETE a package
// Only admin can delete packages
router.delete('/:id', requirePermission('delete:packages'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [result, settingsRes] = await Promise.all([
      query('DELETE FROM packages WHERE id = $1 RETURNING *', [id]),
      query("SELECT value FROM settings WHERE key = 'agency_settings'")
    ]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Package not found' });
    }
    const inrToUsdRate = settingsRes.rows[0]?.value?.inrToUsdRate || 0;
    appCache.invalidatePrefix('packages:');
    res.json({ message: 'Package deleted successfully', package: mapPackageToFrontend(result.rows[0], { admin: true, financials: true, inrToUsdRate }) });
  } catch (error) {
    next(error);
  }
});

export default router;