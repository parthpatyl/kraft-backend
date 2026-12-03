import { sendEmail } from '../services/emailService.js';
import emailConfig from '../config/email.config.js';
import logger from './logger.js';

const ROLE_LABELS = {
  admin: 'Administrator',
  operations: 'Operations',
  sales: 'Sales',
  owner: 'Owner',
};

const ROLE_DESCRIPTIONS = {
  admin: 'Full agency administration, team management, financials, and approvals.',
  operations: 'Packages, bookings, client profiles, and operational workflows.',
  sales: 'Packages, bookings, clients, testimonials, and reporting.',
  owner: 'Executive read-only visibility across bookings, clients, and reports.',
};

export function formatRoleLabel(role) {
  return ROLE_LABELS[role] || (role ? role.charAt(0).toUpperCase() + role.slice(1) : 'Team Member');
}

export function sanitizeBaseUrl(rawUrl, fallbackOrigin = '') {
  let val = String(rawUrl || '').trim().replace(/^['"]+|['"]+$/g, '');
  // Strip accidental KEY= prefix (e.g. ALLOWED_ORIGINS=agency.kraftyourtrip.com)
  if (/^[A-Z0-9_]+=/.test(val)) {
    val = val.replace(/^[A-Z0-9_]+=/, '').trim();
  }
  if (val.includes(',')) {
    val = val.split(',')[0].trim();
  }
  if (val && !/^https?:\/\//i.test(val)) {
    const isLocal = /^(localhost|127\.0\.0\.1)(:[0-9]+)?/i.test(val);
    val = `${isLocal ? 'http' : 'https'}://${val}`;
  }
  try {
    const parsed = new URL(val);
    // If configured ADMIN_URL is localhost in production but request came from an external origin, prefer request origin
    if (/^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname) && fallbackOrigin && /^https?:\/\//i.test(fallbackOrigin)) {
      return fallbackOrigin.replace(/\/+$/, '');
    }
    return parsed.origin;
  } catch {
    if (fallbackOrigin && /^https?:\/\//i.test(fallbackOrigin)) {
      return fallbackOrigin.replace(/\/+$/, '');
    }
    return 'http://localhost:5174';
  }
}

export function getAdminBaseUrl(req = null) {
  const origin = req?.headers?.origin ? String(req.headers.origin).trim() : '';
  return sanitizeBaseUrl(emailConfig.adminUrl, origin);
}

export function renderAuthEmail({ badge, title, intro, details = [], ctaLabel, ctaUrl, footerNote }) {
  const detailRows = details
    .map(
      ({ label, value, mono }) => `
        <tr>
          <td style="padding: 7px 0; color: #78716c; font-size: 13px; width: 130px; vertical-align: top;">${label}</td>
          <td style="padding: 7px 0; color: #1c1917; font-size: 13px; font-weight: 600; ${mono ? 'font-family: ui-monospace, SFMono-Regular, Menlo, monospace;' : ''}">${value}</td>
        </tr>`
    )
    .join('');

  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; border: 1px solid #e7e5e4; border-radius: 16px; background-color: #ffffff; color: #1c1917;">
      <div style="margin-bottom: 20px;">
        <span style="display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.12em; color: #b45309; background-color: #fef3c7; padding: 4px 10px; border-radius: 6px;">${badge}</span>
        <h2 style="color: #1c1917; margin: 12px 0 8px 0; font-size: 21px; font-weight: 700; letter-spacing: -0.02em;">${title}</h2>
        <p style="color: #57534e; font-size: 14px; margin: 0; line-height: 1.55;">${intro}</p>
      </div>
      ${
        details.length > 0
          ? `<div style="background-color: #fafaf9; border: 1px solid #e7e5e4; border-radius: 12px; padding: 14px 18px; margin-bottom: 22px;">
              <table style="width: 100%; border-collapse: collapse;">${detailRows}</table>
            </div>`
          : ''
      }
      ${
        ctaLabel && ctaUrl
          ? `<a href="${ctaUrl}" style="display: inline-block; background-color: #1c1917; color: #ffffff; padding: 11px 22px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 13px;">${ctaLabel} &rarr;</a>`
          : ''
      }
      ${
        footerNote
          ? `<p style="color: #78716c; font-size: 12px; line-height: 1.5; margin: 20px 0 0 0;">${footerNote}</p>`
          : ''
      }
    </div>
  `;
}

export async function sendAccountActivatedEmail({ name, email, role, method = 'Password' }) {
  const loginUrl = getAdminBaseUrl();
  const roleLabel = formatRoleLabel(role);
  const accessSummary = ROLE_DESCRIPTIONS[role] || 'Agency Portal access';

  try {
    await sendEmail({
      to: email,
      subject: `Welcome to Kraft Your Trip — ${roleLabel} Access Activated`,
      html: renderAuthEmail({
        badge: 'Account Activated',
        title: `Welcome aboard, ${name}!`,
        intro: `Your Kraft Your Trip Agency Portal account is now active. Below is a summary of your access.`,
        details: [
          { label: 'Account Email', value: email },
          { label: 'Assigned Role', value: roleLabel },
          { label: 'Sign-In Method', value: method },
          { label: 'Workspace Scope', value: accessSummary },
        ],
        ctaLabel: 'Open Agency Portal',
        ctaUrl: loginUrl,
        footerNote: `You can manage your profile, password, and active device sessions anytime from Account & Security inside the portal.`,
      }),
      text: `Welcome to Kraft Your Trip, ${name}!\n\nYour ${roleLabel} account is now active.\nEmail: ${email}\nSign-In Method: ${method}\nScope: ${accessSummary}\n\nPortal URL: ${loginUrl}`,
    });
  } catch (err) {
    logger.warn('Could not send account activated email', { email, error: err.message });
  }
}

export async function sendNewDeviceAlertEmail({ name, email, portalMode, deviceLabel, ipAddress }) {
  const loginUrl = getAdminBaseUrl();
  const portalLabel = portalMode === 'admin' ? 'Admin Access' : 'Employee Access';
  const timeStr = new Date().toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

  try {
    await sendEmail({
      to: email,
      subject: `New sign-in to your Kraft Your Trip account (${deviceLabel})`,
      html: renderAuthEmail({
        badge: 'Security Notice',
        title: 'New device sign-in detected',
        intro: `Hi ${name}, we noticed a sign-in to your Kraft Your Trip account from a new device or network.`,
        details: [
          { label: 'Portal Mode', value: portalLabel },
          { label: 'Device', value: deviceLabel || 'Browser' },
          { label: 'IP Address', value: ipAddress || 'Unavailable', mono: true },
          { label: 'Time', value: timeStr, mono: true },
        ],
        ctaLabel: 'Review Active Sessions',
        ctaUrl: loginUrl,
        footerNote: `If this was you, no action is needed. If you do not recognize this activity, open Account & Security in the portal to revoke sessions and update your password immediately.`,
      }),
      text: `Hi ${name},\n\nA new sign-in to your Kraft Your Trip account was detected.\nPortal: ${portalLabel}\nDevice: ${deviceLabel || 'Browser'}\nIP: ${ipAddress || 'Unavailable'}\nTime: ${timeStr}\n\nIf this wasn't you, sign in at ${loginUrl} and revoke your active sessions immediately.`,
    });
  } catch (err) {
    logger.warn('Could not send new device alert email', { email, error: err.message });
  }
}
