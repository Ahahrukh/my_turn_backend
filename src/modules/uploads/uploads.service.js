// Uploads. Presigning and viewing business documents are onboarding rules (businesses/onboarding.service.js
// presignDocument, localFile); this file holds what only the local development driver needs.
import { ApiError } from '../../common/errors.js';
import { MAX_UPLOAD_BYTES } from './storage.js';

/**
 * PUT /uploads/local/<key>?expires&signature (local driver): the signed URL is the authorization, like S3's.
 * `query` is the request's query string (`expires`, `signature`) and `body` the raw file. Returns `{ key, sizeBytes }`.
 */
export async function saveLocalUpload(storage, key, contentType, query, body) {
  if (storage?.driver !== 'local') throw new ApiError(404, 'NOT_FOUND', 'Endpoint not found');
  if (!storage.verifyPut(key, contentType, query))
    throw new ApiError(403, 'INVALID_UPLOAD_URL', 'This upload link is invalid or has expired. Please try again.');
  if (!Buffer.isBuffer(body) || !body.length) throw new ApiError(422, 'EMPTY_UPLOAD', 'The file is empty.');
  if (body.length > MAX_UPLOAD_BYTES)
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'This file is bigger than 10 MB. Please choose a smaller one.');
  await storage.write(key, body, contentType);
  return { key, sizeBytes: body.length };
}
