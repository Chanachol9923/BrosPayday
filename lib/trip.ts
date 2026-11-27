import type { FuelSettings, Trip, TripDay, TripStop } from './types';
import { uid } from './format';
import { decode as decodePlusCode, findPlusCode } from './pluscode';

/**
 * The road trip, as data. Everything here is pure — no map, no network — so the
 * parts that decide what a trip costs can be proven the same way the split is.
 */

/** Used when an event never set its own numbers. Easy to change, never stored. */
export const DEFAULT_KM_PER_LITRE = 12;
/** Thirty-five baht a litre, in satang. A starting point to edit, not a quote. */
export const DEFAULT_PRICE_PER_LITRE = 3500;

export function emptyTrip(): Trip {
  return { days: [], fuel: { kmPerLitre: null, pricePerLitre: null, expenseId: null } };
}

/** Whether there is anything on this trip worth keeping. */
export function tripHasStops(trip: Trip | undefined | null): boolean {
  return !!trip && trip.days.some((d) => d.stops.length > 0);
}

/** "Day 2" — or "Day 2 · Khao Yai" when it has a title. Days are numbered by position. */
export function dayTitle(trip: Trip, dayId: string): string {
  const index = trip.days.findIndex((d) => d.id === dayId);
  const day = trip.days[index];
  if (!day) return 'Day';
  const label = day.label.trim();
  return label ? `Day ${index + 1} · ${label}` : `Day ${index + 1}`;
}

/* ── editing ──────────────────────────────────────────────────────── */

/** The id can be chosen by the caller, so it knows which day it made before React does. */
export function addDay(trip: Trip, id: string = uid()): { trip: Trip; dayId: string } {
  const day: TripDay = { id, label: '', stops: [] };
  return { trip: { ...trip, days: [...trip.days, day] }, dayId: day.id };
}

/**
 * Put a place on a day. With no day given, or no days yet, it goes on the first
 * day — which is created on the spot. A trip only gets its first row in the
 * database when somebody actually adds a place to it.
 */
export function addStop(
  trip: Trip,
  dayId: string | null,
  place: { name: string; lat: number; lng: number; note?: string },
  id: string = uid(),
): { trip: Trip; dayId: string; stopId: string } {
  let next = trip;
  let target = dayId && trip.days.some((d) => d.id === dayId) ? dayId : (trip.days[0]?.id ?? null);

  if (!target) {
    const made = addDay(next);
    next = made.trip;
    target = made.dayId;
  }

  const stop: TripStop = {
    id,
    name: place.name.trim() || PLACEHOLDER_NAME,
    lat: place.lat,
    lng: place.lng,
    note: place.note ?? '',
  };

  return {
    trip: {
      ...next,
      days: next.days.map((d) => (d.id === target ? { ...d, stops: [...d.stops, stop] } : d)),
    },
    dayId: target,
    stopId: stop.id,
  };
}

/** What a place is called until somebody — or the map — gives it a name. */
export const PLACEHOLDER_NAME = 'Pinned place';

/** Name a place only if it still has the stand-in name, so a typed name always wins. */
export function nameIfUnnamed(trip: Trip, stopId: string, name: string): Trip {
  const stop = trip.days.flatMap((d) => d.stops).find((s) => s.id === stopId);
  if (!stop || stop.name !== PLACEHOLDER_NAME || !name.trim()) return trip;
  return updateStop(trip, stopId, { name: name.trim() });
}

export function removeStop(trip: Trip, stopId: string): Trip {
  return {
    ...trip,
    days: trip.days.map((d) => ({ ...d, stops: d.stops.filter((s) => s.id !== stopId) })),
  };
}

export function updateStop(trip: Trip, stopId: string, patch: Partial<Omit<TripStop, 'id'>>): Trip {
  return {
    ...trip,
    days: trip.days.map((d) => ({
      ...d,
      stops: d.stops.map((s) => (s.id === stopId ? { ...s, ...patch } : s)),
    })),
  };
}

