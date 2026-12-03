import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';
import requireAuth from '../middleware/requireAuth.js';
import { requirePermission } from '../middleware/requireRole.js';
import { authLimiter } from '../middleware/rateLimiter.js';
import { validateEmail } from '../src/utils/validation.js';
import { sendEmail, verifyConnection, getSmtpDiagnostics } from '../src/services/emailService.js';
import emailConfig from '../src/config/email.config.js';
import logger from '../src/utils/logger.js';
import {
  buildUserPayload,
  checkUserAccessEligibility,
  createAuthToken,
  createUserSession,
  generateOpaqueToken,
  generateOtpCode,
  hashToken,
  revokeAllUserSessions,
  validatePasswordPolicy,
  verifyGoogleIdToken,
} from '../src/utils/authSession.js';
import {
  formatRoleLabel,
  getAdminBaseUrl,
  renderAuthEmail,
  sendAccountActivatedEmail,
  sendNewDeviceAlertEmail,
} from '../src/utils/authEmails.js';

const router = Router();

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
const REGISTER_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SELF_REGISTER_ROLES = ['sales', 'operations', 'owner'];

async function getActiveAdminCount() {
  const countRes = await query(
    "SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE AND status != 'suspended'"
  );
  return countRes?.rows?.[0]?.cnt ?? 0;
}

// Public auth configuration (Google SSO, DB health, and First-Time Admin Setup status)
router.get('/config', async (req, res) => {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  let dbConnected = false;
  let needsAdminSetup = false;

  try {
    const adminCount = await getActiveAdminCount();
    dbConnected = true;
    needsAdminSetup = adminCount === 0;
  } catch {
    dbConnected = false;
    needsAdminSetup = false;
  }

  res.json({
    googleEnabled: Boolean(clientId),
    googleClientId: clientId || null,
    dbConnected,
    needsAdminSetup,
  });
});

// Complete First-Time Admin Setup (permanently locked once 1 active admin exists)
router.post('/admin-setup', authLimiter, async (req, res, next) => {
  try {
    const adminCount = await getActiveAdminCount();
    if (adminCount > 0) {
      return res.status(403).json({ error: 'Admin setup is locked because an administrator already exists.' });
    }

    const { name, email, password } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Administrator name is required' });
    }

    const emailCheck = validateEmail(email);
    if (!emailCheck.isValid) {
      return res.status(400).json({ error: 'Valid email is required' });
    }

    const pwdCheck = validatePasswordPolicy(password);
    if (!pwdCheck.isValid) {
      return res.status(400).json({ error: pwdCheck.error });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
    }

    const finalEmail = String(email).trim().toLowerCase();
    const existing = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [finalEmail]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'A user with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const createdRes = await query(
      `INSERT INTO users (name, email, password_hash, role, is_active, status, auth_provider, last_active_at)
       VALUES ($1, $2, $3, 'admin', TRUE, 'active', 'password', NOW())
       RETURNING id, name, email, role`,
      [String(name).trim(), finalEmail, passwordHash]
    );

    const newAdmin = createdRes.rows[0];
    const sessionPayload = await createUserSession({
      user: newAdmin,
      req,
      portalMode: 'admin',
      rememberMe: true,
      secret,
    });

    sendAccountActivatedEmail({
      name: newAdmin.name,
      email: newAdmin.email,
      role: newAdmin.role,
      method: 'Password',
    }).catch(() => {});

    res.status(201).json(sessionPayload);
  } catch (err) {
    next(err);
  }
});

// Email + Password login (with portalMode boundary & session creation)
router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const { email, password, portalMode = 'employee', rememberMe = false } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const result = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    const user = result.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (user.is_active === false || user.status === 'suspended') {
      return res.status(403).json({
        error: 'Your account has been suspended. Please contact an administrator.',
        code: 'ACCOUNT_SUSPENDED',
      });
    }

    if (!user.password_hash) {
      return res.status(403).json({
        error: 'Account setup is incomplete. Please use your invite email link or sign in with Google.',
        code: 'INVITE_PENDING',
      });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const eligibility = checkUserAccessEligibility(user, portalMode);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        error: eligibility.error,
        code: eligibility.code,
        ...(eligibility.suggestedPortal ? { suggestedPortal: eligibility.suggestedPortal } : {}),
      });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
    }

    await query('UPDATE users SET last_active_at = NOW() WHERE id = $1', [user.id]);

    const wasInvited = user.status === 'invited';
    const sessionPayload = await createUserSession({
      user,
      req,
      portalMode,
      rememberMe: Boolean(rememberMe),
      secret,
      detectNewDevice: !wasInvited,
    });

    if (wasInvited) {
      sendAccountActivatedEmail({
        name: user.name,
        email: user.email,
        role: user.role,
        method: 'Email Code (OTP)',
      }).catch(() => {});
    } else if (sessionPayload.isNewDevice) {
      sendNewDeviceAlertEmail({
        name: user.name,
        email: user.email,
        portalMode,
        deviceLabel: sessionPayload.deviceLabel,
        ipAddress: sessionPayload.ipAddress,
      }).catch(() => {});
    }

    res.json(sessionPayload);
  } catch (err) {
    next(err);
  }
});

