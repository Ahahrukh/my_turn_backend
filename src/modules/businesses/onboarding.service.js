// Business onboarding: required documents per business type (ProviderType.requiredDocuments), uploads (uploads/storage.js)
// and who may see them. A business is filled in as a `draft`, submitted (`pending`, businesses.service.submit), then an
// admin approves or rejects it (admin.service.reviewProvider); a rejected business can be edited and resubmitted.
import { randomUUID } from 'node:crypto';
import { canViewReport, reportTokenOf } from '../queue/reports.service.js';
import { Token, Provider, ProviderType } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { env } from '../../config/env.js';
import { sameId } from '../../common/ids.js';
import { notifyReviewers } from '../notifications/notifications.service.js';
import { CONTENT_TYPES, MAX_UPLOAD_BYTES, documentKey, parseKey, removeQuietly } from '../uploads/storage.js';

/** Statuses in which the owner may change details and documents. */
export const EDITABLE_STATUSES = ['draft', 'rejected'];
/** Documents can be added or replaced in these statuses (also after submitting and once approved); removed only while
 * editable, or later if the document isn't required. Reviewers are told when a submitted business adds one. */
const DOCUMENT_STATUSES = ['draft', 'rejected', 'pending', 'approved'];
/** Details a business needs before it can be submitted. */
const REQUIRED_DETAILS = ['name', 'phone', 'address', 'location'];
const REVIEWER_PERMISSION = 'providers.review';

/** BUSINESS_DOCUMENTS_REQUIRED=false (for now) marks every document optional; the list itself is kept so owners can still upload. */
export const withRequirement = (docs) =>
  env.BUSINESS_DOCUMENTS_REQUIRED ? docs : docs.map((doc) => ({ ...doc, required: false }));
export const requiredDocumentsFor = async (type) =>
  withRequirement(
    (await ProviderType.findOne({ key: type }).select('requiredDocuments').lean())?.requiredDocuments ?? [],
  );
/** Map of type key → requiredDocuments, for many businesses at once. */
export async function requiredDocumentsByType(types) {
  const rows = await ProviderType.find({ key: { $in: [...new Set(types)] } })
    .select('key requiredDocuments')
    .lean();
  return new Map(rows.map((row) => [row.key, withRequirement(row.requiredDocuments ?? [])]));
}
/**
 * Progress of a business through onboarding (owner views and the admin list):
 *   { status, submittedAt, canEdit, canSubmit, canEditDocuments, missingDetails: [field], missingDocuments: [{key, label}],
 *     requiredDocuments: [{key, label, required, help, uploaded, fileName}] }
 */
export function onboardingState(business, requiredDocuments) {
  const uploaded = new Map((business.documents ?? []).map((doc) => [doc.documentType, doc]));
  const missingDetails = REQUIRED_DETAILS.filter((field) =>
    field === 'location' ? !business.location?.coordinates?.length : !business[field],
  );
  const missingDocuments = requiredDocuments
    .filter((doc) => doc.required !== false && !uploaded.has(doc.key))
    .map(({ key, label }) => ({ key, label }));
  const canEdit = EDITABLE_STATUSES.includes(business.status);
  return {
    status: business.status,
    submittedAt: business.submittedAt ?? null,
    canEdit,
    canSubmit: canEdit && !missingDetails.length && !missingDocuments.length,
    canEditDocuments: DOCUMENT_STATUSES.includes(business.status),
    missingDetails,
    missingDocuments,
    requiredDocuments: requiredDocuments.map(({ key, label, required, help }) => ({
      key,
      label,
      required: required !== false,
      help: help ?? null,
      uploaded: uploaded.has(key),
      fileName: uploaded.get(key)?.fileName ?? null,
    })),
  };
}

