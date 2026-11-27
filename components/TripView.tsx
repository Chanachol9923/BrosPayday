'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Trip, TripDay, TripStop } from '@/lib/types';
import { currencyOf } from '@/lib/types';
import { allocate } from '@/lib/split';
import { amountToInput, formatMoney, parseAmount, uid } from '@/lib/format';
import { hueForIndex } from '@/lib/colors';
import {
  DEFAULT_KM_PER_LITRE,
  DEFAULT_PRICE_PER_LITRE,
  MAX_WAYPOINTS,
  addDay,
  addStop,
  allStops,
  dayOrigins,
  dayRoutePoints,
  dayTitle,
  directionsUrl,
  formatDistance,
  formatDuration,
  fuelEstimate,
  haversineMeters,
  matchPlaces,
  moveStop,
  nameIfUnnamed,
  parseMapInput,
  placeKey,
  placesOnTrip,
  recentPlaces,
  rememberPlace,
  type KnownPlace,
  pathMeters,
  removeDay,
  removeStop,
  renameDay,
  setFuel,
  updateStop,
} from '@/lib/trip';
import {
  cachedRoute,
  drivingRoute,
  expandShortLink,
  nameForPoint,
  searchPlaces,
  type Place,
  type Route,
} from '@/lib/geo';
import { decode as decodePlusCode, recoverNearest } from '@/lib/pluscode';
import type { MapDay, MapStyle } from './TripMap';
import { Sheet } from './Sheet';
import {
  Fuel,
  Frame,
  Grip,
  Layers,
  Navigate,
  Pin,
  Plus,
  Route as RouteIcon,
  Ruler,
  Search,
  Expand,
  Chevron,
  Pencil,
  Clock,
  Swap,
  Trash,
  X,
} from './Icons';

const TripMap = dynamic(() => import('./TripMap'), {
  ssr: false,
  loading: () => <div className="tm-map tm-map-loading">Loading the map…</div>,
});

const STYLE_KEY = 'brospayday.mapStyle';
/** Places added on this device, newest first. */
const PLACES_KEY = 'brospayday.places.v1';
/** Places somebody asked the recent list to forget, by placeKey. */
const FORGOTTEN_KEY = 'brospayday.places.forgotten.v1';

