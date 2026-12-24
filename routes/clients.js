import { Router } from 'express';
import { query } from '../db/index.js';
import { requirePermission } from '../middleware/requireRole.js';
import { roleHas } from '../middleware/permissions.js';
import { validateEmail, validatePhone, validateName, validatePrice, validateInteger, validateChildAges, resolveChildAgesForCount } from '../src/utils/validation.js';
import { parsePagination, buildPaginatedResponse } from '../src/utils/pagination.js';

const router = Router();

function formatDateYmd(val) {
  if (!val) return '';
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? '' : val.toISOString().split('T')[0];
  }
  const str = String(val).trim();
  if (!str) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  return isNaN(d.getTime()) ? '' : d.toISOString().split('T')[0];
}

function normalizeTravelDateInput(val) {
  if (val === undefined) return { provided: false, value: undefined };
  if (val === null || String(val).trim() === '') return { provided: true, value: null };
  const str = String(val).trim();
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) {
    return { provided: true, error: 'Invalid travel date format' };
  }
  return { provided: true, value: /^\d{4}-\d{2}-\d{2}/.test(str) ? str.slice(0, 10) : parsed.toISOString().split('T')[0] };
}

export function mapClientToFrontend(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    status: row.status,
    tier: row.tier,
    historicalLtv: Number(row.historical_ltv),
    historicalBookingsCount: row.historical_bookings_count,
    avatar: row.avatar,
    preferences: row.preferences || { airline: 'Standard Carrier', seat: 'Window', room: 'Standard King', dietary: 'None' },
    passport: row.passport || { number: 'Pending', expires: 'Pending', status: 'Valid' },
    visa: row.visa || { country: 'Pending', expires: 'Pending', class: 'Tourist' },
    emergencyContact: row.emergency_contact || { name: 'Not Listed', phone: 'Not Listed', relation: 'Not Listed' },
    walletBalance: Number(row.wallet_balance) || 0,
    notes: row.notes,
    lastContact: row.last_contact,
    travelDestination: row.travel_destination || '',
    travelDate: formatDateYmd(row.travel_date),
    adults: row.adults != null ? Number(row.adults) : 1,
    children: row.children != null ? Number(row.children) : 0,
    childAges: Array.isArray(row.preferences?.childAges) ? row.preferences.childAges : [],
    logs: row.logs || []
  };
}

// GET all clients
router.get('/', requirePermission('read:clients'), async (req, res, next) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.enabled) {
      const [result, countRes] = await Promise.all([
        query('SELECT * FROM clients ORDER BY created_at DESC LIMIT $1 OFFSET $2', [pagination.limit, pagination.offset]),
        query('SELECT COUNT(*)::int AS total FROM clients')
      ]);
      return res.json(buildPaginatedResponse(result.rows.map(mapClientToFrontend), countRes.rows[0]?.total ?? result.rows.length, pagination));
    }
    const result = await query('SELECT * FROM clients ORDER BY created_at DESC');
    res.json(result.rows.map(mapClientToFrontend));
  } catch (error) {
    next(error);
  }
});