// Strict invite-only Google Sign-In
router.post('/google', authLimiter, async (req, res, next) => {
  try {
    const { credential, portalMode = 'employee', rememberMe = false } = req.body || {};
    const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    if (!googleClientId) {
      return res.status(503).json({ error: 'Google Sign-In is not configured on this server' });
    }
    if (!credential) {
      return res.status(400).json({ error: 'Google credential is required' });
    }

    let googleUser;
    try {
      googleUser = await verifyGoogleIdToken(credential, googleClientId);
    } catch (verifyErr) {
      return res.status(401).json({ error: verifyErr.message || 'Invalid Google token' });
    }

    const result = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [googleUser.email]);
    const user = result.rows[0];
    if (!user) {
      return res.status(403).json({
        error: 'No team account exists for this Google email. Ask an administrator to invite you first.',
        code: 'INVITE_REQUIRED',
      });
    }

    const eligibility = checkUserAccessEligibility(user, portalMode);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        error: eligibility.error,
        code: eligibility.code,
        ...(eligibility.suggestedPortal ? { suggestedPortal: eligibility.suggestedPortal } : {}),
      });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
    }

    const nextProvider = user.password_hash ? 'both' : 'google';
    await query(
      `UPDATE users
       SET status = 'active',
           is_active = TRUE,
           google_sub = COALESCE(google_sub, $1),
           auth_provider = $2,
           avatar_url = COALESCE(avatar_url, $3),
           last_active_at = NOW()
       WHERE id = $4`,
      [googleUser.sub, nextProvider, googleUser.picture, user.id]
    );

    const updatedUser = {
      ...user,
      status: 'active',
      is_active: true,
      avatar_url: user.avatar_url || googleUser.picture,
    };

    const wasInvited = user.status === 'invited';
    const sessionPayload = await createUserSession({
      user: updatedUser,
      req,
      portalMode,
      rememberMe: Boolean(rememberMe),
      secret,
      detectNewDevice: !wasInvited,
    });

    if (wasInvited) {
      sendAccountActivatedEmail({
        name: updatedUser.name,
        email: updatedUser.email,
        role: updatedUser.role,
        method: 'Google Sign-In',
      }).catch(() => {});
    } else if (sessionPayload.isNewDevice) {
      sendNewDeviceAlertEmail({
        name: updatedUser.name,
        email: updatedUser.email,
        portalMode,
        deviceLabel: sessionPayload.deviceLabel,
        ipAddress: sessionPayload.ipAddress,
      }).catch(() => {});
    }

    res.json(sessionPayload);
  } catch (err) {
    next(err);
  }
});

