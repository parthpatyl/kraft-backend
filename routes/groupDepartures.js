import { Router } from 'express';
import { query } from '../db/index.js';
import { requirePermission } from '../middleware/requireRole.js';
import { validatePrice, validateInteger, validateNumber } from '../src/utils/validation.js';

const router = Router();

const SUPPORTED_CURRENCIES = new Set(['INR', 'USD', 'EUR']);

function normalizeCurrency(val) {
  const upper = typeof val === 'string' ? val.trim().toUpperCase() : 'INR';
  return SUPPORTED_CURRENCIES.has(upper) ? upper : 'INR';
}

function mapDepartureToFrontend(row) {
  return {
    id: row.id,
    packageId: row.package_id,
    packageName: row.package_name,
    packageRegion: row.package_region,
    packageDuration: row.package_duration,
    packageCardImage: row.package_card_image,
    packageBasePrice: row.package_base_price != null ? Number(row.package_base_price) : null,
    packageCurrency: normalizeCurrency(row.package_currency),
    title: row.title,
    departureDate: row.departure_date,
    returnDate: row.return_date,
    slots: {
      booked: row.slots_booked != null ? Number(row.slots_booked) : 0,
      total: row.slots_total != null ? Number(row.slots_total) : 20
    },
    priceModifier: row.price_modifier != null ? Number(row.price_modifier) : 0,
    costPrice: row.cost_price != null ? Number(row.cost_price) : 0,
    ctaBadge: row.cta_badge || '',
    inclusions: row.inclusions || [],
    exclusions: row.exclusions || [],
    highlights: row.highlights || [],
    itinerary: typeof row.itinerary === 'string' ? JSON.parse(row.itinerary) : (row.itinerary || []),
    status: row.status,
    notes: row.notes,
    termsAndConditions: row.terms_and_conditions || '',
  };
}

