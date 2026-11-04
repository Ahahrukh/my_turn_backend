import mongoose from 'mongoose';
import { connectDatabase } from './config/database.js';
import { env } from './config/env.js';
import { logger } from './common/logger.js';
import { createApp } from './app.js';
import { retryPendingWebhooks, webhooksSettled } from './modules/billing/billing.service.js';
import { createOfferSweeper, createFollowUpSweeper } from './modules/queue/queue.service.js';
await connectDatabase();
const app = createApp();
const server = app.listen(env.PORT, () => logger.info({ port: env.PORT }, 'API listening'));
// Moves unanswered "Running late" turn offers on every 30 s. Each API instance runs one; its conditional updates make
// that safe. createApp() never starts it, so tests only get one when they create it themselves.
const offerSweeper = createOfferSweeper().start();
// Follow-up reminders ("your follow-up is tomorrow") and missed follow-ups, every 15 minutes.
const followUpSweeper = createFollowUpSweeper().start();
// Pick up webhook events left pending or failed by an earlier run (the notification worker keeps retrying them).
retryPendingWebhooks(app.locals.gateway).catch((error) =>
  logger.error({ code: error?.code }, 'Webhook retry at start failed'),
);
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Shutting down');
  const timer = setTimeout(() => process.exit(1), 10000);
  timer.unref();
  const sweeperStopped = Promise.all([offerSweeper.stop(), followUpSweeper.stop()]);
  server.close(async () => {
    await sweeperStopped;
    await webhooksSettled();
    await mongoose.disconnect();
    clearTimeout(timer);
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
