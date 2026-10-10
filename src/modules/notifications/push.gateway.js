import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
/** Notification types pushed with their title as the body and high Android priority. */
const TIME_CRITICAL = new Set(['turn', 'offer']);
/**
 * The FCM multicast message for one inbox notification. Sensitive appointment details belong in the authenticated
 * inbox, not on lock screens, so the body is generic. Turn alerts and turn offers ("A turn is free now", answered within
 * minutes) are time-critical: their titles carry no business or health details, so they are shown as is, with high
 * priority.
 */
export function pushMessage(tokens, notification) {
  const urgent = TIME_CRITICAL.has(notification.type);
  return {
    tokens,
    notification: {
      title: 'My Turn',
      body: urgent ? notification.title : 'You have a new notification. Open My Turn to view it.',
    },
    data: {
      notificationId: String(notification._id),
      type: String(notification.type ?? ''),
      resourceId: String(notification.resourceId ?? ''),
    },
    android: { collapseKey: String(notification._id), ...(urgent ? { priority: 'high' } : {}) },
    apns: { headers: { 'apns-collapse-id': String(notification._id) } },
  };
}
export function createPushGateway() {
  const app =
    getApps().find((app) => app.name === 'my-turn-push') ||
    initializeApp({ credential: applicationDefault() }, 'my-turn-push');
  return {
    async send(tokens, notification) {
      const result = await getMessaging(app).sendEachForMulticast(pushMessage(tokens, notification));
      return result.responses.map((response) => ({ success: response.success, code: response.error?.code }));
    },
  };
}
