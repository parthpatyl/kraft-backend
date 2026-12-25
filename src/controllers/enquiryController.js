import crypto from 'crypto';
import logger from '../utils/logger.js';
import { processEnquiryEmails } from '../services/emailQueue.js';
import { generateShortRef, formatDisplayRef } from '../utils/shortRef.js';
import { query } from '../../db/index.js';
import jwt from 'jsonwebtoken';
import { resolveLegacyGuestCounts } from '../utils/validation.js';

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

function maskEmail(email) {
  if (!email) return '';
  const parts = email.split('@');
  if (parts.length !== 2) return email;
  const [local, domain] = parts;
  const maskedLocal = local.length > 2 
    ? local[0] + '*'.repeat(local.length - 2) + local[local.length - 1]
    : local[0] + '*';
  return `${maskedLocal}@${domain}`;
}

function maskPhone(phone) {
  if (!phone) return '';
  const clean = phone.trim();
  if (clean.length < 4) return '***';
  return clean.slice(0, 3) + '*'.repeat(clean.length - 7) + clean.slice(-4);
}

function maskName(name) {
  if (!name) return '';
  return name.split(' ').map(part => {
    if (part.length <= 2) return part[0] + '*';
    return part[0] + '*'.repeat(part.length - 2) + part[part.length - 1];
  }).join(' ');
}

const VALID_STATUSES = ['logged', 'contacted', 'reviewing', 'proposing', 'follow_up', 'finalized', 'converted', 'lost'];
const SLOT_CONSUMING_STATUSES = new Set(['Confirmed', 'Deposit Paid', 'In Progress', 'Paid', 'Completed']);

export async function submitEnquiry(req, res) {
  try {
    const enquiryData = req.validatedBody || req.body;
    const id = `ENQ-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const leadSource = enquiryData.leadSource || enquiryData.preferences?.leadSource || req.body?.leadSource || req.body?.preferences?.leadSource || null;
    const referralName = enquiryData.referralName || enquiryData.preferences?.referralName || req.body?.referralName || req.body?.preferences?.referralName || null;

    const hasAdults = enquiryData.adults !== undefined && enquiryData.adults !== null && enquiryData.adults !== '';
    const hasChildren = enquiryData.children !== undefined && enquiryData.children !== null && enquiryData.children !== '';
    const adults = hasAdults ? parseInt(enquiryData.adults, 10) : (hasChildren ? 1 : (parseInt(enquiryData.guests, 10) || 1));
    const children = hasChildren ? parseInt(enquiryData.children, 10) : 0;
    const guests = (hasAdults || hasChildren) ? (adults + children) : (parseInt(enquiryData.guests, 10) || 1);

    const rawChildAges = Array.isArray(enquiryData.childAges)
      ? enquiryData.childAges
      : (Array.isArray(enquiryData.preferences?.childAges) ? enquiryData.preferences.childAges : null);
    const childAges = rawChildAges ? rawChildAges.map((age) => Number(age)) : [];
    const mergedPreferences = rawChildAges
      ? { ...(enquiryData.preferences || {}), childAges }
      : (enquiryData.preferences || null);

    const shortRef = generateShortRef('ENQ');
    const enquiry = {
      id,
      shortRef,
      ...enquiryData,
      guests,
      adults,
      children,
      childAges,
      preferences: mergedPreferences,
      leadSource,
      referralName,
      submittedAt: new Date().toISOString(),
    };

    await query(
      `INSERT INTO enquiries (id, name, email, phone, destination, travel_date, guests, notes, preferences, submitted_at, lead_source, referral_name, adults, children, short_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        enquiry.id,
        enquiry.name,
        enquiry.email,
        enquiry.phone,
        enquiry.destination,
        enquiry.travelDate,
        enquiry.guests,
        enquiry.notes,
        mergedPreferences ? JSON.stringify(mergedPreferences) : null,
        enquiry.submittedAt,
        enquiry.leadSource,
        enquiry.referralName,
        enquiry.adults,
        enquiry.children,
        enquiry.shortRef
      ]
    );

    await query(
      `INSERT INTO notifications (message, type, link_url, link_type)
       VALUES ($1, $2, $3, $4)`,
      [
        `New travel enquiry received for ${enquiry.destination} from ${enquiry.name} (${shortRef})`,
        'enquiry',
        `enquiry:${id}`,
        'enquiry'
      ]
    ).catch((err) => {
      logger.error('Failed to insert admin notification for enquiry', {
        enquiryId: id,
        error: err.message
      });
    });

    processEnquiryEmails(enquiry).catch((err) => {
      logger.error('Enquiry Email Queue Failed', {
        enquiryId: id,
        error: err.message,
        stack: err.stack,
      });
    });

    logger.info('Enquiry Submitted', {
      enquiryId: id,
      email: enquiry.email,
      destination: enquiry.destination,
    });

    return res.status(201).json({
      status: 'success',
      message: 'Enquiry submitted successfully',
      data: {
        id,
        enquiryId: id,
        name: enquiry.name,
        email: enquiry.email,
        phone: enquiry.phone,
        destination: enquiry.destination,
        travelDate: enquiry.travelDate,
        guests: enquiry.guests,
        adults: enquiry.adults,
        children: enquiry.children,
        childAges: enquiry.childAges,
        notes: enquiry.notes ?? '',
        preferences: mergedPreferences,
        status: 'logged',
        leadSource: enquiry.leadSource,
        referralName: enquiry.referralName,
        submittedAt: enquiry.submittedAt,
      },
    });
  } catch (err) {
    logger.error('Enquiry Controller Error', {
      error: err.message,
      stack: err.stack,
    });
    return res.status(500).json({
      status: 'error',
      message: 'Failed to submit enquiry. Please try again.',
    });
  }
}