/** "today", "yesterday", "3 days ago", then a date. */
function ago(at: number): string {
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (!Number.isFinite(days) || days < 0) return '';
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  return new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** One remembered place in the list under the search box. */
function PlaceRow({
  name,
  detail,
  kind,
  addLabel,
  onAdd,
  onForget,
}: {
  name: string;
  detail: string;
  kind: 'trip' | 'recent';
  addLabel: string;
  onAdd: () => void;
  onForget?: () => void;
}) {
  return (
    <div className="trip-result" role="option" aria-selected={false}>
      <button type="button" className="trip-result-hit" onClick={onAdd}>
        <span className={`trip-result-pin${kind === 'trip' ? ' on-trip' : ''}`}>
          {kind === 'trip' ? <Pin size={15} /> : <Clock size={15} />}
        </span>
        <span className="trip-result-main">
          <span className="trip-result-name">{name}</span>
          {detail && <span className="trip-result-detail">{detail}</span>}
        </span>
        <span className="trip-result-add">
          <Plus size={14} />
          {addLabel}
        </span>
      </button>
      {onForget && (
        <button type="button" className="icon-btn sm bare trip-result-forget" onClick={onForget} aria-label={`Forget ${name}`}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}

/** One colour per day, from the same wheel people are drawn from. */
const dayColor = (index: number) => `hsl(${hueForIndex(index)} 88% 64%)`;

/**
 * A place being considered. `from` says where the person was looking when it
 * appeared — the map they tapped, or the box they typed into — because that is
 * where its Add button has to be, not somewhere they would have to go and find.
 */
type Pending = { lat: number; lng: number; name: string | null; loading: boolean; from: 'map' | 'input' };

/** The road for a day when it is known, and an honest straight-line stand-in when not. */
type DayRoute = { meters: number; seconds: number | null; exact: boolean; route: Route | null };

function coordsKey(stops: { lat: number; lng: number }[]) {
  return stops.map((s) => `${s.lat.toFixed(5)},${s.lng.toFixed(5)}`).join(';');
}

export function TripView({
  trip,
  peopleCount,
  currencyCode,
  readOnly,
  fuelExpenseAmount,
  onChange,
  onFuelExpense,
  onToast,
  knownPlaces = [],
}: {
  trip: Trip;
  peopleCount: number;
  currencyCode: string;
  readOnly: boolean;
  /** What the fuel expense on the bill currently says, if one was added from here. */
  fuelExpenseAmount: number | null;
  onChange: (fn: (t: Trip) => Trip) => void;
  onFuelExpense: (draft: { name: string; amount: number }) => void;
  onToast: (message: string) => void;
  /** Places from this person's other events, newest first — synced with the account. */
  knownPlaces?: KnownPlace[];
}) {
  const cur = currencyOf(currencyCode);

  /* ── which day we are looking at ─────────────────────────────────── */
  const [scope, setScope] = useState<string>('all');
  const multiDay = trip.days.length > 1;

  // A deleted day, or a trip that arrived from elsewhere, can leave the scope
  // pointing at nothing. Fall back to something that exists.
  const activeScope = useMemo(() => {
    if (scope !== 'all' && trip.days.some((d) => d.id === scope)) return scope;
    return multiDay ? 'all' : (trip.days[0]?.id ?? 'all');
  }, [scope, trip.days, multiDay]);

  /** Where a new place goes: the day on screen, or the last day when looking at all of them. */
  const targetDayId =
    activeScope !== 'all' ? activeScope : (trip.days[trip.days.length - 1]?.id ?? null);
  const targetDayLabel = targetDayId ? dayTitle(trip, targetDayId) : 'Day 1';

  const visibleDays: { day: TripDay; index: number }[] = useMemo(
    () =>
      trip.days
        .map((day, index) => ({ day, index }))
        .filter(({ day }) => activeScope === 'all' || day.id === activeScope),
    [trip.days, activeScope],
  );

  /* ── map framing and style ───────────────────────────────────────── */
  const [fitNonce, setFitNonce] = useState(0);
  /** On a phone the map is pinned small above the list; this makes it big for a proper look. */
  const [mapBig, setMapBig] = useState(false);

  // The pinned map sits right under the app's top bar, whatever height that
  // ends up being on this phone.
  useEffect(() => {
    const bar = document.querySelector('.topbar');
    if (!bar) return;
    const publish = () =>
      document.documentElement.style.setProperty('--topbar-h', `${bar.getBoundingClientRect().height}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  const refit = useCallback(() => setFitNonce((n) => n + 1), []);
  const [mapStyle, setMapStyle] = useState<MapStyle>('dark');

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STYLE_KEY);
      if (saved === 'light' || saved === 'dark') setMapStyle(saved);
    } catch {
      /* no storage: the default is fine */
    }
  }, []);

  const toggleStyle = () => {
    const next: MapStyle = mapStyle === 'dark' ? 'light' : 'dark';
    setMapStyle(next);
    try {
      localStorage.setItem(STYLE_KEY, next);
    } catch {
      /* as above */
    }
  };

  // Frame the trip when it first has something on it — a shared link arriving,
  // or the very first place — and whenever the day on screen changes.
  const stopCount = trip.days.reduce((n, d) => n + d.stops.length, 0);
  const hadStops = useRef(stopCount > 0);
  useEffect(() => {
    if (!hadStops.current && stopCount > 0) refit();
    hadStops.current = stopCount > 0;
  }, [stopCount, refit]);
  useEffect(() => {
    refit();
  }, [activeScope, refit]);

  /* ── road routes ─────────────────────────────────────────────────── */
  const [routes, setRoutes] = useState<Record<string, Route | null>>({});
  const [routing, setRouting] = useState<Record<string, true>>({});

  // Each day sets off from where the one before it ended.
  const origins = useMemo(() => dayOrigins(trip), [trip]);
  const dayPoints = useMemo(
    () => trip.days.map((d, i) => dayRoutePoints(d, origins[i])),
    [trip.days, origins],
  );

  const dayKeys = useMemo(
    () => dayPoints.map((pts) => (pts.length >= 2 ? coordsKey(pts) : '')),
    [dayPoints],
  );

  useEffect(() => {
    dayPoints.forEach((points, i) => {
      const key = dayKeys[i];
      if (!key || key in routes || routing[key]) return;
      const known = cachedRoute(points);
      if (known) {
        setRoutes((r) => ({ ...r, [key]: known }));
        return;
      }
      setRouting((r) => ({ ...r, [key]: true }));
      void drivingRoute(points).then((route) => {
        setRoutes((r) => ({ ...r, [key]: route }));
        setRouting((r) => {
          const { [key]: _done, ...rest } = r;
          return rest;
        });
      });
    });
  }, [dayPoints, dayKeys, routes, routing]);

  const dayRoute = useCallback(
    (_day: TripDay, index: number): DayRoute => {
      const points = dayPoints[index] ?? [];
      if (points.length < 2) return { meters: 0, seconds: 0, exact: true, route: null };
      const route = routes[dayKeys[index]];
      if (route) return { meters: route.meters, seconds: route.seconds, exact: true, route };
      return { meters: pathMeters(points), seconds: null, exact: false, route: null };
    },
    [routes, dayKeys, dayPoints],
  );

  const isRouting = (index: number) => !!routing[dayKeys[index]];

  /** "Day 1" — the day a carried-over start point belongs to. */
  const originDayLabel = (index: number): string | null => {
    const origin = origins[index];
    if (!origin) return null;
    const owner = trip.days.findIndex((d) => d.stops.some((st) => st.id === origin.id));
    return owner >= 0 ? `Day ${owner + 1}` : null;
  };

  /* ── a place under consideration ─────────────────────────────────── */
  const [pending, setPending] = useState<Pending | null>(null);
  const [selectedStopId, setSelectedStopId] = useState<string | null>(null);

  /**
   * A place added before its name came back. Adding never waits on the name —
   * the map service can be slow, or not answer at all — so the place goes in as
   * "Pinned place" and takes the name if and when it arrives.
   */
  const namedLater = useRef<{ lat: number; lng: number; stopId: string } | null>(null);

  const considerPoint = useCallback(
    async (lat: number, lng: number, knownName?: string, from: 'map' | 'input' = 'input') => {
      setSelectedStopId(null);
      setPending({ lat, lng, name: knownName ?? null, loading: !knownName, from });
      if (knownName) return;
      const name = await nameForPoint({ lat, lng });
      setPending((p) => (p && p.lat === lat && p.lng === lng ? { ...p, name, loading: false } : p));
      const later = namedLater.current;
      if (name && later && later.lat === lat && later.lng === lng) {
        namedLater.current = null;
        onChange((t) => nameIfUnnamed(t, later.stopId, name));
      }
    },
    [onChange],
  );

  /* ── places used before ─────────────────────────────────────────── */
  const [remembered, setRemembered] = useState<KnownPlace[]>([]);
  const [forgotten, setForgotten] = useState<string[]>([]);
  const [searchFocused, setSearchFocused] = useState(false);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    try {
      setRemembered(JSON.parse(localStorage.getItem(PLACES_KEY) ?? '[]'));
      setForgotten(JSON.parse(localStorage.getItem(FORGOTTEN_KEY) ?? '[]'));
    } catch {
      /* nothing remembered yet, or storage is off: the list just starts empty */
    }
  }, []);

  const keep = (key: string, value: unknown) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* as above */
    }
  };

  const onTrip = useMemo(() => placesOnTrip(trip), [trip]);
  const recents = useMemo(
    () =>
      recentPlaces(
        [...remembered, ...knownPlaces],
        new Set(onTrip.map((x) => placeKey(x.stop))),
        new Set(forgotten),
      ),
    [remembered, knownPlaces, onTrip, forgotten],
  );

  const forget = (keys: string[]) => {
    const next = [...new Set([...forgotten, ...keys])];
    setForgotten(next);
    keep(FORGOTTEN_KEY, next);
  };

  const addPlace = (place: { name: string; lat: number; lng: number }, frame: boolean) => {
    if (readOnly) return;
    const remember = rememberPlace(remembered, { name: place.name, lat: place.lat, lng: place.lng, at: Date.now() });
    if (place.name.trim()) {
      setRemembered(remember);
      keep(PLACES_KEY, remember);
      // using a place again brings it back if it was forgotten
      const key = placeKey(place);
      if (forgotten.includes(key)) {
        const back = forgotten.filter((k) => k !== key);
        setForgotten(back);
        keep(FORGOTTEN_KEY, back);
      }
    }
    const id = uid();
    onChange((t) => addStop(t, targetDayId, place, id).trip);
    if (pending?.loading && pending.lat === place.lat && pending.lng === place.lng) {
      namedLater.current = { lat: place.lat, lng: place.lng, stopId: id };
    }
    setPending(null);
    // put the keyboard away: the map comes back and shows where the place went
    const active = document.activeElement as HTMLElement | null;
    if (active?.classList.contains('trip-search-input')) active.blur();
    onToast(`Added to ${targetDayLabel}`);
    if (frame) refit();
  };

  /* ── search, paste a link, or type coordinates ───────────────────── */
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Place[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [mapCentre, setMapCentre] = useState<{ lat: number; lng: number } | null>(null);

  // Bias the search towards the trip itself: its last stop, failing that nothing.
  const bias = useMemo(() => {
    const list = allStops(trip);
    const last = list[list.length - 1]?.stop;
    // Nothing on the trip yet: somewhere in Thailand beats the whole planet.
    return last ? { lat: last.lat, lng: last.lng } : (mapCentre ?? { lat: 13.75, lng: 100.5 });
  }, [trip, mapCentre]);

  useEffect(() => {
    const input = parseMapInput(query);
    setSearchNote(null);

    // A plus code is acted on once typing pauses, like a search — so typing the
    // town after it letter by letter does not look the town up at every letter.
    if (input?.kind === 'pluscode') {
      setResults([]);
      const timer = setTimeout(() => void takeInput(query), 650);
      return () => clearTimeout(timer);
    }

    if (!input || input.kind !== 'query') {
      setResults([]);
      setSearching(false);
      return;
    }
    if (input.q.length < 2) {
      setResults([]);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const found = await searchPlaces(input.q, bias, controller.signal);
        setResults(found);
        if (found.length === 0) setSearchNote('Nothing by that name. Try a nearby town, or tap the map.');
      } catch {
        if (!controller.signal.aborted) setSearchNote('Search is not answering right now — tap the map instead.');
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 380);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, bias]);

  // What you have used before and that matches what is being typed. Listed
  // first: a homestay OpenStreetMap has never heard of is found at once here.
  const savedMatches = useMemo(() => {
    const q = parseMapInput(query);
    if (!q || q.kind !== 'query') return [];
    const pool: { place: KnownPlace; detail: string; kind: 'trip' | 'recent' }[] = [
      ...onTrip.map(({ stop, label }) => ({
        place: { name: stop.name, lat: stop.lat, lng: stop.lng, at: Date.now() },
        detail: `On this trip · ${label}`,
        kind: 'trip' as const,
      })),
      ...recents.map((p) => ({
        place: p,
        detail: [p.from, ago(p.at)].filter(Boolean).join(' · '),
        kind: 'recent' as const,
      })),
    ];
    return matchPlaces(
      pool.map((x) => ({ ...x, name: x.place.name })),
      q.q,
    );
  }, [query, onTrip, recents]);

  /** Coordinates and links are acted on at once; words wait for the search above. */
  const takeInput = async (text: string) => {
    const input = parseMapInput(text);
    if (!input || input.kind === 'query') return;

    if (input.kind === 'coords') {
      setQuery('');
      void considerPoint(input.lat, input.lng, input.name);
      return;
    }

    if (input.kind === 'pluscode') {
      // The town after the code says roughly where; the code says exactly where.
      setSearching(true);
      setSearchNote(`Finding ${input.locality}…`);
      let town: Place | undefined;
      try {
        town = (await searchPlaces(input.locality, bias))[0];
      } catch {
        town = undefined;
      }
      setSearching(false);
      const full = town ? recoverNearest(input.code, town.lat, town.lng) : null;
      const at = full ? decodePlusCode(full) : null;
      if (at) {
        setQuery('');
        setSearchNote(null);
        void considerPoint(at.lat, at.lng);
      } else {
        setSearchNote(`Could not place “${input.locality}”. Paste the Google Maps link instead.`);
      }
      return;
    }

    setSearching(true);
    setSearchNote('Opening the link…');
    const full = await expandShortLink(input.url);
    setSearching(false);
    const parsed = full ? parseMapInput(full) : null;
    if (parsed?.kind === 'coords') {
      setQuery('');
      setSearchNote(null);
      void considerPoint(parsed.lat, parsed.lng, parsed.name);
    } else if (parsed?.kind === 'query') {
      setQuery(parsed.q);
    } else {
      setSearchNote('Could not read a place from that link. Search for it by name instead.');
    }
  };

  /* ── measuring: any places, in the order they are tapped ─────────── */
  const everyStop = useMemo(() => allStops(trip), [trip]);
  const [compareOn, setCompareOn] = useState(false);
  /** The places chosen, in the order they were tapped — that is the order driven. */
  const [measureIds, setMeasureIds] = useState<string[]>([]);

  const measured = useMemo(
    () =>
      measureIds
        .map((id) => everyStop.find((s) => s.stop.id === id)?.stop)
        .filter((s): s is TripStop => !!s),
    [measureIds, everyStop],
  );
  const measuring = compareOn && measured.length >= 2;

  const toggleMeasure = (id: string, frame: boolean) => {
    setMeasureIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
    if (frame) refit();
  };

  const [measureRoute, setMeasureRoute] = useState<Route | null | 'loading'>(null);
  const measureKey = measuring ? coordsKey(measured) : '';
  useEffect(() => {
    if (!measureKey) return;
    const known = cachedRoute(measured);
    if (known) {
      setMeasureRoute(known);
      return;
    }
    setMeasureRoute('loading');
    let alive = true;
    void drivingRoute(measured).then((r) => alive && setMeasureRoute(r));
    return () => {
      alive = false;
    };
    // the coordinates are what matter, not object identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureKey]);

  const measureStraight = measuring ? pathMeters(measured) : 0;
  const measureLegs = measuring
    ? measured.slice(1).map((to, i) => {
        const road = measureRoute && measureRoute !== 'loading' ? measureRoute.legs[i] : null;
        return { from: measured[i], to, straight: haversineMeters(measured[i], to), road };
      })
    : [];

  /* ── fuel ────────────────────────────────────────────────────────── */
  const scopeMeters = visibleDays.reduce((sum, { day, index }) => sum + dayRoute(day, index).meters, 0);
  const scopeSeconds = visibleDays.reduce<number | null>((sum, { day, index }) => {
    const s = dayRoute(day, index).seconds;
    return sum === null || s === null ? null : sum + s;
  }, 0);
  const scopeExact = visibleDays.every(({ day, index }) => dayRoute(day, index).exact);
  const scopeStops = visibleDays.reduce((n, { day }) => n + day.stops.length, 0);
  const scopeDrives = visibleDays.some(({ index }) => (dayPoints[index]?.length ?? 0) >= 2);
  const scopeName =
    activeScope === 'all' ? (multiDay ? 'Whole trip' : 'The drive') : dayTitle(trip, activeScope);

  const kmPerLitre = trip.fuel.kmPerLitre ?? DEFAULT_KM_PER_LITRE;
  const pricePerLitre = trip.fuel.pricePerLitre ?? DEFAULT_PRICE_PER_LITRE;
  // whole units of the currency: it is an estimate, and should look like one
  const fuel = fuelEstimate(scopeMeters, kmPerLitre, pricePerLitre, 10 ** cur.decimals);
  const perHead = fuel && peopleCount > 0 ? allocate(fuel.cost, new Array(peopleCount).fill(1)) : null;

  const [kmText, setKmText] = useState<string | null>(null);
  const [priceText, setPriceText] = useState<string | null>(null);

  /* ── editing stops ───────────────────────────────────────────────── */
  const [openStopId, setOpenStopId] = useState<string | null>(null);
  const openStop = everyStop.find((s) => s.stop.id === openStopId) ?? null;

  const selected = everyStop.find((s) => s.stop.id === selectedStopId) ?? null;

  const selectStop = (id: string) => {
    setPending(null);
    setSelectedStopId((cur) => (cur === id ? null : id));
  };

  /* ── what the map draws ──────────────────────────────────────────── */
  const mapDays: MapDay[] = useMemo(
    () =>
      compareOn && measured.length > 0
        ? [
            {
              id: 'measure',
              color: 'hsl(42 100% 64%)',
              stops: measured,
              path: measureRoute && measureRoute !== 'loading' ? measureRoute.path : null,
              legLabels: measured.slice(1).map((to, i) => {
                const road = measureRoute && measureRoute !== 'loading' ? measureRoute.legs[i] : null;
                return road ? formatDistance(road.meters) : `≈ ${formatDistance(haversineMeters(measured[i], to))}`;
              }),
            },
          ]
        : visibleDays.map(({ day, index }) => ({
        id: day.id,
        color: dayColor(index),
        stops: day.stops,
        origin: origins[index],
        path: routes[dayKeys[index]]?.path ?? null,
      })),
    [compareOn, measured, measureRoute, visibleDays, routes, dayKeys, origins],
  );

  const firstStop = everyStop[0]?.stop ?? null;
  const lastDay = trip.days[trip.days.length - 1];
  const lastStop = lastDay?.stops[lastDay.stops.length - 1] ?? null;
  const canReturn =
    !readOnly &&
    !!firstStop &&
    !!lastStop &&
    everyStop.length >= 2 &&
    haversineMeters(firstStop, lastStop) > 200 &&
    (activeScope === 'all' || activeScope === lastDay?.id);

  const pendingCard = (p: Pending, inline: boolean) => (
    <div
      className={`tm-card${inline ? ' inline' : ''}`}
      role="dialog"
      aria-label={p.name || 'A place on the map'}
    >
      <span className="tm-card-icon">
        <Pin size={18} />
      </span>
      <span className="tm-card-main">
        <span className="tm-card-name">{p.loading ? 'Finding a name…' : p.name || 'Pinned place'}</span>
        <span className="tm-card-sub num">
          {p.lat.toFixed(5)}, {p.lng.toFixed(5)}
        </span>
      </span>
      <button
        type="button"
        className="btn sm primary"
        onClick={() => {
          addPlace({ name: p.name ?? '', lat: p.lat, lng: p.lng }, false);
          if (p.from === 'input') setQuery('');
        }}
      >
        <Plus size={15} />
        {/* "+ Day 2" alone reads as "add another day"; say what it does */}
        Add to {targetDayLabel.split(' · ')[0]}
      </button>
      <button
        type="button"
        className="icon-btn sm bare"
        onClick={() => {
          setPending(null);
          if (p.from === 'input') setQuery('');
        }}
        aria-label="Cancel"
      >
        <X size={16} />
      </button>
    </div>
  );

  /* ── render ──────────────────────────────────────────────────────── */
  return (
    <div className={`trip${mapBig ? ' map-big' : ''}${searchFocused ? ' is-typing' : ''}`}>
      {/* ── the map ── */}
      <div className="trip-map-col">
        <div className="tm-frame">
          <TripMap
            days={mapDays}
            selectedStopId={selectedStopId}
            pending={pending}
            fitKey={`${activeScope}:${fitNonce}:${compareOn && measureIds.length > 0 ? 'measure' : ''}`}
            style={mapStyle}
            editable={!readOnly}
            onTap={(lat, lng) => {
              setMapCentre({ lat, lng });
              void considerPoint(lat, lng, undefined, 'map');
            }}
            onStopClick={(id) => (compareOn ? toggleMeasure(id, false) : selectStop(id))}
          />

          <div className="tm-tools">
            <button type="button" className="tm-tool" onClick={refit} aria-label="Show the whole route">
              <Frame size={17} />
            </button>
            <button
              type="button"
              className="tm-tool tm-tool-phone"
              onClick={() => {
                setMapBig((v) => !v);
                refit();
              }}
              aria-pressed={mapBig}
              aria-label={mapBig ? 'Make the map smaller' : 'Make the map bigger'}
            >
              <Expand size={17} />
            </button>
            <button
              type="button"
              className="tm-tool"
              onClick={toggleStyle}
              aria-label={mapStyle === 'dark' ? 'Switch to a light map' : 'Switch to a dark map'}
            >
              <Layers size={17} />
            </button>
          </div>

          {compareOn && !pending && (
            <div className="tm-summary">
              <Ruler size={15} />
              {measuring ? (
                <>
                  <span className="num">
                    {measureRoute && measureRoute !== 'loading'
                      ? formatDistance(measureRoute.meters)
                      : `≈ ${formatDistance(measureStraight)}`}
                  </span>
                  <span className="dot">·</span>
                  <span>
                    {measured.length} places
                  </span>
                </>
              ) : (
                <span>Tap places to measure</span>
              )}
            </div>
          )}

          {!compareOn && scopeDrives && !pending && !selected && (
            <div className="tm-summary">
              <RouteIcon size={15} />
              <span className="num">
                {scopeExact ? '' : '≈ '}
                {formatDistance(scopeMeters)}
              </span>
              {scopeSeconds !== null && (
                <>
                  <span className="dot">·</span>
                  <span className="num">{formatDuration(scopeSeconds)}</span>
                </>
              )}
              <span className="dot">·</span>
              <span>
                {scopeStops} stop{scopeStops === 1 ? '' : 's'}
              </span>
            </div>
          )}

          {pending && pending.from === 'map' && pendingCard(pending, false)}

          {selected && !pending && (
            <div className="tm-card" role="dialog" aria-label={selected.stop.name}>
              <span className="tm-num" style={{ ['--c' as string]: dayColor(selected.dayIndex) }}>
                {selected.index + 1}
              </span>
              <button
                type="button"
                className="tm-card-main as-button"
                onClick={() => setOpenStopId(selected.stop.id)}
              >
                <span className="tm-card-name">{selected.stop.name}</span>
                <span className="tm-card-sub">
                  {dayTitle(trip, trip.days[selected.dayIndex].id)}
                  {selected.stop.note ? ` · ${selected.stop.note}` : ''}
                </span>
              </button>
              <a
                className="btn sm"
                href={`https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${selected.stop.lat},${selected.stop.lng}`}
                target="_blank"
                rel="noreferrer"
              >
                <Navigate size={14} />
                Go
              </a>
              <button
                type="button"
                className="icon-btn sm bare"
                onClick={() => setSelectedStopId(null)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
          )}

          {!readOnly && stopCount === 0 && !pending && (
            <div className="tm-hint">
              <Pin size={15} />
              Tap the map to drop a pin
            </div>
          )}
        </div>
      </div>

      {/* ── the plan ── */}
      <div className="trip-panel">
        <div className="day-chips" role="tablist" aria-label="Days">
          {multiDay && (
            <button
              type="button"
              role="tab"
              className="day-chip"
              aria-selected={activeScope === 'all'}
              onClick={() => setScope('all')}
            >
              All days
              <span className="day-chip-count num">{stopCount}</span>
            </button>
          )}
          {(trip.days.length > 0 ? trip.days : [null]).map((day, index) => (
            <button
              type="button"
              role="tab"
              key={day?.id ?? 'first'}
              className="day-chip"
              style={{ ['--c' as string]: dayColor(index) }}
              aria-selected={day ? activeScope === day.id : true}
              onClick={() => day && setScope(day.id)}
            >
              <span className="day-dot" />
              Day {index + 1}
              {day && day.stops.length > 0 && <span className="day-chip-count num">{day.stops.length}</span>}
            </button>
          ))}
          {!readOnly && (
            <button
              type="button"
              className="day-chip add"
              onClick={() => {
                // The id is made here, not inside the update, because React may
                // run the update later and the new day has to be on screen now.
                const id = uid();
                onChange((t) => {
                  // An empty trip has a Day 1 on screen that does not exist yet;
                  // pressing + should give Day 2, not a second Day 1.
                  const base = t.days.length === 0 ? addDay(t).trip : t;
                  return addDay(base, id).trip;
                });
                setScope(id);
              }}
            >
              <Plus size={14} />
              Day
            </button>
          )}
        </div>

        {!readOnly && (
          <div className="trip-search">
            <span className="trip-search-icon">
              <Search size={17} />
            </span>
            <input
              className="field trip-search-input"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                const kind = parseMapInput(e.target.value)?.kind;
                if (kind === 'coords' || kind === 'shortlink') void takeInput(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  // Pasted a code or a link and pressed Enter: add what it found.
                  if (pending && pending.from === 'input' && results.length === 0) {
                    addPlace({ name: pending.name ?? '', lat: pending.lat, lng: pending.lng }, false);
                    setQuery('');
                  } else if (savedMatches[0]) {
                    addPlace(savedMatches[0].place, true);
                    setQuery('');
                    setResults([]);
                  } else if (results[0]) {
                    addPlace(results[0], true);
                    setQuery('');
                    setResults([]);
                  } else {
                    void takeInput(query);
                  }
                }
                if (e.key === 'Escape') setQuery('');
              }}
              onFocus={() => {
                if (blurTimer.current) clearTimeout(blurTimer.current);
                setSearchFocused(true);
              }}
              onBlur={() => {
                // Unfold the map only after the tap that took focus has landed:
                // done at once, the page jumps under the finger and the tap
                // hits whatever moved into its place.
                blurTimer.current = setTimeout(() => setSearchFocused(false), 300);
              }}
              placeholder="Search a place, or paste a Google Maps link"
              aria-label="Search for a place"
              autoComplete="off"
              enterKeyHint="search"
              spellCheck={false}
            />
            {query && (
              <button
                type="button"
                className="icon-btn sm bare trip-search-clear"
                onClick={() => setQuery('')}
                aria-label="Clear"
              >
                <X size={15} />
              </button>
            )}

            {/* Nothing typed yet: what you have used before, the hotel first among it. */}
            {searchFocused && !query.trim() && (onTrip.length > 0 || recents.length > 0) && (
              <div
                className="trip-results"
                role="listbox"
                // keep the box focused while choosing, or the list closes first
                onPointerDown={(e) => e.preventDefault()}
              >
                {onTrip.length > 0 && (
                  <>
                    <div className="trip-results-head">On this trip</div>
                    {onTrip.map(({ stop, label }) => (
                      <PlaceRow
                        key={`t${stop.id}`}
                        name={stop.name}
                        detail={label}
                        kind="trip"
                        addLabel={targetDayLabel.split(' · ')[0]}
                        onAdd={() => addPlace(stop, true)}
                      />
                    ))}
                  </>
                )}
                {recents.length > 0 && (
                  <>
                    <div className="trip-results-head">
                      Recent
                      <button
                        type="button"
                        className="trip-results-clear"
                        onClick={() => forget(recents.map(placeKey))}
                      >
                        Clear
                      </button>
                    </div>
                    {recents.map((place) => (
                      <PlaceRow
                        key={`r${placeKey(place)}`}
                        name={place.name}
                        detail={[place.from, ago(place.at)].filter(Boolean).join(' · ')}
                        kind="recent"
                        addLabel={targetDayLabel.split(' · ')[0]}
                        onAdd={() => addPlace(place, true)}
                        onForget={() => forget([placeKey(place)])}
                      />
                    ))}
                  </>
                )}
              </div>
            )}

            {(results.length > 0 || searching || searchNote || savedMatches.length > 0) && query.trim() && (
              <div className="trip-results" role="listbox" onPointerDown={(e) => e.preventDefault()}>
                {savedMatches.length > 0 && (
                  <>
                    <div className="trip-results-head">Your places</div>
                    {savedMatches.map(({ place, detail, kind }) => (
                      <PlaceRow
                        key={`m${placeKey(place)}`}
                        name={place.name}
                        detail={detail}
                        kind={kind}
                        addLabel={targetDayLabel.split(' · ')[0]}
                        onAdd={() => {
                          addPlace(place, true);
                          setQuery('');
                          setResults([]);
                        }}
                      />
                    ))}
                    {results.length > 0 && <div className="trip-results-head">On the map</div>}
                  </>
                )}
                {searching && results.length === 0 && <div className="trip-result-note">Searching…</div>}
                {searchNote && <div className="trip-result-note">{searchNote}</div>}
                {!searching && (
                  <div className="trip-result-help">
                    <b>Not on the list?</b> Small places are often on Google Maps only. Open the place
                    there and either tap <b>Share → Copy link</b>, or copy its plus code (like{' '}
                    <span className="num">67P9+HV Sarika</span>), and paste it here.
                  </div>
                )}
                {results.map((place) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    key={place.id}
                    className="trip-result"
                    onClick={() => {
                      addPlace(place, true);
                      setQuery('');
                      setResults([]);
                    }}
                  >
                    <span className="trip-result-pin">
                      <Pin size={15} />
                    </span>
                    <span className="trip-result-main">
                      <span className="trip-result-name">{place.name}</span>
                      {place.detail && <span className="trip-result-detail">{place.detail}</span>}
                    </span>
                    <span className="trip-result-add">
                      <Plus size={14} />
                      {targetDayLabel.split(' · ')[0]}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* A place found from the box is offered right under the box: that is
            where the eye is, and on a wide screen the bottom of the map can be
            below the edge of the window. */}
        {pending && pending.from === 'input' && !readOnly && pendingCard(pending, true)}

        {stopCount === 0 ? (
          <div className="trip-empty">
            <span className="trip-empty-icon">
              <RouteIcon size={26} />
            </span>
            <strong>{readOnly ? 'No road trip planned yet' : 'Plan the drive'}</strong>
            {readOnly ? (
              <span>Whoever runs this event has not added any places.</span>
            ) : (
              <span>
                Search for a place, paste a Google Maps link from the chat, or tap the map. Add a day
                for every day on the road — the route, the distances and the fuel follow.
              </span>
            )}
          </div>
        ) : (
          visibleDays.map(({ day, index }) => (
            <DaySection
              key={day.id}
              trip={trip}
              day={day}
              index={index}
              showHeader={activeScope === 'all'}
              route={dayRoute(day, index)}
              origin={origins[index]}
              originDay={originDayLabel(index)}
              routing={isRouting(index)}
              readOnly={readOnly}
              selectedStopId={selectedStopId}
              onSelect={selectStop}
              onOpen={setOpenStopId}
              onMove={(stopId, toIndex) => onChange((t) => moveStop(t, stopId, day.id, toIndex))}
              onRename={(label) => onChange((t) => renameDay(t, day.id, label))}
              onRemoveDay={() => {
                if (
                  day.stops.length > 0 &&
                  !window.confirm(
                    `Remove ${dayTitle(trip, day.id)} and its ${day.stops.length} place${day.stops.length === 1 ? '' : 's'}?`,
                  )
                ) {
                  return;
                }
                onChange((t) => removeDay(t, day.id));
                setScope('all');
              }}
            />
          ))
        )}

        {canReturn && firstStop && (
          <button
            type="button"
            className="btn ghost block trip-return"
            onClick={() =>
              addPlace({ name: firstStop.name, lat: firstStop.lat, lng: firstStop.lng }, false)
            }
          >
            <RouteIcon size={15} />
            Drive back to {firstStop.name}
          </button>
        )}

        {/* ── measure ── */}
        {everyStop.length >= 2 && (
          <section className={`card trip-card${compareOn ? ' is-measuring' : ''}`}>
            <button
              type="button"
              className="trip-card-head"
              aria-expanded={compareOn}
              onClick={() => {
                setCompareOn((v) => !v);
                setSelectedStopId(null);
                setPending(null);
              }}
            >
              <Ruler size={17} />
              <span className="card-title">Distance between places</span>
              <span className={`switchy${compareOn ? ' on' : ''}`} aria-hidden />
            </button>

            {compareOn && (
              <div className="card-body">
                <p className="hint" style={{ margin: '0 0 10px' }}>
                  Tap places in the order you would drive them — here, or their pins on the map. The map
                  then shows only that route, with the distance of every leg. Nothing chosen shows
                  everything.
                </p>

                {trip.days.map((day, d) =>
                  day.stops.length === 0 ? null : (
                    <div className="measure-day" key={day.id}>
                      {multiDay && (
                        <span className="measure-day-label" style={{ ['--c' as string]: dayColor(d) }}>
                          <span className="day-dot" />
                          Day {d + 1}
                        </span>
                      )}
                      <div className="measure-chips">
                        {day.stops.map((stop) => {
                          const order = measureIds.indexOf(stop.id);
                          return (
                            <button
                              type="button"
                              key={stop.id}
                              className="measure-chip"
                              aria-pressed={order >= 0}
                              onClick={() => toggleMeasure(stop.id, true)}
                            >
                              <span className="measure-order num">{order >= 0 ? order + 1 : ''}</span>
                              <span className="measure-name">{stop.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ),
                )}

                {measuring && (
                  <>
                    <ol className="measure-legs">
                      {measureLegs.map((leg, i) => (
                        <li key={`${leg.from.id}-${leg.to.id}-${i}`}>
                          <span className="measure-leg-names">
                            <span className="measure-order sm num">{i + 1}</span>
                            <span className="measure-leg-name">{leg.from.name}</span>
                            <span className="measure-arrow">→</span>
                            <span className="measure-order sm num">{i + 2}</span>
                            <span className="measure-leg-name">{leg.to.name}</span>
                          </span>
                          <span className="measure-leg-nums num">
                            <b>
                              {leg.road
                                ? formatDistance(leg.road.meters)
                                : measureRoute === 'loading'
                                  ? '…'
                                  : '—'}
                            </b>
                            {leg.road && ` · ${formatDuration(leg.road.seconds)}`}
                            <span className="measure-crow"> · {formatDistance(leg.straight)} straight</span>
                          </span>
                        </li>
                      ))}
                    </ol>

                    <dl className="compare-out">
                      <div>
                        <dt>By road</dt>
                        <dd className="num">
                          {measureRoute === 'loading'
                            ? '…'
                            : measureRoute
                              ? formatDistance(measureRoute.meters)
                              : '—'}
                        </dd>
                        <span className="compare-sub num">
                          {measureRoute && measureRoute !== 'loading'
                            ? formatDuration(measureRoute.seconds)
                            : ' '}
                        </span>
                      </div>
                      <div>
                        <dt>Straight line</dt>
                        <dd className="num">{formatDistance(measureStraight)}</dd>
                        <span className="compare-sub">as the crow flies</span>
                      </div>
                    </dl>
                  </>
                )}

                {measureIds.length > 0 && (
                  <button
                    type="button"
                    className="btn sm ghost"
                    style={{ marginTop: 10 }}
                    onClick={() => setMeasureIds([])}
                  >
                    <X size={14} />
                    Clear the selection
                  </button>
                )}
              </div>
            )}
          </section>
        )}

        {/* ── fuel ── */}
        {scopeDrives && (
          <section className="card trip-card">
            <div className="trip-card-head static">
              <Fuel size={17} />
              <span className="card-title">Fuel · {scopeName}</span>
            </div>
            <div className="card-body">
              <div className="fuel-inputs">
                <label className="fuel-field">
                  <span>Distance</span>
                  <span className="fuel-static num">
                    {scopeExact ? '' : '≈ '}
                    {formatDistance(scopeMeters)}
                  </span>
                </label>
                <label className="fuel-field">
                  <span>Car does</span>
                  <span className="fuel-input-wrap">
                    <input
                      className="num"
                      inputMode="decimal"
                      value={kmText ?? String(kmPerLitre)}
                      readOnly={readOnly}
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => {
                        setKmText(e.target.value);
                        const v = Number(e.target.value.replace(',', '.'));
                        if (Number.isFinite(v) && v > 0 && v < 200) {
                          onChange((t) => setFuel(t, { kmPerLitre: Math.round(v * 10) / 10 }));
                        }
                      }}
                      onBlur={() => setKmText(null)}
                      aria-label="Kilometres per litre"
                    />
                    <span className="unit">km/L</span>
                  </span>
                </label>
                <label className="fuel-field">
                  <span>Fuel costs</span>
                  <span className="fuel-input-wrap">
                    <span className="unit">{cur.symbol}</span>
                    <input
                      className="num"
                      inputMode="decimal"
                      value={priceText ?? amountToInput(pricePerLitre, cur.decimals)}
                      readOnly={readOnly}
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => {
                        setPriceText(e.target.value);
                        const v = parseAmount(e.target.value, cur.decimals);
                        if (v !== null && v >= 0) onChange((t) => setFuel(t, { pricePerLitre: v }));
                      }}
                      onBlur={() => setPriceText(null)}
                      aria-label="Price per litre"
                    />
                    <span className="unit">/L</span>
                  </span>
                </label>
              </div>

              {fuel ? (
                <div className="fuel-result">
                  <div className="fuel-total">
                    <span className="fuel-total-amount num">{formatMoney(fuel.cost, currencyCode)}</span>
                    <span className="fuel-total-sub num">
                      {fuel.litres.toFixed(1)} L for {formatDistance(scopeMeters)}
                    </span>
                  </div>
                  {perHead && (
                    <div className="fuel-each num">
                      ÷ {peopleCount} {peopleCount === 1 ? 'person' : 'people'} ={' '}
                      <b>
                        {perHead[0] === perHead[perHead.length - 1]
                          ? formatMoney(perHead[0], currencyCode)
                          : `${formatMoney(perHead[perHead.length - 1], currencyCode)}–${formatMoney(perHead[0], currencyCode)}`}
                      </b>{' '}
                      each
                    </div>
                  )}
                </div>
              ) : (
                <p className="hint">Set how far the car goes on a litre to work it out.</p>
              )}

              {!scopeExact && (
                <p className="hint" style={{ margin: '8px 0 0' }}>
                  ≈ means a straight-line estimate — the road route is still loading or could not be found.
                  Real roads are longer.
                </p>
              )}

              {!readOnly && fuel && fuel.cost > 0 && (
                <button
                  type="button"
                  className="btn primary block"
                  style={{ marginTop: 12 }}
                  disabled={fuelExpenseAmount === fuel.cost}
                  onClick={() =>
                    onFuelExpense({
                      name: `Fuel · ${scopeName} (${formatDistance(scopeMeters)})`,
                      amount: fuel.cost,
                    })
                  }
                >
                  <Fuel size={16} />
                  {fuelExpenseAmount === null
                    ? `Add ${formatMoney(fuel.cost, currencyCode)} to the bill`
                    : fuelExpenseAmount === fuel.cost
                      ? 'Fuel is on the bill'
                      : `Update the bill: ${formatMoney(fuelExpenseAmount, currencyCode)} → ${formatMoney(fuel.cost, currencyCode)}`}
                </button>
              )}
              {!readOnly && fuel && fuel.cost > 0 && (
                <p className="hint" style={{ margin: '8px 0 0' }}>
                  It goes on the bill as an ordinary expense — pick who paid at the pump and who
                  shares it, and it is split and proved like everything else.
                </p>
              )}
            </div>
          </section>
        )}
      </div>

      {openStop && (
        <StopSheet
          trip={trip}
          stop={openStop.stop}
          dayId={trip.days[openStop.dayIndex].id}
          readOnly={readOnly}
          onClose={() => setOpenStopId(null)}
          onRename={(name) => onChange((t) => updateStop(t, openStop.stop.id, { name }))}
          onNote={(note) => onChange((t) => updateStop(t, openStop.stop.id, { note }))}
          onMoveTo={(dayId) => {
            const dest = trip.days.find((d) => d.id === dayId);
            onChange((t) => moveStop(t, openStop.stop.id, dayId, dest ? dest.stops.length : 0));
            onToast(`Moved to ${dayTitle(trip, dayId)}`);
          }}
          onRemove={() => {
            onChange((t) => removeStop(t, openStop.stop.id));
            setOpenStopId(null);
            setSelectedStopId(null);
          }}
        />
      )}
    </div>
  );
}

/* ── one day: its stops, the drive between them, drag to reorder ─────── */

function DaySection({
  trip,
  day,
  index,
  showHeader,
  route,
  origin,
  originDay,
  routing,
  readOnly,
  selectedStopId,
  onSelect,
  onOpen,
  onMove,
  onRename,
  onRemoveDay,
}: {
  trip: Trip;
  day: TripDay;
  index: number;
  showHeader: boolean;
  route: DayRoute;
  /** Where the day sets off from when that is the end of an earlier day. */
  origin: TripStop | null;
  originDay: string | null;
  routing: boolean;
  readOnly: boolean;
  selectedStopId: string | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onMove: (stopId: string, toIndex: number) => void;
  onRename: (label: string) => void;
  onRemoveDay: () => void;
}) {
  const color = dayColor(index);
  const listRef = useRef<HTMLOListElement>(null);
  const drag = useRef<{ id: string; from: number; to: number; startY: number; rects: DOMRect[] } | null>(null);
  const [dragging, setDragging] = useState<{ id: string; from: number; to: number; dy: number } | null>(null);

  const points = origin ? [origin, ...day.stops] : day.stops;
  const directions = directionsUrl(points);
  const cut = points.length > MAX_WAYPOINTS + 2;
  // with a carried-over start, the route's first leg is the drive to stop 1
  const offset = origin ? 1 : 0;

  const legBetween = (from: number) => {
    const known = route.route?.legs[from];
    if (known) return { meters: known.meters, seconds: known.seconds as number | null, exact: true };
    return { meters: haversineMeters(points[from], points[from + 1]), seconds: null, exact: false };
  };

  const leg = (i: number) => (i >= day.stops.length - 1 ? null : legBetween(i + offset));
  const startLeg = origin && day.stops.length > 0 ? legBetween(0) : null;

  /* pointer-driven reordering: works the same for a finger and a mouse */
  const start = (e: React.PointerEvent, from: number, id: string) => {
    if (readOnly || !listRef.current) return;
    e.preventDefault();
    const rects = Array.from(listRef.current.children).map((el) => el.getBoundingClientRect());
    drag.current = { id, from, to: from, startY: e.clientY, rects };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragging({ id, from, to: from, dy: 0 });
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dy = e.clientY - d.startY;
    const self = d.rects[d.from];
    const centre = self.top + self.height / 2 + dy;
    let to = 0;
    d.rects.forEach((r, i) => {
      if (i !== d.from && centre > r.top + r.height / 2) to++;
    });
    d.to = to;
    setDragging({ id: d.id, from: d.from, to, dy });
  };

  const end = () => {
    const d = drag.current;
    drag.current = null;
    setDragging(null);
    if (d && d.to !== d.from) onMove(d.id, d.to);
  };

  const shiftFor = (i: number): number => {
    if (!dragging || i === dragging.from) return 0;
    const d = drag.current;
    if (!d) return 0;
    const step = d.rects[d.from].height + 8;
    if (dragging.from < dragging.to && i > dragging.from && i <= dragging.to) return -step;
    if (dragging.from > dragging.to && i >= dragging.to && i < dragging.from) return step;
    return 0;
  };

  return (
    <section className="day-section" style={{ ['--c' as string]: color }}>
      <div className="day-head">
        <span className="day-badge">Day {index + 1}</span>
        {readOnly ? (
          day.label && <span className="day-label-static">{day.label}</span>
        ) : (
          <input
            className="day-label-input"
            value={day.label}
            onChange={(e) => onRename(e.target.value)}
            placeholder={showHeader ? 'Add a title' : 'Add a title, e.g. Khao Yai'}
            aria-label={`Title for day ${index + 1}`}
            maxLength={40}
          />
        )}
        {!readOnly && (
          <button type="button" className="icon-btn sm bare" onClick={onRemoveDay} aria-label={`Remove day ${index + 1}`}>
            <Trash size={14} />
          </button>
        )}
      </div>

      {points.length >= 2 && (
        <div className="day-stats">
          <span className="num">
            {route.exact ? '' : '≈ '}
            {formatDistance(route.meters)}
          </span>
          {route.seconds !== null && (
            <>
              <span className="dot">·</span>
              <span className="num">{formatDuration(route.seconds)} driving</span>
            </>
          )}
          {routing && <span className="day-routing">finding roads…</span>}
          {directions && (
            <a className="day-go" href={directions} target="_blank" rel="noreferrer">
              <Navigate size={13} />
              Navigate{cut ? ` (first ${MAX_WAYPOINTS + 2})` : ''}
            </a>
          )}
        </div>
      )}

      {origin && startLeg && (
        <div className="stop-origin">
          <span className="stop-origin-dot" />
          <span className="stop-origin-text">
            From <b>{origin.name}</b>
            {originDay ? ` · end of ${originDay}` : ''}
          </span>
          <span className="stop-origin-leg num">
            {startLeg.exact ? '' : '≈ '}
            {formatDistance(startLeg.meters)}
            {startLeg.seconds !== null && ` · ${formatDuration(startLeg.seconds)}`}
          </span>
        </div>
      )}

      {day.stops.length === 0 ? (
        <p className="day-empty">
          {readOnly ? 'Nothing planned for this day.' : 'Nothing here yet — search above or tap the map.'}
        </p>
      ) : (
        <ol className={`stop-list${readOnly ? ' no-grip' : ''}${dragging ? ' is-sorting' : ''}`} ref={listRef}>
          {day.stops.map((stop, i) => {
            const l = leg(i);
            const isDragged = dragging?.id === stop.id;
            return (
              <li
                key={stop.id}
                className={`stop-row${isDragged ? ' is-dragged' : ''}${selectedStopId === stop.id ? ' is-selected' : ''}`}
                style={{
                  transform: isDragged
                    ? `translateY(${dragging!.dy}px)`
                    : shiftFor(i)
                      ? `translateY(${shiftFor(i)}px)`
                      : undefined,
                }}
              >
                <div className="stop-main">
                  {!readOnly && (
                    <span
                      className="stop-grip"
                      onPointerDown={(e) => start(e, i, stop.id)}
                      onPointerMove={move}
                      onPointerUp={end}
                      onPointerCancel={end}
                      aria-label={`Drag to reorder ${stop.name}`}
                      role="button"
                      tabIndex={-1}
                    >
                      <Grip size={16} />
                    </span>
                  )}
                  <button type="button" className="stop-num" onClick={() => onSelect(stop.id)} aria-label={`Show ${stop.name} on the map`}>
                    {i + 1}
                  </button>
                  {/* Tapping a place shows it on the map — which is always in view —
                      and editing it is one deliberate step further. */}
                  <button
                    type="button"
                    className="stop-body"
                    onClick={() => onSelect(stop.id)}
                    aria-label={`Show ${stop.name} on the map`}
                  >
                    <span className="stop-name">{stop.name}</span>
                    {stop.note && <span className="stop-note">{stop.note}</span>}
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm bare stop-more"
                    onClick={() => onOpen(stop.id)}
                    aria-label={readOnly ? `About ${stop.name}` : `Edit ${stop.name}`}
                  >
                    {readOnly ? <Chevron size={15} /> : <Pencil size={14} />}
                  </button>
                </div>
                {l && (
                  <div className="stop-leg num">
                    <span className="stop-leg-line" />
                    {l.exact ? '' : '≈ '}
                    {formatDistance(l.meters)}
                    {l.seconds !== null && ` · ${formatDuration(l.seconds)}`}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/* ── one stop, opened up ──────────────────────────────────────────── */

function StopSheet({
  trip,
  stop,
  dayId,
  readOnly,
  onClose,
  onRename,
  onNote,
  onMoveTo,
  onRemove,
}: {
  trip: Trip;
  stop: TripStop;
  dayId: string;
  readOnly: boolean;
  onClose: () => void;
  onRename: (name: string) => void;
  onNote: (note: string) => void;
  onMoveTo: (dayId: string) => void;
  onRemove: () => void;
}) {
  return (
    <Sheet title={readOnly ? stop.name : 'Place'} onClose={onClose}>
      {!readOnly && (
        <div className="form-group">
          <label className="label" htmlFor="stop-name">
            Name
          </label>
          <input
            id="stop-name"
            className="field"
            value={stop.name}
            onChange={(e) => onRename(e.target.value)}
            autoComplete="off"
            maxLength={80}
          />
        </div>
      )}

      <div className="form-group">
        <label className="label" htmlFor="stop-note">
          Note
        </label>
        {readOnly ? (
          <p className="hint" style={{ margin: 0 }}>
            {stop.note || 'No note.'}
          </p>
        ) : (
          <input
            id="stop-note"
            className="field"
            value={stop.note}
            onChange={(e) => onNote(e.target.value)}
            placeholder="Check-in 2pm, lunch, fill up here…"
            autoComplete="off"
            maxLength={120}
          />
        )}
      </div>

      {!readOnly && trip.days.length > 1 && (
        <div className="form-group">
          <span className="label">Day</span>
          <div className="picker">
            {trip.days.map((d, i) => (
              <button
                type="button"
                key={d.id}
                className="pick plain"
                aria-pressed={d.id === dayId}
                onClick={() => d.id !== dayId && onMoveTo(d.id)}
              >
                <span className="day-dot" style={{ ['--c' as string]: dayColor(i) }} />
                Day {i + 1}
              </button>
            ))}
          </div>
        </div>
      )}

      <a
        className="btn block"
        href={`https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${stop.lat},${stop.lng}`}
        target="_blank"
        rel="noreferrer"
      >
        <Navigate size={15} />
        Directions in Google Maps
      </a>
      <p className="hint num" style={{ margin: '8px 0 0', textAlign: 'center' }}>
        {stop.lat.toFixed(5)}, {stop.lng.toFixed(5)}
      </p>

      {!readOnly && (
        <>
          <div className="divider" />
          <button type="button" className="btn danger block" onClick={onRemove}>
            <Trash size={15} />
            Remove from the trip
          </button>
        </>
      )}
    </Sheet>
  );
}
