import { Router } from 'express';
import { query, getClient } from '../db/index.js';
import crypto from 'crypto';
import requireAuth from '../middleware/requireAuth.js';
import { requirePermission } from '../middleware/requireRole.js';
import { roleHas } from '../middleware/permissions.js';
import { notifyAll } from '../middleware/notify.js';
import { processEnquiryEmails } from '../src/services/emailQueue.js';
import { sendEmail } from '../src/services/emailService.js';
import { renderAuthEmail, escapeHtml } from '../src/utils/authEmails.js';
import emailConfig from '../src/config/email.config.js';
import logger from '../src/utils/logger.js';
import { publicFormLimiter } from '../middleware/rateLimiter.js';
import { validateEmail, validatePhone, validateName, validatePrice, validateGuests, validateInteger, validateChildAges, resolveChildAgesForCount, resolveLegacyGuestCounts } from '../src/utils/validation.js';
import { parsePagination, buildPaginatedResponse } from '../src/utils/pagination.js';
import { generateShortRef, formatDisplayRef } from '../src/utils/shortRef.js';

const router = Router();

const SUPPORTED_CURRENCIES = new Set(['INR', 'USD', 'EUR']);

function normalizeCurrency(val) {
  const upper = typeof val === 'string' ? val.trim().toUpperCase() : 'INR';
  return SUPPORTED_CURRENCIES.has(upper) ? upper : 'INR';
}

function getCurrencySymbol(currency) {
  const code = normalizeCurrency(currency);
  if (code === 'EUR') return '€';
  if (code === 'USD') return '$';
  return '₹';
}

function getCurrencyLocale(currency) {
  const code = normalizeCurrency(currency);
  if (code === 'EUR') return 'en-IE';
  if (code === 'USD') return 'en-US';
  return 'en-IN';
}

export function mapBookingToFrontend(row, { inrToUsdRate = 0 } = {}) {
  const amount = Number(row.amount) || 0;
  const taxAmount = Number(row.tax_amount) || 0;
  const netAmount = Number(row.net_amount) || 0;
  const discountValue = Number(row.discount_value) || 0;
  const rate = inrToUsdRate > 0 ? inrToUsdRate : 0;
  const currency = normalizeCurrency(row.package_currency ?? row.currency);

  const { adults, children } = resolveLegacyGuestCounts(row);

  return {
    id: row.id,
    shortRef: formatDisplayRef(row.id, row.short_ref),
    client: row.client_name,
    client_id: row.client_id,
    clientEmail: row.client_email || '',
    clientPhone: row.client_phone || '',
    clientTier: row.client_tier || 'Silver',
    clientStatus: row.client_status || 'Active',
    package: row.package_name,
    package_id: row.package_id,
    currency,
    departureId: row.departure_id || null,
    amount,
    taxAmount,
    netAmount,
    discountType: row.discount_type || null,
    discountValue,
    date: formatDateToString(row.departure_date),
    status: row.status,
    agent: row.agent || 'Unassigned',
    guests: row.guests || 1,
    adults,
    children,
    childAges: Array.isArray(row.child_ages) ? row.child_ages : [],
    groupMembers: row.group_members || [],
    notes: row.notes || '',
    startDate: row.start_date,
    endDate: row.end_date,
    progress: row.progress || { quoteSent: true, depositPaid: false, flightsConfirmed: false, finalPayment: false },
    specialDirectives: row.special_directives || [],
    cancellationReason: row.cancellation_reason || null,
    leadSource: row.lead_source || null,
    referralName: row.referral_name || null,
    ...(rate && currency === 'INR' ? {
      usdAmount: Math.round(amount / rate * 100) / 100,
      usdTaxAmount: Math.round(taxAmount / rate * 100) / 100,
      usdNetAmount: Math.round(netAmount / rate * 100) / 100,
      usdDiscountValue: Math.round(discountValue / rate * 100) / 100
    } : {})
  };
}

function formatDateToString(dateStr) {
  if (!dateStr) return '';
  const dateObj = new Date(dateStr);
  if (isNaN(dateObj.getTime())) return dateStr;
  return dateObj.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  });
}

const SLOT_CONSUMING_STATUSES = new Set(['Confirmed', 'Deposit Paid', 'In Progress', 'Paid', 'Completed']);

// GET all bookings
router.get('/', requirePermission('read:bookings'), async (req, res, next) => {
  try {
    const pagination = parsePagination(req.query);
    if (pagination.enabled) {
      const [result, settingsRes, countRes] = await Promise.all([
        query(
          `SELECT b.*, c.email AS client_email, c.phone AS client_phone, c.tier AS client_tier, c.status AS client_status,
                  p.currency AS package_currency
           FROM bookings b
           LEFT JOIN clients c ON b.client_id = c.id
           LEFT JOIN packages p ON b.package_id = p.id
           ORDER BY b.created_at DESC
           LIMIT $1 OFFSET $2`,
          [pagination.limit, pagination.offset]
        ),
        query("SELECT value FROM settings WHERE key = 'agency_settings'"),
        query('SELECT COUNT(*)::int AS total FROM bookings')
      ]);
      const inrToUsdRate = settingsRes.rows[0]?.value?.inrToUsdRate || 0;
      const mapped = result.rows.map((row) => mapBookingToFrontend(row, { inrToUsdRate }));
      return res.json(buildPaginatedResponse(mapped, countRes.rows[0]?.total ?? mapped.length, pagination));
    }

    const [result, settingsRes] = await Promise.all([
      query(`
        SELECT b.*, c.email AS client_email, c.phone AS client_phone, c.tier AS client_tier, c.status AS client_status,
               p.currency AS package_currency
        FROM bookings b
        LEFT JOIN clients c ON b.client_id = c.id
        LEFT JOIN packages p ON b.package_id = p.id
        ORDER BY b.created_at DESC
      `),
      query("SELECT value FROM settings WHERE key = 'agency_settings'")
    ]);
    const inrToUsdRate = settingsRes.rows[0]?.value?.inrToUsdRate || 0;
    res.json(result.rows.map((row) => mapBookingToFrontend(row, { inrToUsdRate })));
  } catch (error) {
    next(error);
  }
});