/** Removing a day takes its stops with it; the UI asks first when there are any. */
export function removeDay(trip: Trip, dayId: string): Trip {
  return { ...trip, days: trip.days.filter((d) => d.id !== dayId) };
}

export function renameDay(trip: Trip, dayId: string, label: string): Trip {
  return { ...trip, days: trip.days.map((d) => (d.id === dayId ? { ...d, label } : d)) };
}

/**
 * Move a stop to a position on a day — the same day for a reorder, another day
 * for a move. The index is where it lands in the destination after removal, and
 * is clamped, so a stale drag can never lose a stop or duplicate one.
 */
export function moveStop(trip: Trip, stopId: string, toDayId: string, toIndex: number): Trip {
  const from = trip.days.find((d) => d.stops.some((s) => s.id === stopId));
  const stop = from?.stops.find((s) => s.id === stopId);
  if (!from || !stop || !trip.days.some((d) => d.id === toDayId)) return trip;

  const without = trip.days.map((d) => ({ ...d, stops: d.stops.filter((s) => s.id !== stopId) }));
  return {
    ...trip,
    days: without.map((d) => {
      if (d.id !== toDayId) return d;
      const at = Math.max(0, Math.min(d.stops.length, Math.round(toIndex)));
      return { ...d, stops: [...d.stops.slice(0, at), stop, ...d.stops.slice(at)] };
    }),
  };
}

export function setFuel(trip: Trip, patch: Partial<FuelSettings>): Trip {
  return { ...trip, fuel: { ...trip.fuel, ...patch } };
}

/** Every stop on the trip, in driving order, with the day it belongs to. */
export function allStops(trip: Trip): { stop: TripStop; dayId: string; dayIndex: number; index: number }[] {
  return trip.days.flatMap((d, dayIndex) =>
    d.stops.map((stop, index) => ({ stop, dayId: d.id, dayIndex, index })),
  );
}

/* ── distance ─────────────────────────────────────────────────────── */

type LatLng = { lat: number; lng: number };

const EARTH_RADIUS_M = 6_371_008.8;

/** Straight-line distance over the earth's surface, in metres. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Straight-line length of a path through these points, in order. */
export function pathMeters(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineMeters(points[i - 1], points[i]);
  return total;
}

/**
 * Where a road passes each of these points, as indexes into the road. One road
 * drawn through several places has no breaks in it; these are where it can be
 * cut so each piece is drawn on its own. Searching only forward from the last
 * cut keeps a road that comes back past a place (there and back again) from
 * being cut at the return instead of the arrival. An empty road gives no cuts.
 */
