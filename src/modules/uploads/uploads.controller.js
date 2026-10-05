import { handle } from '../../common/http.js';
import { ApiError } from '../../common/errors.js';
import { MAX_UPLOAD_BYTES } from './storage.js';
import { env } from '../../config/env.js';
import * as onboarding from '../businesses/onboarding.service.js';
/** What upload-aware services need from the request: the storage driver and this API's base URL (local driver links). */
// Absolute API base for links we hand to browsers (local-driver upload/view URLs). Behind a TLS-terminating proxy
// req.protocol is "http" (TRUST_PROXY=0), which an https page would block as mixed content, so prefer PUBLIC_API_URL,
// then X-Forwarded-Proto. Only the URL's scheme/host change; upload signatures cover key, type and expiry, not the URL.
const forwardedProto = req => { const value = req.get('x-forwarded-proto')?.split(',')[0].trim().toLowerCase(); return value === 'https' || value === 'http' ? value : null; };
export const apiBaseUrl = req => `${env.PUBLIC_API_URL ?? `${forwardedProto(req) ?? req.protocol}://${req.get('host')}`}/api/v1`;
export const uploadContext = req => ({ storage: req.app.locals.storage, baseUrl: apiBaseUrl(req) });
const keyOf = req => [].concat(req.params.key).join('/');
export const presign = handle(req => onboarding.presignDocument(req.user, req.input.body, uploadContext(req)));
/** PUT /uploads/local/<key>?expires&signature (local driver): the signed URL is the authorization, like S3's. */
export async function localPut(req, res) {
  const { storage } = uploadContext(req);
  const key = keyOf(req), contentType = req.get('content-type') ?? '';
  if (storage?.driver !== 'local') throw new ApiError(404, 'NOT_FOUND', 'Endpoint not found');
  if (!storage.verifyPut(key, contentType, req.query)) throw new ApiError(403, 'INVALID_UPLOAD_URL', 'This upload link is invalid or has expired. Please try again.');
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new ApiError(422, 'EMPTY_UPLOAD', 'The file is empty.');
  if (req.body.length > MAX_UPLOAD_BYTES) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'This file is bigger than 10 MB. Please choose a smaller one.');
  await storage.write(key, req.body, contentType);
  res.json({ success: true, data: { key, sizeBytes: req.body.length } });
}
/** GET /uploads/local/<key> (local driver): the owner of the file's business or a reviewer (providers.review). */
export async function localGet(req, res) {
  const file = await onboarding.localFile(req.user, req.permissions, keyOf(req), uploadContext(req));
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.sendFile(file.path, { headers: { 'Content-Type': file.contentType, 'Content-Disposition': 'inline', 'Cache-Control': 'private, no-store' } });
}
