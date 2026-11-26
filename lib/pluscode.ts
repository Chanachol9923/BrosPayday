/**
 * Plus codes — Open Location Codes — the "67P9+HV Sarika, Nakhon Nayok" that
 * Google Maps shows on every place, including the small homestays and shops that
 * OpenStreetMap has never heard of. Decoding one needs no service at all; a short
 * code needs only a rough idea of where it is, which the town after it gives.
 *
 * Implements the published specification:
 * https://github.com/google/open-location-code/blob/main/docs/specification.md
 */

const ALPHABET = '23456789CFGHJMPQRVWX';
const SEPARATOR = '+';
const SEPARATOR_AT = 8;
const PADDING = '0';
/** Degrees per digit for the five letter pairs. */
const PAIR_RESOLUTIONS = [20.0, 1.0, 0.05, 0.0025, 0.000125];
const GRID_ROWS = 5;
const GRID_COLS = 4;

const valueOf = (c: string) => ALPHABET.indexOf(c);

export type PlusCodeInput =
  | { kind: 'full'; code: string }
  | { kind: 'short'; code: string; locality: string };

/**
 * Find a plus code at the start of some text: "7P6367P9+HV" on its own, or
 * "67P9+HV สาริกา อำเภอเมืองนครนายก" with the town after it.
 */
export function findPlusCode(text: string): PlusCodeInput | null {
  const m = text.trim().match(/^([23456789CFGHJMPQRVWX0]{2,8}\+[23456789CFGHJMPQRVWX]{0,3})(?:[\s,]+(.*))?$/i);
  if (!m) return null;
  const code = m[1].toUpperCase();
  if (!isValid(code)) return null;
  if (isFull(code)) return { kind: 'full', code };
  const locality = (m[2] ?? '').trim();
  return locality ? { kind: 'short', code, locality } : null;
}

export function isValid(code: string): boolean {
  const sep = code.indexOf(SEPARATOR);
  if (sep === -1 || sep !== code.lastIndexOf(SEPARATOR) || sep > SEPARATOR_AT || sep % 2 === 1) return false;
  // nothing before the "+" names nowhere in particular
  if (sep < 2) return false;
  const pad = code.indexOf(PADDING);
  if (pad !== -1) {
    // padding only in a full-length prefix, in pairs, and nothing after the "+"
    if (sep < SEPARATOR_AT || pad === 0) return false;
    const run = code.slice(pad, sep);
    if (!/^0+$/.test(run) || run.length % 2 === 1 || code.length > sep + 1) return false;
  }
  if (code.length - sep - 1 === 1) return false; // a single digit after "+" is never valid
  const digits = code.replace(SEPARATOR, '').replace(/0+/g, '');
  return [...digits].every((c) => valueOf(c) >= 0);
}

/** A full code says where it is on its own; a short one needs a town to anchor it. */
export function isFull(code: string): boolean {
  if (!isValid(code) || code.indexOf(SEPARATOR) !== SEPARATOR_AT) return false;
  // the first two digits must not reach past the poles or the antimeridian
  return valueOf(code[0]) * 20 < 180 && valueOf(code[1]) * 20 < 360;
}

/** The centre of the area a full code names. */
export function decode(code: string): { lat: number; lng: number } | null {
  if (!isFull(code)) return null;
  const digits = code.replace(SEPARATOR, '').replace(/0+$/, '').toUpperCase();

  let lat = -90;
  let lng = -180;
  let latSize = 0;
  let lngSize = 0;

  for (let i = 0; i < Math.min(digits.length, 10); i += 2) {
    const res = PAIR_RESOLUTIONS[i / 2];
    lat += valueOf(digits[i]) * res;
    lng += valueOf(digits[i + 1]) * res;
    latSize = res;
    lngSize = res;
  }
  // past ten digits, each one picks a cell of a 5 × 4 grid
  for (let i = 10; i < digits.length; i++) {
    latSize /= GRID_ROWS;
    lngSize /= GRID_COLS;
    const d = valueOf(digits[i]);
    lat += Math.floor(d / GRID_COLS) * latSize;
    lng += (d % GRID_COLS) * lngSize;
  }

  return { lat: lat + latSize / 2, lng: lng + lngSize / 2 };
}

/** The leading digits of the code for a point — enough to complete a short code. */
function encodePrefix(lat: number, lng: number, length: number): string {
  let la = Math.min(Math.max(lat, -90), 90 - 1e-10) + 90;
  let lo = (((lng + 180) % 360) + 360) % 360;
  let out = '';
  for (let i = 0; i < length / 2; i++) {
    const res = PAIR_RESOLUTIONS[i];
    const a = Math.floor(la / res);
    const b = Math.floor(lo / res);
    out += ALPHABET[a] + ALPHABET[b];
    la -= a * res;
    lo -= b * res;
  }
  return out;
}

/** The ten-digit code for a point — about a 14 m square. */
export function encode(lat: number, lng: number): string {
  const digits = encodePrefix(lat, lng, 10);
  return digits.slice(0, SEPARATOR_AT) + SEPARATOR + digits.slice(SEPARATOR_AT);
}

/**
 * Complete a short code using a nearby point — the town written after it — and
 * pick whichever full code lands nearest that point, as the specification says.
 */
export function recoverNearest(short: string, refLat: number, refLng: number): string | null {
  const code = short.toUpperCase();
  if (!isValid(code)) return null;
  if (isFull(code)) return code;

  const missing = SEPARATOR_AT - code.indexOf(SEPARATOR);
  const resolution = Math.pow(20, 2 - missing / 2);
  const half = resolution / 2;

  const full = encodePrefix(refLat, refLng, missing) + code;
  const centre = decode(full);
  if (!centre) return null;

  let { lat, lng } = centre;
  if (refLat + half < lat && lat - resolution >= -90) lat -= resolution;
  else if (refLat - half > lat && lat + resolution <= 90) lat += resolution;
  if (refLng + half < lng) lng -= resolution;
  else if (refLng - half > lng) lng += resolution;

  return encodePrefix(lat, lng, missing) + code;
}