export function pathCuts(path: [number, number][], points: LatLng[]): number[] {
  if (path.length === 0) return [];
  const cuts: number[] = [];
  let from = 0;
  for (const p of points) {
    // Squared distance on a flat map, stretched for latitude: enough to tell
    // which road point is nearest, and far cheaper than haversine on every one.
    const k = Math.cos((p.lat * Math.PI) / 180);
    let best = from;
    let bestD = Infinity;
    for (let i = from; i < path.length; i++) {
      const dy = path[i][0] - p.lat;
      const dx = (path[i][1] - p.lng) * k;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    cuts.push(best);
    from = best;
  }
  return cuts;
}

/**
 * Runs of the same day in a list of places, as inclusive [from, to] indexes:
 * places from days 1, 1, 2, 3, 3 are three runs. Measuring across days draws
 * each run in its own day's colour.
 */
export function runsByDay(dayIndexes: number[]): { dayIndex: number; from: number; to: number }[] {
  const runs: { dayIndex: number; from: number; to: number }[] = [];
  dayIndexes.forEach((dayIndex, i) => {
    const last = runs[runs.length - 1];
    if (last && last.dayIndex === dayIndex) last.to = i;
    else runs.push({ dayIndex, from: i, to: i });
  });
  return runs;
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters < 950) return `${Math.round(meters / 10) * 10} m`;
  const km = meters / 1000;
  return km < 100 ? `${km.toFixed(1)} km` : `${Math.round(km).toLocaleString('en-US')} km`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/* ── fuel ─────────────────────────────────────────────────────────── */

export type FuelEstimate = {
  litres: number;
  /** Minor units, rounded to the nearest one — the figure that becomes an expense. */
  cost: number;
};

/**
 * What it costs to drive this far. Litres stay fractional for display; the cost
 * is rounded once, at the end, so the expense it becomes is an exact integer like
 * every other amount in the app.
 *
 * `step` is what to round to, in minor units — 100 rounds to whole baht. It is an
 * estimate from a distance and a guess at the car's thirst, and ฿548.26 claims a
 * precision nobody has; ฿548 does not. Pass 1 to keep every satang.
 */
export function fuelEstimate(
  meters: number,
  kmPerLitre: number,
  pricePerLitre: number,
  step = 1,
): FuelEstimate | null {
  if (!Number.isFinite(meters) || meters < 0) return null;
  if (!Number.isFinite(kmPerLitre) || kmPerLitre <= 0) return null;
  if (!Number.isFinite(pricePerLitre) || pricePerLitre < 0) return null;
  const unit = Number.isFinite(step) && step >= 1 ? Math.round(step) : 1;
  const litres = meters / 1000 / kmPerLitre;
  return { litres, cost: Math.round((litres * pricePerLitre) / unit) * unit };
}

/* ── places people paste in ───────────────────────────────────────── */

export type MapInput =
  | { kind: 'coords'; lat: number; lng: number; name?: string }
  | { kind: 'shortlink'; url: string }
  /** A short plus code: complete it from the town written after it. */
  | { kind: 'pluscode'; code: string; locality: string }
  | { kind: 'query'; q: string };

const validLatLng = (lat: number, lng: number) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
  !(lat === 0 && lng === 0);

/** Short links that only say where they lead once followed. */
const SHORT_HOSTS = new Set(['maps.app.goo.gl', 'goo.gl', 'g.co']);

/**
 * Turn whatever was typed or pasted into something the map can use: raw
 * coordinates, a Google Maps link in any of the shapes it comes in, a short link
 * that still needs following, or plain text to search for.
 */
export function parseMapInput(raw: string): MapInput | null {
  const text = raw.trim();
  if (!text) return null;

  // A plus code, as Google Maps shows under every place: "67P9+HV สาริกา นครนายก".
  // Many small places are on Google and nowhere else, and this is the part of a
  // Google listing anyone can copy.
  const plus = findPlusCode(text);
  if (plus?.kind === 'full') {
    const at = decodePlusCode(plus.code);
    if (at) return { kind: 'coords', lat: at.lat, lng: at.lng };
  }
  if (plus?.kind === 'short') return { kind: 'pluscode', code: plus.code, locality: plus.locality };

  // "13.7563, 100.5018" — and the same with no space, or a semicolon
  const pair = text.match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,;]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (pair) {
    const lat = Number(pair[1]);
    const lng = Number(pair[2]);
    if (validLatLng(lat, lng)) return { kind: 'coords', lat, lng };
  }

  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  if (!url || !/^https?:$/.test(url.protocol)) return { kind: 'query', q: text };

  const host = url.hostname.toLowerCase();
  if (SHORT_HOSTS.has(host)) return { kind: 'shortlink', url: url.toString() };

  const coords = coordsFromGoogleUrl(url);
  if (coords) return { kind: 'coords', ...coords };

  // A link with a search in it but no coordinates: search for the words.
  const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? url.searchParams.get('destination');
  if (q && q.trim()) return { kind: 'query', q: q.trim() };

  const place = placeNameFromPath(url.pathname);
  if (place) return { kind: 'query', q: place };

  return null;
}

