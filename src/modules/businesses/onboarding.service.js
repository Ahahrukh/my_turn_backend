// Business onboarding: required documents per business type (ProviderType.requiredDocuments), uploads (uploads/storage.js)
// and who may see them. A business is filled in as a `draft`, submitted (`pending`, businesses.service.submit), then an
// admin approves or rejects it (admin.service.reviewProvider); a rejected business can be edited and resubmitted.
import { randomUUID } from 'node:crypto';
import { Provider, ProviderType } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { env } from '../../config/env.js';
import { CONTENT_TYPES, MAX_UPLOAD_BYTES, documentKey, parseKey, removeQuietly } from '../uploads/storage.js';

/** Statuses in which the owner may change details and documents. */
export const EDITABLE_STATUSES = ['draft', 'rejected'];
/** Details a business needs before it can be submitted. */
export const REQUIRED_DETAILS = ['name', 'phone', 'address', 'location'];
export const REVIEWER_PERMISSION = 'providers.review';
const same = (a, b) => String(a) === String(b);

/** BUSINESS_DOCUMENTS_REQUIRED=false (for now) marks every document optional; the list itself is kept so owners can still upload. */
const withRequirement = docs => (env.BUSINESS_DOCUMENTS_REQUIRED ? docs : docs.map(doc => ({ ...doc, required: false })));
export const requiredDocumentsFor = async type => withRequirement((await ProviderType.findOne({ key: type }).select('requiredDocuments').lean())?.requiredDocuments ?? []);
/** Map of type key → requiredDocuments, for many businesses at once. */
export async function requiredDocumentsByType(types) {
  const rows = await ProviderType.find({ key: { $in: [...new Set(types)] } }).select('key requiredDocuments').lean();
  return new Map(rows.map(row => [row.key, withRequirement(row.requiredDocuments ?? [])]));
}
/**
 * Progress of a business through onboarding (owner views and the admin list):
 *   { status, submittedAt, canEdit, canSubmit, missingDetails: [field], missingDocuments: [{key, label}],
 *     requiredDocuments: [{key, label, required, help, uploaded, fileName}] }
 */
export function onboardingState(business, requiredDocuments) {
  const uploaded = new Map((business.documents ?? []).map(doc => [doc.documentType, doc]));
  const missingDetails = REQUIRED_DETAILS.filter(field => (field === 'location' ? !business.location?.coordinates?.length : !business[field]));
  const missingDocuments = requiredDocuments.filter(doc => doc.required !== false && !uploaded.has(doc.key)).map(({ key, label }) => ({ key, label }));
  const canEdit = EDITABLE_STATUSES.includes(business.status);
  return {
    status: business.status, submittedAt: business.submittedAt ?? null, canEdit, canSubmit: canEdit && !missingDetails.length && !missingDocuments.length,
    missingDetails, missingDocuments,
    requiredDocuments: requiredDocuments.map(({ key, label, required, help }) => ({ key, label, required: required !== false, help: help ?? null, uploaded: uploaded.has(key), fileName: uploaded.get(key)?.fileName ?? null })),
  };
}

// ---------- Access ----------
async function findBusiness(businessId, select = '') {
  const business = await Provider.findById(businessId).select(`owner type status name submittedAt ${select}`).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  return business;
}
/** The owner, or an admin whose role has providers.review. */
export async function viewableBusiness(user, permissions, businessId, select = '') {
  const business = await findBusiness(businessId, select);
  ensure(same(business.owner, user._id) || permissions?.has(REVIEWER_PERMISSION), 403, 'FORBIDDEN', 'You do not have access to these documents');
  return business;
}
/** The owner, while the business can still be edited (draft or rejected). */
async function editableBusiness(user, businessId, select = '') {
  const business = await findBusiness(businessId, select);
  ensure(same(business.owner, user._id), 403, 'OWNER_REQUIRED', 'Only the business owner can change its documents');
  if (!EDITABLE_STATUSES.includes(business.status)) throw underReview(business);
  return business;
}
export const underReview = business => new ApiError(409, business.status === 'pending' ? 'UNDER_REVIEW' : 'INVALID_STATE', business.status === 'pending' ? "We're checking your documents. You can make changes after the review." : 'Documents can only be changed before the business is submitted or after it is rejected.');

// ---------- Validation ----------
async function checkDocument(business, { documentType, contentType, sizeBytes }) {
  const allowed = await requiredDocumentsFor(business.type);
  ensure(allowed.some(doc => doc.key === documentType), 422, 'INVALID_DOCUMENT_TYPE', 'This document is not needed for your type of business.');
  ensure(CONTENT_TYPES[contentType], 422, 'UNSUPPORTED_FILE_TYPE', 'Please upload a JPG, PNG, WEBP or PDF file.');
  ensure(sizeBytes > 0 && sizeBytes <= MAX_UPLOAD_BYTES, 422, 'FILE_TOO_LARGE', 'This file is bigger than 10 MB. Please choose a smaller one.');
  return allowed.find(doc => doc.key === documentType);
}
const requireStorage = storage => ensure(storage, 503, 'UPLOADS_UNAVAILABLE', 'File uploads are not available right now. Please try again later.');

