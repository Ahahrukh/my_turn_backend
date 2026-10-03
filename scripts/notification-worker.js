import mongoose from 'mongoose';
import { setTimeout } from 'node:timers/promises';
import { connectDatabase } from '../src/config/database.js';
import { logger } from '../src/common/logger.js';
import { createPushGateway } from '../src/modules/notifications/push.gateway.js';
import { deliverNext } from '../src/modules/notifications/push.service.js';
await connectDatabase();
const gateway = createPushGateway();
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopping = true; });
logger.info('Push notification worker started');
try {
  while (!stopping) {
    try { if (!await deliverNext(gateway)) await setTimeout(2000); }
    catch { logger.error('Notification worker database operation failed'); await setTimeout(2000); }
  }
} finally { await mongoose.disconnect(); }