export async function getEnquiryById(req, res) {
  try {
    const { id } = req.params;
    if (!id || !/^(ENQ|BK)-[A-Za-z0-9_-]{3,80}$/.test(id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid enquiry reference ID',
      });
    }
    const user = tryDecodeUser(req);
    const isAuthenticated = !!user;

    const { rows } = await query('SELECT * FROM enquiries WHERE id = $1 OR short_ref = $1', [id]);
    if (rows.length > 0) {
      const row = rows[0];
      const { adults, children } = resolveLegacyGuestCounts(row);
      return res.status(200).json({
        status: 'success',
        data: {
          id: row.id,
          shortRef: formatDisplayRef(row.id, row.short_ref),
          name: isAuthenticated ? row.name : maskName(row.name),
          email: isAuthenticated ? row.email : maskEmail(row.email),
          phone: isAuthenticated ? row.phone : maskPhone(row.phone),
          destination: row.destination,
          travelDate: row.travel_date ? new Date(row.travel_date).toISOString().split('T')[0] : null,
          guests: row.guests,
          adults,
          children,
          childAges: Array.isArray(row.preferences?.childAges) ? row.preferences.childAges : [],
          notes: isAuthenticated ? row.notes : '[Content hidden for security]',
          preferences: isAuthenticated ? row.preferences : null,
          status: row.status || 'logged',
          leadSource: isAuthenticated ? (row.lead_source || null) : null,
          referralName: isAuthenticated ? (row.referral_name || null) : null,
          submittedAt: row.submitted_at,
        },
      });
    }

    if (id.startsWith('BK-')) {
      // Check for status record in enquiries table
      const { rows: statusRows } = await query('SELECT status FROM enquiries WHERE id = $1', [id]);
      const enquiryStatus = statusRows.length > 0 ? statusRows[0].status : 'logged';

      const { rows: bRows } = await query(`
        SELECT b.id, b.short_ref, b.client_name, b.package_name, b.guests, b.adults, b.children, b.notes,
               b.start_date, b.departure_date, b.created_at, b.lead_source, b.referral_name,
               c.email, c.phone
        FROM bookings b
        LEFT JOIN clients c ON c.id = b.client_id
        WHERE b.id = $1 OR b.short_ref = $1
      `, [id]);

      if (bRows.length > 0) {
        const b = bRows[0];
        const { adults, children } = resolveLegacyGuestCounts(b);
        return res.status(200).json({
          status: 'success',
          data: {
            id: b.id,
            shortRef: formatDisplayRef(b.id, b.short_ref),
            name: isAuthenticated ? b.client_name : maskName(b.client_name),
            email: isAuthenticated ? (b.email || '') : maskEmail(b.email || ''),
            phone: isAuthenticated ? (b.phone || '') : maskPhone(b.phone || ''),
            destination: b.package_name,
            travelDate: b.start_date ? b.start_date.toISOString().split('T')[0] : null,
            guests: b.guests,
            adults,
            children,
            childAges: [],
            notes: isAuthenticated ? (b.notes || '') : '[Content hidden for security]',
            preferences: null,
            status: enquiryStatus,
            leadSource: isAuthenticated ? (b.lead_source || null) : null,
            referralName: isAuthenticated ? (b.referral_name || null) : null,
            submittedAt: b.created_at || b.start_date,
          },
        });
      }
    }

    return res.status(404).json({
      status: 'error',
      message: 'Enquiry not found',
    });
  } catch (err) {
    logger.error('Error fetching enquiry by ID', {
      error: err.message,
      stack: err.stack,
    });
    return res.status(500).json({
      status: 'error',
      message: 'Failed to retrieve enquiry details.',
    });
  }
}

