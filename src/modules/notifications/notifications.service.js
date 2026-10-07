import { Notification, Device, Role, User } from '../../models/index.js';
import { isStaffRole } from '../../common/roles.js';
import { pageOf } from '../../common/http.js';
import { ensure } from '../../common/errors.js';
// `type` and `resourceId` narrow the inbox, e.g. the Live Queue screen's broadcasts for one token.
export const list = (user, query) =>
  pageOf(
    Notification,
    {
      user: user._id,
      ...(query.unreadOnly ? { readAt: null } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.resourceId ? { resourceId: query.resourceId } : {}),
    },
    query,
    '-pushLease -pushDeliveredTokens',
  );
export async function read(user, notificationId) {
  const result = await Notification.findOneAndUpdate(
    { _id: notificationId, user: user._id },
    { $set: { readAt: new Date() } },
    { returnDocument: 'after' },
  );
  ensure(result, 404, 'NOT_FOUND', 'Notification not found');
  return result;
}
export const unreadCount = async (user) => ({
  count: await Notification.countDocuments({ user: user._id, readAt: null }),
});
export async function readAll(user) {
  const result = await Notification.updateMany({ user: user._id, readAt: null }, { $set: { readAt: new Date() } });
  return { updated: result.modifiedCount };
}
export async function registerDevice(user, input) {
  const device = await Device.findOneAndUpdate(
    { token: input.token },
    { $set: { user: user._id, platform: input.platform } },
    { upsert: true, returnDocument: 'after' },
  );
  return { id: device._id, platform: device.platform };
}
export async function removeDevice(user, deviceId) {
  const result = await Device.deleteOne({ _id: deviceId, user: user._id });
  ensure(result.deletedCount, 404, 'NOT_FOUND', 'Device not found');
  return { deleted: true };
}
export const devices = (user) => Device.find({ user: user._id }).select('_id platform updatedAt').lean();
export async function notifyReviewers(
  provider,
  session,
  { title = 'New provider application', message = 'A provider application is awaiting review.' } = {},
) {
  const roles = (await Role.find({ permissions: 'providers.review' }).session(session).lean()).filter((role) =>
    isStaffRole(role.key),
  );
  const reviewers = await User.find({ active: true, roles: { $in: roles.map((role) => role.key) } })
    .select('_id')
    .session(session)
    .lean();
  if (reviewers.length)
    await Notification.create(
      reviewers.map((user) => ({
        user: user._id,
        type: 'provider_application',
        title,
        message,
        resourceId: String(provider._id),
      })),
      { session },
    );
}
