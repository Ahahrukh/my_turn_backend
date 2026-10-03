import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
export function createPushGateway() {
  const app = getApps().find(app => app.name === 'my-turn-push') || initializeApp({ credential: applicationDefault() }, 'my-turn-push');
  return {
    async send(tokens, notification) {
      // Sensitive appointment details belong in the authenticated inbox, not on lock screens.
      const result = await getMessaging(app).sendEachForMulticast({ tokens,
        notification: { title: 'My Turn', body: 'You have a new notification. Open My Turn to view it.' },
        data: { notificationId: String(notification._id) },
        android: { collapseKey: String(notification._id) },
        apns: { headers: { 'apns-collapse-id': String(notification._id) } },
      });
      return result.responses.map(response => ({ success: response.success, code: response.error?.code }));
    },
  };
}
