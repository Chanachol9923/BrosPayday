'use client';

import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { TripStop } from '@/lib/types';

/**
 * The map. It only draws — every decision about what to show is made by the
 * trip view and handed down — and it reports taps back up. Kept imperative and
 * small on purpose: Leaflet is good at drawing and poor at being React.
 */

export type MapDay = {
  id: string;
  /** CSS colour for this day's pins and line. */
  color: string;
  stops: TripStop[];
  /** Where the day sets off from, when that is the end of an earlier day. */
  origin?: TripStop | null;
  /**
   * Written on the map halfway along each leg. Legs run through the origin
   * first when there is one: leg 0 is origin → first stop, then stop to stop.
   */
  legLabels?: string[];
  /** What each pin says; its place in the day (1, 2, 3…) when left out. */
  labels?: string[];
  /** The road to draw, [lat, lng] pairs; null draws straight dashed lines instead. */
  path: [number, number][] | null;
};

export type MapStyle = 'dark' | 'light';

/**
 * OpenStreetMap's own tiles: no key, and fine for a group of friends planning a
 * drive (the usage policy asks for attribution and light use, which this is).
 * The dark style is the same tiles inverted in CSS rather than a second
 * provider — the free dark tile services now want an API key.
 */
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors · routes <a href="https://project-osrm.org" target="_blank" rel="noreferrer">OSRM</a>';

/** Thailand, roughly, for a trip with nothing on it yet. */
const HOME: L.LatLngExpression = [13.2, 100.9];