// ---------- Access ----------
async function findBusiness(businessId, select = '') {
  const business = await Provider.findById(businessId).select(`owner type status name submittedAt ${select}`).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  return business;
}
/** The owner, or an admin whose role has providers.review. */
async function viewableBusiness(user, permissions, businessId, select = '') {
  const business = await findBusiness(businessId, select);
  ensure(
    sameId(business.owner, user._id) || permissions?.has(REVIEWER_PERMISSION),
    403,
    'FORBIDDEN',
    'You do not have access to these documents',
  );
  return business;
}
/** The owner, while documents can be changed (DOCUMENT_STATUSES: any status except suspended). */
async function documentsBusiness(user, businessId, select = '') {
  const business = await findBusiness(businessId, select);
  ensure(sameId(business.owner, user._id), 403, 'OWNER_REQUIRED', 'Only the business owner can change its documents');
  ensure(
    DOCUMENT_STATUSES.includes(business.status),
    409,
    'INVALID_STATE',
    "Documents can't be changed while your business is paused.",
  );
  return business;
}
/** After a submitted (pending or approved) business adds a document, let reviewers know. */
async function noteDocumentForReview(business, label) {
  if (!['pending', 'approved'].includes(business.status)) return;
  await notifyReviewers(business, undefined, {
    title: 'Document added',
    message: `${business.name || 'A business'} added "${label}". Please review it.`,
  });
}
export const underReview = (business) =>
  new ApiError(
    409,
    business.status === 'pending' ? 'UNDER_REVIEW' : 'INVALID_STATE',
    business.status === 'pending'
      ? "We're checking your documents. You can make changes after the review."
      : 'Documents can only be changed before the business is submitted or after it is rejected.',
  );

// ---------- Validation ----------
async function checkDocument(business, { documentType, contentType, sizeBytes }) {
  const allowed = await requiredDocumentsFor(business.type);
  ensure(
    allowed.some((doc) => doc.key === documentType),
    422,
    'INVALID_DOCUMENT_TYPE',
    'This document is not needed for your type of business.',
  );
  ensure(CONTENT_TYPES[contentType], 422, 'UNSUPPORTED_FILE_TYPE', 'Please upload a JPG, PNG, WEBP or PDF file.');
  ensure(
    sizeBytes > 0 && sizeBytes <= MAX_UPLOAD_BYTES,
    422,
    'FILE_TOO_LARGE',
    'This file is bigger than 10 MB. Please choose a smaller one.',
  );
  return allowed.find((doc) => doc.key === documentType);
}
const requireStorage = (storage) =>
  ensure(storage, 503, 'UPLOADS_UNAVAILABLE', 'File uploads are not available right now. Please try again later.');

// ---------- Endpoints ----------
/** GET /businesses/:id/required-documents */
export async function requiredDocuments(user, permissions, businessId) {
  const business = await viewableBusiness(user, permissions, businessId, '+documents location phone address');
  const type = await ProviderType.findOne({ key: business.type }).select('key label').lean();
  return {
    businessId: String(business._id),
    type: business.type,
    typeLabel: type?.label ?? business.type,
    ...onboardingState(business, await requiredDocumentsFor(business.type)),
  };
}
/**
 * POST /uploads/presign {purpose:'business_document', documentType, contentType, sizeBytes, fileName, businessId?}
 * (default business: the caller's own). Returns `{ driver, method, uploadUrl, headers, key, expiresIn, maxBytes }`.
 */
