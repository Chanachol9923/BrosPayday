/**
 * The road trip: distances, fuel, the shape of a trip under editing, what a pasted
 * link turns into, and what reaches the database. Loaded by tests/verify.js, which
 * hands over its own ok/fail/section so everything reports in one place.
 */

module.exports = function tripSuite({ ok, fail, section, rnd, ri }) {
  const T = require('../.verify/trip.js');
  const { encodeParty, decodeParty } = require('../.verify/share.js');
  const { newParty, isWorthKeeping } = require('../.verify/store.js');
  const { diffParty } = require('../.verify/cloud/diff.js');
  const { allocate } = require('../.verify/split.js');

  const near = (a, b, tol) => Math.abs(a - b) <= tol;

  /* ── distance ──────────────────────────────────────────────────────── */
  section('road trip — distance');
  {
    // cutting one road where it passes each measured place
    const road = [];
    for (let i = 0; i <= 10; i++) road.push([13 + i * 0.1, 100]);
    const at = (i) => ({ lat: 13 + i * 0.1, lng: 100 });
    JSON.stringify(T.pathCuts(road, [at(0), at(4), at(10)])) === '[0,4,10]'
      ? ok('a road is cut where it passes each place')
      : fail(`cuts ${JSON.stringify(T.pathCuts(road, [at(0), at(4), at(10)]))}`);
    // there and back: the road passes the start again on the way home
    const back = [...road, ...road.slice(0, -1).reverse()];
    JSON.stringify(T.pathCuts(back, [at(0), at(10), at(0)])) === '[0,10,20]'
      ? ok('there and back again is cut at the far end, then at home — not at the start twice')
      : fail(`there-and-back cuts ${JSON.stringify(T.pathCuts(back, [at(0), at(10), at(0)]))}`);
    // a place a little off the road is cut at the nearest point
    JSON.stringify(T.pathCuts(road, [{ lat: 13.31, lng: 100.02 }])) === '[3]'
      ? ok('a place beside the road is cut at the road point nearest it')
      : fail('off-road cut wrong');
    T.pathCuts([], [at(1)]).length === 0
      ? ok('no road, no cuts')
      : fail('cut an empty road');

    const runs = T.runsByDay([0, 0, 1, 2, 2, 0]);
    JSON.stringify(runs) ===
    JSON.stringify([
      { dayIndex: 0, from: 0, to: 1 },
      { dayIndex: 1, from: 2, to: 2 },
      { dayIndex: 2, from: 3, to: 4 },
      { dayIndex: 0, from: 5, to: 5 },
    ])
      ? ok('ticked places split into runs of the same day, in order')
      : fail(`runs ${JSON.stringify(runs)}`);
    T.runsByDay([]).length === 0 ? ok('nothing ticked, no runs') : fail('runs from nothing');

    const bkk = { lat: 13.7563, lng: 100.5018 };
    const cnx = { lat: 18.7883, lng: 98.9853 };
    const d = T.haversineMeters(bkk, cnx);
    near(d, 584_000, 3_000)
      ? ok(`Bangkok to Chiang Mai as the crow flies: ${Math.round(d / 1000)} km (about 584 expected)`)
      : fail(`Bangkok–Chiang Mai came out ${d} m`);

    near(T.haversineMeters({ lat: 0, lng: 0.000001 }, { lat: 0, lng: 1.000001 }), 111_195, 5)
      ? ok('one degree along the equator is 111.2 km, to the metre')
      : fail('equator degree wrong');

    T.haversineMeters(bkk, bkk) === 0 &&
    near(T.haversineMeters(bkk, cnx), T.haversineMeters(cnx, bkk), 1e-6)
      ? ok('a place is no distance from itself, and A to B is B to A')
      : fail('distance is not symmetric or not zero at a point');

    let bad = 0;
    for (let i = 0; i < 2000; i++) {
      const p = () => ({ lat: rnd() * 40 - 10, lng: rnd() * 60 + 80 });
      const a = p(), b = p(), c = p();
      // the straight line can never be longer than going via somewhere else
      if (T.haversineMeters(a, c) > T.haversineMeters(a, b) + T.haversineMeters(b, c) + 1e-6) bad++;
    }
    bad
      ? fail(`${bad} triangle-inequality violations`)
      : ok('2,000 random triangles: a straight line is never longer than a detour');

    const fmt = [
      [T.formatDistance(0), '0 m'],
      [T.formatDistance(430), '430 m'],
      [T.formatDistance(12_440), '12.4 km'],
      [T.formatDistance(312_400), '312 km'],
      [T.formatDistance(1_234_000), '1,234 km'],
      [T.formatDuration(40), '1 min'],
      [T.formatDuration(25 * 60), '25 min'],
      [T.formatDuration(100 * 60), '1 h 40 min'],
      [T.formatDuration(3 * 3600), '3 h'],
      [T.formatDistance(NaN), '—'],
    ];
    const wrong = fmt.filter(([got, want]) => got !== want);
    wrong.length === 0
      ? ok('distances and drive times read the way people say them')
      : fail(`formatting: ${JSON.stringify(wrong)}`);
  }

  /* ── fuel ──────────────────────────────────────────────────────────── */
  section('road trip — fuel');
  {
    // 100 km at 12 km/L and ฿35.00 a litre: 8.333 L, ฿291.666…
    const exact = T.fuelEstimate(100_000, 12, 3500, 1);
    const baht = T.fuelEstimate(100_000, 12, 3500, 100);
    near(exact.litres, 8.3333, 0.0001) && exact.cost === 29167 && baht.cost === 29200
      ? ok('100 km at 12 km/L and ฿35: 8.3 L — ฿291.67 to the satang, ฿292 to the baht')
      : fail(`fuel came out ${JSON.stringify({ exact, baht })}`);

    [
      T.fuelEstimate(100_000, 0, 3500),
      T.fuelEstimate(100_000, -5, 3500),
      T.fuelEstimate(100_000, NaN, 3500),
      T.fuelEstimate(-1, 12, 3500),
      T.fuelEstimate(100_000, 12, -1),
    ].every((x) => x === null)
      ? ok('a car that does no km per litre, or a negative anything, gives no answer rather than a wrong one')
      : fail('junk fuel inputs produced a number');

    T.fuelEstimate(0, 12, 3500).cost === 0
      ? ok('no distance costs nothing')
      : fail('zero distance cost something');

    let bad = 0;
    for (let i = 0; i < 20000; i++) {
      const meters = ri(0, 2_000_000);
      const kpl = 3 + rnd() * 25;
      const price = ri(0, 8000);
      const step = [1, 100][ri(0, 1)];
      const f = T.fuelEstimate(meters, kpl, price, step);
      if (!Number.isInteger(f.cost) || f.cost < 0 || f.cost % step !== 0) bad++;
      if (Math.abs(f.cost - (meters / 1000 / kpl) * price) > step / 2 + 1e-6) bad++;
      // and once it is a cost, it splits like any other: to the satang, every time
      const n = ri(1, 9);
      if (allocate(f.cost, new Array(n).fill(1)).reduce((a, b) => a + b, 0) !== f.cost) bad++;
    }
    bad
      ? fail(`${bad} fuel violations`)
      : ok('20,000 trips: the cost is a whole number, within half a step of the exact figure, and splits exactly');
  }

  /* ── editing a trip ────────────────────────────────────────────────── */
  section('road trip — editing never loses a place');
  {
    let trip = T.emptyTrip();
    const first = T.addStop(trip, null, { name: 'Central World', lat: 13.7466, lng: 100.5393 });
    trip = first.trip;
    trip.days.length === 1 && trip.days[0].stops.length === 1
      ? ok('the first place on an empty trip makes Day 1 by itself')
      : fail('adding to an empty trip did not make a day');

    T.addStop(trip, null, { name: '   ', lat: 1, lng: 1 }).trip.days[0].stops[1].name === 'Pinned place'
      ? ok('a place with no name gets one rather than an empty row')
      : fail('a blank name was kept');

    // a place added before the map service named it takes the name when it comes —
    // unless somebody has typed one in the meantime
    {
      const made = T.addStop(trip, null, { name: '', lat: 2, lng: 2 }, 'pin-id');
      const named = T.nameIfUnnamed(made.trip, 'pin-id', 'บ้านทอตะวัน');
      const typed = T.nameIfUnnamed(T.updateStop(made.trip, 'pin-id', { name: 'Homestay' }), 'pin-id', 'บ้านทอตะวัน');
      const find = (t) => T.allStops(t).find((x) => x.stop.id === 'pin-id').stop.name;
      made.stopId === 'pin-id' && find(named) === 'บ้านทอตะวัน' && find(typed) === 'Homestay'
        ? ok('a place added before its name arrived picks the name up later, but never over one somebody typed')
        : fail(`late naming gave ${find(named)} / ${find(typed)}`);
    }

    const day2 = T.addDay(trip, 'day-two-id');
    day2.dayId === 'day-two-id' && day2.trip.days[1].id === 'day-two-id'
      ? ok('a new day can be given its id up front, so the screen can switch to it at once')
      : fail('addDay ignored the id it was given');

    T.dayTitle(T.renameDay(day2.trip, 'day-two-id', 'Khao Yai'), 'day-two-id') === 'Day 2 · Khao Yai' &&
    T.dayTitle(day2.trip, 'day-two-id') === 'Day 2'
      ? ok('days are numbered by position, with an optional title after')
      : fail('day titles are wrong');

    // a random walk of edits: nothing appears from nowhere, nothing vanishes
    let bad = 0;
    for (let run = 0; run < 400; run++) {
      let t = T.emptyTrip();
      let expected = 0;
      for (let step = 0; step < 40; step++) {
        const days = t.days;
        const op = ri(0, 5);
        if (op <= 1 || days.length === 0) {
          const day = days.length ? days[ri(0, days.length - 1)].id : null;
          t = T.addStop(t, day, { name: `p${step}`, lat: rnd() * 10, lng: rnd() * 10 }).trip;
          expected++;
        } else if (op === 2) {
          t = T.addDay(t).trip;
        } else if (op === 3) {
          const all = T.allStops(t);
          if (all.length) {
            const pick = all[ri(0, all.length - 1)];
            const to = days[ri(0, days.length - 1)];
            // indexes deliberately allowed to run past either end
            t = T.moveStop(t, pick.stop.id, to.id, ri(-3, to.stops.length + 3));
          }
        } else if (op === 4) {
          const all = T.allStops(t);
          if (all.length) {
            t = T.removeStop(t, all[ri(0, all.length - 1)].stop.id);
            expected--;
          }
        } else {
          t = T.moveStop(t, 'no-such-stop', days[0].id, 0);
        }
        const ids = T.allStops(t).map((s) => s.stop.id);
        if (ids.length !== expected || new Set(ids).size !== ids.length) bad++;
      }
    }
    bad
      ? fail(`${bad} edits lost or duplicated a place`)
      : ok('16,000 random edits — add, move (indexes off either end), remove: never a place lost or doubled');

    const moved = T.moveStop(
      { days: [{ id: 'a', label: '', stops: [{ id: '1' }, { id: '2' }, { id: '3' }] }], fuel: {} },
      '3',
      'a',
      0,
    );
    moved.days[0].stops.map((s) => s.id).join('') === '312'
      ? ok('dragging the last stop to the top puts it first and keeps the rest in order')
      : fail(`reorder produced ${moved.days[0].stops.map((s) => s.id).join('')}`);

    // A drag that ends past either end of the list lands at that end — not three
    // from the end, which is where an unclamped negative index would put it.
    const three = { days: [{ id: 'a', label: '', stops: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }] }], fuel: {} };
    const order = (t) => t.days[0].stops.map((s) => s.id).join('');
    order(T.moveStop(three, '3', 'a', -1)) === '3124' && order(T.moveStop(three, '2', 'a', 99)) === '1342'
      ? ok('a drag past the top lands first, past the bottom lands last')
      : fail(`overshooting drags landed at ${order(T.moveStop(three, '3', 'a', -1))} / ${order(T.moveStop(three, '2', 'a', 99))}`);

    const removed = T.removeDay(
      { days: [{ id: 'a', label: '', stops: [{ id: '1' }] }, { id: 'b', label: '', stops: [{ id: '2' }] }], fuel: {} },
      'a',
    );
    removed.days.length === 1 && T.allStops(removed).map((s) => s.stop.id).join('') === '2'
      ? ok('removing a day takes its places with it and leaves the others alone')
      : fail('removing a day went wrong');
  }

  /* ── one day carries on from the last ──────────────────────────────── */
  section('road trip — each day sets off from where the last one ended');
  {
    const s = (id, lat, lng) => ({ id, name: id, lat, lng, note: '' });
    const trip = {
      days: [
        { id: 'd1', label: '', stops: [s('bkk', 13.75, 100.5), s('ayu', 14.35, 100.57)] },
        { id: 'd2', label: '', stops: [] },
        { id: 'd3', label: '', stops: [s('ky', 14.44, 101.37), s('pk', 14.71, 101.41)] },
        // starts at the same place day 3 ended: no carry-over needed
        { id: 'd4', label: '', stops: [s('pk2', 14.7101, 101.4101), s('home', 13.75, 100.5)] },
      ],
      fuel: {},
    };
    const o = T.dayOrigins(trip);
    o[0] === null && o[1] === null && o[2] && o[2].id === 'ayu' && o[3] === null
      ? ok('Day 3 sets off from the end of Day 1, skipping an empty Day 2; a day already starting there gets nothing')
      : fail(`origins came out ${JSON.stringify(o.map((x) => x && x.id))}`);

    T.dayRoutePoints(trip.days[2], o[2]).map((p) => p.id).join(',') === 'ayu,ky,pk'
      ? ok('so the drive counted for Day 3 begins at Ayutthaya, not at Khao Yai')
      : fail('route points do not include the carried-over start');

    // Fuel for the whole trip must cover every metre between the first and last
    // place, in order — including the drives between days.
    const whole = trip.days.reduce(
      (sum, d, i) => sum + T.pathMeters(T.dayRoutePoints(d, o[i])),
      0,
    );
    const straight = T.pathMeters(T.allStops(trip).map((x) => x.stop));
    near(whole, straight, 200)
      ? ok('adding the days up drives the whole trip end to end — no gap between days, none counted twice')
      : fail(`days sum to ${whole} m but the trip is ${straight} m`);
  }

  /* ── what people paste ─────────────────────────────────────────────── */
  section('road trip — places pasted in');
  {
    const cases = [
      ['13.7466, 100.5393', { kind: 'coords', lat: 13.7466, lng: 100.5393 }],
      ['13.7466,100.5393', { kind: 'coords', lat: 13.7466, lng: 100.5393 }],
      [
        'https://www.google.com/maps/place/Central+World/@13.7466,100.5393,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d13.74662!4d100.53923',
        { kind: 'coords', lat: 13.74662, lng: 100.53923, name: 'Central World' },
      ],
      ['https://www.google.com/maps/@14.3557,100.5677,15z', { kind: 'coords', lat: 14.3557, lng: 100.5677 }],
      ['https://maps.google.com/?q=14.4,101.37', { kind: 'coords', lat: 14.4, lng: 101.37 }],
      ['https://www.google.com/maps/dir/?api=1&destination=18.79,98.98', { kind: 'coords', lat: 18.79, lng: 98.98 }],
      ['https://maps.app.goo.gl/AbCdEf123', { kind: 'shortlink', url: 'https://maps.app.goo.gl/AbCdEf123' }],
      ['https://www.google.com/maps/search/?api=1&query=Khao+Yai', { kind: 'query', q: 'Khao Yai' }],
      ['https://www.google.com/maps/place/Wat+Arun', { kind: 'query', q: 'Wat Arun' }],
      ['Khao Yai National Park', { kind: 'query', q: 'Khao Yai National Park' }],
      ['', null],
    ];
    const wrong = cases.filter(([input, want]) => JSON.stringify(T.parseMapInput(input)) !== JSON.stringify(want));
    wrong.length === 0
      ? ok(`${cases.length} shapes of pasted place — coordinates, every Google Maps link form, short links, plain words`)
      : fail(`parsing: ${wrong.map(([i]) => `${i} → ${JSON.stringify(T.parseMapInput(i))}`).join(' ; ')}`);

    const pinBeatsCamera = T.parseMapInput(
      'https://www.google.com/maps/place/X/@13.0,100.0,12z/data=!3d13.5!4d100.6',
    );
    pinBeatsCamera.lat === 13.5 && pinBeatsCamera.lng === 100.6
      ? ok('where the pin is wins over where the camera was')
      : fail('took the camera position over the pin');

    ['0,0', '95,100', '13,200'].every((x) => T.parseMapInput(x).kind === 'query')
      ? ok('coordinates off the earth, or the 0,0 of a broken link, are not taken as a place')
      : fail('impossible coordinates were accepted');
  }

  /* ── plus codes, for places only Google knows ──────────────────────── */
  section('road trip — plus codes');
  {
    const P = require('../.verify/pluscode.js');
    const close = (a, lat, lng) => a && Math.abs(a.lat - lat) < 1e-6 && Math.abs(a.lng - lng) < 1e-6;

    close(P.decode('8FVC9G8F+6X'), 47.3655625, 8.5249375) && close(P.decode('7FG49Q00+'), 20.375, 2.775)
      ? ok('full codes decode to the published centres (Zurich, and a padded code)')
      : fail(`decode: ${JSON.stringify([P.decode('8FVC9G8F+6X'), P.decode('7FG49Q00+')])}`);

    P.recoverNearest('9QCJ+2VX', 51.3708675, -1.217765625) === '9C3W9QCJ+2VX'
      ? ok('a short code is completed from a nearby point exactly as the specification’s own example')
      : fail(`recover gave ${P.recoverNearest('9QCJ+2VX', 51.3708675, -1.217765625)}`);

    // The homestay that OpenStreetMap does not have: 67P9+HV, Sarika, Nakhon Nayok.
    // Anchored on Nakhon Nayok town, it lands north-east of town near Wat Sri Wan.
    const full = P.recoverNearest('67P9+HV', 14.2057, 101.213);
    const at = full && P.decode(full);
    full === '7P6367P9+HV' && close(at, 14.2364375, 101.2696875)
      ? ok(`67P9+HV near Nakhon Nayok is ${full}: ${at.lat.toFixed(5)}, ${at.lng.toFixed(5)}`)
      : fail(`homestay code gave ${full} ${JSON.stringify(at)}`);

    // A four-character short code repeats every degree (about 110 km). Any town
    // within half a degree finds the same place; that is the whole bargain.
    const a = P.decode(P.recoverNearest('67P9+HV', 14.68, 101.74));
    const b = P.decode(P.recoverNearest('67P9+HV', 13.78, 100.81));
    close(a, 14.2364375, 101.2696875) && close(b, 14.2364375, 101.2696875)
      ? ok('a town anywhere up to half a degree away on either side finds the same place')
      : fail(`edge recovery: ${JSON.stringify([a, b])}`);

    // Shorten the code of any point to its last six characters, recover it from
    // a town up to ~45 km from the place, and land in the same 14 m square.
    let bad = 0;
    for (let i = 0; i < 3000; i++) {
      const own = P.encode(rnd() * 150 - 75, rnd() * 340 - 170);
      const place = P.decode(own);
      const town = { lat: place.lat + (rnd() - 0.5) * 0.9, lng: place.lng + (rnd() - 0.5) * 0.9 };
      if (P.recoverNearest(own.slice(4), town.lat, town.lng) !== own) bad++;
    }
    bad === 0
      ? ok('3,000 random places: a short code completed from a town up to ±45 km away comes back to the same place')
      : fail(`${bad} recoveries landed in the wrong cell`);

    const valid = ['67P9+HV', '7P6367P9+HV', '7FG49Q00+', 'CJ+2V', '8FVC9G8F+6X'];
    const invalid = ['67P9+H', 'ABC+DE', '1234+56', '7FG40Q00+', '+HV', '6+P9HV', '67P9HV'];
    valid.every((c) => P.isValid(c)) && invalid.every((c) => !P.isValid(c))
      ? ok('codes are checked: wrong letters, misplaced “+”, odd padding and one-digit tails are refused')
      : fail(`validity: ${[...valid.filter((c) => !P.isValid(c)), ...invalid.filter((c) => P.isValid(c))]}`);

    JSON.stringify(T.parseMapInput('67P9+HV สาริกา อำเภอเมืองนครนายก นครนายก')) ===
      JSON.stringify({ kind: 'pluscode', code: '67P9+HV', locality: 'สาริกา อำเภอเมืองนครนายก นครนายก' }) &&
    T.parseMapInput('7P6367P9+HV').kind === 'coords' &&
    T.parseMapInput('67P9+HV').kind === 'query'
      ? ok('pasted from Google, a code with its town is understood; a full code is a place by itself')
      : fail(`parse: ${JSON.stringify(T.parseMapInput('67P9+HV สาริกา อำเภอเมืองนครนายก นครนายก'))}`);
  }

  /* ── places used before ────────────────────────────────────────────── */
  section('road trip — places used before');
  {
    const hotel = { name: 'บ้านทอตะวัน', lat: 14.2363768, lng: 101.2696981 };
    let trip = T.addStop(T.emptyTrip(), null, { name: 'Central World', lat: 13.7466, lng: 100.5393 }).trip;
    trip = T.addStop(trip, trip.days[0].id, hotel).trip;
    const d2 = T.addDay(trip);
    trip = T.addStop(d2.trip, d2.dayId, { name: 'Khao Yai', lat: 14.44, lng: 101.37 }).trip;
    trip = T.addStop(trip, d2.dayId, hotel).trip; // back to the hotel

    const on = T.placesOnTrip(trip);
    on.map((x) => `${x.stop.name}@${x.label}`).join(', ') === 'Central World@Day 1 · 1, บ้านทอตะวัน@Day 1 · 2, Khao Yai@Day 2 · 1'
      ? ok('the places on this trip are listed once each, labelled where they first appear — the hotel once, not twice')
      : fail(`on trip: ${on.map((x) => `${x.stop.name}@${x.label}`).join(', ')}`);

    T.placeKey({ name: ' บ้านทอตะวัน ', lat: 14.23638, lng: 101.26970 }) === T.placeKey(hotel) &&
    T.placeKey({ name: 'บ้านทอตะวัน', lat: 14.25, lng: 101.27 }) !== T.placeKey(hotel)
      ? ok('the same name within about ten metres is one place; the same name across town is another')
      : fail('placeKey does not tell places apart properly');

    const sources = [
      { name: 'Old cafe', lat: 1, lng: 1, at: 100 },
      { name: 'Old cafe', lat: 1, lng: 1, at: 900 },          // used again later
      { name: 'Khao Yai', lat: 14.44, lng: 101.37, at: 800 },  // already on this trip
      { name: 'Forgotten', lat: 2, lng: 2, at: 950 },
      { name: '', lat: 3, lng: 3, at: 999 },                   // nameless pin
      { name: 'Gas station', lat: 4, lng: 4, at: 500 },
    ];
    const recent = T.recentPlaces(
      sources,
      new Set(on.map((x) => T.placeKey(x.stop))),
      new Set([T.placeKey({ name: 'Forgotten', lat: 2, lng: 2 })]),
    );
    recent.map((p) => `${p.name}:${p.at}`).join(', ') === 'Old cafe:900, Gas station:500'
      ? ok('recent places come newest first, each once, without what is on the trip, what was forgotten, or nameless pins')
      : fail(`recent: ${recent.map((p) => `${p.name}:${p.at}`).join(', ')}`);

    let list = [];
    for (let i = 0; i < 60; i++) list = T.rememberPlace(list, { name: `P${i % 45}`, lat: i % 45, lng: 0, at: i });
    list.length === 40 && list[0].name === 'P14' && new Set(list.map(T.placeKey)).size === 40
      ? ok('remembering puts the place first, never twice, and keeps the list to forty')
      : fail(`remember: ${list.length} ${list[0] && list[0].name}`);

    const names = [{ name: 'บ้านทอตะวัน Tortawan home' }, { name: 'Central World' }, { name: 'ทอ ตะวัน รีสอร์ท' }];
    T.matchPlaces(names, 'ทอตะวัน').length === 2 &&
    T.matchPlaces(names, 'tortawan').length === 1 &&
    T.matchPlaces(names, '  ').length === 0
      ? ok('typing part of a name finds it, with or without the spaces Thai names sometimes have')
      : fail(`match: ${JSON.stringify(T.matchPlaces(names, 'ทอตะวัน'))}`);
  }

  /* ── handing the day to a navigation app ───────────────────────────── */
  section('road trip — navigate');
  {
    const pts = Array.from({ length: 15 }, (_, i) => ({ lat: 13 + i / 10, lng: 100 + i / 10 }));
    const url = new URL(T.directionsUrl(pts));
    const waypoints = url.searchParams.get('waypoints').split('|');
    url.searchParams.get('origin') === '13.000000,100.000000' &&
    url.searchParams.get('destination') === '14.400000,101.400000' &&
    waypoints.length === T.MAX_WAYPOINTS &&
    url.searchParams.get('travelmode') === 'driving'
      ? ok('a long day opens in Google Maps from its first stop to its last, with as many stops between as it takes')
      : fail(`directions url ${url}`);

    T.directionsUrl([]) === null && T.directionsUrl([pts[0]]).includes('/search/')
      ? ok('no stops is no link; one stop is a pin, not directions')
      : fail('edge cases of directions wrong');
  }

  /* ── rows from the database ────────────────────────────────────────── */
  section('road trip — reading it back from the database');
  {
    const t = T.tripFromRows(
      [{ id: 'd1', label: 'Bangkok' }, { id: 'd2', label: null }],
      [
        { id: 's1', day_id: 'd1', name: 'A', lat: '13.7', lng: '100.5', note: null },
        { id: 's2', day_id: 'd2', name: 'B', lat: 14, lng: 101, note: 'lunch' },
        { id: 's3', day_id: 'gone', name: 'C', lat: 1, lng: 1, note: '' },
        { id: 's4', day_id: 'd2', name: 'D', lat: 'nonsense', lng: 1, note: '' },
      ],
      { kmPerLitre: '12.5', pricePerLitre: null, expenseId: null },
    );
    t.days.length === 2 &&
    t.days[0].stops[0].lat === 13.7 &&
    t.days[1].stops.length === 1 &&
    t.days[1].stops[0].note === 'lunch' &&
    t.days[1].label === '' &&
    t.fuel.kmPerLitre === 12.5 &&
    t.fuel.pricePerLitre === null
      ? ok('rows fold back into days in order; a stop on no known day, or with no position, is dropped')
      : fail(`tripFromRows gave ${JSON.stringify(t)}`);
  }

  /* ── the share link ────────────────────────────────────────────────── */
  section('road trip — travels in the link');
  {
    const party = newParty();
    party.title = 'Khao Yai weekend';
    let trip = T.addStop(party.trip, null, { name: 'Central World', lat: 13.746612, lng: 100.539301 }).trip;
    trip = T.addStop(trip, trip.days[0].id, { name: 'อยุธยา', lat: 14.3557, lng: 100.5677, note: 'lunch' }).trip;
    const d2 = T.addDay(trip);
    trip = T.addStop(d2.trip, d2.dayId, { name: 'Khao Yai', lat: 14.44, lng: 101.37 }).trip;
    trip = T.renameDay(trip, d2.dayId, 'Park');
    trip = T.setFuel(trip, { kmPerLitre: 14.5, pricePerLitre: 3290 });
    party.trip = trip;

    const back = decodeParty(encodeParty(party)).party.trip;
    const shape = (t) =>
      t.days.map((d) => [d.label, d.stops.map((s) => [s.name, s.lat.toFixed(5), s.lng.toFixed(5), s.note])]);
    JSON.stringify(shape(back)) === JSON.stringify(shape(trip)) &&
    back.fuel.kmPerLitre === 14.5 &&
    back.fuel.pricePerLitre === 3290
      ? ok('days, places (Thai names too), notes and fuel settings survive the link, to about a metre')
      : fail(`link round trip: ${JSON.stringify(shape(back))}`);

    // the fuel expense is still the fuel expense on the far side of the link
    const withFuel = { ...party, items: [
      { id: 'dinner', name: 'Dinner', amount: 50000, payerId: null, bearerIds: [], weights: {}, extras: {} },
      { id: 'gas', name: 'Fuel', amount: 154100, payerId: null, bearerIds: [], weights: {}, extras: {} },
    ] };
    withFuel.trip = T.setFuel(withFuel.trip, { expenseId: 'gas' });
    const arrived = decodeParty(encodeParty(withFuel)).party;
    const linked = arrived.items.find((i) => i.id === arrived.trip.fuel.expenseId);
    linked && linked.name === 'Fuel' && linked.amount === 154100
      ? ok('the link remembers which expense is the fuel, so it is updated, not added twice')
      : fail(`fuel expense link lost: ${JSON.stringify(arrived.trip.fuel)}`);

    const plain = newParty();
    plain.title = 'Just dinner';
    !('r' in JSON.parse(Buffer.from(encodeParty(plain), 'base64url').toString()))
      ? ok('an event with no trip adds nothing to its link')
      : fail('an empty trip made the link longer');

    const old = decodeParty(
      Buffer.from(JSON.stringify({ v: 3, t: 'Old', c: 'THB', p: ['A'], i: [] })).toString('base64url'),
    );
    old && old.party.trip.days.length === 0
      ? ok('a link from before road trips opens with an empty trip')
      : fail('old link broke');

    const junk = decodeParty(
      Buffer.from(
        JSON.stringify({
          v: 4, t: 'x', c: 'THB', p: [], i: [],
          r: [[['ok', [['fine', 1374660, 10053930], ['broken', 'x', 1], 'nonsense', ['north', 99999999, 0]]], 'bad'], -3, 'x'],
        }),
      ).toString('base64url'),
    );
    const jt = junk && junk.party.trip;
    jt && jt.days.length === 1 && jt.days[0].stops.length === 1 && jt.fuel.kmPerLitre === null
      ? ok('a hand-edited link loses only the stops that make no sense, never the trip')
      : fail(`junk trip decoded as ${JSON.stringify(jt)}`);
  }

  /* ── keeping it ────────────────────────────────────────────────────── */
  section('road trip — worth keeping');
  {
    const p = newParty();
    const planned = { ...p, trip: T.addStop(p.trip, null, { name: 'x', lat: 1, lng: 1 }).trip };
    !isWorthKeeping(p) && isWorthKeeping(planned)
      ? ok('a planned trip with no spending yet is filed to history, not thrown away')
      : fail('a trip-only event would be discarded');
  }

  /* ── saved data that cannot be read is never written over ─────────── */
  section('saved data — never lost to a bad read');
  {
    const mem = {};
    const prev = global.localStorage;
    global.localStorage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; } };
    const { loadStore } = require('../.verify/store.js');
    mem['brospayday.store.v2'] = '{"version":2,"profiles":[{"id":"p"'; // cut off mid-write
    const r = loadStore();
    r.firstRun && mem['brospayday.store.v2.unreadable'] === '{"version":2,"profiles":[{"id":"p"'
      ? ok('saved data that cannot be read is set aside before the app starts clean, not written over')
      : fail('unreadable saved data was not kept');
    global.localStorage = prev;
  }

  /* ── device events moving into an account ─────────────────────────── */
  section('signing in — device events move into the account');
  {
    const { emptyStore, eventsToMove } = require('../.verify/store.js');
    const st = emptyStore();
    const pid = st.activeProfileId;
    const mk = (id, withMoney) => {
      const p = { ...newParty(), id };
      if (withMoney) p.items = [{ id: `i-${id}`, name: 'x', amount: 100, payerId: null, bearerIds: [], weights: {}, extras: {} }];
      return p;
    };
    const tripOnly = { ...mk('trip-only', false), trip: T.addStop(newParty().trip, null, { name: 'x', lat: 1, lng: 1 }).trip };
    st.current[pid] = mk('open-now', true);
    st.history[pid] = [mk('old-1', true), mk('empty', false), tripOnly, mk('already-there', true), mk('moved-before', true)];
    // a second device profile holding the same event must not send it twice
    st.profiles.push({ id: 'p2', name: 'Friend', createdAt: 1 });
    st.current.p2 = mk('old-1', true);
    st.history.p2 = [];

    const ids = eventsToMove(st, new Set(['already-there']), ['moved-before']).map((p) => p.id);
    ids.join(',') === 'open-now,old-1,trip-only'
      ? ok('the open event, history and a trip-only plan move; empty ones, ones already there, and ones moved before do not — each once')
      : fail(`would move ${ids.join(',')}`);

    eventsToMove(st, new Set(), ids).filter((p) => ids.includes(p.id)).length === 0
      ? ok('once moved, an event never moves again — not into this account, not into anyone else’s')
      : fail('a moved event would be sent again');
  }

  /* ── what reaches the database ─────────────────────────────────────── */
  section('road trip — what reaches the database');
  {
    const base = newParty();
    const one = T.addStop(base.trip, null, { name: 'A', lat: 13, lng: 100 });
    const withA = { ...base, trip: one.trip };

    const first = diffParty(base, withA).filter((o) => o.table.startsWith('trip_'));
    first.map((o) => `${o.table}:${o.op}`).join(',') === 'trip_days:upsert,trip_stops:upsert'
      ? ok('the first place writes its day, then itself — in that order, so the stop has a day to point at')
      : fail(`first place emitted ${JSON.stringify(first)}`);

    const withAB = { ...withA, trip: T.addStop(withA.trip, one.dayId, { name: 'B', lat: 14, lng: 101 }).trip };
    const second = diffParty(withA, withAB).filter((o) => o.table.startsWith('trip_'));
    second.length === 1 && second[0].table === 'trip_stops' && second[0].stop.name === 'B'
      ? ok('another place writes one row and nothing else')
      : fail(`second place emitted ${JSON.stringify(second)}`);

    diffParty(withAB, withAB).length === 0
      ? ok('an untouched trip writes nothing')
      : fail('an untouched trip wrote something');

    const [aId, bId] = withAB.trip.days[0].stops.map((s) => s.id);
    const swapped = { ...withAB, trip: T.moveStop(withAB.trip, bId, one.dayId, 0) };
    const reorder = diffParty(withAB, swapped).filter((o) => o.table.startsWith('trip_'));
    reorder.length === 2 && reorder.every((o) => o.table === 'trip_stops' && o.op === 'upsert')
      ? ok('swapping two places rewrites those two rows')
      : fail(`reorder emitted ${JSON.stringify(reorder.map((o) => o.table + o.op))}`);

    // two people adding to two different days write to different rows
    const twoDays = T.addDay(withAB.trip, 'day2');
    const shared = { ...withAB, trip: twoDays.trip };
    const mine = { ...shared, trip: T.addStop(shared.trip, one.dayId, { name: 'mine', lat: 1, lng: 1 }).trip };
    const theirs = { ...shared, trip: T.addStop(shared.trip, 'day2', { name: 'theirs', lat: 2, lng: 2 }).trip };
    const ids = (ops) => ops.filter((o) => o.table.startsWith('trip_')).map((o) => o.id);
    const overlap = ids(diffParty(shared, mine)).filter((x) => ids(diffParty(shared, theirs)).includes(x));
    overlap.length === 0
      ? ok('two people adding places to different days write to different rows')
      : fail(`trip edits collided on ${overlap}`);

    // removing a day: one delete for the day, none for its stops — the cascade has them
    const gone = { ...withAB, trip: T.removeDay(withAB.trip, one.dayId) };
    const del = diffParty(withAB, gone).filter((o) => o.table.startsWith('trip_'));
    del.length === 1 && del[0].table === 'trip_days' && del[0].op === 'delete'
      ? ok('removing a day is one delete; its places go with it in the database')
      : fail(`removing a day emitted ${JSON.stringify(del)}`);

    // a stop moved off a day that is then removed lands before the day goes
    const moveThenDrop = (() => {
      let t = T.addDay(withAB.trip, 'keep').trip;
      t = T.moveStop(t, aId, 'keep', 0);
      t = T.removeDay(t, one.dayId);
      return { ...withAB, trip: t };
    })();
    const ops = diffParty(withAB, moveThenDrop);
    const moveAt = ops.findIndex((o) => o.table === 'trip_stops' && o.id === aId && o.op === 'upsert');
    const dropAt = ops.findIndex((o) => o.table === 'trip_days' && o.op === 'delete');
    moveAt >= 0 && dropAt > moveAt && !ops.some((o) => o.table === 'trip_stops' && o.op === 'delete' && o.id === aId)
      ? ok('a place rescued from a day being removed is moved first and never deleted')
      : fail(`move-then-drop order: ${JSON.stringify(ops.map((o) => `${o.table}:${o.op}:${o.id}`))}`);

    const pricier = { ...withAB, trip: T.setFuel(withAB.trip, { pricePerLitre: 3900 }) };
    const fuelOps = diffParty(withAB, pricier);
    fuelOps.length === 1 && fuelOps[0].table === 'parties'
      ? ok('changing the fuel price rewrites the event row and nothing else')
      : fail(`fuel change emitted ${JSON.stringify(fuelOps.map((o) => o.table))}`);
  }
};
