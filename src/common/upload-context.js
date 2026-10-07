// What upload-aware services need from the request: the storage driver and this API's base URL (local driver links).
// Used by the uploads, businesses (documents) and admin (review) controllers.
import { env } from '../config/env.js';

// Absolute API base for links we hand to browsers (local-driver upload/view URLs). Behind a TLS-terminating proxy
// req.protocol is "http" (TRUST_PROXY=0), which an https page would block as mixed content, so prefer PUBLIC_API_URL,
// then X-Forwarded-Proto. Only the URL's scheme/host change; upload signatures cover key, type and expiry, not the URL.
const forwardedProto = (req) => {
  const value = req.get('x-forwarded-proto')?.split(',')[0].trim().toLowerCase();
  return value === 'https' || value === 'http' ? value : null;
};
const apiBaseUrl = (req) =>
  `${env.PUBLIC_API_URL ?? `${forwardedProto(req) ?? req.protocol}://${req.get('host')}`}/api/v1`;

/** `{ storage, baseUrl }` for the onboarding/upload services. */
export const uploadContext = (req) => ({ storage: req.app.locals.storage, baseUrl: apiBaseUrl(req) });
