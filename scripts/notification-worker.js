import mongoose from 'mongoose';
import { setTimeout } from 'node:timers/promises';
import { connectDatabase } from '../src/config/database.js';
import { logger } from '../src/common/logger.js';
import { createPushGateway } from '../src/modules/notifications/push.gateway.js';
import { deliverNext } from '../src/modules/notifications/push.service.js';
import { createGateway } from '../src/modules/billing/payment.gateway.js';
import { retryPendingWebhooks } from '../src/modules/billing/billing.service.js';
await connectDatabase();
const gateway = createPushGateway();
const payments = createGateway();
// Razorpay webhook events whose processing failed (or never finished) are retried here, at most once a minute.
const WEBHOOK_RETRY_EVERY_MS = 60000;
let lastWebhookRetry = 0;
async function retryWebhooks() {
  if (Date.now() - lastWebhookRetry < WEBHOOK_RETRY_EVERY_MS) return;
  lastWebhookRetry = Date.now();
  try {
    const { due, handled } = await retryPendingWebhooks(payments);
    if (due) logger.info({ due, handled }, 'Retried webhook events');
  } catch {
    logger.error('Webhook retry failed');
  }
}
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    stopping = true;
  });
logger.info('Push notification and webhook retry worker started');
try {
  while (!stopping) {
    await retryWebhooks();
    try {
      if (!(await deliverNext(gateway))) await setTimeout(2000);
    } catch {
      logger.error('Notification worker database operation failed');
      await setTimeout(2000);
    }
  }
} finally {
  await mongoose.disconnect();
}
