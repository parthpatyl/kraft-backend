import nodemailer from 'nodemailer';
import pug from 'pug';
import path from 'path';
import { fileURLToPath } from 'url';
import emailConfig from '../config/email.config.js';
import logger from '../utils/logger.js';
import { getBreaker } from '../utils/circuitBreaker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const templateDir = path.join(__dirname, 'templates');

let transporter = null;

export async function createTransporter() {
  if (transporter) return transporter;

  transporter = nodemailer.createTransport({
    host: emailConfig.host,
    port: emailConfig.port,
    secure: emailConfig.secure,
    auth: emailConfig.auth,
    pool: emailConfig.pool,
    maxConnections: emailConfig.maxConnections,
    maxMessages: emailConfig.maxMessages,
    rateDelta: emailConfig.rateDelta,
    rateLimit: emailConfig.rateLimit,
    tls: {
      rejectUnauthorized: true,
    },
  });

  transporter.on('error', (err) => {
    logger.error('SMTP Transport Error', { error: err.message, stack: err.stack });
  });

  logger.info('SMTP Transporter Initialized', {
    host: emailConfig.host,
    port: emailConfig.port,
    user: emailConfig.auth.user,
    pool: emailConfig.pool,
    maxConnections: emailConfig.maxConnections,
  });

  return transporter;
}

export async function verifyConnectionDetailed() {
  if (emailConfig.brevoApiKey) {
    return {
      ok: true,
      transport: 'brevo-https',
      fromEmail: emailConfig.fromEmail || null,
    };
  }
  if (emailConfig.resendApiKey) {
    return {
      ok: true,
      transport: 'resend-https',
      fromEmail: emailConfig.fromEmail || null,
    };
  }

  const hasHost = Boolean(emailConfig.host);
  const hasUser = Boolean(emailConfig.auth?.user && emailConfig.auth.user !== 'placeholder');
  const hasPass = Boolean(emailConfig.auth?.pass);

  if (!hasHost || !hasUser || !hasPass) {
    return {
      ok: false,
      reason: 'missing_credentials',
      hasHost,
      hasUser,
      hasPass,
      host: emailConfig.host || null,
      port: emailConfig.port || null,
    };
  }

  try {
    if (!transporter) {
      await createTransporter();
    }
    const verifyPromise = transporter.verify();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('SMTP verify timeout (2500ms)')), 2500)
    );
    await Promise.race([verifyPromise, timeoutPromise]);
    logger.info('SMTP Connection Verified Successfully');
    return {
      ok: true,
      host: emailConfig.host,
      port: emailConfig.port,
    };
  } catch (err) {
    logger.warn('SMTP Connection Verification Failed', {
      error: err.message,
      code: err.code,
    });
    return {
      ok: false,
      reason: 'verify_failed',
      error: err.message,
      code: err.code || null,
      host: emailConfig.host,
      port: emailConfig.port,
    };
  }
}

export async function verifyConnection() {
  const res = await verifyConnectionDetailed();
  return res.ok;
}

export function renderTemplate(templateName, data) {
  const templatePath = path.join(templateDir, `${templateName}.pug`);
  try {
    const compiled = pug.compileFile(templatePath, { basedir: templateDir });
    return compiled(data);
  } catch (err) {
    logger.error('Template Render Failed', {
      template: templateName,
      error: err.message,
    });
    throw err;
  }
}