export async function listEnquiries(req, res) {
  try {
    const { rows } = await query(
      `SELECT id, short_ref, name, email, phone, destination, travel_date, guests, adults, children, notes,
              preferences, status, submitted_at, lead_source, referral_name
       FROM enquiries
       ORDER BY submitted_at DESC
       LIMIT 100`
    );

    const enquiries = rows.map((row) => {
      const { adults, children } = resolveLegacyGuestCounts(row);
      return {
        id: row.id,
        shortRef: formatDisplayRef(row.id, row.short_ref),
        name: row.name,
        email: row.email,
        phone: row.phone,
        destination: row.destination,
        travelDate: row.travel_date ? new Date(row.travel_date).toISOString().split('T')[0] : null,
        guests: row.guests,
        adults,
        children,
        childAges: Array.isArray(row.preferences?.childAges) ? row.preferences.childAges : [],
        notes: row.notes,
        preferences: row.preferences,
        status: row.status || 'logged',
        leadSource: row.lead_source || null,
        referralName: row.referral_name || null,
        submittedAt: row.submitted_at,
      };
    });

    return res.status(200).json({ status: 'success', data: enquiries });
  } catch (err) {
    logger.error('Error listing enquiries', { error: err.message, stack: err.stack });
    return res.status(500).json({ status: 'error', message: 'Failed to list enquiries.' });
  }
}

