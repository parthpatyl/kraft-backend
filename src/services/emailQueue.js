import Bull from 'bull';
import emailConfig from '../config/email.config.js';
import logger from '../utils/logger.js';
import withTimeout from '../utils/withTimeout.js';
import { sendEmail, renderTemplate } from './emailService.js';

const REDIS_TIMEOUT_MS = parseInt(process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS, 10) || 2000;

function parseRedisConfig() {
  const rawUrl = process.env.REDIS_URL;
  if (rawUrl) {
    let cleaned = rawUrl.trim().replace(/^['"]+|['"]+$/g, '').trim();
    if (cleaned.startsWith('REDIS_URL=')) {
      cleaned = cleaned.replace(/^REDIS_URL=/, '').trim().replace(/^['"]+|['"]+$/g, '').trim();
    }
    const isTls = cleaned.startsWith('rediss://');
    return {
      url: cleaned,
      opts: {
        redis: {
          connectTimeout: 5000,
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          retryStrategy(times) {
            return Math.min(times * 50, 2000);
          },
          ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
        },
      },
    };
  }

  return {
    url: null,
    opts: {
      redis: {
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT, 10) || 6379,
        connectTimeout: 5000,
        retryStrategy(times) {
          return Math.min(times * 50, 2000);
        },
      },
    },
  };
}

const isRedisConfigured = () => {
  if (process.env.REDIS_ENABLED === 'false') return false;
  const rawUrl = process.env.REDIS_URL?.trim();
  const rawHost = process.env.REDIS_HOST?.trim();
  return Boolean(rawUrl || rawHost);
};

const { url: redisUrl, opts: redisQueueOpts } = parseRedisConfig();
const redisEnabled = isRedisConfigured();

const defaultJobOptions = {
  attempts: parseInt(process.env.MAX_RETRIES, 10) || 3,
  backoff: {
    type: 'exponential',
    delay: parseInt(process.env.RETRY_DELAY_MS, 10) || 5000,
  },
  removeOnComplete: 100,
  removeOnFail: 50,
};

const emailQueue = !redisEnabled
  ? null
  : redisUrl
    ? new Bull('kraft-email-queue', redisUrl, {
        ...redisQueueOpts,
        defaultJobOptions,
      })
    : new Bull('kraft-email-queue', {
        ...redisQueueOpts,
        defaultJobOptions,
      });

if (emailQueue) {
  emailQueue.on('completed', (job) => {
    logger.info('Email Job Completed', {
      jobId: job.id,
      type: job.data.type,
      to: job.data.to,
      enquiryId: job.data.enquiryId,
    });
  });

  emailQueue.on('failed', (job, err) => {
    logger.error('Email Job Failed', {
      jobId: job.id,
      type: job.data.type,
      to: job.data.to,
      enquiryId: job.data.enquiryId,
      attempts: job.attemptsMade,
      maxAttempts: job.opts.attempts,
      error: err.message,
    });
  });

  emailQueue.on('stalled', (job) => {
    logger.warn('Email Job Stalled', {
      jobId: job.id,
      type: job.data.type,
      enquiryId: job.data.enquiryId,
    });
  });

  emailQueue.on('error', (err) => {
    logger.error('Bull Queue Error', { error: err.message });
  });

  emailQueue.process('customer-confirmation', async (job) => {
    const { to, subject, html, replyTo, priority } = job.data;
    logger.info('Processing customer-confirmation job', { jobId: job.id, enquiryId: job.data.enquiryId });
    await sendEmail({ to, subject, html, replyTo, priority });
  });

  emailQueue.process('admin-notification', async (job) => {
    const { to, subject, html, replyTo, priority } = job.data;
    logger.info('Processing admin-notification job', { jobId: job.id, enquiryId: job.data.enquiryId });
    await sendEmail({ to, subject, html, replyTo, priority });
  });
}

export async function processEnquiryEmails(enquiry) {
  const customerSubject = `Thank you for your travel enquiry #${enquiry.id} - Kraft Your Trip`;
  const adminSubject = `[NEW ENQUIRY] ${enquiry.destination} - ${enquiry.name}`;

  const customerHtml = renderTemplate('enquiryConfirmation', {
    enquiry,
    appUrl: emailConfig.appUrl,
    year: new Date().getFullYear(),
  });

  const adminHtml = renderTemplate('enquiryNotification', {
    enquiry,
    appUrl: emailConfig.appUrl,
    adminUrl: emailConfig.adminUrl,
    year: new Date().getFullYear(),
  });

  if (!emailQueue) {
    await sendEmail({
      to: enquiry.email,
      subject: customerSubject,
      html: customerHtml,
      text: `Dear ${enquiry.name},\n\nThank you for your travel enquiry (#${enquiry.id}) for ${enquiry.destination}. Our specialist will reach out within 24 hours.\n\nWarm regards,\nThe Kraft Your Trip Concierge Team`,
    });
    return;
  }

  try {
    await withTimeout(
      Promise.all([
        emailQueue.add('customer-confirmation', {
          type: 'customer-confirmation',
          to: enquiry.email,
          subject: customerSubject,
          html: customerHtml,
          enquiryId: enquiry.id,
        }, { priority: 2 }),
        emailQueue.add('admin-notification', {
          type: 'admin-notification',
          to: emailConfig.adminEmail,
          subject: adminSubject,
          html: adminHtml,
          replyTo: enquiry.email,
          priority: 'high',
          enquiryId: enquiry.id,
        }, { priority: 1 }),
      ]),
      REDIS_TIMEOUT_MS,
      'Redis: enqueue enquiry emails'
    );

    logger.info('Enquiry Emails Queued', {
      enquiryId: enquiry.id,
      customerEmail: enquiry.email,
      adminEmail: emailConfig.adminEmail,
    });
  } catch (queueErr) {
    logger.warn('Redis email queue unavailable, sending customer confirmation directly', {
      enquiryId: enquiry.id,
      error: queueErr.message,
    });

    await sendEmail({
      to: enquiry.email,
      subject: customerSubject,
      html: customerHtml,
      text: `Dear ${enquiry.name},\n\nThank you for your travel enquiry (#${enquiry.id}) for ${enquiry.destination}. Our specialist will reach out within 24 hours.\n\nWarm regards,\nThe Kraft Your Trip Concierge Team`,
    });
  }
}

export async function getQueueStats() {
  if (!emailQueue) {
    return {
      completed: 0,
      failed: 0,
      pending: 0,
      active: 0,
      redis: 'not_configured',
    };
  }
  try {
    const [completed, failed, pending, active] = await Promise.all([
      withTimeout(emailQueue.getCompletedCount(), REDIS_TIMEOUT_MS, 'Redis: getCompletedCount'),
      withTimeout(emailQueue.getFailedCount(), REDIS_TIMEOUT_MS, 'Redis: getFailedCount'),
      withTimeout(emailQueue.getWaitingCount(), REDIS_TIMEOUT_MS, 'Redis: getWaitingCount'),
      withTimeout(emailQueue.getActiveCount(), REDIS_TIMEOUT_MS, 'Redis: getActiveCount'),
    ]);
    return { completed, failed, pending, active, redis: 'connected' };
  } catch (err) {
    logger.warn('Queue stats unavailable', { error: err.message });
    return {
      completed: 0,
      failed: 0,
      pending: 0,
      active: 0,
      redis: 'unavailable',
      error: err.message,
    };
  }
}

export async function closeQueue() {
  if (emailQueue) {
    await emailQueue.close();
  }
}

export { emailQueue };
