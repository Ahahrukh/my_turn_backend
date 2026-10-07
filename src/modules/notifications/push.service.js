import { randomUUID, createHash } from 'node:crypto';
import { Notification, Device, User } from '../../models/index.js';
const fingerprint = (token) => createHash('sha256').update(token).digest('hex');
const invalidCodes = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);
export async function deliverNext(gateway) {
  const lease = randomUUID();
  const notification = await Notification.findOneAndUpdate(
    { pushStatus: { $in: ['pending', 'processing'] }, pushAvailableAt: { $lte: new Date() } },
    {
      $set: { pushStatus: 'processing', pushLease: lease, pushAvailableAt: new Date(Date.now() + 120000) },
      $inc: { pushAttempts: 1 },
    },
    { sort: { pushAvailableAt: 1 }, returnDocument: 'after' },
  ).select('+pushDeliveredTokens');
  if (!notification) return false;
  const claim = { _id: notification._id, pushLease: lease };
  // A crashed worker's lease eventually expires; do not retry forever after repeated crashes.
  if (notification.pushAttempts > 5) {
    await Notification.updateOne(claim, { $set: { pushStatus: 'failed' }, $unset: { pushLease: '' } });
    return true;
  }
  try {
    const active = await User.exists({ _id: notification.user, active: true });
    const devices = active ? await Device.find({ user: notification.user }).select('+token').lean() : [];
    if (!devices.length) {
      await Notification.updateOne(claim, { $set: { pushStatus: 'skipped' }, $unset: { pushLease: '' } });
      return true;
    }
    const delivered = new Set(notification.pushDeliveredTokens || []);
    const pending = devices.filter((device) => !delivered.has(fingerprint(device.token)));
    let failed = false;
    for (let offset = 0; offset < pending.length; offset += 500) {
      const batch = pending.slice(offset, offset + 500);
      const responses = await gateway.send(
        batch.map((d) => d.token),
        notification,
      );
      const successful = [];
      for (let i = 0; i < batch.length; i++) {
        if (responses[i]?.success) successful.push(fingerprint(batch[i].token));
        else if (invalidCodes.has(responses[i]?.code))
          await Device.deleteOne({ _id: batch[i]._id, user: notification.user, token: batch[i].token });
        else failed = true;
      }
      if (successful.length)
        await Notification.updateOne(claim, { $addToSet: { pushDeliveredTokens: { $each: successful } } });
    }
    await Notification.updateOne(claim, {
      $set: {
        pushStatus: failed ? (notification.pushAttempts >= 5 ? 'failed' : 'pending') : 'sent',
        pushAvailableAt: new Date(Date.now() + 1000 * 2 ** notification.pushAttempts),
      },
      $unset: { pushLease: '' },
    });
  } catch {
    await Notification.updateOne(claim, {
      $set: {
        pushStatus: notification.pushAttempts >= 5 ? 'failed' : 'pending',
        pushAvailableAt: new Date(Date.now() + 1000 * 2 ** notification.pushAttempts),
      },
      $unset: { pushLease: '' },
    });
  }
  return true;
}
