import express, { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate, id, text } from '../../common/http.js';
import { MAX_UPLOAD_BYTES } from './storage.js';
import * as controller from './uploads.controller.js';
// Content type and size are checked by the service (onboarding.service.checkDocument) so the errors carry clear codes:
// UNSUPPORTED_FILE_TYPE, FILE_TOO_LARGE, INVALID_DOCUMENT_TYPE.
const documentType = z.string().regex(/^[a-z][a-z0-9_]{1,79}$/, 'Unknown document type');
const fileFields = {
  documentType,
  contentType: z.string().trim().toLowerCase().max(100),
  sizeBytes: z.number().int().positive(),
  fileName: text(200),
};
const presignBody = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('business_document'), businessId: id.optional(), ...fileFields }).strict(),
  // a lab report for a booking (reports.service): the same file rules, keyed by the token
  z
    .object({ purpose: z.literal('report'), tokenId: id, ...fileFields, documentType: documentType.optional() })
    .strict(),
]);
/** POST /businesses/:id/documents (attach an uploaded file). */
export const documentBody = z.object({ ...fileFields, key: z.string().min(1).max(500) }).strict();
export const uploadRoutes = Router();
// Signed upload URL of the local driver (no Bearer token: the signature authorizes it, like an S3 presigned PUT).
uploadRoutes.put('/local/*key', express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), controller.localPut);
uploadRoutes.use(authenticate);
uploadRoutes.post('/presign', validate(presignBody), controller.presign);
uploadRoutes.get('/local/*key', controller.localGet);
