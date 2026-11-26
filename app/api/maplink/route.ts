import { NextResponse } from 'next/server';

/**
 * Follow a Google Maps short link — maps.app.goo.gl/… — to the full address,
 * which is where the coordinates are. Friends paste these into chat far more
 * often than coordinates, and a browser cannot follow the redirect itself.
 *
 * This is a server fetching a URL somebody handed it, so it is fenced in hard:
 * https only, Google's own hosts only — at every hop, not just the first — a
 * handful of hops at most, a short timeout, and the body is never read. All it
 * ever returns is where the redirects ended up.
 */

const ALLOWED = [
  /^maps\.app\.goo\.gl$/,
  /^goo\.gl$/,
  /^g\.co$/,
  /^(www\.|maps\.)?google\.com$/,
  /^(www\.|maps\.)?google\.co\.th$/,
];

const allowed = (u: URL) => u.protocol === 'https:' && ALLOWED.some((re) => re.test(u.hostname.toLowerCase()));

const MAX_HOPS = 6;

export async function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get('u') ?? '';

  let current: URL;
  try {
    current = new URL(raw);
  } catch {
    return NextResponse.json({ error: 'not a link' }, { status: 400 });
  }
  if (!allowed(current)) return NextResponse.json({ error: 'not a Google Maps link' }, { status: 400 });

  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let res: Response;
    try {
      res = await fetch(current, { redirect: 'manual', signal: controller.signal, cache: 'no-store' });
    } catch {
      clearTimeout(timer);
      return NextResponse.json({ error: 'could not reach Google' }, { status: 502 });
    }
    clearTimeout(timer);

    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        break;
      }
      // A cookie-consent stop carries the real destination in its query; take it
      // from there rather than fetching the consent page.
      if (next.hostname === 'consent.google.com') {
        const onward = next.searchParams.get('continue');
        try {
          const target = onward ? new URL(onward) : null;
          if (target && allowed(target)) current = target;
        } catch {
          /* keep what we had */
        }
        break;
      }
      // Off Google's hosts is where we stop.
      if (!allowed(next)) break;
      current = next;
      continue;
    }
    break;
  }

  return NextResponse.json(
    { url: current.toString() },
    { headers: { 'Cache-Control': 'public, max-age=86400' } },
  );
}
