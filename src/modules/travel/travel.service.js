// Distance and time to reach a business from the customer's location. Google Distance Matrix (driving, departure now,
// live traffic) when GOOGLE_MAPS_SERVER_KEY is set; otherwise, or when Google fails or is slow, a straight-line estimate.
// Points are `{ latitude, longitude }`. Results: `{ distanceMeters, travelMinutes, travelSource: 'google'|'estimate' }`.
import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';
import { now as clockNow } from '../../common/time.js';

const EARTH_RADIUS_M = 6371000;
/** Estimate: straight-line distance × ROAD_FACTOR, driven at CITY_SPEED_KMH. */
export const ROAD_FACTOR = 1.3, CITY_SPEED_KMH = 20;
export const GOOGLE_TIMEOUT_MS = 3000, CACHE_MS = 5 * 60000, CACHE_MAX_ENTRIES = 5000;
const DISTANCE_MATRIX_URL = 'https://maps.googleapis.com/maps/api/distancematrix/json';

const radians = degrees => degrees * Math.PI / 180;
export function haversineMeters(a, b) {
  const dLat = radians(b.latitude - a.latitude), dLng = radians(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}
export function estimateTravel(origin, destination) {
  const distanceMeters = Math.round(haversineMeters(origin, destination) * ROAD_FACTOR);
  return { distanceMeters, travelMinutes: Math.max(1, Math.ceil(distanceMeters / (CITY_SPEED_KMH * 1000 / 60))), travelSource: 'estimate' };
}
/** A business's GeoJSON location as a point, or null. */
export const pointOf = location => (location?.coordinates?.length === 2 ? { longitude: location.coordinates[0], latitude: location.coordinates[1] } : null);
// Origins are rounded to 3 decimals (about 100 m), so a customer polling from roughly the same place hits the cache.
const cacheKey = (origin, businessId) => `${origin.latitude.toFixed(3)},${origin.longitude.toFixed(3)}|${businessId}`;

/**
 * `travelFor(origin, business)` → travel fields (plus `travelComputedAt`), or null without an origin or a business
 * location. Google answers are cached for CACHE_MS per (rounded origin, business); estimates are not cached.
 * `fetch`, `key` and `timeoutMs` are injectable for tests.
 */
export function createTravel({ key = env.GOOGLE_MAPS_SERVER_KEY, fetch = globalThis.fetch, timeoutMs = GOOGLE_TIMEOUT_MS } = {}) {
  const cache = new Map();
  async function google(origin, destination) {
    const url = new URL(DISTANCE_MATRIX_URL);
    url.search = new URLSearchParams({ origins: `${origin.latitude},${origin.longitude}`, destinations: `${destination.latitude},${destination.longitude}`, mode: 'driving', departure_time: 'now', units: 'metric', key }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`Distance Matrix HTTP ${response.status}`);
    const body = await response.json();
    const element = body?.rows?.[0]?.elements?.[0];
    if (body?.status !== 'OK' || element?.status !== 'OK') throw new Error(`Distance Matrix status ${body?.status}/${element?.status}`);
    const seconds = element.duration_in_traffic?.value ?? element.duration?.value;
    return { distanceMeters: element.distance.value, travelMinutes: Math.max(1, Math.ceil(seconds / 60)), travelSource: 'google' };
  }
  async function travelFor(origin, business) {
    const destination = pointOf(business?.location);
    if (!origin || !destination) return null;
    const at = clockNow();
    if (!key) return { ...estimateTravel(origin, destination), travelComputedAt: at };
    const id = cacheKey(origin, business._id), hit = cache.get(id);
    if (hit && hit.expiresAt > at.getTime()) return { ...hit.value, travelComputedAt: at };
    try {
      const value = await google(origin, destination);
      if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(id, { value, expiresAt: at.getTime() + CACHE_MS });
      return { ...value, travelComputedAt: at };
    } catch (error) {
      logger.warn({ errorName: error?.name, message: error?.message }, 'Travel time from Google failed; using an estimate');
      return { ...estimateTravel(origin, destination), travelComputedAt: at };
    }
  }
  return { travelFor, clearCache: () => cache.clear() };
}
