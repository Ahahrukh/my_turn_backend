import { make, ref } from './common.js';

// A receptionist's clinic-scoped permissions (Provider N–N User).
export const Staff = make('Staff', { provider: ref('Provider'), user: ref('User'), permissions: [String] }, [
  [{ provider: 1, user: 1 }, { unique: true }],
]);