// POST a new client
router.post('/', requirePermission('write:clients.profile'), async (req, res, next) => {
  try {
    const {
      name,
      email,
      phone,
      status,
      tier,
      historicalLtv,
      historicalBookingsCount,
      avatar,
      preferences,
      passport,
      visa,
      emergencyContact,
      walletBalance,
      notes,
      lastContact,
      travelDestination,
      travelDate,
      adults,
      children,
      logs
    } = req.body;

    const nameCheck = validateName(name);
    if (!nameCheck.isValid) {
      return res.status(400).json({ error: nameCheck.error, field: 'name' });
    }
    const emailCheck = validateEmail(email);
    if (!emailCheck.isValid) {
      return res.status(400).json({ error: emailCheck.error, field: 'email' });
    }
    const phoneCheck = validatePhone(phone);
    if (!phoneCheck.isValid) {
      return res.status(400).json({ error: phoneCheck.error, field: 'phone' });
    }
    if (walletBalance !== undefined && walletBalance !== null && walletBalance !== '') {
      const parsed = typeof walletBalance === 'string' ? parseFloat(walletBalance.replace(/[^0-9.-]+/g, '')) : Number(walletBalance);
      const walletCheck = validatePrice(parsed, 'Initial travel credit');
      if (!walletCheck.isValid) {
        return res.status(400).json({ error: 'Initial travel credit must be a non-negative number', field: 'walletBalance' });
      }
    }
    if (emergencyContact?.phone) {
      const emergCheck = validatePhone(emergencyContact.phone);
      if (!emergCheck.isValid) {
        return res.status(400).json({ error: `Emergency contact: ${emergCheck.error}`, field: 'emergencyContact.phone' });
      }
    }
    if (passport) {
      if (passport.number && passport.number.trim() !== 'Pending' && (!passport.expires || passport.expires === 'Pending')) {
        return res.status(400).json({ error: 'Passport expiry date is required if passport number is provided' });
      }
      if (passport.expires && passport.expires !== 'Pending' && (!passport.number || passport.number.trim() === 'Pending')) {
        return res.status(400).json({ error: 'Passport number is required if passport expiry date is provided' });
      }
    }
    if (visa) {
      if (visa.country && visa.country.trim() !== 'Pending' && (!visa.expires || visa.expires === 'Pending')) {
        return res.status(400).json({ error: 'Visa expiry date is required if visa country is provided' });
      }
      if (visa.expires && visa.expires !== 'Pending' && (!visa.country || visa.country.trim() === 'Pending')) {
        return res.status(400).json({ error: 'Visa target country is required if visa expiry date is provided' });
      }
    }
    if (emergencyContact && emergencyContact.phone && emergencyContact.phone.trim() !== 'Not Listed') {
      if (!/^[+0-9\s-()]{7,20}$/.test(emergencyContact.phone.trim())) {
        return res.status(400).json({ error: 'Please enter a valid emergency contact phone number' });
      }
    }

    const hasAdults = adults !== undefined && adults !== null && adults !== '';
    const hasChildren = children !== undefined && children !== null && children !== '';
    if (hasAdults) {
      const adultsCheck = validateInteger(adults, { min: 0, max: 500, fieldName: 'Adults' });
      if (!adultsCheck.isValid) {
        return res.status(400).json({ error: adultsCheck.error, field: 'adults' });
      }
    }
    if (hasChildren) {
      const childrenCheck = validateInteger(children, { min: 0, max: 500, fieldName: 'Children' });
      if (!childrenCheck.isValid) {
        return res.status(400).json({ error: childrenCheck.error, field: 'children' });
      }
    }
    const resolvedAdults = hasAdults ? parseInt(adults, 10) : 1;
    const resolvedChildren = hasChildren ? parseInt(children, 10) : 0;
    if ((hasAdults || hasChildren) && resolvedAdults + resolvedChildren < 1) {
      return res.status(400).json({ error: 'At least 1 guest (adults + children) is required', field: 'adults' });
    }
    const travelDateCheck = normalizeTravelDateInput(travelDate);
    if (travelDateCheck.error) {
      return res.status(400).json({ error: travelDateCheck.error, field: 'travelDate' });
    }
    const rawPostChildAges = req.body.childAges !== undefined ? req.body.childAges : preferences?.childAges;
    const childAgesCheck = validateChildAges(rawPostChildAges);
    if (!childAgesCheck.isValid) {
      return res.status(400).json({ error: childAgesCheck.error, field: 'childAges' });
    }
    const resolvedPostChildAges = resolveChildAgesForCount(childAgesCheck.value, resolvedChildren);
    const basePostPreferences = (preferences && typeof preferences === 'object' && !Array.isArray(preferences))
      ? preferences
      : { airline: 'Standard Carrier', seat: 'Window', room: 'Standard King', dietary: 'None' };
    const mergedPostPreferences = {
      ...basePostPreferences,
      childAges: resolvedPostChildAges,
    };

    const id = req.body.id || `C-${crypto.randomUUID()}`;

    const queryText = `
      INSERT INTO clients (id, name, email, phone, status, tier, historical_ltv, historical_bookings_count, avatar, preferences, passport, visa, emergency_contact, wallet_balance, notes, last_contact, logs, travel_destination, travel_date, adults, children)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      RETURNING *
    `;

    const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
    const initialLogs = logs || [{ time: timestamp, text: 'System: Client profile initialized' }];

    const result = await query(queryText, [
      id,
      name,
      email,
      phone || '',
      status || 'Active',
      tier || 'Silver',
      historicalLtv || 0,
      historicalBookingsCount || 0,
      avatar || '/assets/default-avatar.webp',
      JSON.stringify(mergedPostPreferences),
      JSON.stringify(passport || { number: 'Pending', expires: 'Pending', status: 'Valid' }),
      JSON.stringify(visa || { country: 'Pending', expires: 'Pending', class: 'Tourist' }),
      JSON.stringify(emergencyContact || { name: 'Not Listed', phone: 'Not Listed', relation: 'Not Listed' }),
      parseFloat(walletBalance) || 0,
      notes || 'No notes added yet.',
      lastContact || new Date().toISOString().split('T')[0],
      JSON.stringify(initialLogs),
      travelDestination ? String(travelDestination).trim() : null,
      travelDateCheck.provided ? travelDateCheck.value : null,
      resolvedAdults,
      resolvedChildren
    ]);

    res.status(201).json(mapClientToFrontend(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

// PUT update a client
router.put('/:id', requirePermission('write:clients.profile'), async (req, res, next) => {
  // Financial fields gated separately
  const financialFields = ['walletBalance', 'historicalLtv', 'tier'];
  const hasFinancialChange = financialFields.some(f => req.body[f] !== undefined);
  if (hasFinancialChange && !roleHas(req.user.role, 'write:clients.financials')) {
    return res.status(403).json({ error: 'Insufficient permissions to modify client financial fields' });
  }
  try {
    const { id } = req.params;
    const {
      name,
      email,
      phone,
      status,
      tier,
      historicalLtv,
      historicalBookingsCount,
      avatar,
      preferences,
      passport,
      visa,
      emergencyContact,
      walletBalance,
      notes,
      lastContact,
      travelDestination,
      travelDate,
      adults,
      children,
      logs
    } = req.body;

    if (name !== undefined) {
      const nameCheck = validateName(name);
      if (!nameCheck.isValid) {
        return res.status(400).json({ error: nameCheck.error, field: 'name' });
      }
    }
    if (email !== undefined) {
      const emailCheck = validateEmail(email);
      if (!emailCheck.isValid) {
        return res.status(400).json({ error: emailCheck.error, field: 'email' });
      }
    }
    if (phone !== undefined) {
      const phoneCheck = validatePhone(phone);
      if (!phoneCheck.isValid) {
        return res.status(400).json({ error: phoneCheck.error, field: 'phone' });
      }
    }
    if (walletBalance !== undefined && walletBalance !== null && walletBalance !== '') {
      const parsed = typeof walletBalance === 'string' ? parseFloat(walletBalance.replace(/[^0-9.-]+/g, '')) : Number(walletBalance);
      const walletCheck = validatePrice(parsed, 'Travel wallet credit');
      if (!walletCheck.isValid) {
        return res.status(400).json({ error: 'Travel wallet credit must be a non-negative number', field: 'walletBalance' });
      }
    }
    if (emergencyContact?.phone) {
      const emergCheck = validatePhone(emergencyContact.phone);
      if (!emergCheck.isValid) {
        return res.status(400).json({ error: `Emergency contact: ${emergCheck.error}`, field: 'emergencyContact.phone' });
      }
    }
    if (passport !== undefined) {
      if (passport.number && passport.number.trim() !== 'Pending' && (!passport.expires || passport.expires === 'Pending')) {
        return res.status(400).json({ error: 'Passport expiry date is required if passport number is provided' });
      }
      if (passport.expires && passport.expires !== 'Pending' && (!passport.number || passport.number.trim() === 'Pending')) {
        return res.status(400).json({ error: 'Passport number is required if passport expiry date is provided' });
      }
    }
    if (visa !== undefined) {
      if (visa.country && visa.country.trim() !== 'Pending' && (!visa.expires || visa.expires === 'Pending')) {
        return res.status(400).json({ error: 'Visa expiry date is required if visa country is provided' });
      }
      if (visa.expires && visa.expires !== 'Pending' && (!visa.country || visa.country.trim() === 'Pending')) {
        return res.status(400).json({ error: 'Visa target country is required if visa expiry date is provided' });
      }
    }
    if (emergencyContact !== undefined && emergencyContact.phone && emergencyContact.phone.trim() !== 'Not Listed') {
      if (!/^[+0-9\s-()]{7,20}$/.test(emergencyContact.phone.trim())) {
        return res.status(400).json({ error: 'Please enter a valid emergency contact phone number' });
      }
    }

    const hasAdults = adults !== undefined && adults !== null && adults !== '';
    const hasChildren = children !== undefined && children !== null && children !== '';
    if (hasAdults) {
      const adultsCheck = validateInteger(adults, { min: 0, max: 500, fieldName: 'Adults' });
      if (!adultsCheck.isValid) {
        return res.status(400).json({ error: adultsCheck.error, field: 'adults' });
      }
    }
    if (hasChildren) {
      const childrenCheck = validateInteger(children, { min: 0, max: 500, fieldName: 'Children' });
      if (!childrenCheck.isValid) {
        return res.status(400).json({ error: childrenCheck.error, field: 'children' });
      }
    }
    const travelDateCheck = normalizeTravelDateInput(travelDate);
    if (travelDateCheck.error) {
      return res.status(400).json({ error: travelDateCheck.error, field: 'travelDate' });
    }
    const rawPutChildAges = req.body.childAges !== undefined ? req.body.childAges : preferences?.childAges;
    const putChildAgesCheck = validateChildAges(rawPutChildAges);
    if (!putChildAgesCheck.isValid) {
      return res.status(400).json({ error: putChildAgesCheck.error, field: 'childAges' });
    }

    const currentClientRes = await query('SELECT * FROM clients WHERE id = $1', [id]);
    if (currentClientRes.rows.length === 0) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const current = currentClientRes.rows[0];

    const resolvedAdults = hasAdults ? parseInt(adults, 10) : (current.adults != null ? Number(current.adults) : 1);
    const resolvedChildren = hasChildren ? parseInt(children, 10) : (current.children != null ? Number(current.children) : 0);
    if ((hasAdults || hasChildren) && resolvedAdults + resolvedChildren < 1) {
      return res.status(400).json({ error: 'At least 1 guest (adults + children) is required', field: 'adults' });
    }

    const resolvedPutChildAges = req.body.childAges === null
      ? []
      : resolveChildAgesForCount(
          putChildAgesCheck.provided
            ? putChildAgesCheck.value
            : (Array.isArray(current.preferences?.childAges) ? current.preferences.childAges : []),
          resolvedChildren
        );
    const basePutPreferences = preferences !== undefined
      ? (preferences && typeof preferences === 'object' && !Array.isArray(preferences) ? preferences : {})
      : (current.preferences && typeof current.preferences === 'object' && !Array.isArray(current.preferences) ? current.preferences : {});
    const mergedPutPreferences = {
      ...basePutPreferences,
      childAges: resolvedPutChildAges,
    };

    const queryText = `
      UPDATE clients SET
        name = $1,
        email = $2,
        phone = $3,
        status = $4,
        tier = $5,
        historical_ltv = $6,
        historical_bookings_count = $7,
        avatar = $8,
        preferences = $9,
        passport = $10,
        visa = $11,
        emergency_contact = $12,
        wallet_balance = $13,
        notes = $14,
        last_contact = $15,
        logs = $16,
        travel_destination = $17,
        travel_date = $18,
        adults = $19,
        children = $20
      WHERE id = $21
      RETURNING *
    `;

    res.json(mapClientToFrontend((await query(queryText, [
      name !== undefined ? name : current.name,
      email !== undefined ? email : current.email,
      phone !== undefined ? phone : current.phone,
      status !== undefined ? status : current.status,
      tier !== undefined ? tier : current.tier,
      historicalLtv !== undefined ? historicalLtv : current.historical_ltv,
      historicalBookingsCount !== undefined ? historicalBookingsCount : current.historical_bookings_count,
      avatar !== undefined ? avatar : current.avatar,
      JSON.stringify(mergedPutPreferences),
      passport !== undefined ? JSON.stringify(passport) : current.passport,
      visa !== undefined ? JSON.stringify(visa) : current.visa,
      emergencyContact !== undefined ? JSON.stringify(emergencyContact) : current.emergency_contact,
      walletBalance !== undefined ? (typeof walletBalance === 'string' ? parseFloat(walletBalance.replace(/[^0-9.-]+/g, '')) : Number(walletBalance)) : current.wallet_balance,
      notes !== undefined ? notes : current.notes,
      lastContact !== undefined ? lastContact : current.last_contact,
      logs !== undefined ? JSON.stringify(logs) : current.logs,
      travelDestination !== undefined ? (travelDestination ? String(travelDestination).trim() : null) : current.travel_destination,
      travelDateCheck.provided ? travelDateCheck.value : current.travel_date,
      resolvedAdults,
      resolvedChildren,
      id
    ])).rows[0]));
  } catch (error) {
    next(error);
  }
});

// POST append log note to client
router.post('/:id/logs', requirePermission('write:clients.profile'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { text } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Log text is required' });
    }

    const currentClientRes = await query('SELECT * FROM clients WHERE id = $1', [id]);
    if (currentClientRes.rows.length === 0) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const current = currentClientRes.rows[0];
    const logs = current.logs || [];
    const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
    const updatedLogs = [{ time: timestamp, text }, ...logs];

    const result = await query(
      `UPDATE clients SET logs = $1, last_contact = $2 WHERE id = $3 RETURNING *`,
      [JSON.stringify(updatedLogs), timestamp.split(' ')[0], id]
    );

    res.json(mapClientToFrontend(result.rows[0]));
  } catch (error) {
    next(error);
  }
});

// DELETE a client
router.delete('/:id', requirePermission('delete:clients'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await query('DELETE FROM clients WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Client not found' });
    }
    res.json({ message: 'Client deleted successfully', client: mapClientToFrontend(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

export default router;