router.get('/', async (req, res, next) => {
  try {
    const { packageId } = req.query;
    const isAdmin = Boolean(req.headers.authorization && req.headers.authorization.startsWith('Bearer '));
    let sql = `SELECT gd.*,
              p.name AS package_name,
              p.region AS package_region,
              p.duration AS package_duration,
              p.card_image AS package_card_image,
              p.base_price AS package_base_price,
              p.currency AS package_currency
       FROM group_departures gd
       LEFT JOIN packages p ON p.id = gd.package_id`;
    const params = [];
    const conditions = [];
    if (!isAdmin) {
      conditions.push('p.is_published IS NOT FALSE');
    }
    if (packageId) {
      params.push(packageId);
      conditions.push(`gd.package_id = $${params.length}`);
    }
    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }
    sql += ` ORDER BY gd.departure_date ASC`;
    const result = await query(sql, params);
    res.json(result.rows.map(mapDepartureToFrontend));
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await query(
      `SELECT gd.*,
              p.name AS package_name,
              p.region AS package_region,
              p.duration AS package_duration,
              p.card_image AS package_card_image,
              p.base_price AS package_base_price,
              p.currency AS package_currency
       FROM group_departures gd
       LEFT JOIN packages p ON p.id = gd.package_id
       WHERE gd.id = $1`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Departure not found' });
    }
    res.json(mapDepartureToFrontend(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

router.post('/', requirePermission('create:packages', 'write:packages'), async (req, res, next) => {
  try {
    const { packageId, title, departureDate, returnDate, slotsTotal, priceModifier, costPrice, ctaBadge, inclusions, exclusions, highlights, itinerary, status, notes, termsAndConditions, slots } = req.body;
    const finalSlotsTotal = slotsTotal ?? slots?.total ?? 20;

    const slotsCheck = validateInteger(finalSlotsTotal, { min: 1, fieldName: 'slotsTotal' });
    if (!slotsCheck.isValid) {
      return res.status(400).json({ error: slotsCheck.error, field: 'slotsTotal' });
    }

    if (priceModifier !== undefined && priceModifier !== null && priceModifier !== '') {
      const modCheck = validateNumber(priceModifier, { fieldName: 'priceModifier' });
      if (!modCheck.isValid) {
        return res.status(400).json({ error: modCheck.error, field: 'priceModifier' });
      }
    }

    if (costPrice !== undefined && costPrice !== null && costPrice !== '') {
      const costCheck = validatePrice(costPrice, 'costPrice');
      if (!costCheck.isValid) {
        return res.status(400).json({ error: costCheck.error, field: 'costPrice' });
      }
    }

    const finalItinerary = typeof itinerary === 'string' ? itinerary : JSON.stringify(itinerary || []);

    // Guard against duplicate accidental double-submissions for the same package & date range
    if (packageId && departureDate) {
      const dupCheck = await query(
        `SELECT id FROM group_departures
         WHERE package_id = $1 AND departure_date = $2 AND COALESCE(return_date, departure_date) = COALESCE($3::date, $2::date)
         LIMIT 1`,
        [packageId, departureDate, returnDate || null]
      );
      if (dupCheck.rows.length > 0) {
        return res.status(409).json({
          error: 'A departure for this package and date range already exists.',
          existingId: dupCheck.rows[0].id,
        });
      }
    }

    const result = await query(
      `INSERT INTO group_departures (package_id, title, departure_date, return_date, slots_total, price_modifier, cost_price, cta_badge, inclusions, exclusions, highlights, itinerary, status, notes, terms_and_conditions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        packageId,
        title,
        departureDate,
        returnDate,
        finalSlotsTotal,
        priceModifier ?? 0,
        costPrice ?? 0,
        ctaBadge || null,
        inclusions || [],
        exclusions || [],
        highlights || [],
        finalItinerary,
        status || 'scheduled',
        notes || null,
        termsAndConditions || null
      ]
    );
    const newId = result.rows[0].id;
    const fullRes = await query(
      `SELECT gd.*,
              p.name AS package_name,
              p.region AS package_region,
              p.duration AS package_duration,
              p.card_image AS package_card_image,
              p.base_price AS package_base_price,
              p.currency AS package_currency
       FROM group_departures gd
       LEFT JOIN packages p ON p.id = gd.package_id
       WHERE gd.id = $1`,
      [newId]
    );
    res.status(201).json(mapDepartureToFrontend(fullRes.rows[0]));
  } catch (error) {
    next(error);
  }
});

router.put('/:id', requirePermission('write:packages'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { packageId, title, departureDate, returnDate, slotsTotal, slotsBooked, priceModifier, costPrice, ctaBadge, inclusions, exclusions, highlights, itinerary, status, notes, termsAndConditions, slots } = req.body;

    const current = await query('SELECT * FROM group_departures WHERE id = $1', [id]);
    if (current.rows.length === 0) {
      return res.status(404).json({ error: 'Departure not found' });
    }

    const finalSlotsTotal = slotsTotal ?? slots?.total ?? current.rows[0].slots_total;
    const finalSlotsBooked = slotsBooked ?? slots?.booked ?? current.rows[0].slots_booked;

    const slotsCheck = validateInteger(finalSlotsTotal, { min: 1, fieldName: 'slotsTotal' });
    if (!slotsCheck.isValid) {
      return res.status(400).json({ error: slotsCheck.error, field: 'slotsTotal' });
    }

    const bookedCheck = validateInteger(finalSlotsBooked, { min: 0, fieldName: 'slotsBooked' });
    if (!bookedCheck.isValid) {
      return res.status(400).json({ error: bookedCheck.error, field: 'slotsBooked' });
    }

    if (priceModifier !== undefined && priceModifier !== null && priceModifier !== '') {
      const modCheck = validateNumber(priceModifier, { fieldName: 'priceModifier' });
      if (!modCheck.isValid) {
        return res.status(400).json({ error: modCheck.error, field: 'priceModifier' });
      }
    }

    if (costPrice !== undefined && costPrice !== null && costPrice !== '') {
      const costCheck = validatePrice(costPrice, 'costPrice');
      if (!costCheck.isValid) {
        return res.status(400).json({ error: costCheck.error, field: 'costPrice' });
      }
    }

    const finalItinerary = itinerary !== undefined 
      ? (typeof itinerary === 'string' ? itinerary : JSON.stringify(itinerary || []))
      : current.rows[0].itinerary;

    await query(
      `UPDATE group_departures SET
        package_id = $1, title = $2, departure_date = $3, return_date = $4,
        slots_total = $5, slots_booked = $6, price_modifier = $7, cost_price = $8,
        cta_badge = $9, inclusions = $10, exclusions = $11, highlights = $12,
        itinerary = $13, status = $14, notes = $15, terms_and_conditions = $16
       WHERE id = $17`,
      [
        packageId ?? current.rows[0].package_id,
        title ?? current.rows[0].title,
        departureDate ?? current.rows[0].departure_date,
        returnDate ?? current.rows[0].return_date,
        finalSlotsTotal,
        finalSlotsBooked,
        priceModifier ?? current.rows[0].price_modifier,
        costPrice ?? current.rows[0].cost_price,
        ctaBadge !== undefined ? ctaBadge : current.rows[0].cta_badge,
        inclusions ?? current.rows[0].inclusions,
        exclusions ?? current.rows[0].exclusions,
        highlights ?? current.rows[0].highlights,
        finalItinerary,
        status ?? current.rows[0].status,
        notes !== undefined ? notes : current.rows[0].notes,
        termsAndConditions !== undefined ? termsAndConditions : current.rows[0].terms_and_conditions,
        id
      ]
    );
    const fullRes = await query(
      `SELECT gd.*,
              p.name AS package_name,
              p.region AS package_region,
              p.duration AS package_duration,
              p.card_image AS package_card_image,
              p.base_price AS package_base_price,
              p.currency AS package_currency
       FROM group_departures gd
       LEFT JOIN packages p ON p.id = gd.package_id
       WHERE gd.id = $1`,
      [id]
    );
    res.json(mapDepartureToFrontend(fullRes.rows[0]));
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', requirePermission('delete:packages'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const fetchResult = await query(
      `SELECT gd.*,
              p.name AS package_name,
              p.region AS package_region,
              p.duration AS package_duration,
              p.card_image AS package_card_image,
              p.base_price AS package_base_price,
              p.currency AS package_currency
       FROM group_departures gd
       LEFT JOIN packages p ON p.id = gd.package_id
       WHERE gd.id = $1`,
      [id]
    );
    if (fetchResult.rows.length === 0) {
      return res.status(404).json({ error: 'Departure not found' });
    }
    const deleted = fetchResult.rows[0];
    await query('DELETE FROM group_departures WHERE id = $1', [id]);
    res.json({ message: 'Departure deleted', departure: mapDepartureToFrontend(deleted) });
  } catch (error) {
    next(error);
  }
});

export default router;
