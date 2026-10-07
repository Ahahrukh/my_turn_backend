// File storage for business documents. Two drivers with one interface:
//   s3     private bucket; the client PUTs straight to a 5-minute presigned URL, the API verifies it with HeadObject and
//          shows it through 5-minute presigned GET URLs. Never public.
//   local  development and tests only (never in production): files under ./uploads, uploaded with a signed 5-minute PUT
//          URL to this API (PUT /uploads/local/<key>) and viewed through the authenticated GET /uploads/local/<key>.
// Interface: { driver, presignPut({key, contentType, baseUrl}), head(key), presignGet(key, {fileName, contentType,
// baseUrl}), remove(key) } plus, for local, { verifyPut, write, pathOf }.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';
import { escapeRegex } from '../../common/regex.js';

/** Allowed upload types → file extension. */
export const CONTENT_TYPES = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
});
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Lifetime of every presigned upload and view URL. */
const URL_TTL_SECONDS = 300;
// `${AWS_S3_PREFIX}businesses/{businessId}/{documentType}/{uuid}.{ext}`
const KEY_PATTERN = new RegExp(
  `^${escapeRegex(env.AWS_S3_PREFIX)}businesses/([a-f\\d]{24})/([a-z][a-z0-9_]{1,79})/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png|webp|pdf)$`,
);
export const documentKey = (businessId, documentType, uuid, contentType) =>
  `${env.AWS_S3_PREFIX}businesses/${businessId}/${documentType}/${uuid}.${CONTENT_TYPES[contentType]}`;
/** `{ businessId, documentType, ext }` of a well-formed document key, or null (also guards local paths). */
export function parseKey(key) {
  const match = typeof key === 'string' ? KEY_PATTERN.exec(key) : null;
  return match ? { businessId: match[1], documentType: match[2], ext: match[3] } : null;
}
const inlineName = (fileName) =>
  `inline; filename="${String(fileName ?? 'document')
    .replace(/[^\w.\- ]+/g, '_')
    .slice(0, 150)}"`;
const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

/** The configured driver: UPLOAD_DRIVER, else s3 when a bucket is set, else local outside production, else none. */
function resolveDriver() {
  if (env.UPLOAD_DRIVER) return env.UPLOAD_DRIVER;
  if (env.AWS_S3_BUCKET && env.AWS_REGION) return 's3';
  return env.NODE_ENV === 'production' ? null : 'local';
}

export function createS3Storage({ client, bucket = env.AWS_S3_BUCKET, sign = getSignedUrl } = {}) {
  const s3 =
    client ??
    new S3Client({
      region: env.AWS_REGION,
      ...(env.AWS_ACCESS_KEY_ID
        ? { credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY } }
        : {}),
    });
  return {
    driver: 's3',
    async presignPut({ key, contentType }) {
      const uploadUrl = await sign(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), {
        expiresIn: URL_TTL_SECONDS,
      });
      return { method: 'PUT', uploadUrl, headers: { 'Content-Type': contentType }, expiresIn: URL_TTL_SECONDS };
    },
    async head(key) {
      try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { sizeBytes: head.ContentLength, contentType: head.ContentType };
      } catch (error) {
        if (error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) return null;
        throw error;
      }
    },
    async presignGet(key, { fileName, contentType }) {
      const url = await sign(
        s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ResponseContentType: contentType,
          ResponseContentDisposition: inlineName(fileName),
        }),
        { expiresIn: URL_TTL_SECONDS },
      );
      return { url, expiresIn: URL_TTL_SECONDS };
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

export function createLocalStorage({ root = resolve(process.cwd(), 'uploads'), secret = env.JWT_SECRET } = {}) {
  const signature = (key, contentType, expires) =>
    createHmac('sha256', secret).update(`upload:${key}:${contentType}:${expires}`).digest('base64url');
  const pathOf = (key) => (parseKey(key) ? join(root, ...key.split('/')) : null);
  return {
    driver: 'local',
    root,
    pathOf,
    async presignPut({ key, contentType, baseUrl }) {
      const expires = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
      const query = new URLSearchParams({ expires: String(expires), signature: signature(key, contentType, expires) });
      return {
        method: 'PUT',
        uploadUrl: `${baseUrl}/uploads/local/${encodeKey(key)}?${query}`,
        headers: { 'Content-Type': contentType },
        expiresIn: URL_TTL_SECONDS,
      };
    },
    /** A signed, unexpired upload URL for this key and Content-Type. */
    verifyPut(key, contentType, { expires, signature: sent } = {}) {
      if (
        !parseKey(key) ||
        !/^\d{1,12}$/.test(String(expires ?? '')) ||
        Number(expires) < Date.now() / 1000 ||
        typeof sent !== 'string'
      )
        return false;
      const expected = Buffer.from(signature(key, contentType, expires)),
        actual = Buffer.from(sent);
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    },
    async write(key, body, contentType) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
      await writeFile(`${path}.meta.json`, JSON.stringify({ contentType, sizeBytes: body.length }));
    },
    async head(key) {
      const path = pathOf(key);
      try {
        const [info, meta] = await Promise.all([stat(path), readFile(`${path}.meta.json`, 'utf8')]);
        return { sizeBytes: info.size, contentType: JSON.parse(meta).contentType };
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
    },
    // The view URL is an API path that needs the Bearer token (and the same permission check as the document list).
    async presignGet(key, { baseUrl }) {
      return { url: `${baseUrl}/uploads/local/${encodeKey(key)}`, expiresIn: URL_TTL_SECONDS };
    },
    async remove(key) {
      const path = pathOf(key);
      await rm(path, { force: true });
      await rm(`${path}.meta.json`, { force: true });
    },
  };
}
/** The storage for this server (null when uploads are off: production without S3). Options are for tests. */
export function createStorage({ driver = resolveDriver(), ...options } = {}) {
  if (driver === 's3') return createS3Storage(options);
  if (driver === 'local') return createLocalStorage(options);
  return null;
}
/** Deletes a stored file without failing the request (a leftover file is harmless; the record is what counts). */
export async function removeQuietly(storage, key) {
  try {
    await storage?.remove(key);
  } catch (error) {
    logger.warn({ errorName: error?.name }, 'Could not delete an uploaded file');
  }
}