// POST create booking (from Admin Dashboard)
router.post('/', requirePermission('write:bookings'), async (req, res, next) => {
  const {
    client,
    package: packageName,
    amount,
    date,
    status,
    agent,
    guests,
    adults,
    children,
    childAges,
    groupMembers,
    notes,
    startDate,
    endDate,
    progress,
    specialDirectives,
    departureId: inputDepartureId,
    departure_id: inputDepartureIdSnake,
    cancellationReason: inputCancellationReason,
    cancellation_reason: inputCancellationReasonSnake,
    leadSource: inputLeadSource,
    lead_source: inputLeadSourceSnake,
    referralName: inputReferralName,
    referral_name: inputReferralNameSnake
  } = req.body;

  const departureId = inputDepartureId || inputDepartureIdSnake || null;
  const cancellationReason = inputCancellationReason || inputCancellationReasonSnake || null;
  const leadSource = inputLeadSource || inputLeadSourceSnake || null;
  const referralName = inputReferralName || inputReferralNameSnake || null;
  const id = req.body.id || `BK-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;

  if (amount !== undefined && amount !== null && amount !== '') {
    const amountCheck = validatePrice(amount, 'Booking amount');
    if (!amountCheck.isValid) {
      return res.status(400).json({ error: amountCheck.error, field: 'amount' });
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

  const childAgesCheck = validateChildAges(childAges);
  if (!childAgesCheck.isValid) {
    return res.status(400).json({ error: childAgesCheck.error, field: 'childAges' });
  }

  if (!hasAdults && !hasChildren && guests !== undefined && guests !== null && guests !== '') {
    const guestsCheck = validateGuests(guests);
    if (!guestsCheck.isValid) {
      return res.status(400).json({ error: guestsCheck.error, field: 'guests' });
    }
  }

  let resolvedAdults;
  let resolvedChildren;
  let guestCount;
  if (hasAdults || hasChildren) {
    resolvedAdults = hasAdults ? parseInt(adults, 10) : 1;
    resolvedChildren = hasChildren ? parseInt(children, 10) : 0;
    guestCount = resolvedAdults + resolvedChildren;
    if (guestCount < 1) {
      return res.status(400).json({ error: 'At least 1 guest (adults + children) is required', field: 'adults' });
    }
  } else {
    guestCount = parseInt(guests, 10) || 1;
    resolvedAdults = guestCount;
    resolvedChildren = 0;
  }

  const resolvedChildAges = resolveChildAgesForCount(childAgesCheck.value, resolvedChildren);

  let clientId = null;
  let packageId = null;
  let packageCurrency = 'INR';
  let expectedAmount = null;
  try {
    const clientRes = await query('SELECT id FROM clients WHERE name = $1', [client]);
    clientId = clientRes.rows[0]?.id || null;

    const pkgRes = await query('SELECT id, name, base_price, slots_booked, slots_total, currency FROM packages WHERE name = $1', [packageName]);
    const packageItem = pkgRes.rows[0];
    packageId = packageItem?.id || null;
    packageCurrency = normalizeCurrency(packageItem?.currency);

    let depModifier = 0;
    if (departureId) {
      const depRes = await query('SELECT price_modifier FROM group_departures WHERE id = $1', [departureId]);
      depModifier = Number(depRes.rows?.[0]?.price_modifier) || 0;
    }
    if (packageItem && packageItem.base_price != null) {
      expectedAmount = (Number(packageItem.base_price) + depModifier) * guestCount;
    }
  } catch (error) {
    return next(error);
  }

  const hasExplicitAmount = amount !== undefined && amount !== null && amount !== '';
  const numericAmount = hasExplicitAmount ? (parseFloat(amount) || 0) : (expectedAmount ?? 0);
  const taxAmount = Math.round(numericAmount * 0.05 * 100) / 100;
  const netAmount = numericAmount + taxAmount;

  // Normalize groupMembers: ensure index 0 matches primary contact
  const members = Array.isArray(groupMembers) ? groupMembers : [];
  if (members.length === 0) {
    for (let i = 1; i < guestCount; i++) {
      members.push({ name: `Guest ${i + 1}` });
    }
  }

  // Operations users lacking write:bookings.pricing require admin approval when creating a booking with a custom amount
  const hasCustomPricingOnCreate = !roleHas(req.user.role, 'write:bookings.pricing')
    && hasExplicitAmount
    && (expectedAmount === null ? numericAmount > 0 : Math.abs(numericAmount - expectedAmount) > 0.01);

  if (hasCustomPricingOnCreate) {
    const approvalPayload = {
      kind: 'create:booking',
      entityId: id,
      after: {
        id,
        client,
        clientId,
        packageName,
        packageId,
        departureId,
        amount: numericAmount,
        taxAmount,
        netAmount,
        date: date || null,
        status: status || 'Pending',
        agent: agent || 'Unassigned',
        guests: guestCount,
        adults: resolvedAdults,
        children: resolvedChildren,
        childAges: resolvedChildAges,
        groupMembers: members,
        notes: notes || '',
        startDate: startDate || null,
        endDate: endDate || null,
        progress: progress || { quoteSent: true, depositPaid: false, flightsConfirmed: false, finalPayment: false },
        specialDirectives: specialDirectives || [],
        cancellationReason,
        leadSource,
        referralName,
      },
      expectedAmount,
    };

    const aprId = `APR-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
    await query(
      `INSERT INTO approvals (id, action, entity_type, entity_id, requested_by, payload, reason)
       VALUES ($1, 'create:booking', 'booking', $2, $3, $4, $5)`,
      [aprId, id, req.user.id, JSON.stringify(approvalPayload), 'Custom booking pricing on creation requires admin approval']
    );

    const adminUsers = await query("SELECT id, email, name FROM users WHERE role = 'admin'");
    await Promise.allSettled(
      adminUsers.rows.map((admin) =>
        notifyAll({
          userId: admin.id,
          userEmail: admin.email,
          message: `Operations user submitted custom-priced booking ${id} (${packageName}) for approval.`,
          subject: `Approval Needed — New Custom-Priced Booking ${id}`,
          link: 'tab:approvals?status=pending'
        })
      )
    );

    return res.status(202).json({
      approvalPending: true,
      approvalId: aprId,
      message: 'Custom booking pricing requires admin approval. An approval request has been submitted.'
    });
  }

  const dbClient = await getClient();
  let began = false;
  try {
    await dbClient.query('BEGIN');
    began = true;

    // Atomic slot increment — consume guestCount slots ONLY for confirmed/active booking statuses
    const effectiveBookingStatus = status || 'Pending';
    if (packageId && SLOT_CONSUMING_STATUSES.has(effectiveBookingStatus)) {
      const slotRes = await dbClient.query(
        'UPDATE packages SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
        [guestCount, packageId]
      );
      if (slotRes.rows.length === 0) {
        await dbClient.query('ROLLBACK');
        began = false;
        return res.status(400).json({ error: `Not enough booking slots remaining for ${packageName}. Requested ${guestCount}, available slots insufficient.` });
      }
    }
    if (departureId && SLOT_CONSUMING_STATUSES.has(effectiveBookingStatus)) {
      const depSlotRes = await dbClient.query(
        'UPDATE group_departures SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
        [guestCount, departureId]
      );
      if (depSlotRes.rows.length === 0) {
        await dbClient.query('ROLLBACK');
        began = false;
        return res.status(400).json({ error: `Not enough departure slots remaining for the selected departure. Requested ${guestCount}, available slots insufficient.` });
      }
    }

    const shortRef = req.body.shortRef || generateShortRef('BK');
    const insResult = await dbClient.query(`
      INSERT INTO bookings (id, client_name, client_id, package_name, package_id, departure_id, amount, tax_amount, net_amount, departure_date, status, agent, guests, group_members, notes, start_date, end_date, progress, special_directives, cancellation_reason, lead_source, referral_name, adults, children, child_ages, short_ref)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
      RETURNING *
    `, [
      id, client, clientId, packageName, packageId, departureId,
      numericAmount, taxAmount, netAmount,
      date || null, status || 'Pending', agent || 'Unassigned',
      guestCount, JSON.stringify(members), notes || '',
      startDate || null, endDate || null,
      JSON.stringify(progress || { quoteSent: true, depositPaid: false, flightsConfirmed: false, finalPayment: false }),
      JSON.stringify(specialDirectives || []),
      cancellationReason,
      leadSource,
      referralName,
      resolvedAdults,
      resolvedChildren,
      JSON.stringify(resolvedChildAges),
      shortRef
    ]);

    // Log to client logs
    if (clientId) {
      const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
      const logsRes = await dbClient.query('SELECT logs FROM clients WHERE id = $1', [clientId]);
      const currentLogs = logsRes.rows[0]?.logs || [];
      const updatedLogs = [
        { time: timestamp, text: `System: Created new booking ${id} for package "${packageName}" (Guests: ${guestCount}, Departure: ${date}, Status: ${status})` },
        ...currentLogs
      ];
      await dbClient.query(
        'UPDATE clients SET logs = $1, last_contact = $2 WHERE id = $3',
        [JSON.stringify(updatedLogs), timestamp.split(' ')[0], clientId]
      );
    }

    await dbClient.query('COMMIT');
    began = false;

    const postSettingsRes = await query("SELECT value FROM settings WHERE key = 'agency_settings'");
    const postInrToUsdRate = postSettingsRes.rows[0]?.value?.inrToUsdRate || 0;

    res.status(201).json(mapBookingToFrontend({
      ...insResult.rows[0],
      package_currency: packageCurrency
    }, { inrToUsdRate: postInrToUsdRate }));
  } catch (error) {
    if (began) await dbClient.query('ROLLBACK');
    next(error);
  } finally {
    dbClient.release();
  }
});

