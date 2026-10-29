// Distance and time to reach a business from the customer's location. Google Routes API computeRoutes (driving,
// TRAFFIC_AWARE = live traffic) when GOOGLE_MAPS_SERVER_KEY is set; otherwise, or when Google fails or is slow, a
// straight-line estimate (estimateTravel). (The legacy Distance Matrix API can't be enabled on Google Cloud projects
// created after March 2025.) Points are `{ latitude, longitude }`. Results: `{ distanceMeters, travelMinutes,
// travelSource: 'google'|'estimate' }`.
import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';
import { now as clockNow } from '../../common/time.js';

const EARTH_RADIUS_M = 6371000;
/**
 * Estimate (spec 1.1b): road distance = straight-line distance × ROAD_FACTOR; its first CITY_KM are driven at
 * CITY_SPEED_KMH and the rest at HIGHWAY_SPEED_KMH.
 */
const ROAD_FACTOR = 1.3,
  CITY_KM = 10,
  CITY_SPEED_KMH = 20,
  HIGHWAY_SPEED_KMH = 60;
const GOOGLE_TIMEOUT_MS = 3000,
  CACHE_MS = 5 * 60000,
  CACHE_MAX_ENTRIES = 5000;
const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';

const radians = (degrees) => (degrees * Math.PI) / 180;
export function haversineMeters(a, b) {
  const dLat = radians(b.latitude - a.latitude),
    dLng = radians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}
/** Minutes driving `meters` at `kmh` (multiplied first, so whole kilometres give exact minutes). */
const minutesAt = (meters, kmh) => (meters * 60) / (kmh * 1000);
/**
 * Estimated minutes for `distanceMeters` of road: the first CITY_KM at CITY_SPEED_KMH, the rest at HIGHWAY_SPEED_KMH,
 * rounded up, at least 1. Examples: 1.4 km → 5 min; 78 km → 30 + 68 = 98 min; 2,460 km → 30 + 2,450 min ≈ 41 h.
 */
export function estimateMinutes(distanceMeters) {
  const city = Math.min(distanceMeters, CITY_KM * 1000);
  return Math.max(1, Math.ceil(minutesAt(city, CITY_SPEED_KMH) + minutesAt(distanceMeters - city, HIGHWAY_SPEED_KMH)));
}
/** The straight-line estimate: road distance = haversine × ROAD_FACTOR, time = estimateMinutes. */
export function estimateTravel(origin, destination) {
  const distanceMeters = Math.round(haversineMeters(origin, destination) * ROAD_FACTOR);
  return { distanceMeters, travelMinutes: estimateMinutes(distanceMeters), travelSource: 'estimate' };
}
/** A business's GeoJSON location as a point, or null. */
const pointOf = (location) =>
  location?.coordinates?.length === 2
    ? { longitude: location.coordinates[0], latitude: location.coordinates[1] }
    : null;
// Origins are rounded to 3 decimals (about 100 m), so a customer polling from roughly the same place hits the cache.
const cacheKey = (origin, businessId) => `${origin.latitude.toFixed(3)},${origin.longitude.toFixed(3)}|${businessId}`;

/**
 * `travelFor(origin, business)` → travel fields (plus `travelComputedAt`), or null without an origin or a business
 * location. Google answers are cached for CACHE_MS per (rounded origin, business); estimates are not cached.
 * `fetch`, `key` and `timeoutMs` are injectable for tests.
 */
export function createTravel({
  key = env.GOOGLE_MAPS_SERVER_KEY,
  fetch = globalThis.fetch,
  timeoutMs = GOOGLE_TIMEOUT_MS,
} = {}) {
  const cache = new Map();
  async function google(origin, destination) {
    const waypoint = (point) => ({ location: { latLng: { latitude: point.latitude, longitude: point.longitude } } });
    const response = await fetch(ROUTES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters',
      },
      body: JSON.stringify({
        origin: waypoint(origin),
        destination: waypoint(destination),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        units: 'METRIC',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Routes API HTTP ${response.status}`);
    const route = (await response.json())?.routes?.[0];
    // `duration` is a protobuf Duration string such as "742s"; it already includes live traffic with TRAFFIC_AWARE.
    const seconds = Number.parseFloat(String(route?.duration ?? '').replace(/s$/, ''));
    if (!route || !Number.isFinite(seconds) || !Number.isFinite(route.distanceMeters))
      throw new Error('Routes API returned no route');
    return {
      distanceMeters: route.distanceMeters,
      travelMinutes: Math.max(1, Math.ceil(seconds / 60)),
      travelSource: 'google',
    };
  }
  async function travelFor(origin, business) {
    const destination = pointOf(business?.location);
    if (!origin || !destination) return null;
    const at = clockNow();
    if (!key) return { ...estimateTravel(origin, destination), travelComputedAt: at };
    const id = cacheKey(origin, business._id),
      hit = cache.get(id);
    if (hit && hit.expiresAt > at.getTime()) return { ...hit.value, travelComputedAt: at };
    try {
      const value = await google(origin, destination);
      if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(id, { value, expiresAt: at.getTime() + CACHE_MS });
      return { ...value, travelComputedAt: at };
    } catch (error) {
      logger.warn(
        { errorName: error?.name, message: error?.message },
        'Travel time from Google failed; using an estimate',
      );
      return { ...estimateTravel(origin, destination), travelComputedAt: at };
    }
  }
  return { travelFor };
}
