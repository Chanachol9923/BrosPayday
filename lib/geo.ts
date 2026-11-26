'use client';

/**
 * Talking to the free OpenStreetMap services: road routes from OSRM, place search
 * from Photon, a name for a tapped point from Nominatim.
 *
 * All three are community-run and ask to be treated gently — OSRM's and
 * Nominatim's public servers allow about one request a second, and Nominatim
 * forbids search-as-you-type outright. So routes go through a queue that keeps
 * that pace and remembers every answer, typing goes to Photon (which is built
 * for it), and Nominatim is only asked once, when somebody taps the map.
 */

export type LatLng = { lat: number; lng: number };

export type Route = {
  /** The line to draw, as [lat, lng] pairs. */
  path: [number, number][];
  /** Metres and seconds for each leg — from stop i to stop i + 1. */
  legs: { meters: number; seconds: number }[];
  meters: number;
  seconds: number;
};

/* ── never wait forever ───────────────────────────────────────────── */

/**
 * Every request gets a deadline. These are free community servers; one that
 * stops answering must cost a few seconds, not leave the add button waiting
 * forever and every request queued behind it stuck too.
 */
function deadline(ms: number, outer?: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  outer?.addEventListener('abort', () => controller.abort(), { once: true });
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return controller.signal;
}

/* ── a polite queue ───────────────────────────────────────────────── */

const GAP_MS = 1100;
let lastCall = 0;
let chain: Promise<unknown> = Promise.resolve();

/** Run network calls one at a time, at least a second apart. */
function paced<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const wait = lastCall + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    return task();
  });
  chain = run.catch(() => undefined);
  return run;
}

/* ── road routes ──────────────────────────────────────────────────── */

const ROUTE_CACHE_KEY = 'brospayday.routes.v1';
const memo = new Map<string, Route>();
const inFlight = new Map<string, Promise<Route | null>>();

function routeKey(points: LatLng[]): string {
  return points.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
}

function readCache(key: string): Route | null {
  if (memo.has(key)) return memo.get(key)!;
  try {
    const all = JSON.parse(sessionStorage.getItem(ROUTE_CACHE_KEY) ?? '{}') as Record<string, Route>;
    if (all[key]) {
      memo.set(key, all[key]);
      return all[key];
    }
  } catch {
    /* a private window or a full quota — the memory cache still works */
  }
  return null;
}

function writeCache(key: string, route: Route) {
  memo.set(key, route);
  try {
    const all = JSON.parse(sessionStorage.getItem(ROUTE_CACHE_KEY) ?? '{}') as Record<string, Route>;
    all[key] = route;
    const keys = Object.keys(all);
    // keep the newest few dozen; a route geometry can be tens of kilobytes
    for (const k of keys.slice(0, Math.max(0, keys.length - 40))) delete all[k];
    sessionStorage.setItem(ROUTE_CACHE_KEY, JSON.stringify(all));
  } catch {
    /* as above */
  }
}

/** A route already known, without asking anyone. */
export function cachedRoute(points: LatLng[]): Route | null {
  return points.length < 2 ? null : readCache(routeKey(points));
}

/**
 * The driving route through these points, in order. Null when there is no road
 * between them or the service could not be reached — the caller then falls back
 * to straight lines and says so, rather than showing a wrong number as a right one.
 */
export function drivingRoute(points: LatLng[]): Promise<Route | null> {
  if (points.length < 2) return Promise.resolve(null);
  const key = routeKey(points);
  const hit = readCache(key);
  if (hit) return Promise.resolve(hit);
  const pending = inFlight.get(key);
  if (pending) return pending;

  const job = paced(async () => {
    try {
      const res = await fetch(
        `https://router.project-osrm.org/route/v1/driving/${key}?overview=full&geometries=geojson&steps=false`,
        { signal: deadline(12000) },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as {
        code: string;
        routes?: {
          distance: number;
          duration: number;
          geometry: { coordinates: [number, number][] };
          legs: { distance: number; duration: number }[];
        }[];
      };
      const r = body.code === 'Ok' ? body.routes?.[0] : undefined;
      if (!r) return null;
      const route: Route = {
        path: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
        legs: r.legs.map((l) => ({ meters: l.distance, seconds: l.duration })),
        meters: r.distance,
        seconds: r.duration,
      };
      writeCache(key, route);
      return route;
    } catch {
      return null;
    } finally {
      inFlight.delete(key);
    }
  });

  inFlight.set(key, job);
  return job;
}

/* ── finding places ───────────────────────────────────────────────── */

export type Place = {
  id: string;
  name: string;
  /** The district, province, country — whatever tells two Central Worlds apart. */
  detail: string;
  lat: number;
  lng: number;
};

/**
 * Search as you type. Biased towards where the map is looking, so "7-Eleven"
 * finds the one down the road rather than one in another country.
 */
export async function searchPlaces(q: string, near: LatLng | null, signal?: AbortSignal): Promise<Place[]> {
  const query = q.trim();
  if (query.length < 2) return [];

  const params = new URLSearchParams({ q: query, limit: '7' });
  if (near) {
    params.set('lat', near.lat.toFixed(4));
    params.set('lon', near.lng.toFixed(4));
  }

  const res = await fetch(`https://photon.komoot.io/api/?${params}`, { signal: deadline(8000, signal) });
  if (!res.ok) throw new Error('search failed');
  const body = (await res.json()) as {
    features: {
      geometry: { coordinates: [number, number] };
      properties: Record<string, string | undefined>;
    }[];
  };

  const seen = new Set<string>();
  return body.features
    .map((f, i) => {
      const p = f.properties;
      const name = p.name || [p.housenumber, p.street].filter(Boolean).join(' ') || p.city || p.state || '';
      const detail = [p.district, p.city ?? p.county, p.state, p.country]
        .filter((x) => x && x !== name)
        .filter((x, j, all) => all.indexOf(x) === j)
        .join(', ');
      return {
        id: `${p.osm_type ?? ''}${p.osm_id ?? i}`,
        name,
        detail,
        lat: f.geometry.coordinates[1],
        lng: f.geometry.coordinates[0],
      };
    })
    .filter((pl) => {
      if (!pl.name) return false;
      const key = `${pl.name}|${pl.lat.toFixed(3)}|${pl.lng.toFixed(3)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** A name for a point somebody tapped. One request, made only when they tap. */
export function nameForPoint(point: LatLng): Promise<string | null> {
  return paced(async () => {
    try {
      const params = new URLSearchParams({
        format: 'jsonv2',
        lat: point.lat.toFixed(6),
        lon: point.lng.toFixed(6),
        zoom: '17',
        'accept-language': 'th,en',
      });
      const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params}`, { signal: deadline(7000) });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        name?: string;
        display_name?: string;
        address?: Record<string, string>;
      };
      if (body.name) return body.name;
      const a = body.address ?? {};
      const first =
        a.amenity || a.tourism || a.shop || a.building || a.road || a.suburb || a.village || a.town || a.city;
      return first || body.display_name?.split(',')[0]?.trim() || null;
    } catch {
      return null;
    }
  });
}

/**
 * Follow a maps.app.goo.gl short link to the full Google Maps address. The
 * browser cannot do this itself — the redirect is cross-origin — so a small
 * route on our own server follows it, and only for Google's own hosts.
 */
export async function expandShortLink(url: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/maplink?u=${encodeURIComponent(url)}`, { signal: deadline(15000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { url?: string };
    return body.url ?? null;
  } catch {
    return null;
  }
}
