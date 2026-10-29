// Indian pincode lookup for address forms: `GET /geo/pincode/:pincode` fills the city (district) and state from the
// India Post directory (api.postalpincode.in, no key). Answers are cached in memory for a day; a pincode India Post does
// not know is 404 PINCODE_NOT_FOUND, and an outage or timeout is 502 GATEWAY_ERROR (the user types the city instead).
import { ApiError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { now as clockNow } from '../../common/time.js';

const PINCODE_URL = 'https://api.postalpincode.in/pincode/';
const TIMEOUT_MS = 4000,
  CACHE_MS = 24 * 60 * 60000,
  CACHE_MAX_ENTRIES = 20000;
export const PINCODE_PATTERN = /^[1-9]\d{5}$/;

/** `pincode(code)` → `{ pincode, city, district, state, area, offices[] }`. `fetch` and `timeoutMs` are injectable. */
export function createGeo({ fetch: doFetch = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const cache = new Map();
  const remember = (key, value) => {
    if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(key, { at: clockNow().getTime(), value });
    return value;
  };
  async function lookup(code) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(`${PINCODE_URL}${code}`, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const [result] = await response.json();
      const offices = result?.PostOffice ?? [];
      if (result?.Status !== 'Success' || !offices.length) return null;
      const [first] = offices;
      return {
        pincode: code,
        city: first.District,
        district: first.District,
        state: first.State,
        area: first.Name,
        offices: offices.map((office) => office.Name),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    async pincode(code) {
      const cached = cache.get(code);
      if (cached && clockNow().getTime() - cached.at < CACHE_MS) return cached.value;
      let found;
      try {
        found = await lookup(code);
      } catch (error) {
        logger.warn({ errorName: error?.name }, 'Pincode lookup failed');
        throw new ApiError(502, 'GATEWAY_ERROR', 'We could not look up this pincode right now. Please type your city.');
      }
      remember(code, found);
      if (!found) throw new ApiError(404, 'PINCODE_NOT_FOUND', 'We could not find this pincode. Please check it.');
      return found;
    },
  };
}