export async function updateEnquiryStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({
        status: 'error',
        message: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`,
      });
    }

    const { rowCount } = await query(
      'UPDATE enquiries SET status = $1 WHERE id = $2 OR short_ref = $2',
      [status, id]
    );

    if (rowCount === 0) {
      // BK-* IDs may not have an enquiries row yet — upsert
      if (id.startsWith('BK-')) {
        await query(
          `INSERT INTO enquiries (id, name, email, phone, destination, travel_date, guests, notes, status, submitted_at)
           VALUES ($1, '', '', '', '', null, 0, '', $2, NOW())
           ON CONFLICT (id) DO UPDATE SET status = $2`,
          [id, status]
        );
        logger.info('Enquiry status upserted for BK-* booking', { enquiryId: id, newStatus: status });
        return res.status(200).json({
          status: 'success',
          message: 'Enquiry status updated',
          data: { id, status },
        });
      }
      return res.status(404).json({ status: 'error', message: 'Enquiry not found' });
    }

    logger.info('Enquiry status updated', { enquiryId: id, newStatus: status });

    return res.status(200).json({
      status: 'success',
      message: 'Enquiry status updated',
      data: { id, status },
    });
  } catch (err) {
    logger.error('Error updating enquiry status', {
      error: err.message,
      stack: err.stack,
    });
    return res.status(500).json({ status: 'error', message: 'Failed to update enquiry status.' });
  }
}

export async function convertToBooking(req, res) {
  try {
    const { id } = req.params;
    const { status: targetStatus = 'Confirmed' } = req.body || {};

    // 1. If this was already a BK-* booking record created via customer inquiry, confirm it and claim slots if transitioning to Confirmed
    if (id.startsWith('BK-')) {
      const existingRes = await query('SELECT * FROM bookings WHERE id = $1', [id]);
      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        const guestCount = existing.guests || 1;
        if (!SLOT_CONSUMING_STATUSES.has(existing.status) && SLOT_CONSUMING_STATUSES.has(targetStatus)) {
          if (existing.package_id) {
            const slotRes = await query(
              'UPDATE packages SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
              [guestCount, existing.package_id]
            );
            if (slotRes.rows.length === 0) {
              return res.status(400).json({ status: 'error', message: `Not enough booking slots remaining for ${existing.package_name || 'this package'}.` });
            }
          }
          if (existing.departure_id) {
            const depSlotRes = await query(
              'UPDATE group_departures SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
              [guestCount, existing.departure_id]
            );
            if (depSlotRes.rows.length === 0) {
              if (existing.package_id) {
                await query('UPDATE packages SET slots_booked = GREATEST(0, slots_booked - $1) WHERE id = $2', [guestCount, existing.package_id]);
              }
              return res.status(400).json({ status: 'error', message: 'Not enough departure slots remaining for the selected departure.' });
            }
          }
        }
        const bRes = await query('UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *', [targetStatus, id]);
        await query('UPDATE enquiries SET status = $1 WHERE id = $2', ['converted', id]);
        return res.status(200).json({
          status: 'success',
          message: `Enquiry successfully pushed to active booking (${bRes.rows[0].id})`,
          data: { booking: bRes.rows[0] }
        });
      }
    }

    // 2. Lookup the enquiry
    const enqRes = await query('SELECT * FROM enquiries WHERE id = $1', [id]);
    if (enqRes.rows.length === 0) {
      return res.status(404).json({ status: 'error', message: 'Enquiry not found' });
    }
    const enq = enqRes.rows[0];

    const enqAdults = enq.adults != null ? Number(enq.adults) : (parseInt(enq.guests, 10) || 1);
    const enqChildren = enq.children != null ? Number(enq.children) : 0;
    const hasEnqChildAges = Array.isArray(enq.preferences?.childAges);
    const enqChildAges = (enqChildren > 0 && hasEnqChildAges)
      ? enq.preferences.childAges.slice(0, enqChildren)
      : [];
    const guests = (enq.adults != null || enq.children != null) ? (enqAdults + enqChildren) : (parseInt(enq.guests, 10) || 1);
    const enqDestination = enq.destination || null;
    const enqTravelDate = enq.travel_date ? new Date(enq.travel_date).toISOString().split('T')[0] : null;

    // 3. Find or create client
    let client = null;
    if (enq.email) {
      const cRes = await query('SELECT * FROM clients WHERE LOWER(email) = LOWER($1)', [enq.email.trim()]);
      if (cRes.rows.length > 0) client = cRes.rows[0];
    }
    if (!client) {
      const newClientId = `CLI-${Date.now().toString(36).toUpperCase()}`;
      const newClientPrefs = hasEnqChildAges ? { childAges: enqChildAges } : {};
      const cInsert = await query(`
        INSERT INTO clients (id, name, email, phone, status, tier, historical_ltv, historical_bookings_count, avatar, preferences, passport, visa, emergency_contact, wallet_balance, notes, last_contact, logs, travel_destination, travel_date, adults, children)
        VALUES ($1, $2, $3, $4, 'Active', 'Silver', 0, 1, '/assets/default-avatar.webp', $12, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *
      `, [
        newClientId,
        enq.name || 'Valued Traveler',
        enq.email || `${newClientId.toLowerCase()}@kraftclient.com`,
        enq.phone || '',
        enq.notes || 'Client converted from online enquiry.',
        new Date().toISOString().split('T')[0],
        JSON.stringify([{ time: new Date().toISOString().replace('T', ' ').substring(0, 16), text: `System: Client profile created on conversion of enquiry ${id}` }]),
        enqDestination,
        enqTravelDate,
        enqAdults,
        enqChildren,
        JSON.stringify(newClientPrefs)
      ]);
      client = cInsert.rows[0];
    } else if (hasEnqChildAges) {
      const existingPrefs = (client.preferences && typeof client.preferences === 'object' && !Array.isArray(client.preferences))
        ? client.preferences
        : {};
      const updatedPrefs = { ...existingPrefs, childAges: enqChildAges };
      await query(
        `UPDATE clients
         SET historical_bookings_count = COALESCE(historical_bookings_count, 0) + 1,
             last_contact = $1,
             travel_destination = COALESCE($2, travel_destination),
             travel_date = COALESCE($3, travel_date),
             adults = $4,
             children = $5,
             preferences = $7
         WHERE id = $6`,
        [
          new Date().toISOString().split('T')[0],
          enqDestination,
          enqTravelDate,
          enqAdults,
          enqChildren,
          client.id,
          JSON.stringify(updatedPrefs)
        ]
      );
    } else {
      await query(
        `UPDATE clients
         SET historical_bookings_count = COALESCE(historical_bookings_count, 0) + 1,
             last_contact = $1,
             travel_destination = COALESCE($2, travel_destination),
             travel_date = COALESCE($3, travel_date),
             adults = $4,
             children = $5
         WHERE id = $6`,
        [
          new Date().toISOString().split('T')[0],
          enqDestination,
          enqTravelDate,
          enqAdults,
          enqChildren,
          client.id
        ]
      );
    }

    // 4. Generate new booking record (and claim slots if package matches & targetStatus === 'Confirmed')
    let matchedPkgId = null;
    if (enq.destination) {
      const pkgMatchRes = await query('SELECT id FROM packages WHERE LOWER(name) = LOWER($1) LIMIT 1', [enq.destination.trim()]);
      matchedPkgId = pkgMatchRes.rows[0]?.id || null;
    }
    if (matchedPkgId && SLOT_CONSUMING_STATUSES.has(targetStatus)) {
      const slotRes = await query(
        'UPDATE packages SET slots_booked = slots_booked + $1 WHERE id = $2 AND slots_booked + $1 <= slots_total RETURNING slots_booked',
        [guests, matchedPkgId]
      );
      if (slotRes.rows.length === 0) {
        return res.status(400).json({ status: 'error', message: `Not enough booking slots remaining for ${enq.destination}.` });
      }
    }

    const newBookingId = `BK-${Date.now().toString(36).toUpperCase()}`;
    const bookingRes = await query(`
      INSERT INTO bookings (id, client_name, client_id, package_name, package_id, departure_id, amount, tax_amount, net_amount, discount_type, discount_value, departure_date, status, agent, guests, group_members, notes, start_date, end_date, progress, lead_source, referral_name, adults, children, child_ages)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
      RETURNING *
    `, [
      newBookingId, client.name, client.id,
      enq.destination || 'Custom Luxury Tour', matchedPkgId, null,
      0, 0, 0,
      'none', 0,
      enq.travel_date || null, targetStatus, 'Unassigned',
      guests, JSON.stringify([]), enq.notes || '',
      enq.travel_date || null, null,
      JSON.stringify({ quoteSent: true, depositPaid: false, flightsConfirmed: false, finalPayment: false }),
      enq.lead_source || null,
      enq.referral_name || null,
      enqAdults,
      enqChildren,
      JSON.stringify(enqChildAges)
    ]);

    // 5. Update enquiry status to 'converted'
    await query('UPDATE enquiries SET status = $1 WHERE id = $2', ['converted', id]);

    return res.status(200).json({
      status: 'success',
      message: `Enquiry successfully converted to booking ${newBookingId}`,
      data: { booking: bookingRes.rows[0] }
    });
  } catch (err) {
    logger.error('Error converting enquiry to booking', { error: err.message, stack: err.stack });
    return res.status(500).json({ status: 'error', message: 'Failed to convert enquiry to booking.' });
  }
}

export async function deleteEnquiry(req, res) {
  try {
    const { id } = req.params;
    const { rows } = await query(
      'DELETE FROM enquiries WHERE id = $1 OR short_ref = $1 RETURNING id, short_ref',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ status: 'error', message: 'Enquiry not found' });
    }

    logger.info('Enquiry deleted by admin', {
      enquiryId: rows[0].id,
      shortRef: rows[0].short_ref || null,
      deletedBy: req.user?.id || null,
    });

    return res.status(200).json({
      status: 'success',
      message: 'Enquiry deleted successfully',
      data: { id: rows[0].id, shortRef: formatDisplayRef(rows[0].id, rows[0].short_ref) },
    });
  } catch (err) {
    logger.error('Error deleting enquiry', { error: err.message, stack: err.stack });
    return res.status(500).json({ status: 'error', message: 'Failed to delete enquiry.' });
  }
}

export async function getEnquiryStatus(req, res) {
  res.json({
    status: 'ok',
    message: 'Enquiry endpoints active',
    version: '1.0.0',
  });
}