// PUT update a booking (status, agent, amount, dates, guests, etc)
router.put('/:id', requirePermission('write:bookings'), async (req, res, next) => {
  const { id } = req.params;
  const {
    client,
    package: packageName,
    amount,
    discountType,
    discountValue,
    date,
    status,
    agent,
    guests,
    adults,
    children,
    childAges,
    groupMembers,
    notes,
    startDate,
    endDate,
    progress,
    specialDirectives,
    departureId: inputDepartureId,
    departure_id: inputDepartureIdSnake,
    cancellationReason: inputCancellationReason,
    cancellation_reason: inputCancellationReasonSnake,
    leadSource: inputLeadSource,
    lead_source: inputLeadSourceSnake,
    referralName: inputReferralName,
    referral_name: inputReferralNameSnake
  } = req.body;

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

  const putChildAgesCheck = validateChildAges(childAges);
  if (!putChildAgesCheck.isValid) {
    return res.status(400).json({ error: putChildAgesCheck.error, field: 'childAges' });
  }

  let current;
  try {
    const currentBookingRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
    if (currentBookingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }
    current = currentBookingRes.rows[0];
  } catch (error) {
    return next(error);
  }

  let resolvedAdults;
  let resolvedChildren;
  let newGuestCount;
  if (hasAdults || hasChildren) {
    resolvedAdults = hasAdults ? parseInt(adults, 10) : (current.adults != null ? Number(current.adults) : (current.guests || 1));
    resolvedChildren = hasChildren ? parseInt(children, 10) : (current.children != null ? Number(current.children) : 0);
    newGuestCount = resolvedAdults + resolvedChildren;
    if (newGuestCount < 1) {
      return res.status(400).json({ error: 'At least 1 guest (adults + children) is required', field: 'adults' });
    }
  } else {
    newGuestCount = guests !== undefined ? (parseInt(guests) || 1) : (current.guests || 1);
    if (guests !== undefined && newGuestCount !== (current.guests || 1)) {
      resolvedAdults = newGuestCount;
      resolvedChildren = 0;
    } else {
      resolvedAdults = current.adults != null ? Number(current.adults) : (current.guests || 1);
      resolvedChildren = current.children != null ? Number(current.children) : 0;
    }
  }

  // Pricing change detection — operations changes need approval
  const PRICING_CHANGE_FIELDS = ['amount', 'discountType', 'discountValue'];
  const hasPricingChange = PRICING_CHANGE_FIELDS.some(f => req.body[f] !== undefined);
  if (hasPricingChange && !roleHas(req.user.role, 'write:bookings.pricing')) {
    const after = {};
    PRICING_CHANGE_FIELDS.forEach(f => {
      if (req.body[f] !== undefined) after[f] = req.body[f];
    });
    const before = {};
    PRICING_CHANGE_FIELDS.forEach(f => {
      before[f] = current[f === 'discountType' ? 'discount_type' : f] || 0;
    });
    if (after.amount !== undefined) {
      after.taxAmount = Math.round(Number(after.amount) * 0.05 * 100) / 100;
      after.netAmount = (Number(after.amount) - (Number(after.discountValue) || 0)) + after.taxAmount;
    }

    const approvalPayload = {
      kind: 'change:booking.pricing',
      entityId: id,
      before,
      after,
      note: req.body.notes || ''
    };

    const aprId = `APR-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
    await query(
      `INSERT INTO approvals (id, action, entity_type, entity_id, requested_by, payload, reason)
       VALUES ($1, 'change:booking.pricing', 'booking', $2, $3, $4, $5)`,
      [aprId, id, req.user.id, JSON.stringify(approvalPayload), 'Pricing change requires admin approval']
    );

    // Notify admins
    const adminUsers = await query("SELECT id, email, name FROM users WHERE role = 'admin'");
    await Promise.allSettled(
      adminUsers.rows.map((admin) =>
        notifyAll({
          userId: admin.id,
          userEmail: admin.email,
          message: `Operations user requested pricing change on booking ${id}. Review in Approvals panel.`,
          subject: `Approval Needed — Booking ${id} Pricing Change`,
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

  const dbClient = await getClient();
  let began = false;
  try {
    await dbClient.query('BEGIN');
    began = true;

    let updatedPackageName = packageName !== undefined ? packageName : current.package_name;
    let updatedPackageId = current.package_id;
    const oldGuestCount = current.guests || 1;

    const cancellationReason = inputCancellationReason !== undefined
      ? inputCancellationReason
      : (inputCancellationReasonSnake !== undefined ? inputCancellationReasonSnake : current.cancellation_reason);
    const leadSource = inputLeadSource !== undefined
      ? inputLeadSource
      : (inputLeadSourceSnake !== undefined ? inputLeadSourceSnake : current.lead_source);
    const referralName = inputReferralName !== undefined
      ? inputReferralName
      : (inputReferralNameSnake !== undefined ? inputReferralNameSnake : current.referral_name);
    const updatedDepartureId = inputDepartureId !== undefined
      ? inputDepartureId
      : (inputDepartureIdSnake !== undefined ? inputDepartureIdSnake : current.departure_id);

    // Handle package changes & slot delta — only confirmed/active booking statuses consume slots
    const wasConfirmed = SLOT_CONSUMING_STATUSES.has(current.status);
    const nextStatus = status !== undefined ? status : current.status;
    const isNowConfirmed = SLOT_CONSUMING_STATUSES.has(nextStatus);

    if (packageName !== undefined && packageName !== current.package_name) {
      const newPkgRes = await dbClient.query('SELECT id, slots_booked, slots_total FROM packages WHERE name = $1', [packageName]);
      if (newPkgRes.rows[0]) {
        updatedPackageId = newPkgRes.rows[0].id;
      }
    }

    if (wasConfirmed && !isNowConfirmed) {
      // Confirmed -> Pending/Cancelled: release old slots
      if (current.package_id) {
        await dbClient.query(
          'UPDATE packages SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
          [oldGuestCount, current.package_id]
        );
      }
      if (current.departure_id) {
        await dbClient.query(
          'UPDATE group_departures SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
          [oldGuestCount, current.departure_id]
        );
      }
    } else if (!wasConfirmed && isNowConfirmed) {
      // Pending/Cancelled -> Confirmed: claim new slots
      if (updatedPackageId) {
        const slotRes = await dbClient.query(
          'UPDATE packages SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
          [newGuestCount, updatedPackageId]
        );
        if (slotRes && Array.isArray(slotRes.rows) && slotRes.rows.length === 0) {
          await dbClient.query('ROLLBACK');
          began = false;
          return res.status(400).json({ error: `Not enough slots remaining for ${updatedPackageName}. Requested ${newGuestCount}.` });
        }
      }
      if (updatedDepartureId) {
        const depSlotRes = await dbClient.query(
          'UPDATE group_departures SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
          [newGuestCount, updatedDepartureId]
        );
        if (depSlotRes && Array.isArray(depSlotRes.rows) && depSlotRes.rows.length === 0) {
          await dbClient.query('ROLLBACK');
          began = false;
          return res.status(400).json({ error: `Not enough departure slots for the selected departure. Requested ${newGuestCount}.` });
        }
      }
    } else if (wasConfirmed && isNowConfirmed) {
      // Confirmed -> Confirmed: handle package/departure/guest changes
      if (updatedPackageId !== current.package_id) {
        if (current.package_id) {
          await dbClient.query(
            'UPDATE packages SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
            [oldGuestCount, current.package_id]
          );
        }
        if (updatedPackageId) {
          const slotRes = await dbClient.query(
            'UPDATE packages SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
            [newGuestCount, updatedPackageId]
          );
          if (slotRes.rows.length === 0) {
            await dbClient.query('ROLLBACK');
            began = false;
            return res.status(400).json({ error: `Not enough slots remaining for ${packageName}. Requested ${newGuestCount}.` });
          }
        }
      } else if (newGuestCount !== oldGuestCount) {
        const delta = newGuestCount - oldGuestCount;
        if (current.package_id) {
          if (delta > 0) {
            const slotRes = await dbClient.query(
              'UPDATE packages SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
              [delta, current.package_id]
            );
            if (slotRes.rows.length === 0) {
              await dbClient.query('ROLLBACK');
              began = false;
              return res.status(400).json({ error: `Not enough slots to add ${delta} more guests.` });
            }
          } else {
            await dbClient.query(
              'UPDATE packages SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
              [Math.abs(delta), current.package_id]
            );
          }
        }
      }

      const oldDepartureId = current.departure_id;
      const newDepartureId = updatedDepartureId;
      if (oldDepartureId || newDepartureId) {
        if (oldDepartureId && newDepartureId && String(oldDepartureId) === String(newDepartureId)) {
          const depDelta = newGuestCount - oldGuestCount;
          if (depDelta !== 0) {
            if (depDelta > 0) {
              const depSlotRes = await dbClient.query(
                'UPDATE group_departures SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
                [depDelta, oldDepartureId]
              );
              if (depSlotRes.rows.length === 0) {
                await dbClient.query('ROLLBACK');
                began = false;
                return res.status(400).json({ error: `Not enough departure slots to add ${depDelta} more guests.` });
              }
            } else {
              await dbClient.query(
                'UPDATE group_departures SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
                [Math.abs(depDelta), oldDepartureId]
              );
            }
          }
        } else {
          if (oldDepartureId) {
            await dbClient.query(
              'UPDATE group_departures SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
              [oldGuestCount, oldDepartureId]
            );
          }
          if (newDepartureId) {
            const depSlotRes = await dbClient.query(
              'UPDATE group_departures SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
              [newGuestCount, newDepartureId]
            );
            if (depSlotRes.rows.length === 0) {
              await dbClient.query('ROLLBACK');
              began = false;
              return res.status(400).json({ error: `Not enough departure slots for the selected departure. Requested ${newGuestCount}.` });
            }
          }
        }
      }
    }

    const updatedClientName = client !== undefined ? client : current.client_name;
    let updatedClientId = current.client_id;
    if (client !== undefined && client !== current.client_name) {
      const newClientRes = await dbClient.query('SELECT id FROM clients WHERE name = $1', [client]);
      updatedClientId = newClientRes.rows[0]?.id || null;
    }

    const resolvedAmount = amount !== undefined ? (parseFloat(amount) || 0) : Number(current.amount);
    const resolvedTaxAmount = amount !== undefined ? Math.round(resolvedAmount * 0.05 * 100) / 100 : Number(current.tax_amount || 0);
    const resolvedDiscountType = discountType !== undefined ? discountType : current.discount_type;
    const resolvedDiscountValue = discountValue !== undefined ? discountValue : current.discount_value;
    const discount = resolvedDiscountType ? (Number(resolvedDiscountValue) || 0) : 0;
    const resolvedNetAmount = (resolvedAmount - discount) + resolvedTaxAmount;

    const resolvedGroupMembers = groupMembers !== undefined ? groupMembers : (current.group_members || []);
    const resolvedSpecialDirectives = specialDirectives !== undefined ? specialDirectives : (current.special_directives || []);
    const resolvedPutChildAges = childAges === null
      ? []
      : resolveChildAgesForCount(
          putChildAgesCheck.provided
            ? putChildAgesCheck.value
            : (Array.isArray(current.child_ages) ? current.child_ages : []),
          resolvedChildren
        );

    const updResult = await dbClient.query(`
      UPDATE bookings SET
        client_name = $1, client_id = $2,
        package_name = $3, package_id = $4,
        amount = $5, tax_amount = $6, net_amount = $7,
        discount_type = $8, discount_value = $9,
        departure_date = $10, status = $11,
        agent = $12, guests = $13, group_members = $14,
        notes = $15, start_date = $16, end_date = $17,
        progress = $18, special_directives = $19,
        departure_id = $20,
        cancellation_reason = $21,
        lead_source = $22,
        referral_name = $23,
        adults = $24,
        children = $25,
        child_ages = $26
      WHERE id = $27
      RETURNING *
    `, [
      updatedClientName, updatedClientId,
      updatedPackageName, updatedPackageId,
      resolvedAmount, resolvedTaxAmount, resolvedNetAmount,
      resolvedDiscountType, resolvedDiscountValue,
      (date && date.trim() !== '') ? date : current.departure_date,
      status !== undefined ? status : current.status,
      agent !== undefined ? agent : current.agent,
      newGuestCount, JSON.stringify(resolvedGroupMembers),
      notes !== undefined ? notes : current.notes,
      startDate !== undefined ? (startDate || null) : current.start_date,
      endDate !== undefined ? (endDate || null) : current.end_date,
      progress !== undefined ? JSON.stringify(progress) : (current.progress ? JSON.stringify(current.progress) : null),
      JSON.stringify(resolvedSpecialDirectives),
      updatedDepartureId,
      cancellationReason,
      leadSource,
      referralName,
      resolvedAdults,
      resolvedChildren,
      JSON.stringify(resolvedPutChildAges),
      id
    ]);

    // Client status synchronization on booking cancellation
    let clientStatusForMapping = 'Active';
    if (updatedClientId) {
      if (status === 'Cancelled') {
        const remainingRes = await dbClient.query(
          "SELECT COUNT(*)::int AS count FROM bookings WHERE client_id = $1 AND status != 'Cancelled' AND id != $2",
          [updatedClientId, id]
        );
        const remainingCount = Number(remainingRes.rows[0]?.count) || 0;
        if (remainingCount === 0) {
          await dbClient.query("UPDATE clients SET status = 'Cancelled' WHERE id = $1", [updatedClientId]);
          clientStatusForMapping = 'Cancelled';
        }
      } else if (status !== undefined && status !== 'Cancelled' && current.status === 'Cancelled') {
        await dbClient.query("UPDATE clients SET status = 'Active' WHERE id = $1", [updatedClientId]);
        clientStatusForMapping = 'Active';
      } else {
        const cRes = await dbClient.query('SELECT status FROM clients WHERE id = $1', [updatedClientId]);
        if (cRes.rows && cRes.rows.length > 0) {
          clientStatusForMapping = cRes.rows[0].status || 'Active';
        }
      }
    }

    // Log update to client logs if client exists
    if (updatedClientId) {
      const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
      const logsRes = await dbClient.query('SELECT logs FROM clients WHERE id = $1', [updatedClientId]);
      const currentLogs = logsRes.rows[0]?.logs || [];
      const updatedLogs = [
        { time: timestamp, text: `System: Updated booking details for ${id} (Guests: ${newGuestCount}, Status: ${status || current.status}${cancellationReason ? `, Reason: ${cancellationReason}` : ''})` },
        ...currentLogs
      ];
      await dbClient.query(
        'UPDATE clients SET logs = $1, last_contact = $2 WHERE id = $3',
        [JSON.stringify(updatedLogs), timestamp.split(' ')[0], updatedClientId]
      );
    }

    await dbClient.query('COMMIT');
    began = false;

    const [putSettingsRes, putPkgRes] = await Promise.all([
      query("SELECT value FROM settings WHERE key = 'agency_settings'"),
      updatedPackageId ? query('SELECT currency FROM packages WHERE id = $1', [updatedPackageId]) : Promise.resolve({ rows: [] })
    ]);
    const putInrToUsdRate = putSettingsRes.rows[0]?.value?.inrToUsdRate || 0;
    const putPackageCurrency = normalizeCurrency(putPkgRes.rows[0]?.currency);

    res.json(mapBookingToFrontend({
      ...updResult.rows[0],
      client_status: clientStatusForMapping,
      package_currency: putPackageCurrency
    }, { inrToUsdRate: putInrToUsdRate }));
  } catch (error) {
    if (began) await dbClient.query('ROLLBACK');
    next(error);
  } finally {
    dbClient.release();
  }
});

// DELETE a booking
router.delete('/:id', requirePermission('write:bookings'), async (req, res, next) => {
  const { id } = req.params;

  // Operations cannot delete directly — must go through approval
  if (!roleHas(req.user.role, 'delete:bookings')) {
    let booking;
    try {
      const bookingRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (bookingRes.rows.length === 0) {
        return res.status(404).json({ error: 'Booking not found' });
      }
      booking = bookingRes.rows[0];
    } catch (error) {
      return next(error);
    }

    const approvalPayload = {
      kind: 'delete:booking',
      entityId: id,
      bookingId: id,
      clientId: booking.client_id,
      packageId: booking.package_id,
      guests: booking.guests || 1,
      packageName: booking.package_name,
      clientName: booking.client_name,
      snapshot: {
        id: booking.id,
        client_id: booking.client_id,
        package_id: booking.package_id,
        guests: booking.guests || 1,
        package_name: booking.package_name,
        client_name: booking.client_name
      }
    };

    const aprId = `APR-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
    await query(
      `INSERT INTO approvals (id, action, entity_type, entity_id, requested_by, payload, reason)
       VALUES ($1, 'delete:booking', 'booking', $2, $3, $4, $5)`,
      [aprId, id, req.user.id, JSON.stringify(approvalPayload), 'Booking deletion requires admin approval']
    );

    // Notify admins
    const adminUsers = await query("SELECT id, email, name FROM users WHERE role = 'admin'");
    await Promise.allSettled(
      adminUsers.rows.map((admin) =>
        notifyAll({
          userId: admin.id,
          userEmail: admin.email,
          message: `Operations user requested deletion of booking ${id} (${booking.package_name}). Review in Approvals panel.`,
          subject: `Approval Needed — Booking ${id} Deletion`,
          link: 'tab:approvals?status=pending'
        })
      )
    );

    return res.status(202).json({
      approvalPending: true,
      approvalId: aprId,
      message: 'Booking deletion requires admin approval. An approval request has been submitted.'
    });
  }

  let booking;
  try {
    const bookingRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
    if (bookingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }
    booking = bookingRes.rows[0];
  } catch (error) {
    return next(error);
  }

  const guestCount = booking.guests || 1;
  const dbClient = await getClient();
  let began = false;
  try {
    await dbClient.query('BEGIN');
    began = true;

    // Decrement slots_booked by guest count ONLY if the deleted booking held slots
    if (SLOT_CONSUMING_STATUSES.has(booking.status)) {
      if (booking.package_id) {
        await dbClient.query(
          'UPDATE packages SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
          [guestCount, booking.package_id]
        );
      }

      if (booking.departure_id) {
        await dbClient.query(
          'UPDATE group_departures SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2',
          [guestCount, booking.departure_id]
        );
      }
    }

    await dbClient.query('DELETE FROM bookings WHERE id = $1', [id]);

    // Log deletion to client logs
    if (booking.client_id) {
      const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
      const logsRes = await dbClient.query('SELECT logs FROM clients WHERE id = $1', [booking.client_id]);
      const currentLogs = logsRes.rows[0]?.logs || [];
      const updatedLogs = [
        { time: timestamp, text: `System: Deleted booking ${id} for package "${booking.package_name}" (had ${guestCount} guests)` },
        ...currentLogs
      ];
      await dbClient.query(
        'UPDATE clients SET logs = $1, last_contact = $2 WHERE id = $3',
        [JSON.stringify(updatedLogs), timestamp.split(' ')[0], booking.client_id]
      );
    }

    await dbClient.query('COMMIT');
    began = false;

    const [delSettingsRes, delPkgRes] = await Promise.all([
      query("SELECT value FROM settings WHERE key = 'agency_settings'"),
      booking.package_id ? query('SELECT currency FROM packages WHERE id = $1', [booking.package_id]) : Promise.resolve({ rows: [] })
    ]);
    const delInrToUsdRate = delSettingsRes.rows[0]?.value?.inrToUsdRate || 0;
    const delPackageCurrency = normalizeCurrency(delPkgRes.rows[0]?.currency);

    res.json({
      message: 'Booking deleted successfully',
      booking: mapBookingToFrontend({ ...booking, package_currency: delPackageCurrency }, { inrToUsdRate: delInrToUsdRate })
    });
  } catch (error) {
    if (began) await dbClient.query('ROLLBACK');
    next(error);
  } finally {
    dbClient.release();
  }
});

