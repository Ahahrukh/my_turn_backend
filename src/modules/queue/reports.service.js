// Lab reports (spec 2026-11-02): the lab uploads the report file for a token (presign → PUT → attach), the customer
// is told "Your report is ready" and can open it in the app (a short-lived view link), and the lab can send it on
// WhatsApp: a wa.me link to the customer's number with a message carrying a signed download link that works for
// REPORT_LINK_DAYS without signing in.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Provider, Token } from '../../models/index.js';
import { env } from '../../config/env.js';
import { ApiError, ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { now as clockNow } from '../../common/time.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { CONTENT_TYPES, MAX_UPLOAD_BYTES, documentKey, parseKey } from '../uploads/storage.js';
import { READ, MANAGE, findToken, notify } from './queue.shared.js';

/** How long the WhatsApp download link works. */
export const REPORT_LINK_DAYS = 7;
/** Report files use the document key layout with this document type, so every storage driver accepts them. */
const reportType = (tokenId) => `report_${tokenId}`;
const requireStorage = (storage) =>
  ensure(storage, 503, 'UPLOADS_UNAVAILABLE', 'File uploads are not available right now.');
const checkFile = (input) => {
  ensure(CONTENT_TYPES[input.contentType], 422, 'UNSUPPORTED_FILE_TYPE', 'Upload a JPG, PNG, WEBP or PDF file.');
  ensure(input.sizeBytes <= MAX_UPLOAD_BYTES, 422, 'FILE_TOO_LARGE', 'The file must be 10 MB or smaller.');
};
/** The token's business, for the lab's access checks. */
const labAccess = async (user, token, permission) => requireProviderAccess(user, token.business, permission);

/** POST /uploads/presign {purpose:'report', tokenId, contentType, sizeBytes, fileName} (lab: queue.manage). */
export async function presignReport(user, input, { storage, baseUrl }) {
  const token = await findToken(input.tokenId);
  const business = await labAccess(user, token, MANAGE);
  checkFile(input);
  requireStorage(storage);
  const key = documentKey(String(business._id), reportType(String(token._id)), randomUUID(), input.contentType);
  return {
    driver: storage.driver,
    ...(await storage.presignPut({ key, contentType: input.contentType, baseUrl })),
    key,
    tokenId: String(token._id),
    maxBytes: MAX_UPLOAD_BYTES,
  };
}
/**
 * POST /tokens/:id/report {key, fileName, contentType, sizeBytes} (lab): verifies the uploaded file, stores it on the
 * token as its report (replacing an older one), marks it ready and tells the customer. Returns the token (business view).
 */
export async function attachReport(user, tokenId, input, { storage }) {
  const token = await findToken(tokenId);
  const business = await labAccess(user, token, MANAGE);
  ensure(
    !['cancelled', 'no_show', 'pending'].includes(token.status),
    409,
    'INVALID_STATE',
    'This booking has no visit to report on.',
  );
  checkFile(input);
  requireStorage(storage);
  const parsed = parseKey(input.key);
  ensure(
    parsed &&
      parsed.businessId === String(business._id) &&
      parsed.documentType === reportType(String(token._id)) &&
      parsed.ext === CONTENT_TYPES[input.contentType],
    422,
    'INVALID_UPLOAD_KEY',
    'This upload does not belong to this booking. Please upload the file again.',
  );
  const stored = await storage.head(input.key);
  ensure(stored, 422, 'UPLOAD_NOT_FOUND', "We couldn't find the uploaded file. Please upload it again.");
  ensure(
    stored.sizeBytes === input.sizeBytes && stored.contentType === input.contentType,
    422,
    'UPLOAD_MISMATCH',
    "The uploaded file doesn't match. Please upload it again.",
  );
  const previous = token.report?.key;
  const at = clockNow();
  token.report = {
    key: input.key,
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    uploadedAt: at,
    readyAt: at,
    sentCount: 0,
  };
  await token.save();
  if (previous && previous !== input.key) await storage.remove(previous).catch(() => undefined);
  await notify([
    {
      user: token.user,
      type: 'report',
      title: 'Your report is ready',
      message: `${business.name} has uploaded your report (${servicesLine(token)}). Open it from your booking in My Turn.`,
      resourceId: token._id,
    },
  ]);
  return token;
}
const servicesLine = (token) => (token.services?.length ? token.services.map((s) => s.name).join(', ') : 'your test');

/** The customer who booked, or the lab (reads too), may open the report. */
async function canView(user, permissions, token) {
  if (sameId(token.user, user._id)) return true;
  const business = await Provider.findOne({ _id: token.business, status: 'approved' }).lean();
  if (!business) return false;
  if (sameId(business.owner, user._id)) return true;
  try {
    await requireProviderAccess(user, token.business, READ);
    return true;
  } catch {
    return permissions?.has?.('providers.review') ?? false;
  }
}
/** GET /tokens/:id/report: a view link `{ url, expiresIn, fileName, contentType, sizeBytes, readyAt, download }`. */
export async function reportLink(user, permissions, tokenId, { storage, baseUrl }) {
  const token = await findToken(tokenId);
  ensure(token.report?.key, 404, 'NOT_FOUND', 'No report has been uploaded yet.');
  ensure(await canView(user, permissions, token), 403, 'FORBIDDEN', 'You cannot open this report');
  requireStorage(storage);
  const { key, ...report } = token.report.toObject ? token.report.toObject() : token.report;
  return {
    ...report,
    ...(await storage.presignGet(key, { fileName: report.fileName, contentType: report.contentType, baseUrl })),
    // the signed public link too (REPORT_LINK_DAYS): the app opens it in the browser, where the session isn't available
    download: downloadUrl(String(token._id), baseUrl),
  };
}

// ---------- WhatsApp: a signed download link that needs no sign-in ----------
const signature = (tokenId, exp) =>
  createHmac('sha256', env.JWT_SECRET).update(`report:${tokenId}:${exp}`).digest('base64url');
/** The public download URL of a token's report, valid REPORT_LINK_DAYS. */
export function downloadUrl(tokenId, baseUrl, at = clockNow()) {
  const exp = Math.floor(at.getTime() / 1000) + REPORT_LINK_DAYS * 86400;
  return `${baseUrl}/reports/${tokenId}/download?exp=${exp}&sig=${signature(tokenId, exp)}`;
}
/**
 * GET /tokens/:id/report/whatsapp (lab): `{ url, message, link, phone }` — `url` opens WhatsApp to the customer's
 * number with the message (the download link inside), `link` is that download link. Counts as sent (`report.sentAt`).
 */
export async function whatsappLink(user, tokenId, { baseUrl }) {
  const token = await findToken(tokenId);
  const business = await labAccess(user, token, MANAGE);
  ensure(token.report?.key, 404, 'NOT_FOUND', 'Upload the report first.');
  const phone = token.customerPhone?.replace(/\D/g, '');
  ensure(phone, 422, 'NO_PHONE', 'This customer has no mobile number to send the report to.');
  const link = downloadUrl(String(token._id), baseUrl);
  const message = `Hello ${token.customerName || ''}, your report from ${business.name} (${servicesLine(token)}) is ready. Download it here (valid ${REPORT_LINK_DAYS} days): ${link}`;
  token.report.sentAt = clockNow();
  token.report.sentCount = (token.report.sentCount ?? 0) + 1;
  await token.save();
  return { phone: `+${phone}`, url: `https://wa.me/${phone}?text=${encodeURIComponent(message)}`, message, link };
}
/**
 * GET /reports/:tokenId/download?exp&sig (no sign-in: the WhatsApp link): a valid, unexpired signature sends the file
 * (`{ redirect }` to a presigned S3 URL, or `{ path, contentType, fileName }` for the local driver).
 */
export async function download(tokenId, { exp, sig }, { storage, baseUrl }) {
  const expires = Number(exp);
  ensure(/^\d{1,12}$/.test(String(exp ?? '')) && typeof sig === 'string', 404, 'NOT_FOUND', 'This link is not valid.');
  ensure(
    expires >= clockNow().getTime() / 1000,
    410,
    'LINK_EXPIRED',
    'This report link has expired. Ask the lab to send it again.',
  );
  const expected = Buffer.from(signature(tokenId, expires)),
    actual = Buffer.from(sig);
  ensure(
    expected.length === actual.length && timingSafeEqual(expected, actual),
    404,
    'NOT_FOUND',
    'This link is not valid.',
  );
  const token = await Token.findById(tokenId).lean();
  ensure(token?.report?.key, 404, 'NOT_FOUND', 'No report has been uploaded yet.');
  requireStorage(storage);
  const { key, fileName, contentType } = token.report;
  if (storage.driver === 'local') return { path: storage.pathOf(key), contentType, fileName };
  return { redirect: (await storage.presignGet(key, { fileName, contentType, baseUrl })).url };
}
/** Whether a stored key is a report key, and of which token (for the local driver's authenticated GET). */
export const reportTokenOf = (key) => {
  const parsed = parseKey(key);
  const match = parsed && /^report_([a-f\d]{24})$/.exec(parsed.documentType);
  return match ? match[1] : null;
};
export { canView as canViewReport };
export const unsupported = ApiError;