// ---------- Endpoints ----------
/** GET /businesses/:id/required-documents */
export async function requiredDocuments(user, permissions, businessId) {
  const business = await viewableBusiness(user, permissions, businessId, '+documents location phone address');
  const type = await ProviderType.findOne({ key: business.type }).select('key label').lean();
  return { businessId: String(business._id), type: business.type, typeLabel: type?.label ?? business.type, ...onboardingState(business, await requiredDocumentsFor(business.type)) };
}
/**
 * POST /uploads/presign {purpose:'business_document', documentType, contentType, sizeBytes, fileName, businessId?}
 * (default business: the caller's own). Returns `{ driver, method, uploadUrl, headers, key, expiresIn, maxBytes }`.
 */
export async function presignDocument(user, input, { storage, baseUrl }) {
  const businessId = input.businessId ?? (await Provider.findOne({ owner: user._id }).select('_id').lean())?._id;
  ensure(businessId, 404, 'BUSINESS_NOT_FOUND', 'Create your business first, then add its documents.');
  const business = await editableBusiness(user, businessId);
  await checkDocument(business, input);
  requireStorage(storage);
  const key = documentKey(String(business._id), input.documentType, randomUUID(), input.contentType);
  return { driver: storage.driver, ...await storage.presignPut({ key, contentType: input.contentType, baseUrl }), key, businessId: String(business._id), maxBytes: MAX_UPLOAD_BYTES };
}
/** Document records with short-lived view URLs (owner and reviewers only; callers check access). */
export async function documentViews(business, { storage, baseUrl }, requiredDocuments) {
  const labels = new Map((requiredDocuments ?? await requiredDocumentsFor(business.type)).map(doc => [doc.key, doc]));
  return Promise.all((business.documents ?? []).map(async doc => {
    const view = storage ? await storage.presignGet(doc.key, { fileName: doc.fileName, contentType: doc.contentType, baseUrl }) : null;
    return { _id: String(doc._id), documentType: doc.documentType, label: labels.get(doc.documentType)?.label ?? doc.documentType, required: labels.get(doc.documentType)?.required !== false, fileName: doc.fileName, contentType: doc.contentType, sizeBytes: doc.sizeBytes, uploadedAt: doc.uploadedAt, url: view?.url ?? null, urlExpiresIn: view?.expiresIn ?? null };
  }));
}
/** GET /businesses/:id/documents */
export async function listDocuments(user, permissions, businessId, ctx) {
  const business = await viewableBusiness(user, permissions, businessId, '+documents');
  return { businessId: String(business._id), status: business.status, items: await documentViews(business, ctx) };
}
/**
 * POST /businesses/:id/documents {documentType, key, fileName, contentType, sizeBytes}: attaches an uploaded file after
 * checking that it exists in storage with the same size and type. One file per documentType (a new one replaces it).
 */
export async function attachDocument(user, businessId, input, ctx) {
  const business = await editableBusiness(user, businessId);
  await checkDocument(business, input);
  requireStorage(ctx.storage);
  const parsed = parseKey(input.key);
  ensure(parsed && parsed.businessId === String(business._id) && parsed.documentType === input.documentType && parsed.ext === CONTENT_TYPES[input.contentType], 422, 'INVALID_UPLOAD_KEY', 'This upload does not belong to this document. Please upload the file again.');
  const stored = await ctx.storage.head(input.key);
  ensure(stored, 422, 'UPLOAD_NOT_FOUND', "We couldn't find the uploaded file. Please upload it again.");
  ensure(stored.sizeBytes === input.sizeBytes && stored.contentType === input.contentType, 422, 'UPLOAD_MISMATCH', "The uploaded file doesn't match. Please upload it again.");
  const document = { documentType: input.documentType, key: input.key, fileName: input.fileName, contentType: input.contentType, sizeBytes: input.sizeBytes, uploadedAt: new Date() };
  const replaced = await transaction(async session => {
    const current = await Provider.findOne({ _id: business._id, status: { $in: EDITABLE_STATUSES } }).select('+documents').session(session);
    if (!current) throw underReview(await findBusiness(business._id));
    const previous = (current.documents ?? []).filter(doc => doc.documentType === input.documentType && doc.key !== input.key);
    current.documents = [...(current.documents ?? []).filter(doc => doc.documentType !== input.documentType), document];
    await current.save({ session });
    return previous.map(doc => doc.key);
  });
  for (const key of replaced) await removeQuietly(ctx.storage, key);
  return listDocuments(user, null, business._id, ctx);
}
/** DELETE /businesses/:id/documents/:documentId (draft or rejected only). */
export async function removeDocument(user, businessId, documentId, ctx) {
  const business = await editableBusiness(user, businessId, '+documents');
  const doc = (business.documents ?? []).find(d => same(d._id, documentId));
  ensure(doc, 404, 'NOT_FOUND', 'Document not found');
  const result = await Provider.updateOne({ _id: business._id, status: { $in: EDITABLE_STATUSES } }, { $pull: { documents: { _id: doc._id } } });
  if (!result.matchedCount) throw underReview(await findBusiness(business._id));
  await removeQuietly(ctx.storage, doc.key);
  return listDocuments(user, null, business._id, ctx);
}
/** GET /uploads/local/<key> (local driver): the file's path and type, for the owner of its business or a reviewer. */
export async function localFile(user, permissions, key, { storage }) {
  ensure(storage?.driver === 'local', 404, 'NOT_FOUND', 'File not found');
  const parsed = parseKey(key);
  ensure(parsed, 404, 'NOT_FOUND', 'File not found');
  await viewableBusiness(user, permissions, parsed.businessId);
  const stored = await storage.head(key);
  ensure(stored, 404, 'NOT_FOUND', 'File not found');
  return { path: storage.pathOf(key), contentType: stored.contentType };
}