function pinIcon(label: string, color: string, selected: boolean): L.DivIcon {
  const size = selected ? 34 : 28;
  return L.divIcon({
    className: 'tm-pin-wrap',
    html: `<span class="tm-pin${selected ? ' is-selected' : ''}" style="--c:${color}">${label}</span>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

const pendingIcon = L.divIcon({
  className: 'tm-pin-wrap',
  html: '<span class="tm-pending"><span></span></span>',
  iconSize: [30, 42],
  iconAnchor: [15, 40],
});

/** Whether the map has room to draw in — not when folded away to nothing. */
function hasSize(m: L.Map): boolean {
  const size = m.getSize();
  return size.x > 0 && size.y > 0;
}

export default function TripMap({
  days,
  selectedStopId,
  ghosts = [],
  pending,
  fitKey,
  style,
  editable,
  onTap,
  onStopClick,
}: {
  days: MapDay[];
  selectedStopId: string | null;
  /**
   * Places shown faintly and nothing more — the ones not chosen while measuring.
   * Still tappable, so a place can be picked straight off the map.
   */
  ghosts?: TripStop[];
  pending: { lat: number; lng: number } | null;
  /** Whenever this changes the map frames everything it is showing. */
  fitKey: string;
  style: MapStyle;
  editable: boolean;
  onTap: (lat: number, lng: number) => void;
  onStopClick: (stopId: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const tiles = useRef<L.TileLayer | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const extra = useRef<L.LayerGroup | null>(null);

  /**
   * A frame asked for while the map had no size — folded away on a phone while
   * typing. Leaflet cannot fit anything into a zero-sized box (it works out a
   * NaN position and throws), so the request waits until the map is back.
   */
  const fitWaiting = useRef(false);
  const fitNow = useRef<() => void>(() => undefined);

  // Handlers change every render; the map keeps one listener that reads the latest.
  const handlers = useRef({ onTap, onStopClick, editable });
  handlers.current = { onTap, onStopClick, editable };

  /* ── create once ── */
  useEffect(() => {
    if (!host.current || map.current) return;
    const m = L.map(host.current, {
      zoomControl: false,
      attributionControl: true,
      center: HOME,
      zoom: 6,
      // Leaflet's tap emulation fights modern mobile browsers; their own is fine.
      tapTolerance: 12,
      worldCopyJump: true,
    });
    L.control.zoom({ position: 'topright' }).addTo(m);
    // Tiles belong to this map instance. Made here, not in an effect of their
    // own, so a remount (React's dev double-mount, a tab switch) never ends up
    // with a map and no tiles.
    tiles.current = L.tileLayer(TILES, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    extra.current = L.layerGroup().addTo(m);
    m.on('click', (e: L.LeafletMouseEvent) => {
      if (handlers.current.editable) handlers.current.onTap(e.latlng.lat, e.latlng.lng);
    });
    map.current = m;

    // The container's size can settle after first paint (a sheet, a font, a tab
    // switch); Leaflet has to be told, or tiles stop at the old edge.
    const ro = new ResizeObserver(() => {
      m.invalidateSize();
      if (fitWaiting.current && hasSize(m)) {
        fitWaiting.current = false;
        fitNow.current();
      }
    });
    ro.observe(host.current);

    return () => {
      ro.disconnect();
      m.remove();
      map.current = null;
      tiles.current = null;
      layer.current = null;
      extra.current = null;
    };
  }, []);

  /* ── routes and pins ── */
  useEffect(() => {
    const g = layer.current;
    if (!g) return;
    g.clearLayers();

    for (const day of days) {
      const points = day.origin ? [day.origin, ...day.stops] : day.stops;
      if (points.length >= 2) {
        const line: L.LatLngExpression[] = day.path ?? points.map((s) => [s.lat, s.lng]);
        // A dark casing under the line keeps it readable on any tile.
        L.polyline(line, { color: '#05060a', weight: 8, opacity: 0.55, interactive: false }).addTo(g);
        L.polyline(line, {
          color: day.color,
          weight: 4.5,
          opacity: 0.95,
          dashArray: day.path ? undefined : '6 8',
          interactive: false,
        }).addTo(g);
      }
    }

    // A day's starting point from the day before, when that day is not on
    // screen to show it: a hollow ring, so it reads as "from here" not "a stop".
    const shown = new Set(days.flatMap((d) => d.stops.map((s) => s.id)));
    for (const day of days) {
      if (day.origin && !shown.has(day.origin.id)) {
        L.marker([day.origin.lat, day.origin.lng], {
          icon: L.divIcon({
            className: 'tm-pin-wrap',
            html: `<span class="tm-origin" style="--c:${day.color}"></span>`,
            iconSize: [18, 18],
            iconAnchor: [9, 9],
          }),
          interactive: false,
          title: day.origin.name,
        }).addTo(g);
      }
    }

    // The distance of each leg, written along it.
    for (const day of days) {
      const points = day.origin ? [day.origin, ...day.stops] : day.stops;
      (day.legLabels ?? []).forEach((text, i) => {
        const a = points[i];
        const b = points[i + 1];
        if (!a || !b || !text) return;
        L.marker([(a.lat + b.lat) / 2, (a.lng + b.lng) / 2], {
          icon: L.divIcon({
            className: 'tm-pin-wrap',
            html: `<span class="tm-leg" style="--c:${day.color}">${text}</span>`,
            iconSize: [0, 0],
            iconAnchor: [0, 0],
          }),
          interactive: false,
          zIndexOffset: 500,
        }).addTo(g);
      });
    }

    // Pins last, so they sit above every line.
    for (const day of days) {
      day.stops.forEach((stop, i) => {
        const selected = stop.id === selectedStopId;
        const marker = L.marker([stop.lat, stop.lng], {
          icon: pinIcon(day.labels?.[i] ?? String(i + 1), day.color, selected),
          zIndexOffset: selected ? 1000 : 0,
          keyboard: true,
          title: stop.name,
          riseOnHover: true,
        });
        marker.on('click', () => handlers.current.onStopClick(stop.id));
        marker.addTo(g);
      });
    }
  }, [days, selectedStopId]);

  /* ── faint unchosen places, and a tapped point ── */
  useEffect(() => {
    const g = extra.current;
    if (!g) return;
    g.clearLayers();

    for (const ghost of ghosts) {
      const marker = L.marker([ghost.lat, ghost.lng], {
        icon: L.divIcon({ className: 'tm-pin-wrap', html: '<span class="tm-ghost"></span>', iconSize: [22, 22], iconAnchor: [11, 11] }),
        title: ghost.name,
        zIndexOffset: -500,
      });
      marker.on('click', () => handlers.current.onStopClick(ghost.id));
      marker.addTo(g);
    }
    if (pending) {
      L.marker([pending.lat, pending.lng], { icon: pendingIcon, interactive: false, zIndexOffset: 2000 }).addTo(g);
    }
  }, [ghosts, pending]);

  /* ── frame what matters when asked ── */
  fitNow.current = () => {
    const m = map.current;
    if (!m) return;
    let points = days.flatMap((d) =>
      [...(d.origin ? [d.origin] : []), ...d.stops].map((s) => L.latLng(s.lat, s.lng)),
    );
    // measuring with fewer than two chosen: show everything there is to choose from
    if (points.length < 2 && ghosts.length > 0) {
      points = [...points, ...ghosts.map((s) => L.latLng(s.lat, s.lng))];
    }
    // An empty day keeps the view it had: jumping out to the whole country
    // just because a new day has nothing on it yet loses your place.
    if (points.length === 0) return;
    if (points.length === 1) {
      m.flyTo(points[0], Math.max(m.getZoom(), 13), { duration: 0.6 });
      return;
    }
    m.flyToBounds(L.latLngBounds(points), { padding: [46, 46], maxZoom: 15, duration: 0.6 });
  };

  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (!hasSize(m)) {
      fitWaiting.current = true;
      return;
    }
    fitNow.current();
    // fitKey is the whole point: it says when to re-frame, the days do not
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey]);

  /* ── go to a point on request: a chosen stop, a pending pin ── */
  useEffect(() => {
    const m = map.current;
    if (!m || !pending || !hasSize(m)) return;
    m.flyTo([pending.lat, pending.lng], Math.max(m.getZoom(), 14), { duration: 0.5 });
  }, [pending]);

  useEffect(() => {
    const m = map.current;
    if (!m || !selectedStopId || !hasSize(m)) return;
    const stop = days.flatMap((d) => d.stops).find((s) => s.id === selectedStopId);
    if (stop && !m.getBounds().pad(-0.15).contains([stop.lat, stop.lng])) {
      m.panTo([stop.lat, stop.lng], { animate: true });
    }
    // only when the selection moves, not on every redraw
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedStopId]);

  // Leaflet adds its own classes to the element it is given. React owns the
  // outer element's classes and Leaflet the inner one's, so switching the style
  // can never wipe out Leaflet's and break the map.
  return (
    <div className={`tm-map${style === 'dark' ? ' is-dark' : ''}`}>
      <div ref={host} className="tm-leaflet" role="application" aria-label="Road trip map" />
    </div>
  );
}
