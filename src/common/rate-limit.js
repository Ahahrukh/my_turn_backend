import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { env } from '../config/env.js';
import { ApiError } from './errors.js';

const sameSecret = (given, expected) => {
  const a = Buffer.from(String(given ?? '')),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};
/**
 * The address a request is limited by. The web app's server-side proxy calls the API from one IP for every browser,
 * so it forwards the browser's address in X-Client-IP together with X-Proxy-Secret (= PROXY_SECRET). That header is
 * trusted only when the secret matches; every other caller is keyed by req.ip (see TRUST_PROXY). IPv6 is grouped by /56.
 */
function clientIp(req) {
  const forwarded = req.get('x-client-ip')?.trim();
  if (env.PROXY_SECRET && forwarded && isIP(forwarded) && sameSecret(req.get('x-proxy-secret'), env.PROXY_SECRET))
    return forwarded;
  return req.ip;
}
/** express-rate-limit with the API error envelope (`{ success: false, error: { code } }`) instead of its plain-text 429. */
export const limiter = ({
  windowMs,
  limit,
  code = 'RATE_LIMITED',
  message = 'Too many requests. Please try again in a few minutes.',
  key,
}) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: key ?? ((req) => ipKeyGenerator(clientIp(req))),
    handler: (_req, _res, next) => next(new ApiError(429, code, message)),
  });
