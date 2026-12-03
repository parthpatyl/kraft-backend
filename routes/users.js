import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../db/index.js';
import { requirePermission } from '../middleware/requireRole.js';
import { sendEmail } from '../src/services/emailService.js';
import logger from '../src/utils/logger.js';
import { validateEmail } from '../src/utils/validation.js';
import {
  createAuthToken,
  generateOpaqueToken,
  revokeAllUserSessions,
  validatePasswordPolicy,
} from '../src/utils/authSession.js';
import { getAdminBaseUrl, sendAccountActivatedEmail } from '../src/utils/authEmails.js';

const router = Router();

const VALID_ROLES = ['admin', 'operations', 'sales', 'owner'];
const INVITE_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours

async function sendInviteEmail({ name, email, role, inviteUrl }) {
  await sendEmail({
    to: email,
    subject: 'You are invited to Kraft Your Trip Agency Portal',
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px 24px; border: 1px solid #e7e5e4; border-radius: 16px; background-color: #ffffff;">
        <div style="margin-bottom: 24px;">
          <span style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.15em; color: #b45309; background-color: #fef3c7; padding: 4px 10px; border-radius: 6px;">Team Invitation</span>
          <h2 style="color: #1c1917; margin: 12px 0 6px 0; font-size: 22px; font-weight: 700; letter-spacing: -0.02em;">Welcome to the Team, ${name}!</h2>
          <p style="color: #78716c; font-size: 14px; margin: 0; line-height: 1.5;">You have been invited to join the Kraft Your Trip Agency Portal as <strong style="color: #1c1917; text-transform: capitalize;">${role}</strong>.</p>
        </div>

        <div style="background-color: #fafaf9; border: 1px solid #e7e5e4; border-radius: 12px; padding: 18px; margin-bottom: 24px; font-size: 13px; color: #57534e;">
          Click below to set your own password or link your Google account. For your security, this invitation link expires in 48 hours.
        </div>

        <a href="${inviteUrl}" style="display: inline-block; background-color: #d97706; color: #ffffff; padding: 12px 24px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 13px; letter-spacing: 0.02em;">Accept Invitation &amp; Set Up Account &rarr;</a>

        <p style="color: #a8a29e; font-size: 11px; margin-top: 22px; word-break: break-all;">
          If the button does not work, copy this link: ${inviteUrl}
        </p>
      </div>
    `,
    text: `Welcome to Kraft Your Trip, ${name}!\n\nYou have been invited as ${role}.\nAccept your invitation and set up your account (link valid for 48 hours):\n${inviteUrl}`,
  });
}

// GET /api/users — list all users with lifecycle & active session counts
router.get('/', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const result = await query(
      `SELECT u.id, u.name, u.email, u.role, u.avatar_url, u.is_active, u.status,
              u.auth_provider, u.invited_at, u.last_active_at, u.created_at,
              COUNT(s.id) FILTER (WHERE s.revoked_at IS NULL AND s.expires_at > NOW())::int AS active_sessions
       FROM users u
       LEFT JOIN user_sessions s ON s.user_id = u.id
       GROUP BY u.id
       ORDER BY u.created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/users — invite a new employee (default) or create with password
router.post('/', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { name, email, password, role, avatar_url, mode } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Name is required' });
    const emailCheck = validateEmail(email);
    if (!emailCheck.isValid) return res.status(400).json({ error: 'Valid email is required', details: emailCheck.error });
    if (!role || !VALID_ROLES.includes(role)) return res.status(400).json({ error: `Role must be one of: ${VALID_ROLES.join(', ')}` });

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    if (existing.rows.length > 0) return res.status(409).json({ error: 'A user with this email already exists' });

    const useInviteFlow = mode === 'invite' || !password;

    if (!useInviteFlow) {
      const pwdCheck = validatePasswordPolicy(password);
      if (!pwdCheck.isValid) {
        return res.status(400).json({ error: pwdCheck.error });
      }
      const password_hash = await bcrypt.hash(password, 10);
      const result = await query(
        `INSERT INTO users (name, email, password_hash, role, avatar_url, is_active, status, auth_provider)
         VALUES ($1, $2, $3, $4, $5, TRUE, 'active', 'password')
         RETURNING id, name, email, role, avatar_url, is_active, status, auth_provider, invited_at, last_active_at, created_at`,
        [name.trim(), normalizedEmail, password_hash, role, avatar_url || null]
      );
      return res.status(201).json({ ...result.rows[0], active_sessions: 0 });
    }

    // Invite-link onboarding flow (no plaintext password ever generated or emailed)
    const result = await query(
      `INSERT INTO users (name, email, password_hash, role, avatar_url, is_active, status, auth_provider, invited_at, invited_by)
       VALUES ($1, $2, NULL, $3, $4, TRUE, 'invited', 'password', NOW(), $5)
       RETURNING id, name, email, role, avatar_url, is_active, status, auth_provider, invited_at, last_active_at, created_at`,
      [name.trim(), normalizedEmail, role, avatar_url || null, req.user?.id || null]
    );
    const newUser = result.rows[0];

    const rawInviteToken = generateOpaqueToken(32);
    await createAuthToken({
      userId: newUser.id,
      type: 'invite',
      rawValue: rawInviteToken,
      ttlMs: INVITE_TTL_MS,
      maxAttempts: 1,
    });

    const inviteUrl = `${getAdminBaseUrl(req)}/?invite_token=${rawInviteToken}`;
    let inviteSent = false;
    let emailError = null;
    try {
      await sendInviteEmail({ name: newUser.name, email: newUser.email, role: newUser.role, inviteUrl });
      inviteSent = true;
      logger.info('Dispatched staff invite email', { email: newUser.email, role });
    } catch (emailErr) {
      emailError = emailErr?.message || 'SMTP delivery failed';
      logger.warn('Could not dispatch invite email; returning fallback link to admin', { error: emailError });
    }

    res.status(201).json({
      ...newUser,
      active_sessions: 0,
      inviteSent,
      ...(inviteSent ? {} : { inviteUrl, emailError }),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/users/:id/resend-invite — issue a fresh 48h invite link
router.post('/:id(\\d+)/resend-invite', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const userRes = await query('SELECT * FROM users WHERE id = $1', [id]);
    const user = userRes.rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.status === 'suspended' || user.is_active === false) {
      return res.status(400).json({ error: 'Reactivate this user before resending an invitation.' });
    }
    if (user.status === 'active' && user.password_hash) {
      return res.status(400).json({ error: 'User has already completed account setup.' });
    }

    const rawInviteToken = generateOpaqueToken(32);
    await createAuthToken({
      userId: user.id,
      type: 'invite',
      rawValue: rawInviteToken,
      ttlMs: INVITE_TTL_MS,
      maxAttempts: 1,
    });

    await query('UPDATE users SET invited_at = NOW(), invited_by = $1 WHERE id = $2', [req.user?.id || null, user.id]);

    const inviteUrl = `${getAdminBaseUrl(req)}/?invite_token=${rawInviteToken}`;
    let inviteSent = false;
    let emailError = null;
    try {
      await sendInviteEmail({ name: user.name, email: user.email, role: user.role, inviteUrl });
      inviteSent = true;
    } catch (emailErr) {
      emailError = emailErr?.message || 'SMTP delivery failed';
      logger.warn('Could not resend invite email', { error: emailError });
    }

    res.json({
      message: inviteSent ? 'Invitation email resent' : 'Email delivery unavailable; copy the invite link below.',
      inviteSent,
      ...(inviteSent ? {} : { inviteUrl, emailError }),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/users/:id/approve — approve a self-registered account and notify the user
router.post('/:id(\\d+)/approve', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { role } = req.body || {};
    if (role !== undefined && !VALID_ROLES.includes(role)) {
      return res.status(400).json({ error: `Role must be one of: ${VALID_ROLES.join(', ')}` });
    }

    const currentRes = await query('SELECT * FROM users WHERE id = $1', [id]);
    const current = currentRes.rows[0];
    if (!current) return res.status(404).json({ error: 'User not found' });

    if (current.status === 'active' && current.is_active !== false) {
      return res.status(400).json({ error: 'User account is already active.' });
    }

    const nextRole = role || current.role || 'sales';
    const updated = await query(
      `UPDATE users
       SET status = 'active', is_active = TRUE, role = $1
       WHERE id = $2
       RETURNING id, name, email, role, avatar_url, is_active, status, auth_provider, invited_at, last_active_at, created_at`,
      [nextRole, id]
    );

    const approvedUser = updated.rows[0];
    sendAccountActivatedEmail({
      name: approvedUser.name,
      email: approvedUser.email,
      role: approvedUser.role,
      method: 'Admin Approval',
    }).catch(() => {});

    res.json({ ...approvedUser, active_sessions: 0 });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/users/:id/status — suspend or reactivate an account (and revoke sessions immediately on suspend)
router.patch('/:id(\\d+)/status', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body || {};
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive boolean is required' });
    }

    if (req.user && Number(req.user.id) === Number(id) && !isActive) {
      return res.status(400).json({ error: 'You cannot suspend your own account.' });
    }

    const currentRes = await query('SELECT * FROM users WHERE id = $1', [id]);
    const current = currentRes.rows[0];
    if (!current) return res.status(404).json({ error: 'User not found' });

    if (!isActive && current.role === 'admin') {
      return res.status(403).json({ error: 'Administrator accounts cannot be suspended.' });
    }

    const nextStatus = isActive
      ? (current.password_hash || current.google_sub ? 'active' : 'invited')
      : 'suspended';

    const updated = await query(
      `UPDATE users SET is_active = $1, status = $2 WHERE id = $3
       RETURNING id, name, email, role, avatar_url, is_active, status, auth_provider, invited_at, last_active_at, created_at`,
      [isActive, nextStatus, id]
    );

    if (!isActive) {
      await revokeAllUserSessions(id);
    }

    res.json({ ...updated.rows[0], ...(isActive ? {} : { active_sessions: 0 }) });
  } catch (err) {
    next(err);
  }
});

// POST /api/users/:id/revoke-sessions — force-logout user from all devices
router.post('/:id(\\d+)/revoke-sessions', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const currentRes = await query('SELECT id FROM users WHERE id = $1', [id]);
    if (currentRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    await revokeAllUserSessions(id);
    res.json({ message: 'All active sessions revoked for user' });
  } catch (err) {
    next(err);
  }
});

// PUT /api/users/:id — update name, role, avatar, email
router.put('/:id(\\d+)', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, role, avatar_url, email } = req.body;

    const currentRes = await query('SELECT * FROM users WHERE id = $1', [id]);
    if (currentRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const current = currentRes.rows[0];

    if (role !== undefined && !VALID_ROLES.includes(role)) return res.status(400).json({ error: `Role must be one of: ${VALID_ROLES.join(', ')}` });

    if (email !== undefined) {
      const emailCheck = validateEmail(email);
      if (!emailCheck.isValid) return res.status(400).json({ error: 'Valid email is required' });
      const dup = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2', [email.trim(), id]);
      if (dup.rows.length > 0) return res.status(409).json({ error: 'A user with this email already exists' });
    }

    // Administrator role is immutable and granted full access
    if (current.role === 'admin' && role !== undefined && role !== 'admin') {
      return res.status(403).json({ error: 'Administrator role is immutable and cannot be changed.' });
    }

    if (name !== undefined && !name.trim()) return res.status(400).json({ error: 'Name cannot be empty' });

    const result = await query(
      `UPDATE users SET name = COALESCE($1, name), role = COALESCE($2, role), avatar_url = COALESCE($3, avatar_url), email = COALESCE($4, email)
       WHERE id = $5
       RETURNING id, name, email, role, avatar_url, is_active, status, auth_provider, invited_at, last_active_at, created_at`,
      [name !== undefined ? name.trim() : null, role || null, avatar_url !== undefined ? avatar_url : null, email !== undefined ? email.trim().toLowerCase() : null, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/users/:id
router.delete('/:id(\\d+)', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const currentRes = await query('SELECT role FROM users WHERE id = $1', [id]);
    if (currentRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const adminCount = await query("SELECT COUNT(*)::int FROM users WHERE role = 'admin'");
    if (currentRes.rows[0].role === 'admin' && adminCount.rows[0].count <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last admin account.' });
    }

    await query('DELETE FROM users WHERE id = $1', [id]);
    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    next(err);
  }
});

// POST /api/users/:id/reset-password
router.post('/:id(\\d+)/reset-password', requirePermission('manage:users'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { password } = req.body;

    const pwdCheck = validatePasswordPolicy(password);
    if (!pwdCheck.isValid) {
      return res.status(400).json({ error: pwdCheck.error });
    }

    const currentRes = await query('SELECT id FROM users WHERE id = $1', [id]);
    if (currentRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const password_hash = await bcrypt.hash(password, 10);
    await query(
      `UPDATE users
       SET password_hash = $1,
           status = CASE WHEN is_active THEN 'active' ELSE status END,
           auth_provider = CASE WHEN google_sub IS NOT NULL THEN 'both' ELSE 'password' END
       WHERE id = $2`,
      [password_hash, id]
    );
    await revokeAllUserSessions(id);

    res.json({ message: 'Password reset successfully' });
  } catch (err) {
    next(err);
  }
});

export default router;