// Request 6-digit Email OTP login code
router.post('/otp/request', authLimiter, async (req, res, next) => {
  try {
    const { email } = req.body || {};
    const emailCheck = validateEmail(email);
    if (!emailCheck.isValid) {
      return res.status(400).json({ error: 'Valid email is required' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const genericResponse = {
      message: 'If an active team account matches that email, a 6-digit sign-in code has been sent.',
    };

    const result = await query('SELECT id, name, email, role, is_active, status FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    const user = result.rows[0];
    if (!user || user.is_active === false || user.status === 'suspended') {
      return res.json(genericResponse);
    }

    const code = generateOtpCode();
    await createAuthToken({
      userId: user.id,
      type: 'email_otp',
      rawValue: code,
      ttlMs: OTP_TTL_MS,
      maxAttempts: 5,
    });

    try {
      await sendEmail({
        to: user.email,
        subject: `${code} is your Kraft Your Trip sign-in code`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px 24px; border: 1px solid #e7e5e4; border-radius: 16px; background: #ffffff;">
            <p style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.14em; color: #b45309; margin: 0 0 8px 0;">Agency Portal Sign-In</p>
            <h2 style="color: #1c1917; font-size: 20px; margin: 0 0 12px 0;">Your one-time sign-in code</h2>
            <p style="color: #57534e; font-size: 14px; line-height: 1.5; margin: 0 0 20px 0;">Hi ${user.name}, enter this 6-digit code to sign in to the Kraft Your Trip dashboard. It expires in 10 minutes.</p>
            <div style="background: #fafaf9; border: 1px solid #e7e5e4; border-radius: 12px; padding: 18px; text-align: center; margin-bottom: 20px;">
              <span style="font-family: monospace; font-size: 30px; font-weight: 800; letter-spacing: 0.25em; color: #1c1917;">${code}</span>
            </div>
            <p style="color: #78716c; font-size: 12px; margin: 0;">If you did not request this code, you can safely ignore this email.</p>
          </div>
        `,
        text: `Hi ${user.name},\n\nYour Kraft Your Trip sign-in code is: ${code}\n\nThis code expires in 10 minutes.`,
      });
    } catch (emailErr) {
      logger.warn('Failed to send OTP login email', { email: user.email, error: emailErr.message });
    }

    res.json(genericResponse);
  } catch (err) {
    next(err);
  }
});

// Verify 6-digit Email OTP login code
router.post('/otp/verify', authLimiter, async (req, res, next) => {
  try {
    const { email, code, portalMode = 'employee', rememberMe = false } = req.body || {};
    if (!email || !code) {
      return res.status(400).json({ error: 'Email and 6-digit code are required' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const cleanCode = String(code).trim();

    const userRes = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    const user = userRes.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'Invalid or expired sign-in code' });
    }

    const tokenRes = await query(
      `SELECT * FROM auth_tokens
       WHERE user_id = $1 AND type = 'email_otp' AND used_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );
    const otpRow = tokenRes.rows[0];
    if (!otpRow || otpRow.attempts >= otpRow.max_attempts) {
      return res.status(401).json({ error: 'Sign-in code is invalid or expired. Please request a new code.' });
    }

    if (hashToken(cleanCode) !== otpRow.token_hash) {
      await query('UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = $1', [otpRow.id]);
      return res.status(401).json({ error: 'Invalid sign-in code' });
    }

    const eligibility = checkUserAccessEligibility(user, portalMode);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        error: eligibility.error,
        code: eligibility.code,
        ...(eligibility.suggestedPortal ? { suggestedPortal: eligibility.suggestedPortal } : {}),
      });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
    }

    await query('UPDATE auth_tokens SET used_at = NOW() WHERE id = $1', [otpRow.id]);
    await query(
      `UPDATE users
       SET status = 'active', is_active = TRUE, last_active_at = NOW()
       WHERE id = $1`,
      [user.id]
    );

    const wasInvited = user.status === 'invited';
    const sessionPayload = await createUserSession({
      user,
      req,
      portalMode,
      rememberMe: Boolean(rememberMe),
      secret,
      detectNewDevice: !wasInvited,
    });

    if (wasInvited) {
      sendAccountActivatedEmail({
        name: user.name,
        email: user.email,
        role: user.role,
        method: 'Email Code (OTP)',
      }).catch(() => {});
    } else if (sessionPayload.isNewDevice) {
      sendNewDeviceAlertEmail({
        name: user.name,
        email: user.email,
        portalMode,
        deviceLabel: sessionPayload.deviceLabel,
        ipAddress: sessionPayload.ipAddress,
      }).catch(() => {});
    }

    res.json(sessionPayload);
  } catch (err) {
    next(err);
  }
});

// Self-service Forgot Password (emails reset link)
router.post('/forgot-password', authLimiter, async (req, res, next) => {
  try {
    const { email } = req.body || {};
    const emailCheck = validateEmail(email);
    if (!emailCheck.isValid) {
      return res.status(400).json({ error: 'Valid email is required' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const genericResponse = {
      message: 'If an active account matches that email, a password reset link has been sent.',
    };

    const result = await query('SELECT id, name, email, is_active, status FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    const user = result.rows[0];
    if (!user || user.is_active === false || user.status === 'suspended') {
      return res.json(genericResponse);
    }

    const rawToken = generateOpaqueToken(32);
    await createAuthToken({
      userId: user.id,
      type: 'password_reset',
      rawValue: rawToken,
      ttlMs: RESET_TTL_MS,
      maxAttempts: 1,
    });

    const resetUrl = `${getAdminBaseUrl(req)}/?reset_token=${rawToken}`;
    try {
      await sendEmail({
        to: user.email,
        subject: 'Reset your Kraft Your Trip password',
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; padding: 28px 24px; border: 1px solid #e7e5e4; border-radius: 16px; background: #ffffff;">
            <p style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.14em; color: #b45309; margin: 0 0 8px 0;">Password Reset</p>
            <h2 style="color: #1c1917; font-size: 20px; margin: 0 0 12px 0;">Reset your portal password</h2>
            <p style="color: #57534e; font-size: 14px; line-height: 1.5; margin: 0 0 22px 0;">Hi ${user.name}, click the button below to choose a new password for your Kraft Your Trip account. This link expires in 1 hour.</p>
            <a href="${resetUrl}" style="display: inline-block; background: #d97706; color: #ffffff; padding: 12px 24px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 13px;">Set New Password &rarr;</a>
            <p style="color: #78716c; font-size: 12px; margin: 20px 0 0 0;">If you did not request a password reset, you can safely ignore this email.</p>
          </div>
        `,
        text: `Hi ${user.name},\n\nReset your password using this link (valid for 1 hour):\n${resetUrl}\n\nIf you did not request this, ignore this email.`,
      });
    } catch (emailErr) {
      logger.warn('Failed to send password reset email', {
        email: user.email,
        error: emailErr.message,
        code: emailErr.code,
        command: emailErr.command,
      });
    }

    res.json(genericResponse);
  } catch (err) {
    next(err);
  }
});

// Self-service team registration (sends email verification link, then awaits admin approval)
router.post('/register', authLimiter, async (req, res, next) => {
  try {
    const { name, email, password, requestedRole = 'sales' } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Full name is required' });
    }

    const emailCheck = validateEmail(email);
    if (!emailCheck.isValid) {
      return res.status(400).json({ error: 'Valid email is required', details: emailCheck.error });
    }

    const pwdCheck = validatePasswordPolicy(password);
    if (!pwdCheck.isValid) {
      return res.status(400).json({ error: pwdCheck.error });
    }

    const cleanRole = SELF_REGISTER_ROLES.includes(requestedRole) ? requestedRole : 'sales';
    const cleanName = String(name).trim();
    const normalizedEmail = String(email).trim().toLowerCase();
    const passwordHash = await bcrypt.hash(password, 10);

    const existingRes = await query('SELECT id, status FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    let userId;
    if (existingRes.rows.length > 0) {
      const existingUser = existingRes.rows[0];
      if (existingUser.status !== 'pending_verification') {
        return res.status(409).json({ error: 'An account with this email already exists. Please sign in or reset your password.' });
      }
      const updated = await query(
        `UPDATE users
         SET name = $1, password_hash = $2, role = $3, is_active = TRUE, auth_provider = 'password'
         WHERE id = $4
         RETURNING id`,
        [cleanName, passwordHash, cleanRole, existingUser.id]
      );
      userId = updated.rows[0].id;
    } else {
      const inserted = await query(
        `INSERT INTO users (name, email, password_hash, role, is_active, status, auth_provider)
         VALUES ($1, $2, $3, $4, TRUE, 'pending_verification', 'password')
         RETURNING id`,
        [cleanName, normalizedEmail, passwordHash, cleanRole]
      );
      userId = inserted.rows[0].id;
    }

    const rawToken = generateOpaqueToken(32);
    await createAuthToken({
      userId,
      type: 'email_verification',
      rawValue: rawToken,
      ttlMs: REGISTER_TTL_MS,
      maxAttempts: 1,
    });

    const verifyUrl = `${getAdminBaseUrl(req)}/?verify_email_token=${rawToken}`;
    try {
      await sendEmail({
        to: normalizedEmail,
        subject: 'Verify your Kraft Your Trip account email',
        html: renderAuthEmail({
          badge: 'Email Verification',
          title: `Confirm your email, ${cleanName}`,
          intro: 'Thank you for registering for the Kraft Your Trip Agency Portal. Verify your email address below so an administrator can review and approve your access.',
          details: [
            { label: 'Work Email', value: normalizedEmail },
            { label: 'Requested Role', value: formatRoleLabel(cleanRole) },
          ],
          ctaLabel: 'Verify Email Address',
          ctaUrl: verifyUrl,
          footerNote: 'This verification link expires in 24 hours. After verification, an administrator will approve your account before you can sign in.',
        }),
        text: `Hi ${cleanName},\n\nVerify your Kraft Your Trip account email (valid for 24 hours):\n${verifyUrl}\n\nRequested Role: ${formatRoleLabel(cleanRole)}\nAfter verifying your email, an administrator will approve your access.`,
      });
    } catch (emailErr) {
      logger.error('Failed to send registration verification email', {
        email: normalizedEmail,
        error: emailErr.message,
        code: emailErr.code,
        command: emailErr.command,
      });
      return res.status(500).json({ error: 'Could not send verification email. Please check SMTP configuration.' });
    }

    res.status(201).json({
      message: `Verification link sent to ${normalizedEmail}. Check your inbox to verify your email, then await administrator approval.`,
      email: normalizedEmail,
      status: 'pending_verification',
    });
  } catch (err) {
    next(err);
  }
});

// Verify email address from registration link -> moves account to pending_approval and notifies admins
router.post('/verify-email', authLimiter, async (req, res, next) => {
  try {
    const { token } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'Verification token is required' });
    }

    const tokenHash = hashToken(token);
    const tokenRes = await query(
      `SELECT t.id AS token_id, t.user_id, u.name, u.email, u.role, u.status, u.is_active
       FROM auth_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.type = 'email_verification' AND t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW()`,
      [tokenHash]
    );
    const row = tokenRes.rows[0];
    if (!row) {
      return res.status(400).json({ error: 'This verification link is invalid or has expired.' });
    }
    if (row.is_active === false || row.status === 'suspended') {
      return res.status(403).json({ error: 'This account has been suspended.' });
    }

    await query(
      `UPDATE users SET status = 'pending_approval', is_active = TRUE WHERE id = $1`,
      [row.user_id]
    );
    await query('UPDATE auth_tokens SET used_at = NOW() WHERE id = $1', [row.token_id]);

    // Notify active admins (or fallback ADMIN_EMAIL) that a new team member is awaiting approval
    try {
      const adminRes = await query(
        "SELECT email FROM users WHERE role = 'admin' AND is_active = TRUE AND status = 'active'"
      );
      const recipients = adminRes.rows.map((r) => r.email).filter(Boolean);
      if (recipients.length === 0 && emailConfig.adminEmail) {
        recipients.push(emailConfig.adminEmail);
      }
      if (recipients.length > 0) {
        const portalUrl = getAdminBaseUrl(req);
        await sendEmail({
          to: recipients.join(', '),
          subject: `New team registration awaiting approval: ${row.name}`,
          html: renderAuthEmail({
            badge: 'Approval Required',
            title: 'New team member verified their email',
            intro: `${row.name} (${row.email}) has registered and verified their email address. Open Team Management to approve or reject their access.`,
            details: [
              { label: 'Applicant', value: row.name },
              { label: 'Email', value: row.email },
              { label: 'Requested Role', value: formatRoleLabel(row.role) },
            ],
            ctaLabel: 'Review in Team Management',
            ctaUrl: portalUrl,
            footerNote: 'No access is granted until an administrator approves this account.',
          }),
          text: `${row.name} (${row.email}) registered for Kraft Your Trip (${formatRoleLabel(row.role)}) and verified their email.\nReview and approve in Team Management: ${portalUrl}`,
        });
      }
    } catch (notifyErr) {
      logger.warn('Could not send admin approval notification email', { error: notifyErr.message });
    }

    res.json({
      message: 'Email verified! Your account is now awaiting administrator approval.',
      email: row.email,
      status: 'pending_approval',
    });
  } catch (err) {
    next(err);
  }
});

// Admin-only SMTP diagnostic & test email endpoint
router.post('/test-email', requirePermission('manage:users'), async (req, res) => {
  const { to } = req.body || {};
  const target = (typeof to === 'string' && to.trim()) ? to.trim().toLowerCase() : (req.user?.email || emailConfig.adminEmail);
  const emailCheck = validateEmail(target);
  if (!emailCheck.isValid) {
    return res.status(400).json({ ok: false, error: 'Valid recipient email is required' });
  }

  const diagnostics = getSmtpDiagnostics();
  const verified = await verifyConnection();
  if (!verified) {
    return res.status(503).json({
      ok: false,
      error: 'SMTP connection verification failed. Check GOOGLE_SMTP_HOST, GOOGLE_SMTP_PORT, GOOGLE_SMTP_USER, and GOOGLE_SMTP_PASSWORD.',
      diagnostics,
    });
  }

  try {
    const info = await sendEmail({
      to: target,
      subject: 'Kraft Your Trip — SMTP Delivery Test',
      html: renderAuthEmail({
        badge: 'SMTP Diagnostic',
        title: 'SMTP service is active',
        intro: 'This is a live test email from your Kraft Your Trip Agency Portal backend confirming that SMTP delivery is working.',
        details: [
          { label: 'Recipient', value: target },
          { label: 'SMTP Host', value: `${diagnostics.host}:${diagnostics.port}`, mono: true },
          { label: 'SMTP User', value: diagnostics.user || 'Unset', mono: true },
          { label: 'From Address', value: diagnostics.fromEmail || 'Unset', mono: true },
        ],
        ctaLabel: 'Open Agency Portal',
        ctaUrl: getAdminBaseUrl(req),
      }),
      text: `Kraft Your Trip SMTP service is active.\nRecipient: ${target}\nHost: ${diagnostics.host}:${diagnostics.port}`,
    });

    return res.json({
      ok: true,
      message: `Test email sent to ${target}`,
      messageId: info.messageId,
      diagnostics,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message || 'SMTP send failed',
      code: err.code || null,
      diagnostics,
    });
  }
});

// Complete password reset using token
router.post('/reset-password', authLimiter, async (req, res, next) => {
  try {
    const { token, newPassword } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'Reset token is required' });
    }
    const pwdCheck = validatePasswordPolicy(newPassword);
    if (!pwdCheck.isValid) {
      return res.status(400).json({ error: pwdCheck.error });
    }

    const tokenHash = hashToken(token);
    const tokenRes = await query(
      `SELECT t.*, u.is_active, u.status
       FROM auth_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.type = 'password_reset' AND t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW()`,
      [tokenHash]
    );
    const row = tokenRes.rows[0];
    if (!row) {
      return res.status(400).json({ error: 'This password reset link is invalid or has expired.' });
    }
    if (row.is_active === false || row.status === 'suspended') {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact an administrator.' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await query(
      `UPDATE users
       SET password_hash = $1,
           status = 'active',
           auth_provider = CASE WHEN google_sub IS NOT NULL THEN 'both' ELSE 'password' END
       WHERE id = $2`,
      [newHash, row.user_id]
    );
    await query('UPDATE auth_tokens SET used_at = NOW() WHERE id = $1', [row.id]);
    await revokeAllUserSessions(row.user_id);

    res.json({ message: 'Password has been reset. You can now sign in with your new password.' });
  } catch (err) {
    next(err);
  }
});

// Validate invite token before showing invite onboarding UI
router.get('/invite/:token', async (req, res, next) => {
  try {
    const tokenHash = hashToken(req.params.token);
    const result = await query(
      `SELECT t.expires_at, u.id, u.name, u.email, u.role, u.is_active, u.status
       FROM auth_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.type = 'invite' AND t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW()`,
      [tokenHash]
    );
    const row = result.rows[0];
    if (!row) {
      return res.status(400).json({ error: 'This invitation link is invalid or has expired.' });
    }
    if (row.is_active === false || row.status === 'suspended') {
      return res.status(403).json({ error: 'This invitation has been revoked because the account is suspended.' });
    }

    res.json({
      valid: true,
      name: row.name,
      email: row.email,
      role: row.role,
      expiresAt: row.expires_at,
    });
  } catch (err) {
    next(err);
  }
});

// Accept staff invitation (by setting password OR linking Google account)
router.post('/invite/accept', authLimiter, async (req, res, next) => {
  try {
    const { token, password, googleCredential, name, rememberMe = false } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'Invitation token is required' });
    }

    const tokenHash = hashToken(token);
    const inviteRes = await query(
      `SELECT t.id AS token_id, t.user_id, u.*
       FROM auth_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.type = 'invite' AND t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW()`,
      [tokenHash]
    );
    const row = inviteRes.rows[0];
    if (!row) {
      return res.status(400).json({ error: 'This invitation link is invalid or has expired.' });
    }
    if (row.is_active === false || row.status === 'suspended') {
      return res.status(403).json({ error: 'This account has been suspended.' });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
    }

    const cleanName = typeof name === 'string' && name.trim() ? name.trim() : row.name;

    if (googleCredential) {
      const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
      if (!googleClientId) {
        return res.status(503).json({ error: 'Google Sign-In is not configured on this server' });
      }
      let googleUser;
      try {
        googleUser = await verifyGoogleIdToken(googleCredential, googleClientId);
      } catch (verifyErr) {
        return res.status(401).json({ error: verifyErr.message || 'Invalid Google token' });
      }
      if (googleUser.email.toLowerCase() !== row.email.toLowerCase()) {
        return res.status(403).json({
          error: `Please sign in with the invited Google email (${row.email}).`,
        });
      }

      await query(
        `UPDATE users
         SET name = $1,
             status = 'active',
             is_active = TRUE,
             google_sub = $2,
             auth_provider = CASE WHEN password_hash IS NOT NULL THEN 'both' ELSE 'google' END,
             avatar_url = COALESCE(avatar_url, $3),
             last_active_at = NOW()
         WHERE id = $4`,
        [cleanName, googleUser.sub, googleUser.picture, row.user_id]
      );
    } else {
      const pwdCheck = validatePasswordPolicy(password);
      if (!pwdCheck.isValid) {
        return res.status(400).json({ error: pwdCheck.error });
      }
      const passwordHash = await bcrypt.hash(password, 10);
      await query(
        `UPDATE users
         SET name = $1,
             password_hash = $2,
             status = 'active',
             is_active = TRUE,
             auth_provider = CASE WHEN google_sub IS NOT NULL THEN 'both' ELSE 'password' END,
             last_active_at = NOW()
         WHERE id = $3`,
        [cleanName, passwordHash, row.user_id]
      );
    }

    await query('UPDATE auth_tokens SET used_at = NOW() WHERE id = $1', [row.token_id]);

    const portalMode = row.role === 'admin' ? 'admin' : 'employee';
    const sessionPayload = await createUserSession({
      user: { id: row.user_id, name: cleanName, email: row.email, role: row.role },
      req,
      portalMode,
      rememberMe: Boolean(rememberMe),
      secret,
    });

    sendAccountActivatedEmail({
      name: cleanName,
      email: row.email,
      role: row.role,
      method: googleCredential ? 'Google Sign-In' : 'Password',
    }).catch(() => {});

    res.json(sessionPayload);
  } catch (err) {
    next(err);
  }
});

// Rotate refresh token and issue fresh 15m access JWT
router.post('/refresh', async (req, res, next) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken) {
      return res.status(400).json({ error: 'Refresh token is required' });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
    }

    const refreshHash = hashToken(refreshToken);
    const result = await query(
      `SELECT s.id AS session_id, s.revoked_at, s.expires_at, s.portal_mode,
              u.id, u.name, u.email, u.role, u.is_active, u.status
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.refresh_token_hash = $1`,
      [refreshHash]
    );
    const row = result.rows[0];
    if (!row || row.revoked_at || new Date(row.expires_at) <= new Date()) {
      return res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
    }
    if (row.is_active === false || row.status === 'suspended') {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact an administrator.' });
    }

    const nextRefreshToken = generateOpaqueToken(32);
    const nextRefreshHash = hashToken(nextRefreshToken);
    await query(
      `UPDATE user_sessions SET refresh_token_hash = $1, last_used_at = NOW() WHERE id = $2`,
      [nextRefreshHash, row.session_id]
    );
    await query('UPDATE users SET last_active_at = NOW() WHERE id = $1', [row.id]);

    const userPayload = buildUserPayload(row);
    const accessToken = jwt.sign({ ...userPayload, sid: row.session_id }, secret, { expiresIn: '15m' });

    res.json({
      user: userPayload,
      token: accessToken,
      refreshToken: nextRefreshToken,
      sessionId: row.session_id,
      expiresAt: row.expires_at,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    if (req.sessionId) {
      await query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [req.sessionId]);
    }
    await query('UPDATE users SET last_active_at = NULL WHERE id = $1', [req.user.id]);
    res.json({ message: 'Logged out' });
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user, ...(req.sessionId ? { sessionId: req.sessionId } : {}) });
});

router.get('/sessions', requireAuth, async (req, res, next) => {
  try {
    const result = await query(
      `SELECT id, portal_mode, device_label, ip_address, remember_me, expires_at, last_used_at, created_at
       FROM user_sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
       ORDER BY last_used_at DESC`,
      [req.user.id]
    );
    const sessions = (result.rows || []).map((s) => ({
      ...s,
      isCurrent: Boolean(req.sessionId && s.id === req.sessionId),
    }));
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});

router.delete('/sessions/:id', requireAuth, async (req, res, next) => {
  try {
    const result = await query(
      `UPDATE user_sessions
       SET revoked_at = NOW()
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [req.params.id, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    res.json({ message: 'Session revoked', id: req.params.id });
  } catch (err) {
    next(err);
  }
});

router.post('/logout-all', requireAuth, async (req, res, next) => {
  try {
    const keepCurrent = Boolean(req.body?.keepCurrent);
    await revokeAllUserSessions(req.user.id, keepCurrent ? req.sessionId : null);
    res.json({ message: keepCurrent ? 'All other sessions signed out' : 'All sessions signed out' });
  } catch (err) {
    next(err);
  }
});

router.post('/update-profile', requireAuth, async (req, res, next) => {
  try {
    const { name, email } = req.body;
    if (email) {
      const emailCheck = validateEmail(email);
      if (!emailCheck.isValid) {
        return res.status(400).json({ error: 'Valid email is required', details: emailCheck.error });
      }
      const existing = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2', [email.trim(), req.user.id]);
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'A user with this email already exists' });
      }
    }
    const result = await query(
      `UPDATE users SET name = COALESCE($1, name), email = COALESCE($2, email) WHERE id = $3 RETURNING id, name, email, role, avatar_url`,
      [name !== undefined && name.trim() ? name.trim() : null, email !== undefined && email.trim() ? email.trim().toLowerCase() : null, req.user.id]
    );
    res.json({ message: 'Profile updated successfully', user: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

// Request verified email change (sends confirmation link to the NEW email address)
router.post('/request-email-change', requireAuth, async (req, res, next) => {
  try {
    const { newEmail } = req.body || {};
    const emailCheck = validateEmail(newEmail);
    if (!emailCheck.isValid) {
      return res.status(400).json({ error: 'Valid new email is required', details: emailCheck.error });
    }

    const normalizedNewEmail = String(newEmail).trim().toLowerCase();
    if (normalizedNewEmail === String(req.user.email || '').trim().toLowerCase()) {
      return res.status(400).json({ error: 'New email must be different from your current email.' });
    }

    const dup = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2', [normalizedNewEmail, req.user.id]);
    if (dup.rows.length > 0) {
      return res.status(409).json({ error: 'A user with this email already exists.' });
    }

    const rawToken = generateOpaqueToken(32);
    await createAuthToken({
      userId: req.user.id,
      type: 'email_change',
      rawValue: rawToken,
      ttlMs: RESET_TTL_MS,
      maxAttempts: 1,
      metadata: { newEmail: normalizedNewEmail },
    });

    const confirmUrl = `${getAdminBaseUrl(req)}/?email_change_token=${rawToken}`;
    try {
      await sendEmail({
        to: normalizedNewEmail,
        subject: 'Confirm your new Kraft Your Trip email address',
        html: renderAuthEmail({
          badge: 'Email Verification',
          title: 'Confirm your email change',
          intro: `Hi ${req.user.name}, click below to verify and switch your Kraft Your Trip account email to ${normalizedNewEmail}.`,
          details: [
            { label: 'Current Email', value: req.user.email },
            { label: 'New Email', value: normalizedNewEmail },
          ],
          ctaLabel: 'Confirm New Email',
          ctaUrl: confirmUrl,
          footerNote: 'This confirmation link expires in 1 hour. If you did not request this change, you can safely ignore this email.',
        }),
        text: `Hi ${req.user.name},\n\nConfirm changing your Kraft Your Trip email to ${normalizedNewEmail} (valid for 1 hour):\n${confirmUrl}`,
      });
    } catch (emailErr) {
      logger.warn('Failed to send email change verification', { error: emailErr.message });
      return res.status(500).json({ error: 'Could not send verification email. Check SMTP settings on the server.' });
    }

    res.json({ message: `Verification link sent to ${normalizedNewEmail}. Check your inbox to confirm.` });
  } catch (err) {
    next(err);
  }
});

// Confirm verified email change from link
router.post('/confirm-email-change', authLimiter, async (req, res, next) => {
  try {
    const { token } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'Verification token is required' });
    }

    const tokenHash = hashToken(token);
    const tokenRes = await query(
      `SELECT t.*, u.name, u.email AS old_email, u.is_active, u.status
       FROM auth_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.type = 'email_change' AND t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW()`,
      [tokenHash]
    );
    const row = tokenRes.rows[0];
    if (!row) {
      return res.status(400).json({ error: 'This email verification link is invalid or has expired.' });
    }
    if (row.is_active === false || row.status === 'suspended') {
      return res.status(403).json({ error: 'Your account has been suspended.' });
    }

    const newEmail = row.metadata?.newEmail;
    if (!newEmail) {
      return res.status(400).json({ error: 'Invalid email verification payload.' });
    }

    const dup = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2', [newEmail, row.user_id]);
    if (dup.rows.length > 0) {
      return res.status(409).json({ error: 'That email address is already in use by another account.' });
    }

    await query('UPDATE users SET email = $1 WHERE id = $2', [newEmail, row.user_id]);
    await query('UPDATE auth_tokens SET used_at = NOW() WHERE id = $1', [row.id]);
    await revokeAllUserSessions(row.user_id);

    res.json({
      message: `Email updated to ${newEmail}. Please sign in with your new email.`,
      email: newEmail,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/change-password', requireAuth, async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    const pwdCheck = validatePasswordPolicy(newPassword);
    if (!pwdCheck.isValid) {
      return res.status(400).json({ error: pwdCheck.error });
    }

    const result = await query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = result.rows[0];
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // If the account already has a password, require currentPassword verification;
    // Google-only users setting a password for the first time can omit currentPassword.
    if (user.password_hash) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'Current password and new password are required' });
      }
      const valid = await bcrypt.compare(currentPassword, user.password_hash);
      if (!valid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await query(
      `UPDATE users
       SET password_hash = $1,
           auth_provider = CASE WHEN google_sub IS NOT NULL THEN 'both' ELSE 'password' END
       WHERE id = $2`,
      [newHash, req.user.id]
    );

    if (req.sessionId) {
      await revokeAllUserSessions(req.user.id, req.sessionId);
    }

    res.json({ message: 'Password changed successfully' });
  } catch (err) {
    next(err);
  }
});

router.post('/heartbeat', requireAuth, async (req, res, next) => {
  try {
    await query('UPDATE users SET last_active_at = NOW() WHERE id = $1', [req.user.id]);
    if (req.sessionId) {
      await query('UPDATE user_sessions SET last_used_at = NOW() WHERE id = $1', [req.sessionId]);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