export async function presignDocument(user, input, { storage, baseUrl }) {
  const businessId = input.businessId ?? (await Provider.findOne({ owner: user._id }).select('_id').lean())?._id;
  ensure(businessId, 404, 'BUSINESS_NOT_FOUND', 'Create your business first, then add its documents.');
  const business = await documentsBusiness(user, businessId);
  await checkDocument(business, input);
  requireStorage(storage);
  const key = documentKey(String(business._id), input.documentType, randomUUID(), input.contentType);
  return {
    driver: storage.driver,
    ...(await storage.presignPut({ key, contentType: input.contentType, baseUrl })),
    key,
    businessId: String(business._id),
    maxBytes: MAX_UPLOAD_BYTES,
  };
}
/** Document records with short-lived view URLs (owner and reviewers only; callers check access). */
export async function documentViews(business, { storage, baseUrl }, requiredDocuments) {
  const labels = new Map(
    (requiredDocuments ?? (await requiredDocumentsFor(business.type))).map((doc) => [doc.key, doc]),
  );
  return Promise.all(
    (business.documents ?? []).map(async (doc) => {
      const view = storage
        ? await storage.presignGet(doc.key, { fileName: doc.fileName, contentType: doc.contentType, baseUrl })
        : null;
      return {
        _id: String(doc._id),
        documentType: doc.documentType,
        label: labels.get(doc.documentType)?.label ?? doc.documentType,
        required: labels.get(doc.documentType)?.required !== false,
        fileName: doc.fileName,
        contentType: doc.contentType,
        sizeBytes: doc.sizeBytes,
        uploadedAt: doc.uploadedAt,
        url: view?.url ?? null,
        urlExpiresIn: view?.expiresIn ?? null,
      };
    }),
  );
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
  const business = await documentsBusiness(user, businessId);
  const definition = await checkDocument(business, input);
  requireStorage(ctx.storage);
  const parsed = parseKey(input.key);
  ensure(
    parsed &&
      parsed.businessId === String(business._id) &&
      parsed.documentType === input.documentType &&
      parsed.ext === CONTENT_TYPES[input.contentType],
    422,
    'INVALID_UPLOAD_KEY',
    'This upload does not belong to this document. Please upload the file again.',
  );
  const stored = await ctx.storage.head(input.key);
  ensure(stored, 422, 'UPLOAD_NOT_FOUND', "We couldn't find the uploaded file. Please upload it again.");
  ensure(
    stored.sizeBytes === input.sizeBytes && stored.contentType === input.contentType,
    422,
    'UPLOAD_MISMATCH',
    "The uploaded file doesn't match. Please upload it again.",
  );
  const document = {
    documentType: input.documentType,
    key: input.key,
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    uploadedAt: new Date(),
  };
  const replaced = await transaction(async (session) => {
    const current = await Provider.findOne({ _id: business._id, status: { $in: DOCUMENT_STATUSES } })
      .select('+documents')
      .session(session);
    ensure(current, 409, 'INVALID_STATE', "Documents can't be changed while your business is paused.");
    const previous = (current.documents ?? []).filter(
      (doc) => doc.documentType === input.documentType && doc.key !== input.key,
    );
    current.documents = [
      ...(current.documents ?? []).filter((doc) => doc.documentType !== input.documentType),
      document,
    ];
    await current.save({ session });
    return previous.map((doc) => doc.key);
  });
  for (const key of replaced) await removeQuietly(ctx.storage, key);
  await noteDocumentForReview(business, definition?.label ?? input.documentType);
  return listDocuments(user, null, business._id, ctx);
}
/** DELETE /businesses/:id/documents/:documentId: while draft/rejected, or later if that document isn't required. */
export async function removeDocument(user, businessId, documentId, ctx) {
  const business = await documentsBusiness(user, businessId, '+documents');
  const doc = (business.documents ?? []).find((d) => sameId(d._id, documentId));
  ensure(doc, 404, 'NOT_FOUND', 'Document not found');
  const required =
    (await requiredDocumentsFor(business.type)).find((d) => d.key === doc.documentType)?.required !== false;
  const statuses = required ? EDITABLE_STATUSES : DOCUMENT_STATUSES;
  if (!statuses.includes(business.status))
    throw new ApiError(
      409,
      'DOCUMENT_REQUIRED',
      'This document is required. You can replace it with a new file, but not remove it.',
    );
  const result = await Provider.updateOne(
    { _id: business._id, status: { $in: statuses } },
    { $pull: { documents: { _id: doc._id } } },
  );
  if (!result.matchedCount)
    throw new ApiError(409, 'INVALID_STATE', "Documents can't be changed right now. Please refresh and try again.");
  await removeQuietly(ctx.storage, doc.key);
  return listDocuments(user, null, business._id, ctx);
}
/** GET /uploads/local/<key> (local driver): the file's path and type, for the owner of its business or a reviewer. */
export async function localFile(user, permissions, key, { storage }) {
  ensure(storage?.driver === 'local', 404, 'NOT_FOUND', 'File not found');
  const parsed = parseKey(key);
  ensure(parsed, 404, 'NOT_FOUND', 'File not found');
  // a lab report: its customer, the lab or a reviewer (reports.service); a business document: owner or reviewer
  const reportToken = reportTokenOf(key);
  if (reportToken) {
    const token = await Token.findById(reportToken).lean();
    ensure(token && (await canViewReport(user, permissions, token)), 403, 'FORBIDDEN', 'You cannot open this file');
  } else await viewableBusiness(user, permissions, parsed.businessId);
  const stored = await storage.head(key);
  ensure(stored, 404, 'NOT_FOUND', 'File not found');
  return { path: storage.pathOf(key), contentType: stored.contentType };
}