// PUBLIC POST booking/inquiry (from Customer Site)
router.post('/inquiry', publicFormLimiter, async (req, res, next) => {
  let { name, email, phone, packageId, startDate, endDate, guests, adults, children, childAges, groupMembers, notes, departureId } = req.body;

  const leadSource = req.body.leadSource || req.body.lead_source || null;
  const referralName = req.body.referralName || req.body.referral_name || null;
  const inquirySource = req.body.inquirySource || req.body.inquiry_source || null;

  const isItineraryDownload = leadSource === 'Itinerary Download' ||
    inquirySource === 'itinerary_download' ||
    inquirySource === 'itinerary-download' ||
    leadSource === 'itinerary_download';

  // Input validation & credential verification
  const nameCheck = validateName(name);
  if (!nameCheck.isValid) {
    return res.status(400).json({ error: nameCheck.error });
  }

  const emailCheck = validateEmail(email);
  if (!emailCheck.isValid) {
    return res.status(400).json({ error: emailCheck.error });
  }

  const phoneCheck = validatePhone(phone);
  if (!phoneCheck.isValid) {
    return res.status(400).json({ error: phoneCheck.error });
  }

  // Use normalized credentials
  name = nameCheck.normalized;
  email = emailCheck.normalized;
  phone = phoneCheck.formatted;

  const hasAdults = adults !== undefined && adults !== null && adults !== '';
  const hasChildren = children !== undefined && children !== null && children !== '';

  if (!isItineraryDownload) {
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
    if (!hasAdults && !hasChildren && guests !== undefined && guests !== null && guests !== '') {
      const guestsCheck = validateGuests(guests);
      if (!guestsCheck.isValid) {
        return res.status(400).json({ error: guestsCheck.error, field: 'guests' });
      }
    }
  }

  let resolvedAdults;
  let resolvedChildren;
  let guestCount;
  if (hasAdults || hasChildren) {
    resolvedAdults = hasAdults ? (parseInt(adults, 10) || 0) : 1;
    resolvedChildren = hasChildren ? (parseInt(children, 10) || 0) : 0;
    guestCount = resolvedAdults + resolvedChildren;
    if (!isItineraryDownload && guestCount < 1) {
      return res.status(400).json({ error: 'At least 1 guest (adults + children) is required', field: 'adults' });
    }
    if (isItineraryDownload && guestCount < 1) {
      resolvedAdults = 1;
      guestCount = 1;
    }
  } else {
    guestCount = parseInt(guests, 10) || 1;
    resolvedAdults = guestCount;
    resolvedChildren = 0;
  }

  if (req.body.estimatedAmount !== undefined && req.body.estimatedAmount !== null && req.body.estimatedAmount !== '') {
    const estAmountCheck = validatePrice(req.body.estimatedAmount, 'Estimated amount');
    if (!estAmountCheck.isValid) {
      return res.status(400).json({ error: estAmountCheck.error, field: 'estimatedAmount' });
    }
  }

  const inqChildAgesCheck = validateChildAges(childAges);
  if (!inqChildAgesCheck.isValid) {
    return res.status(400).json({ error: inqChildAgesCheck.error, field: 'childAges' });
  }
  const resolvedInqChildAges = resolveChildAgesForCount(inqChildAgesCheck.value, resolvedChildren);

  if (!packageId) {
    return res.status(400).json({ error: 'Package ID is required' });
  }
  if (packageId === 'custom-other' && (!req.body.customDestination || !req.body.customDestination.trim())) {
    return res.status(400).json({ error: 'Custom destination name is required' });
  }
  
  // Date validations
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const localTodayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

  if (isItineraryDownload) {
    if (!startDate || (typeof startDate === 'string' && startDate.trim() === '')) {
      startDate = localTodayStr;
    }
    if (!endDate || (typeof endDate === 'string' && endDate.trim() === '')) {
      const defaultEnd = new Date(today);
      defaultEnd.setDate(defaultEnd.getDate() + 7);
      endDate = `${defaultEnd.getFullYear()}-${String(defaultEnd.getMonth() + 1).padStart(2, '0')}-${String(defaultEnd.getDate()).padStart(2, '0')}`;
    }
  }

  if (!startDate) {
    return res.status(400).json({ error: 'Start date is required' });
  }
  const start = new Date(startDate);
  if (isNaN(start.getTime())) {
    return res.status(400).json({ error: 'Invalid start date format' });
  }
  const startDateOnly = String(startDate).split('T')[0];
  if (startDateOnly < localTodayStr && start < today) {
    return res.status(400).json({ error: 'Start date cannot be in the past' });
  }
  
  if (!endDate) {
    return res.status(400).json({ error: 'End date is required' });
  }
  const end = new Date(endDate);
  if (isNaN(end.getTime())) {
    return res.status(400).json({ error: 'Invalid end date format' });
  }
  if (end < start) {
    return res.status(400).json({ error: 'End date cannot be before start date' });
  }

  // 1. Fetch package or handle custom destination (reads outside transaction)
  let packageNameSelected = '';
  let packageIdSelected = null;
  let numericAmount = 0;
  let packageDuration = null;
  let packageIsBespoke = false;
  let packageTaxRate = null;
  let packageCurrency = 'INR';
  let departurePriceModifier = 0;

  try {
    if (departureId) {
      const depRes = await query('SELECT * FROM group_departures WHERE id = $1', [departureId]);
      if (depRes.rows.length > 0) {
        departurePriceModifier = Number(depRes.rows[0].price_modifier) || 0;
      }
    }

    const isCustom = packageId.startsWith('custom-');
    if (isCustom) {
      const destName = packageId.replace('custom-', '').replace(/-/g, ' ');
      const capitalizedDest = destName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      packageNameSelected = `Custom Tour to ${capitalizedDest}`;
      if (packageId === 'custom-other' && req.body.customDestination) {
        packageNameSelected = `Custom Tour to ${req.body.customDestination.trim()}`;
      }
    } else {
      const pkgRes = await query('SELECT * FROM packages WHERE id = $1', [packageId]);
      if (pkgRes.rows.length === 0) {
        return res.status(404).json({ error: 'Travel package not found' });
      }
      const packageItem = pkgRes.rows[0];
      packageNameSelected = packageItem.name;
      packageIdSelected = packageItem.id;
      packageDuration = packageItem.duration;
      packageIsBespoke = packageItem.is_bespoke || false;
      packageCurrency = normalizeCurrency(packageItem.currency);

      const basePerGuest = (Number(packageItem.base_price) || 0) + departurePriceModifier;
      numericAmount = basePerGuest * guestCount;
      packageTaxRate = packageItem.tax_rate !== null ? Number(packageItem.tax_rate) : null;
    }
  } catch (error) {
    return next(error);
  }

  const currencySymbol = getCurrencySymbol(packageCurrency);
  const currencyLocale = getCurrencyLocale(packageCurrency);

  // Safety net: clamp end_date for standard packages to match their duration
  if (packageIdSelected && !packageIsBespoke && packageDuration) {
    const match = String(packageDuration).match(/(\d+)\s*Days?/i);
    if (match) {
      const days = parseInt(match[1]);
      const s = new Date(startDate);
      if (!isNaN(s.getTime())) {
        const computed = new Date(s);
        computed.setDate(computed.getDate() + days - 1);
        const computedStr = computed.toISOString().split('T')[0];
        if (endDate !== computedStr) {
          endDate = computedStr;
        }
      }
    }
  }
  const bookingId = `BK-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;

  // Build groupMembers array: index 0 = primary contact, then incoming entries
  let members = Array.isArray(groupMembers) ? groupMembers : [];
  if (members.length === 0) {
    // Auto-fill from primary for index 0
    members = [{ name: name.trim(), email, phone: phone.trim() }];
    // Pad remaining slots with placeholders
    for (let i = members.length; i < guestCount; i++) {
      members.push({ name: `Guest ${i + 1}` });
    }
  } else {
    // Ensure index 0 matches primary contact
    members[0] = { ...members[0], name: name.trim(), email, phone: phone.trim() };
    // Ensure array length matches guestCount
    while (members.length < guestCount) {
      members.push({ name: `Guest ${members.length + 1}` });
    }
  }

  // Check for group discount
  const inquirySettingsRes = await query("SELECT value FROM settings WHERE key = 'agency_settings'");
  const inquirySettings = inquirySettingsRes.rows[0]?.value || {};

  let discountType = null;
  let discountValue = 0;
  let discountPercent = 0;
  if (inquirySettings.group_discount_enabled && guestCount >= (Number(inquirySettings.group_discount_threshold) || 10)) {
    discountPercent = Number(inquirySettings.group_discount_percent) || 5;
    discountType = 'group';
    discountValue = Math.round(numericAmount * discountPercent / 100 * 100) / 100;
  }

  const inrToUsdRate = inquirySettings.inrToUsdRate || 0;

  const effectiveTaxRate = packageTaxRate || 0;
  const taxAmount = numericAmount > 0 && effectiveTaxRate > 0 ? Math.round(numericAmount * effectiveTaxRate / 100 * 100) / 100 : 0;
  const netAmount = numericAmount - discountValue + taxAmount;

  const dbClient = await getClient();
  let began = false;
  try {
    await dbClient.query('BEGIN');
    began = true;

    // 2. Find or create client profile
    const travelDestination = (packageId === 'custom-other' && req.body.customDestination)
      ? req.body.customDestination.trim()
      : packageNameSelected;
    const travelDate = startDate ? String(startDate).split('T')[0] : null;
    let client;
    const clientSearch = await dbClient.query('SELECT * FROM clients WHERE email = $1', [email]);
    if (clientSearch.rows.length > 0) {
      client = clientSearch.rows[0];
      const existingClientPrefs = (client.preferences && typeof client.preferences === 'object' && !Array.isArray(client.preferences))
        ? client.preferences
        : { airline: 'Standard Carrier', seat: 'Window', room: 'Standard King', dietary: 'None' };
      const updatedClientPrefs = {
        ...existingClientPrefs,
        childAges: resolvedInqChildAges,
      };
      await dbClient.query(
        `UPDATE clients
         SET historical_bookings_count = historical_bookings_count + 1,
             last_contact = $1,
             travel_destination = $2,
             travel_date = $3,
             adults = $4,
             children = $5,
             preferences = $6
         WHERE id = $7`,
        [new Date().toISOString().split('T')[0], travelDestination, travelDate, resolvedAdults, resolvedChildren, JSON.stringify(updatedClientPrefs), client.id]
      );
    } else {
      const newClientId = `C-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
      const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
      const initialLogs = [{ time: timestamp, text: 'System: Client profile initialized from online inquiry' }];
      const newClientPrefs = {
        airline: 'Standard Carrier',
        seat: 'Window',
        room: 'Standard King',
        dietary: 'None',
        childAges: resolvedInqChildAges,
      };

      const newClientRes = await dbClient.query(
        `INSERT INTO clients (id, name, email, phone, status, tier, historical_ltv, historical_bookings_count, avatar, preferences, passport, visa, emergency_contact, wallet_balance, notes, last_contact, logs, travel_destination, travel_date, adults, children)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         RETURNING *`,
        [
          newClientId, name, email, phone || '',
          'Active', 'Silver', 0, 1,
          '/assets/default-avatar.webp',
          JSON.stringify(newClientPrefs),
          JSON.stringify({ number: 'Pending', expires: 'Pending', status: 'Valid' }),
          JSON.stringify({ country: 'Pending', expires: 'Pending', class: 'Tourist' }),
          JSON.stringify({ name: 'Not Listed', phone: 'Not Listed', relation: 'Not Listed' }),
          0, 'Online inquiry submitted.',
          timestamp.split(' ')[0],
          JSON.stringify(initialLogs),
          travelDestination,
          travelDate,
          resolvedAdults,
          resolvedChildren
        ]
      );
      client = newClientRes.rows[0];
    }

    // 3. Do NOT decrement package/departure slots on customer inquiry submission.
    // Slots are only reserved when an admin creates a Pending/Confirmed booking.
    const resolvedDepartureId = departureId || null;

    // 4. Create the booking inquiry with a short readable reference alias
    const shortRef = generateShortRef('BK');
    const finalLeadSource = leadSource || (isItineraryDownload ? 'Itinerary Download' : null);
    const bookingRes = await dbClient.query(`
      INSERT INTO bookings (id, client_name, client_id, package_name, package_id, departure_id, amount, tax_amount, net_amount, discount_type, discount_value, departure_date, status, agent, guests, group_members, notes, start_date, end_date, progress, lead_source, referral_name, adults, children, child_ages, short_ref)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
      RETURNING *
    `, [
      bookingId, client.name, client.id,
      packageNameSelected, packageIdSelected, resolvedDepartureId,
      numericAmount, taxAmount, netAmount,
      discountType, discountValue,
      startDate || null, 'Pending', 'Unassigned',
      guestCount, JSON.stringify(members), notes || '',
      startDate || null, endDate || null,
      JSON.stringify({ quoteSent: true, depositPaid: false, flightsConfirmed: false, finalPayment: false }),
      finalLeadSource,
      referralName,
      resolvedAdults,
      resolvedChildren,
      JSON.stringify(resolvedInqChildAges),
      shortRef
    ]);

    // 5. Append system log to client
    const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
    const logsRes = await dbClient.query('SELECT logs FROM clients WHERE id = $1', [client.id]);
    const currentLogs = logsRes.rows[0]?.logs || [];
    let logText = isItineraryDownload
      ? `System: Captured lead via Itinerary Download for "${packageNameSelected}" (Ref: ${shortRef})`
      : `System: Submitted online inquiry for "${packageNameSelected}" (Ref: ${shortRef}, Guests: ${guestCount})`;
    if (discountType === 'group') {
      logText += ` — Group discount of ${discountPercent}% applied (${currencySymbol}${discountValue.toLocaleString(currencyLocale)} off)`;
    }
    const updatedLogs = [
      { time: timestamp, text: logText },
      ...currentLogs
    ];
    await dbClient.query('UPDATE clients SET logs = $1 WHERE id = $2', [JSON.stringify(updatedLogs), client.id]);

    await dbClient.query('COMMIT');
    began = false;

    // Direct SMTP alert to agency admin
    try {
      const adminRecipient = emailConfig.adminEmail || 'info@kraftyourtrip.com';
      const cleanPhone = phone.trim().replace(/[^\d+]/g, '');
      const waLink = `https://wa.me/${cleanPhone.replace('+', '')}?text=${encodeURIComponent(`Hi ${name.trim()}, thank you for your travel inquiry regarding "${packageNameSelected}" with Kraft Your Trip!`)}`;
      
      sendEmail({
        to: adminRecipient,
        subject: `New Booking Inquiry: ${name.trim()} - ${packageNameSelected}`,
        html: renderAuthEmail({
          badge: 'New Booking Inquiry',
          title: packageNameSelected,
          intro: `A new online booking inquiry (${shortRef}) has been submitted by ${name.trim()}.`,
          details: [
            { label: 'Reference ID', value: shortRef, mono: true },
            { label: 'Client Name', value: name.trim() },
            { label: 'Client Email', value: `<a href="mailto:${escapeHtml(email)}" style="color: #b45309; text-decoration: none;">${escapeHtml(email)}</a>`, rawHtml: true },
            { label: 'Phone', value: `<a href="tel:${escapeHtml(cleanPhone)}" style="color: #1c1917; text-decoration: none;">${escapeHtml(cleanPhone)}</a>`, mono: true, rawHtml: true },
            { label: 'Guests / Date', value: `${guestCount} Guests (${resolvedAdults} Adults, ${resolvedChildren} Children) &bull; ${startDate || 'Flexible'}` },
            { label: 'Net Amount', value: `${currencySymbol}${netAmount.toLocaleString(currencyLocale)}` },
            ...(notes ? [{ label: 'Special Notes', value: notes }] : []),
          ],
          ctaLabel: 'View in Portal',
          ctaUrl: emailConfig.adminUrl || 'http://localhost:5174',
          secondaryCtaLabel: 'Open in WhatsApp',
          secondaryCtaUrl: waLink,
          footerNote: 'Respond promptly to confirm availability and share a tailored itinerary.',
        }),
        text: `New booking inquiry from ${name.trim()} (${email}, ${cleanPhone}) for ${packageNameSelected}. Ref: ${shortRef}. Guests: ${guestCount}. Value: ${currencySymbol}${netAmount.toLocaleString(currencyLocale)}.`
      }).catch(err => {
        logger.warn('Direct SMTP admin alert failed', { error: err.message });
      });
    } catch (e) {
      logger.warn('Could not construct admin alert', { error: e.message });
    }

    // 6. Queue confirmation emails (non-blocking, fire-and-forget)
    processEnquiryEmails({
      id: shortRef,
      shortRef,
      name: name.trim(),
      email,
      phone: phone.trim(),
      destination: (packageId === 'custom-other' && req.body.customDestination)
        ? req.body.customDestination.trim()
        : packageNameSelected,
      travelDate: startDate,
      guests: guestCount,
      adults: resolvedAdults,
      children: resolvedChildren,
      notes: notes || '',
      submittedAt: new Date().toISOString(),
    }).catch((err) => {
      logger.error('Booking inquiry email queue failed', { bookingId, error: err.message });
    });

    // 7. Create enquiry status record so BK-* IDs have trackable status & appear in Enquiries list
    const enquiryPreferences = (inqChildAgesCheck.provided || resolvedInqChildAges.length > 0)
      ? JSON.stringify({ childAges: resolvedInqChildAges })
      : null;
    try {
      await query(
        `INSERT INTO enquiries (id, name, email, phone, destination, travel_date, guests, notes, preferences, status, lead_source, referral_name, submitted_at, adults, children)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'logged', $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO NOTHING`,
        [
          bookingId,
          name.trim(),
          email,
          phone.trim(),
          (packageId === 'custom-other' && req.body.customDestination)
            ? req.body.customDestination.trim()
            : packageNameSelected,
          startDate,
          guestCount,
          notes || '',
          enquiryPreferences,
          finalLeadSource,
          referralName,
          new Date().toISOString(),
          resolvedAdults,
          resolvedChildren,
        ]
      );
    } catch (err) {
      logger.error('Failed to create enquiry status record for BK-* booking', { bookingId, error: err.message });
    }

    res.status(201).json({
      message: discountType === 'group'
        ? `Booking inquiry submitted successfully! A ${discountPercent}% group discount has been applied.`
        : 'Booking inquiry submitted successfully!',
      booking: mapBookingToFrontend({
        ...bookingRes.rows[0],
        package_currency: packageCurrency
      }, { inrToUsdRate })
    });
  } catch (error) {
    if (began) await dbClient.query('ROLLBACK');
    next(error);
  } finally {
    dbClient.release();
  }
});

export default router;
