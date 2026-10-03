import mongoose from 'mongoose';
import { connectDatabase } from './config/database.js';
import { env } from './config/env.js';
import { logger } from './common/logger.js';
import { createApp } from './app.js';
await connectDatabase();
const server = createApp().listen(env.PORT, () => logger.info({ port: env.PORT }, 'API listening'));
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true; logger.info({ signal }, 'Shutting down');
  const timer = setTimeout(() => process.exit(1), 10000); timer.unref();
  server.close(async () => { await mongoose.disconnect(); clearTimeout(timer); process.exit(0); });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
