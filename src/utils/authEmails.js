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

export function escapeHtml(str) {
  if (str === undefined || str === null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function sanitizeEmailHref(url, fallback = '#') {
  if (!url || typeof url !== 'string') return fallback;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || /^tel:/i.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  return fallback;
}

export function isTrustedAdminOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  const clean = origin.trim().replace(/\/+$/, '');
  const envAllowed = [
    emailConfig.adminUrl,
    emailConfig.appUrl,
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : []),
  ]
    .map((v) => String(v || '').trim().replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, ''))
    .filter(Boolean);
  if (envAllowed.includes(clean)) return true;
  if (/^https:\/\/(?:agency\.|www\.)?kraftyourtrip\.com$/i.test(clean)) return true;
  if (/^https:\/\/travel-agency-dash(-[a-z0-9-]+)?\.vercel\.app$/i.test(clean)) return true;
  if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?$/i.test(clean)) return true;
  return false;
}

export function getAdminBaseUrl(req = null) {
  const rawOrigin = req?.headers?.origin ? String(req.headers.origin).trim() : '';
  const trustedOrigin = isTrustedAdminOrigin(rawOrigin) ? rawOrigin : '';
  return sanitizeBaseUrl(emailConfig.adminUrl, trustedOrigin);
}

export function renderAuthEmail({
  badge,
  title,
  intro,
  details = [],
  highlightCode,
  ctaLabel,
  ctaUrl,
  secondaryCtaLabel,
  secondaryCtaUrl,
  footerNote,
  portalTag = 'Operations Portal',
}) {
  const detailRows = details
    .map(
      ({ label, value, mono, rawHtml }, idx) => `
        <tr>
          <td style="padding: 10px 16px; color: #78716c; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; width: 36%; vertical-align: top; ${idx < details.length - 1 ? 'border-bottom: 1px solid #e7e5e4;' : ''}">${escapeHtml(label)}</td>
          <td style="padding: 10px 16px; color: #1c1917; font-size: 13px; font-weight: 600; ${idx < details.length - 1 ? 'border-bottom: 1px solid #e7e5e4;' : ''} ${mono ? 'font-family: ui-monospace, SFMono-Regular, Menlo, monospace;' : ''}">${rawHtml ? value : escapeHtml(value)}</td>
        </tr>`
    )
    .join('');

  const safePortalTag = escapeHtml(portalTag);
  const safeBadge = escapeHtml(badge);
  const safeTitle = escapeHtml(title);
  const safeIntro = escapeHtml(intro);
  const safeCode = highlightCode ? escapeHtml(highlightCode) : '';
  const safeCtaLabel = ctaLabel ? escapeHtml(ctaLabel) : '';
  const safeCtaUrl = ctaUrl ? sanitizeEmailHref(ctaUrl) : '';
  const safeSecondaryLabel = secondaryCtaLabel ? escapeHtml(secondaryCtaLabel) : '';
  const safeSecondaryUrl = secondaryCtaUrl ? sanitizeEmailHref(secondaryCtaUrl) : '';
  const safeFooter = footerNote ? escapeHtml(footerNote) : '';

  return `
    <div style="margin: 0; padding: 24px 12px; background-color: #f5f5f4;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #d6d3d1; border-collapse: collapse; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1c1917;">
        <tr>
          <td style="background-color: #1c1917; padding: 20px 28px; border-bottom: 3px solid #b45309;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td style="font-size: 13px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: #ffffff;">
                  KRAFT YOUR TRIP
                </td>
                <td align="right" style="font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: #d6d3d1;">
                  ${safePortalTag}
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding: 32px 28px;">
            <div style="display: inline-block; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.14em; color: #92400e; background-color: #fef3c7; border: 1px solid #f59e0b; padding: 4px 10px; margin-bottom: 16px;">${safeBadge}</div>
            <h2 style="color: #111827; margin: 0 0 12px 0; font-size: 21px; font-weight: 700; line-height: 1.3; letter-spacing: -0.01em;">${safeTitle}</h2>
            <p style="color: #44403c; font-size: 14px; margin: 0 0 22px 0; line-height: 1.65;">${safeIntro}</p>
            ${
              safeCode
                ? `<div style="background-color: #fafaf9; border: 1px solid #e7e5e4; border-left: 3px solid #1c1917; padding: 18px; text-align: center; margin-bottom: 24px;">
                    <span style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 30px; font-weight: 800; letter-spacing: 0.25em; color: #1c1917;">${safeCode}</span>
                  </div>`
                : ''
            }
            ${
              details.length > 0
                ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: #fafaf9; border: 1px solid #e7e5e4; border-left: 3px solid #1c1917; margin-bottom: 24px; border-collapse: collapse;">${detailRows}</table>`
                : ''
            }
            ${
              safeCtaLabel && safeCtaUrl
                ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin: 0 0 22px 0;">
                    <tr>
                      <td style="background-color: #1c1917;">
                        <a href="${safeCtaUrl}" style="display: inline-block; padding: 13px 26px; font-size: 13px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #ffffff; text-decoration: none;">${safeCtaLabel} &rarr;</a>
                      </td>
                      ${
                        safeSecondaryLabel && safeSecondaryUrl
                          ? `<td style="width: 10px;"></td>
                             <td style="background-color: #b45309;">
                               <a href="${safeSecondaryUrl}" style="display: inline-block; padding: 13px 22px; font-size: 13px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #ffffff; text-decoration: none;">${safeSecondaryLabel}</a>
                             </td>`
                          : ''
                      }
                    </tr>
                  </table>`
                : ''
            }
            ${
              safeFooter
                ? `<p style="color: #78716c; font-size: 12px; line-height: 1.6; margin: 0; padding-top: 16px; border-top: 1px solid #e7e5e4;">${safeFooter}</p>`
                : ''
            }
          </td>
        </tr>
        <tr>
          <td style="background-color: #fafaf9; border-top: 1px solid #e7e5e4; padding: 16px 28px; font-size: 11px; color: #78716c;">
            Kraft Your Trip &bull; Internal Security &amp; Operations &bull; info@kraftyourtrip.com
          </td>
        </tr>
      </table>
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