function parseRecipientList(to) {
  return String(to || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function sendViaBrevo({ to, subject, html, text, replyTo }) {
  const senderEmail = emailConfig.fromEmail || emailConfig.auth?.user || 'info@kraftyourtrip.com';
  const payload = {
    sender: { name: emailConfig.fromName || 'Kraft Your Trip', email: senderEmail },
    to: parseRecipientList(to).map((email) => ({ email })),
    subject,
    ...(html ? { htmlContent: html } : {}),
    ...(text ? { textContent: text } : {}),
    ...(replyTo ? { replyTo: { email: replyTo } } : {}),
  };

  const res = await getBreaker('brevo-api', { timeoutMs: 10_000 }).exec(() =>
    fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'api-key': emailConfig.brevoApiKey,
      },
      body: JSON.stringify(payload),
    })
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Brevo API error (${res.status})`);
    err.code = data.code || `HTTP_${res.status}`;
    throw err;
  }

  logger.info('Email Sent via Brevo HTTPS API', { to, subject, messageId: data.messageId });
  return { messageId: data.messageId || `brevo-${Date.now()}`, response: '201 Created (Brevo HTTPS)' };
}

async function sendViaResend({ to, subject, html, text, replyTo }) {
  const senderEmail = emailConfig.fromEmail || emailConfig.auth?.user || 'info@kraftyourtrip.com';
  const payload = {
    from: `${emailConfig.fromName || 'Kraft Your Trip'} <${senderEmail}>`,
    to: parseRecipientList(to),
    subject,
    ...(html ? { html } : {}),
    ...(text ? { text } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
  };

  const res = await getBreaker('resend-api', { timeoutMs: 10_000 }).exec(() =>
    fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${emailConfig.resendApiKey}`,
      },
      body: JSON.stringify(payload),
    })
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Resend API error (${res.status})`);
    err.code = data.name || `HTTP_${res.status}`;
    throw err;
  }

  logger.info('Email Sent via Resend HTTPS API', { to, subject, messageId: data.id });
  return { messageId: data.id || `resend-${Date.now()}`, response: '200 OK (Resend HTTPS)' };
}

export async function sendEmail({ to, subject, html, text, replyTo, priority }) {
  if (emailConfig.brevoApiKey) {
    return sendViaBrevo({ to, subject, html, text, replyTo });
  }
  if (emailConfig.resendApiKey) {
    return sendViaResend({ to, subject, html, text, replyTo });
  }

  if (!transporter) {
    await createTransporter();
  }

  const mailOptions = {
    from: `"${emailConfig.fromName}" <${emailConfig.fromEmail}>`,
    to,
    subject,
    priority: priority || 'normal',
    headers: {
      'List-Unsubscribe': `<mailto:${emailConfig.fromEmail}?subject=unsubscribe>`,
      'X-Priority': priority === 'high' ? '1' : '3',
    },
  };

  if (html) mailOptions.html = html;
  if (text) mailOptions.text = text;

  if (replyTo) {
    mailOptions.replyTo = replyTo;
  }

  try {
    const info = await transporter.sendMail(mailOptions);
    logger.info('Email Sent', {
      to,
      subject,
      messageId: info.messageId,
      response: info.response,
    });
    return info;
  } catch (err) {
    logger.error('Email Send Failed', {
      to,
      subject,
      error: err.message,
      code: err.code,
      command: err.command,
    });
    throw err;
  }
}

export function getSmtpDiagnostics() {
  const transport = emailConfig.brevoApiKey
    ? 'brevo-https'
    : emailConfig.resendApiKey
      ? 'resend-https'
      : 'smtp';
  return {
    configured: Boolean(
      emailConfig.brevoApiKey ||
      emailConfig.resendApiKey ||
      (emailConfig.host && emailConfig.auth?.user && emailConfig.auth?.pass)
    ),
    transport,
    host: emailConfig.host,
    port: emailConfig.port,
    secure: emailConfig.secure,
    user: emailConfig.auth?.user || null,
    fromEmail: emailConfig.fromEmail || null,
    adminEmail: emailConfig.adminEmail || null,
    adminUrl: emailConfig.adminUrl || null,
    fromMatchesUser: Boolean(
      emailConfig.auth?.user &&
      emailConfig.fromEmail &&
      emailConfig.auth.user.toLowerCase() === emailConfig.fromEmail.toLowerCase()
    ),
  };
}

export { transporter };
