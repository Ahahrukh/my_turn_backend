import { Counter } from '../models/index.js';
// Atomic named sequences (1, 2, 3…): public ids and per-business-day token numbers.
// A transaction reads from a snapshot taken at its first operation, so a counter document must exist *before* the
// transaction starts: call ensureCounter first, then nextSequence inside it. Concurrent increments then only meet
// write conflicts, which withTransaction retries, and an aborted booking does not use up a number.
async function ensureCounter(key, expiresAt) {
  try {
    await Counter.updateOne(
      { key },
      { $setOnInsert: { key, seq: 0, ...(expiresAt ? { expiresAt } : {}) } },
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}
export async function nextSequence(key, { session } = {}) {
  const counter = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { returnDocument: 'after', session });
  if (!counter) throw new Error(`Counter ${key} is missing; call ensureCounter before the transaction`);
  return counter.seq;
}
// Token numbers restart every service day; their counters are removed a month later.
const tokenCounter = (businessId, day) => ({
  key: `token:${businessId}:${day}`,
  expiresAt: new Date(Date.parse(`${day}T00:00:00Z`) + 30 * 86400000),
});
export async function prepareTokenCounter(businessId, day) {
  const { key, expiresAt } = tokenCounter(businessId, day);
  await ensureCounter(key, expiresAt);
  return key;
}
// Public ids: users "MT100001", businesses "BUS100001" (a clinic's doctor id is "MTD" + the same digits).
// Taken outside any transaction (a gap after a failed sign-up is harmless).
const PUBLIC_ID_BASE = 100000;
export async function nextPublicId(key, prefix) {
  await ensureCounter(key);
  return `${prefix}${PUBLIC_ID_BASE + (await nextSequence(key))}`;
}