/** The place name in "/maps/place/Central+World/@13.74,100.53,17z". */
function placeNameFromPath(pathname: string): string | undefined {
  const m = pathname.match(/\/place\/([^/]+)/);
  if (!m) return undefined;
  try {
    const name = decodeURIComponent(m[1].replace(/\+/g, ' ')).trim();
    return name && !/^-?\d/.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

export function coordsFromGoogleUrl(url: URL): { lat: number; lng: number; name?: string } | null {
  const name = placeNameFromPath(url.pathname);
  const whole = decodeURIComponent(url.pathname + url.search + url.hash);

  // The marker itself: "!3d13.7466!4d100.5393". More exact than the camera, so first.
  const pin = whole.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (pin && validLatLng(Number(pin[1]), Number(pin[2]))) {
    return { lat: Number(pin[1]), lng: Number(pin[2]), name };
  }

  // Coordinates given as the query: ?q=13.74,100.53 and its relatives.
  for (const key of ['q', 'query', 'll', 'destination', 'daddr', 'center']) {
    const v = url.searchParams.get(key);
    const m = v?.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m && validLatLng(Number(m[1]), Number(m[2]))) {
      return { lat: Number(m[1]), lng: Number(m[2]), name };
    }
  }

  // Where the camera was: "/@13.7466,100.5393,17z". Last, because it is only near.
  const at = whole.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (at && validLatLng(Number(at[1]), Number(at[2]))) {
    return { lat: Number(at[1]), lng: Number(at[2]), name };
  }

  return null;
}

/* ── handing the drive to a navigation app ────────────────────────── */

/** Google Maps takes an origin, a destination and at most this many stops between. */
export const MAX_WAYPOINTS = 9;

/**
 * A link that opens the day in Google Maps with directions, ready to drive.
 * Longer days are cut to the stops Google will take; the caller says so.
 */
export function directionsUrl(stops: LatLng[]): string | null {
  if (stops.length === 0) return null;
  const fmt = (p: LatLng) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;

  if (stops.length === 1) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fmt(stops[0]))}`;
  }

  const origin = stops[0];
  const destination = stops[stops.length - 1];
  const middle = stops.slice(1, -1).slice(0, MAX_WAYPOINTS);
  const params = new URLSearchParams({
    api: '1',
    travelmode: 'driving',
    origin: fmt(origin),
    destination: fmt(destination),
  });
  if (middle.length > 0) params.set('waypoints', middle.map(fmt).join('|'));
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/* ── from database rows ───────────────────────────────────────────── */

export type TripDayRow = { id: string; label: string | null };
export type TripStopRow = {
  id: string;
  day_id: string;
  name: string | null;
  lat: number | string;
  lng: number | string;
  note: string | null;
};

/**
 * Fold rows — already in sort order — back into a trip. Shared by the signed-in
 * loader and the share-link reader so the two cannot assemble a trip differently.
 * A stop pointing at a day that is not in the list is dropped rather than shown
 * floating on no day at all.
 */
export function tripFromRows(
  days: TripDayRow[],
  stops: TripStopRow[],
  fuel: { kmPerLitre?: number | string | null; pricePerLitre?: number | string | null; expenseId?: string | null },
): Trip {
  const num = (v: number | string | null | undefined) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  return {
    days: days.map((d) => ({
      id: d.id,
      label: d.label ?? '',
      stops: stops
        .filter((s) => s.day_id === d.id)
        .map((s) => ({
          id: s.id,
          name: s.name ?? '',
          lat: Number(s.lat),
          lng: Number(s.lng),
          note: s.note ?? '',
        }))
        .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng)),
    })),
    fuel: {
      kmPerLitre: num(fuel.kmPerLitre),
      pricePerLitre: num(fuel.pricePerLitre),
      expenseId: fuel.expenseId ?? null,
    },
  };
}

/* ── one day carries on from the last ────────────────────────────── */

/** Closer than this to the day's first stop, and the carry-over is the same place. */
const SAME_PLACE_M = 150;

/**
 * Where each day's driving starts from, if not from its own first stop: the last
 * place of the most recent day before it that had any. On a road trip Day 2 sets
 * off from wherever Day 1 ended — the hotel — and that drive has to be counted
 * somewhere, or the fuel comes out short. Null for the first day, for an empty
 * day, and when the day already begins at that same place.
 */
export function dayOrigins(trip: Trip): (TripStop | null)[] {
  let previous: TripStop | null = null;
  return trip.days.map((day) => {
    let origin: TripStop | null = null;
    if (previous && day.stops.length > 0 && haversineMeters(previous, day.stops[0]) > SAME_PLACE_M) {
      origin = previous;
    }
    if (day.stops.length > 0) previous = day.stops[day.stops.length - 1];
    return origin;
  });
}

/** The points a day is driven through: where it sets off from, then its own stops. */
export function dayRoutePoints(day: TripDay, origin: TripStop | null): TripStop[] {
  return origin ? [origin, ...day.stops] : day.stops;
}

/* ── places you have used before ──────────────────────────────────── */

/** A place remembered from an earlier add — on this trip, another trip, or this device. */
export type KnownPlace = {
  name: string;
  lat: number;
  lng: number;
  /** When it was last used, ms. */
  at: number;
  /** Which event it came from, when it came from one. */
  from?: string;
};

/**
 * Two places are the same if they have the same name within about ten metres.
 * Name and position both: two branches of the same chain are different places,
 * and a renamed pin at the same spot is a different entry somebody chose.
 */
export function placeKey(p: { name: string; lat: number; lng: number }): string {
  return `${p.name.trim().toLowerCase()}|${p.lat.toFixed(4)}|${p.lng.toFixed(4)}`;
}

/**
 * The places already on this trip, each once, labelled with where it first
 * appears — "Day 1 · 3" — so the hotel can go back on tomorrow with one tap.
 */
export function placesOnTrip(trip: Trip): { stop: TripStop; label: string }[] {
  const seen = new Set<string>();
  const out: { stop: TripStop; label: string }[] = [];
  trip.days.forEach((day, d) =>
    day.stops.forEach((stop, i) => {
      const key = placeKey(stop);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ stop, label: `Day ${d + 1} · ${i + 1}` });
    }),
  );
  return out;
}

/**
 * Recently used places, newest first, each once: whatever the sources say,
 * minus what is already on this trip (that has its own list) and minus what
 * somebody has asked to forget.
 */
export function recentPlaces(
  sources: readonly KnownPlace[],
  exclude: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
  limit = 12,
): KnownPlace[] {
  const newest = new Map<string, KnownPlace>();
  for (const p of sources) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || !p.name.trim()) continue;
    const key = placeKey(p);
    if (exclude.has(key) || hidden.has(key)) continue;
    const had = newest.get(key);
    if (!had || p.at > had.at) newest.set(key, p);
  }
  return [...newest.values()].sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Put a place at the front of the remembered list, keeping it short. */
export function rememberPlace(list: readonly KnownPlace[], place: KnownPlace, max = 40): KnownPlace[] {
  const key = placeKey(place);
  return [place, ...list.filter((p) => placeKey(p) !== key)].slice(0, max);
}

/**
 * Remembered places whose name matches what is being typed. Spaces are
 * ignored on both sides, since Thai names are written with or without them.
 */
export function matchPlaces<T extends { name: string }>(list: readonly T[], q: string, limit = 5): T[] {
  const needle = q.trim().toLowerCase().replace(/\s+/g, '');
  if (needle.length < 1) return [];
  return list.filter((p) => p.name.toLowerCase().replace(/\s+/g, '').includes(needle)).slice(0, limit);
}
