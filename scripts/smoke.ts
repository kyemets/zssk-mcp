// Smoke test: runs every tool against the live feed. Exits non-zero on any
// assertion failure so it can gate a prod deploy without a test framework.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { FEED_MAX_AGE_MS, loadGtfs } from "../src/adapters/gtfs-loader.js";
import { createMcpServer } from "../src/adapters/mcp-server.js";
import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import {
  serviceRunsOn,
  toClock,
  toGtfsDate,
} from "../src/use-cases/service-calendar.js";
import {
  findConnection,
  type SortBy,
} from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { findConnectionWithTwoTransfers } from "../src/use-cases/find-connection-with-two-transfers.js";
import { findTripByNumber } from "../src/use-cases/find-trip-by-number.js";
import { findStationsNearby } from "../src/use-cases/find-stations-nearby.js";
import { resolvePlace } from "../src/use-cases/resolve-place.js";
import { resolveStation } from "../src/use-cases/resolve-station.js";
import { searchStations } from "../src/use-cases/search-stations.js";
import { exportIcs } from "../src/use-cases/export-ics.js";
import { renderTripRoute } from "../src/use-cases/render-trip-route.js";
import { renderServiceCalendar } from "../src/use-cases/render-service-calendar.js";
import { renderTimetableChart } from "../src/use-cases/render-timetable-chart.js";
import { nextDeparturesFrom } from "../src/use-cases/next-departures-from.js";
import { getTripGeojson } from "../src/use-cases/get-trip-geojson.js";
import { compareTrips } from "../src/use-cases/compare-trips.js";
import { findReachableStations } from "../src/use-cases/find-reachable-stations.js";
import { renderTripMap } from "../src/use-cases/render-trip-map.js";
import { renderReachableMap } from "../src/use-cases/render-reachable-map.js";
import { getTimetable } from "../src/use-cases/get-timetable.js";
import { listLines } from "../src/use-cases/list-lines.js";
import { planTrip, type Journey } from "../src/use-cases/plan-trip.js";
import { checkDelay } from "../src/use-cases/check-delay.js";
import { resolveAgencies } from "../src/use-cases/resolve-agency.js";
import { trainCategory } from "../src/use-cases/train-category.js";
import { getFeedWarning, buildFeedInfo } from "../src/use-cases/feed-status.js";

const ZSSK_NAME = "Železničná spoločnosť Slovensko, a.s.";
const REGIOJET_NAME = "RegioJet,a.s.";
const LEO_EXPRESS_CZ_NAME = "Leo Express s.r.o.";
const LEO_EXPRESS_SK_NAME = "Leo Express Slovensko s.r.o.";
const TREZKA_NAME = "Trenčianska elektrická železnica, n.o.";

const BA_HL_ST_LAT = 48.1598;
const BA_HL_ST_LON = 17.1064;

// The moment the checks are run as of. SMOKE_DATE moves it, so that a public
// holiday or the feed's last day can be tried without waiting for one: a
// date, or a date and time such as 2026-12-31T23:00+01:00.
const NOW = new Date(process.env.SMOKE_DATE ?? Date.now());
assert(
  !Number.isNaN(NOW.getTime()),
  `SMOKE_DATE is not a date: ${process.env.SMOKE_DATE}`,
);

function todayIso(): string {
  return NOW.toISOString().slice(0, 10);
}

// A whole number of days on from an ISO date, or back.
function shiftDay(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

// The weekday the checks are run for: the first one, from the given day on,
// on which the train they are built around runs. Which days those are is
// the feed's to say, not the calendar's: Ex 603 is not in the 2026/27
// timetable on 25 December or 1 January. Where the feed ends before such a
// day comes, as on its last Saturday, the last one before is taken.
function weekdayItRunsOn(
  gtfs: GtfsIndex,
  input: Readonly<{ trainNumber: string; from: string }>,
): string {
  const itRunsOn = (date: string): boolean => {
    const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) return false;
    const found = findTripByNumber(gtfs, {
      trainNumber: input.trainNumber,
      date,
      wheelchairOnly: false,
    });
    return found.status === "ok";
  };

  for (
    let date = input.from;
    toGtfsDate(date) <= gtfs.feedEndDate;
    date = shiftDay(date, 1)
  ) {
    if (itRunsOn(date)) return date;
  }
  for (
    let date = shiftDay(input.from, -1);
    toGtfsDate(date) >= gtfs.feedStartDate;
    date = shiftDay(date, -1)
  ) {
    if (itRunsOn(date)) return date;
  }
  assert(false, `${input.trainNumber} runs on no weekday of the feed`);
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`[smoke] FAIL: ${msg}`);
    process.exit(1);
  }
}

function assertAliasResolvesTo(
  gtfs: Awaited<ReturnType<typeof loadGtfs>>["gtfs"],
  query: string,
  expectedNames: ReadonlyArray<string>,
): void {
  const match = resolveAgencies(query, gtfs.agenciesById);
  assert(match.kind === "matched", `alias "${query}" did not resolve`);
  const got = match.agencies.map((a) => a.agencyName).sort();
  const want = [...expectedNames].sort();
  const same = got.length === want.length && got.every((n, i) => n === want[i]);
  assert(
    same,
    `alias "${query}" resolved to [${got.join(" | ")}], expected [${want.join(" | ")}]`,
  );
}

// How long a change of trains takes when a question does not say.
const USUAL_WAIT = { minTransferMinutes: 5, maxTransferMinutes: 180 };
// The single search, asked as a client that leaves `max_transfers` out
// asks it: for as many changes as it goes to.
const MOST_CHANGES = { maxTransfers: 2 } as const;

type FcInput = Parameters<typeof findConnection>[1];

// Tiny builder to keep the dozen-ish findConnection() calls below readable —
// only the fields that vary are passed as overrides.
function fc(
  overrides: Partial<FcInput> & Pick<FcInput, "from" | "to" | "date">,
): FcInput {
  return {
    departureAfter: "00:00",
    arriveBy: null,
    operator: null,
    trainTypes: null,
    via: null,
    wheelchairOnly: false,
    sortBy: "earliest_departure" as SortBy,
    line: null,
    offset: 0,
    limit: 20,
    ...overrides,
  };
}

async function main(): Promise<void> {
  const coldStart = Date.now();
  const feed = await loadGtfs();
  const gtfs = feed.gtfs;
  const coldMs = Date.now() - coldStart;

  const stopTimes = Array.from(gtfs.stopTimesByTrip.values()).reduce(
    (n, a) => n + a.length,
    0,
  );

  // Conservative floors: trip only on catastrophic feed breakage.
  assert(
    gtfs.stopsById.size > 100,
    `stops index too small: ${gtfs.stopsById.size}`,
  );
  assert(
    gtfs.tripsById.size > 500,
    `trips index too small: ${gtfs.tripsById.size}`,
  );
  assert(
    gtfs.routesById.size > 100,
    `routes index too small: ${gtfs.routesById.size}`,
  );
  assert(gtfs.agenciesById.size > 0, `agencies index empty`);
  assert(stopTimes > 10000, `stop_times index too small: ${stopTimes}`);
  assert(
    gtfs.servicesById.size > 10,
    `services index too small: ${gtfs.servicesById.size}`,
  );
  assert(
    /^\d{8}$/.test(gtfs.feedVersion),
    `feedVersion not YYYYMMDD: ${gtfs.feedVersion}`,
  );
  assert(
    /^\d{8}$/.test(gtfs.feedStartDate),
    `feedStartDate not YYYYMMDD: ${gtfs.feedStartDate}`,
  );
  assert(
    /^\d{8}$/.test(gtfs.feedEndDate),
    `feedEndDate not YYYYMMDD: ${gtfs.feedEndDate}`,
  );
  assert(
    gtfs.feedEndDate > gtfs.feedStartDate,
    `feedEndDate not after feedStartDate`,
  );

  assertAliasResolvesTo(gtfs, "ZSSK", [ZSSK_NAME]);
  assertAliasResolvesTo(gtfs, "zssk", [ZSSK_NAME]);
  assertAliasResolvesTo(gtfs, "Slovakrail", [ZSSK_NAME]);
  assertAliasResolvesTo(gtfs, "RegioJet", [REGIOJET_NAME]);
  assertAliasResolvesTo(gtfs, "RJ", [REGIOJET_NAME]);
  assertAliasResolvesTo(gtfs, "LE", [LEO_EXPRESS_CZ_NAME, LEO_EXPRESS_SK_NAME]);
  assertAliasResolvesTo(gtfs, "Leo Express", [
    LEO_EXPRESS_CZ_NAME,
    LEO_EXPRESS_SK_NAME,
  ]);
  // Trezka is not in the 2026/27 feed, so its alias is checked against a
  // hand-built agency instead of the live list.
  const trezka = resolveAgencies(
    "Trezka",
    new Map([
      [
        "trezka",
        {
          agencyId: "trezka",
          agencyName: TREZKA_NAME,
          agencyUrl: "",
          agencyTimezone: "",
        },
      ],
    ]),
  );
  assert(trezka.kind === "matched", 'alias "Trezka" did not resolve');

  assert(trainCategory("Ex 603") === "Ex", "trainCategory('Ex 603')");
  assert(trainCategory("R 681") === "R", "trainCategory('R 681')");
  assert(trainCategory("RJ 1046") === "RJ", "trainCategory('RJ 1046')");
  assert(trainCategory("REX 1954") === "REX", "trainCategory('REX 1954')");
  assert(trainCategory("Os 3960") === "Os", "trainCategory('Os 3960')");
  assert(trainCategory("") === null, "trainCategory('')");

  console.log("\n=== dataset ===");
  console.log({
    feedVersion: gtfs.feedVersion,
    feedValidity: `${gtfs.feedStartDate} → ${gtfs.feedEndDate}`,
    stops: gtfs.stopsById.size,
    trips: gtfs.tripsById.size,
    routes: gtfs.routesById.size,
    agencies: gtfs.agenciesById.size,
    stopTimes,
    services: gtfs.servicesById.size,
    coldStartMs: coldMs,
    feedWarning: getFeedWarning(gtfs, NOW),
  });

  // Ex 603 is the train the trip checks further down are about.
  const weekday = weekdayItRunsOn(gtfs, {
    trainNumber: "Ex 603",
    from: todayIso(),
  });

  // === find_connection ===
  console.log(`\n=== find_connection  (Bratislava → Košice, ${weekday}) ===`);
  const direct = findConnection(
    gtfs,
    fc({ from: "Bratislava hl.st.", to: "Košice", date: weekday }),
  );
  assert(
    direct.status === "ok",
    `find_connection unexpected status: ${direct.status}`,
  );
  assert(
    direct.connections.length > 0,
    `find_connection returned zero connections`,
  );
  const first = direct.connections[0];
  assert(first !== undefined, "connections[0] defined");
  assert(
    first.durationMinutes > 0,
    `durationMinutes missing: ${first.durationMinutes}`,
  );
  assert(
    typeof first.international === "boolean",
    `international field missing`,
  );
  assert(Array.isArray(first.borderCountries), `borderCountries field missing`);
  assert(first.booking.url.startsWith("https://"), `booking URL missing`);
  console.log(
    `count=${direct.connections.length}, first=${first.trainNumber} @ ${first.departureTime} (${first.durationMinutes} min, booking=${first.booking.provider})`,
  );

  // v0.2: operator filter (tight)
  const zsskOnly = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      operator: "ZSSK",
    }),
  );
  assert(
    zsskOnly.status === "ok",
    `find_connection(operator=ZSSK) status: ${zsskOnly.status}`,
  );
  const zsskLeak = zsskOnly.connections.find((c) => c.agency !== ZSSK_NAME);
  assert(
    zsskLeak === undefined,
    `ZSSK filter leaked non-ZSSK agency: ${zsskLeak?.agency ?? ""}`,
  );

  // v0.3: train_types filter
  const exOnly = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      trainTypes: ["Ex"],
    }),
  );
  assert(
    exOnly.status === "ok",
    `find_connection(train_types=Ex) status: ${exOnly.status}`,
  );
  assert(
    exOnly.connections.length > 0,
    `no Ex trains found between Bratislava and Košice`,
  );
  const exLeak = exOnly.connections.find(
    (c) => !c.trainNumber.startsWith("Ex "),
  );
  assert(
    exLeak === undefined,
    `Ex filter leaked: ${exLeak?.trainNumber ?? ""}`,
  );
  assert(
    exOnly.connections.length < direct.connections.length,
    `train_types filter did not shrink the result`,
  );

  // v0.4: via filter
  const viaZilina = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      via: "Žilina",
    }),
  );
  assert(viaZilina.status === "ok", `via status: ${viaZilina.status}`);
  assert(viaZilina.via !== null, `via name not echoed`);
  assert(
    viaZilina.connections.length > 0,
    `via=Žilina: expected ≥1 connection`,
  );
  assert(
    viaZilina.connections.length <= direct.connections.length,
    `via filter did not shrink or equal`,
  );

  const viaTypo = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      via: "Atlantida",
    }),
  );
  assert(
    viaTypo.status === "no_match" && viaTypo.which === "via",
    `expected no_match/via, got ${viaTypo.status}`,
  );

  // v0.4: arrive_by gate
  const arriveEarly = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      arriveBy: "12:00",
    }),
  );
  assert(
    arriveEarly.status === "ok",
    `arrive_by status: ${arriveEarly.status}`,
  );
  const lateArrival = arriveEarly.connections.find(
    (c) => c.arrivalTime > "12:00",
  );
  assert(
    lateArrival === undefined,
    `arrive_by=12:00 leaked ${lateArrival?.arrivalTime ?? ""}`,
  );
  assert(
    arriveEarly.connections.length < direct.connections.length,
    `arrive_by did not shrink result`,
  );

  // === v0.5: sort_by produces different orderings ===
  console.log(
    `\n=== find_connection sort_by variants (Bratislava → Košice, ${weekday}) ===`,
  );
  const byDep = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      sortBy: "earliest_departure",
    }),
  );
  const byArr = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      sortBy: "earliest_arrival",
    }),
  );
  const byDur = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      sortBy: "shortest_trip",
    }),
  );
  assert(
    byDep.status === "ok" && byArr.status === "ok" && byDur.status === "ok",
    "all sort variants ok",
  );

  // Monotonicity of each sort.
  for (let i = 1; i < byDep.connections.length; i++) {
    const prev = byDep.connections[i - 1];
    const curr = byDep.connections[i];
    assert(prev !== undefined && curr !== undefined, "dep pair");
    assert(
      curr.departureTime >= prev.departureTime,
      `earliest_departure not monotonic at ${i}`,
    );
  }
  for (let i = 1; i < byArr.connections.length; i++) {
    const prev = byArr.connections[i - 1];
    const curr = byArr.connections[i];
    assert(prev !== undefined && curr !== undefined, "arr pair");
    assert(
      curr.arrivalTime >= prev.arrivalTime,
      `earliest_arrival not monotonic at ${i}`,
    );
  }
  for (let i = 1; i < byDur.connections.length; i++) {
    const prev = byDur.connections[i - 1];
    const curr = byDur.connections[i];
    assert(prev !== undefined && curr !== undefined, "dur pair");
    assert(
      curr.durationMinutes >= prev.durationMinutes,
      `shortest_trip not monotonic at ${i}`,
    );
  }

  const durationsDep = byDep.connections.map((c) => c.durationMinutes);
  const durationsDur = byDur.connections.map((c) => c.durationMinutes);
  // shortest_trip's first element must have duration ≤ any other ordering's first element.
  const firstByDep = byDep.connections[0];
  const firstByDur = byDur.connections[0];
  assert(
    firstByDep !== undefined && firstByDur !== undefined,
    "first elements defined",
  );
  assert(
    firstByDur.durationMinutes <= firstByDep.durationMinutes,
    `shortest_trip did not prioritise short trips`,
  );
  console.log(`  earliest_departure: first duration=${durationsDep[0]} min`);
  console.log(`  shortest_trip:      first duration=${durationsDur[0]} min`);

  // === v0.5: international / booking on cross-border RJ to Prague ===
  console.log(`\n=== international + booking on RJ Žilina → Praha ===`);
  const rjToPrague = findConnection(
    gtfs,
    fc({
      from: "Žilina",
      to: "Praha hl.n.",
      date: weekday,
      operator: "RegioJet",
    }),
  );
  if (rjToPrague.status === "ok" && rjToPrague.connections.length > 0) {
    const intlFirst = rjToPrague.connections[0];
    assert(intlFirst !== undefined, "intl first");
    assert(
      intlFirst.international === true,
      `expected international=true for Žilina → Praha, got false`,
    );
    assert(
      intlFirst.borderCountries.includes("CZ"),
      `expected CZ in borderCountries, got [${intlFirst.borderCountries.join(",")}]`,
    );
    assert(
      intlFirst.booking.provider === "RegioJet",
      `expected RegioJet booking provider, got ${intlFirst.booking.provider}`,
    );
    console.log(
      `  first: ${intlFirst.trainNumber}, countries=[${intlFirst.borderCountries.join(",")}], booking=${intlFirst.booking.provider} ${intlFirst.booking.url}`,
    );
  } else {
    // Non-fatal — Žilina→Praha RJ services may not run every day.
    console.log(`  skipped: no RJ to Praha on ${weekday}`);
  }

  // === wheelchair_only, date_out_of_range — same shape as v0.4 ===
  const wheelchairSet = getTimetable(gtfs, {
    station: "Bratislava hl.st.",
    date: weekday,
    offset: 0,
    limit: 50,
    operator: null,
    trainTypes: null,
    wheelchairOnly: true,
    line: null,
  });
  assert(
    wheelchairSet.status === "ok",
    `wheelchair_only status: ${wheelchairSet.status}`,
  );
  const wcLeak = wheelchairSet.departures.find(
    (d) => d.wheelchairAccessible !== 1,
  );
  assert(
    wcLeak === undefined,
    `wheelchair_only leaked trip with wheelchairAccessible=${wcLeak?.wheelchairAccessible ?? "?"}`,
  );

  const farPast = "2020-01-01";
  const farFuture = "2030-01-01";
  const dateOoR = findConnection(
    gtfs,
    fc({ from: "Bratislava hl.st.", to: "Košice", date: farPast }),
  );
  assert(
    dateOoR.status === "date_out_of_range",
    `far-past direct: got ${dateOoR.status}`,
  );
  const dateOoRTT = getTimetable(gtfs, {
    station: "Žilina",
    date: farFuture,
    offset: 0,
    limit: 5,
    operator: null,
    trainTypes: null,
    wheelchairOnly: false,
    line: null,
  });
  assert(
    dateOoRTT.status === "date_out_of_range",
    `far-future timetable: got ${dateOoRTT.status}`,
  );

  // === find_connection_with_transfer ===
  console.log(
    `\n=== find_connection_with_transfer  (Bratislava → Prešov, ${weekday}) ===`,
  );
  const toPresov = {
    from: "Bratislava hl.st.",
    to: "Prešov",
    date: weekday,
    departureAfter: "06:00",
    arriveBy: null,
    operator: null,
    trainTypes: null,
    via: null,
    wheelchairOnly: false,
    sortBy: "earliest_arrival" as SortBy,
    ...USUAL_WAIT,
    offset: 0,
    limit: 20,
  };
  const transfers = findConnectionWithTransfer(gtfs, toPresov);
  assert(transfers.status === "ok", `transfers status: ${transfers.status}`);

  // Whatever the feed holds, the answer must not repeat itself: one journey
  // per pair of trains, and none that another one in the answer beats.
  // Clock strings are zero-padded, so they compare the way times do.
  const trainPairs = transfers.itineraries.map((itinerary) =>
    itinerary.legs.map((leg) => `${leg.tripId}@${leg.serviceDate}`).join(">"),
  );
  assert(
    new Set(trainPairs).size === trainPairs.length,
    `the same two trains are offered more than once`,
  );
  for (const itinerary of transfers.itineraries) {
    const beaten = transfers.itineraries.some(
      (other) =>
        other.departureTime >= itinerary.departureTime &&
        other.arrivalTime <= itinerary.arrivalTime &&
        (other.departureTime > itinerary.departureTime ||
          other.arrivalTime < itinerary.arrivalTime),
    );
    assert(
      !beaten,
      `change at ${itinerary.transferAt} (${itinerary.departureTime}→${itinerary.arrivalTime}) is beaten by another journey in the same answer`,
    );
  }
  if (transfers.itineraries.length > 0) {
    const firstItin = transfers.itineraries[0];
    assert(firstItin !== undefined, "itinerary[0] present");
    assert(
      firstItin.transferWaitMinutes >= 5,
      `transfer wait under 5 min: ${firstItin.transferWaitMinutes}`,
    );
    assert(
      firstItin.legs[0].tripId !== firstItin.legs[1].tripId,
      `same trip used for both legs`,
    );
    assert(
      firstItin.legs[0].booking.url.startsWith("https://"),
      `leg1 booking missing`,
    );
    assert(firstItin.legs[0].durationMinutes > 0, `leg1 duration missing`);
    console.log(
      `count=${transfers.itineraries.length}, first via ${firstItin.transferAt} (wait ${firstItin.transferWaitMinutes} min, total ${firstItin.totalDurationMinutes} min)`,
    );
  }

  // === plan_trip ===
  console.log(`\n=== plan_trip  (Bratislava → Prešov, ${weekday}) ===`);
  const plan = planTrip(gtfs, { ...toPresov, ...MOST_CHANGES });
  assert(plan.status === "ok", `plan_trip status: ${plan.status}`);
  const twoChanges = findConnectionWithTwoTransfers(gtfs, toPresov);
  assert(twoChanges.status === "ok", `two changes: ${twoChanges.status}`);
  const everyDirect = findConnection(
    gtfs,
    fc({ ...toPresov, limit: Number.POSITIVE_INFINITY }),
  );
  assert(everyDirect.status === "ok", `direct status: ${everyDirect.status}`);
  for (const journey of plan.journeys) {
    assert(
      journey.legs.length === journey.changes + 1,
      `a journey with ${journey.changes} changes has ${journey.legs.length} legs`,
    );
    if (journey.changes === 0) continue;
    const beaten = everyDirect.connections.some(
      (train) =>
        train.departureTime >= journey.departureTime &&
        train.arrivalTime <= journey.arrivalTime,
    );
    assert(
      !beaten,
      `plan_trip offers ${journey.changes} changes (${journey.departureTime}→${journey.arrivalTime}) that a direct train beats`,
    );
  }
  // The planner can do no better and no worse than the best of the three
  // searches it is made of.
  const bestArrival = [
    everyDirect.connections[0]?.arrivalTime,
    transfers.itineraries[0]?.arrivalTime,
    ...twoChanges.itineraries.map((itinerary) => itinerary.arrivalTime),
  ]
    .filter((time) => time !== undefined)
    .sort()[0];
  assert(
    plan.journeys[0]?.arrivalTime === bestArrival,
    `plan_trip's earliest arrival is ${plan.journeys[0]?.arrivalTime}, the searches' is ${bestArrival}`,
  );
  console.log(
    `count=${plan.journeys.length}: ` +
      `${plan.journeys.filter((j) => j.changes === 0).length} direct, ` +
      `${plan.journeys.filter((j) => j.changes === 1).length} with a change, ` +
      `${plan.journeys.filter((j) => j.changes === 2).length} with two`,
  );

  // === plan_trip by the name of a town ===
  console.log(`\n=== plan_trip  (Bratislava → Wien by town name, ${weekday}) ===`);
  const toWien = {
    ...toPresov,
    to: "Wien",
    departureAfter: "00:00",
    limit: Number.POSITIVE_INFINITY,
  };
  const byTown = planTrip(gtfs, {
    ...toWien,
    ...MOST_CHANGES,
    from: "Bratislava",
  });
  assert(byTown.status === "ok", `plan_trip by town status: ${byTown.status}`);
  assert(
    byTown.fromStations.length > 1 && byTown.toStations.length > 1,
    `town names cover ${byTown.fromStations.length} and ${byTown.toStations.length} stations`,
  );
  // Every journey starts and ends at a station the names were said to
  // cover, and no train is offered twice for calling at two of them.
  for (const journey of byTown.journeys) {
    const first = journey.legs[0];
    const last = journey.legs[journey.legs.length - 1];
    assert(last !== undefined, "a journey has a last leg");
    assert(
      byTown.fromStations.includes(first.fromStop),
      `boarded at ${first.fromStop}, outside the town asked for`,
    );
    assert(
      byTown.toStations.includes(last.toStop),
      `left at ${last.toStop}, outside the town asked for`,
    );
  }
  const directByTown = byTown.journeys
    .filter((journey) => journey.changes === 0)
    .map((journey) => `${journey.legs[0].tripId}@${journey.legs[0].serviceDate}`);
  assert(
    new Set(directByTown).size === directByTown.length,
    `the same train is offered from more than one station of the town`,
  );
  // A town can only offer more than its main station does on its own.
  const byMainStation = findConnection(gtfs, fc(toWien));
  assert(
    byMainStation.status === "ok",
    `direct status from the main station: ${byMainStation.status}`,
  );
  assert(
    directByTown.length >= byMainStation.connections.length,
    `the town offers ${directByTown.length} direct trains, its main station alone ${byMainStation.connections.length}`,
  );
  console.log(
    `direct: ${directByTown.length} from the town, ${byMainStation.connections.length} from ${toWien.from} alone; ` +
      `boarded at ${[...new Set(byTown.journeys.map((j) => j.legs[0].fromStop))].join(", ")}`,
  );

  // === find_trip_by_number (enriched) ===
  console.log(`\n=== find_trip_by_number  ("Ex 603", ${weekday}) ===`);
  const byNumber = findTripByNumber(gtfs, {
    trainNumber: "Ex 603",
    date: weekday,
    wheelchairOnly: false,
  });
  assert(
    byNumber.status === "ok",
    `find_trip_by_number status: ${byNumber.status}`,
  );
  assert(byNumber.trips.length >= 1, `no trips for Ex 603`);
  const trip0 = byNumber.trips[0];
  assert(trip0 !== undefined, "trip[0] present");
  assert(trip0.durationMinutes > 0, `trip durationMinutes missing`);
  assert(
    trip0.booking.provider === "ZSSK",
    `Ex 603 booking should be ZSSK, got ${trip0.booking.provider}`,
  );
  for (let i = 1; i < trip0.stops.length; i++) {
    const prev = trip0.stops[i - 1];
    const curr = trip0.stops[i];
    assert(prev !== undefined && curr !== undefined, "stops populated");
    assert(
      curr.stopSequence > prev.stopSequence,
      `stop sequence not monotonic at index ${i}`,
    );
  }
  console.log(
    `trips=${byNumber.trips.length}, duration=${trip0.durationMinutes} min, booking=${trip0.booking.provider}`,
  );

  // === v0.5: search_stations ===
  console.log(`\n=== search_stations  ("Bratislava", limit 10) ===`);
  const stationHits = searchStations("Bratislava", gtfs.stopsById, {
    offset: 0,
    limit: 10,
  });
  assert(
    stationHits.matches.length > 1,
    `expected multiple Bratislava-named stations, got ${stationHits.matches.length}`,
  );
  // Sorted by score desc, then alphabetical within tier.
  for (let i = 1; i < stationHits.matches.length; i++) {
    const prev = stationHits.matches[i - 1];
    const curr = stationHits.matches[i];
    assert(prev !== undefined && curr !== undefined, "hit pair");
    assert(
      prev.score > curr.score ||
        (prev.score === curr.score &&
          prev.stopName.localeCompare(curr.stopName) <= 0),
      `search_stations out of order at ${i}: ${prev.stopName}(${prev.score}) vs ${curr.stopName}(${curr.score})`,
    );
  }
  const topHit = stationHits.matches[0];
  assert(topHit !== undefined, "top hit present");
  console.log(
    `count=${stationHits.matches.length}, top=${topHit.stopName} (score ${topHit.score})`,
  );

  // Diacritic-insensitive.
  const zilinaHits = searchStations("Zilina", gtfs.stopsById, {
    offset: 0,
    limit: 5,
  });
  assert(zilinaHits.matches.length > 0, `diacritic-free 'Zilina' should match`);

  // === station names typed another way than the feed writes them ===
  console.log(`\n=== station names typed another way ===`);
  // Whatever the feed holds, a name must still find its own station when
  // its hyphens are typed as spaces, its dots are followed by a space, or
  // its dots are left out.
  const otherSpellings: ReadonlyArray<
    readonly [label: string, respell: (name: string) => string]
  > = [
    ["a space for each hyphen", (name) => name.replaceAll("-", " ")],
    ["a space after each dot", (name) => name.replaceAll(".", ". ")],
    ["dots left out", (name) => name.replaceAll(".", " ")],
  ];
  for (const [label, respell] of otherSpellings) {
    const respelled = Array.from(gtfs.stopsById.values()).filter(
      (station) => respell(station.stopName) !== station.stopName,
    );
    for (const station of respelled) {
      const typed = respell(station.stopName);
      const match = resolveStation(typed, gtfs.stopsById);
      assert(
        match.kind === "unique" && match.station.stopId === station.stopId,
        `"${typed}" (${label}) does not find ${station.stopName}: ${match.kind}`,
      );
    }
    console.log(`${label}: ${respelled.length} names find their station`);
  }
  // A word the feed cuts short, written out in full. The feed abbreviates
  // "nad" in every Slovak "X nad Y" name, so one that exists is used.
  const cutShort = Array.from(gtfs.stopsById.values()).find((station) =>
    /^\p{L}+ n\.\p{L}+$/u.test(station.stopName),
  );
  assert(cutShort !== undefined, `no "X n.Y" station name in the feed`);
  const writtenOut = cutShort.stopName.replace(" n.", " nad ");
  const fullForm = resolveStation(writtenOut, gtfs.stopsById);
  assert(
    fullForm.kind === "unique" && fullForm.station.stopId === cutShort.stopId,
    `"${writtenOut}" does not find ${cutShort.stopName}: ${fullForm.kind}`,
  );
  const fullFormPlace = resolvePlace(gtfs, writtenOut);
  assert(
    fullFormPlace.kind === "found" &&
      fullFormPlace.place.stations[0]?.stopId === cutShort.stopId,
    `"${writtenOut}" as a place is not led by ${cutShort.stopName}: ${fullFormPlace.kind}`,
  );
  console.log(`"${writtenOut}" finds ${cutShort.stopName}`);

  // === v0.5: export_connection_as_ics ===
  console.log(`\n=== export_connection_as_ics  (Ex 603 trip) ===`);
  const ex603TripId = trip0.tripId;
  const ics = exportIcs(gtfs, { tripId: ex603TripId, date: weekday });
  assert(ics.status === "ok", `export_ics status: ${ics.status}`);
  assert(ics.ics.includes("BEGIN:VCALENDAR"), `missing VCALENDAR header`);
  assert(ics.ics.includes("BEGIN:VEVENT"), `missing VEVENT block`);
  assert(ics.ics.includes("END:VEVENT"), `missing VEVENT close`);
  assert(
    ics.ics.includes("DTSTART;TZID=Europe/Bratislava:"),
    `missing DTSTART with TZID`,
  );
  assert(
    ics.ics.includes("DTEND;TZID=Europe/Bratislava:"),
    `missing DTEND with TZID`,
  );
  assert(
    ics.ics.includes("SUMMARY:Ex 603"),
    `SUMMARY does not start with Ex 603`,
  );
  console.log(`ics bytes=${ics.ics.length}, TZID=Europe/Bratislava embedded`);

  const icsUnknown = exportIcs(gtfs, { tripId: "99999999", date: weekday });
  assert(
    icsUnknown.status === "trip_not_found",
    `unknown trip should return trip_not_found, got ${icsUnknown.status}`,
  );

  const icsPast = exportIcs(gtfs, { tripId: ex603TripId, date: farPast });
  assert(
    icsPast.status === "date_out_of_range",
    `past date export: got ${icsPast.status}`,
  );

  // === find_stations_nearby ===
  console.log(`\n=== find_stations_nearby  (Bratislava hl.st. ±5 km) ===`);
  const nearby = findStationsNearby(gtfs, {
    lat: BA_HL_ST_LAT,
    lon: BA_HL_ST_LON,
    radiusKm: 5,
    offset: 0,
  });
  assert(
    nearby.status === "ok",
    `find_stations_nearby status: ${nearby.status}`,
  );
  assert(nearby.stations.length >= 1, `no stations within 5 km of BA hl.st.`);
  const closest = nearby.stations[0];
  assert(closest !== undefined, "closest present");
  assert(
    closest.stopName.toLowerCase().includes("bratislava"),
    `closest station not a Bratislava stop: ${closest.stopName}`,
  );
  assert(
    closest.distanceKm < 0.5,
    `closest BA station further than 0.5 km: ${closest.distanceKm} km`,
  );

  // === feed-info snapshot ===
  const info = buildFeedInfo(feed);
  assert(
    info.source.startsWith("https://data.slovensko.sk/"),
    `feedInfo.source should be the catalog entry, got ${info.source}`,
  );
  assert(
    Math.abs(Date.parse(info.downloadedAt) - feed.downloadedAt.getTime()) === 0,
    `feedInfo.downloadedAt mismatch`,
  );
  assert(
    info.lastRefreshFailure === null,
    `feedInfo reports a failed refresh: ${info.lastRefreshFailure?.message}`,
  );
  assert(info.feedVersion === gtfs.feedVersion, `feedInfo.version mismatch`);
  assert(
    info.agencies.length === gtfs.agenciesById.size,
    `feedInfo agency count mismatch`,
  );
  assert(
    info.counts.stops === gtfs.stopsById.size,
    `feedInfo counts.stops mismatch`,
  );
  console.log(
    `\n=== feed-info snapshot: version=${info.feedVersion}, agencies=${info.agencies.length}, warning=${info.warning?.severity ?? "none"} ===`,
  );

  // === check_delay (stub) ===
  const delay = checkDelay({ trainNumber: "Ex 42" });
  assert(delay.status === "not_implemented", `check_delay should be stubbed`);

  // === v0.6: badges present on enriched results ===
  assert(Array.isArray(first.badges), `connection.badges missing`);
  // Ex 603 is an express, so at minimum we expect an express badge.
  const hasExpressBadge = first.badges.some(b => b.kind === "express");
  assert(hasExpressBadge, `expected Express badge on Ex 603, got [${first.badges.map(b => b.kind).join(",")}]`);

  // === v0.6: render_trip_route ===
  console.log(`\n=== render_trip_route  (Ex 603 trip, ${weekday}) ===`);
  const rendered = renderTripRoute(gtfs, { tripId: trip0.tripId, date: weekday });
  assert(rendered.status === "ok", `render_trip_route status: ${rendered.status}`);
  assert(rendered.route.includes("●"), `route missing stop marker`);
  assert(rendered.route.includes("│"), `route missing connector`);
  assert(rendered.route.includes("→"), `header missing arrow`);
  assert(rendered.route.includes("Bratislava hl.st."), `route missing origin`);
  assert(rendered.route.includes("Košice"), `route missing destination`);
  assert(rendered.summary.stops >= 10, `summary.stops=${rendered.summary.stops}`);
  console.log(rendered.route.split("\n").slice(0, 6).join("\n"));
  console.log("  … (truncated)");

  const unknownTripRender = renderTripRoute(gtfs, { tripId: "99999999", date: weekday });
  assert(unknownTripRender.status === "trip_not_found", `expected trip_not_found, got ${unknownTripRender.status}`);

  // === v0.6: render_service_calendar ===
  const month = `${weekday.slice(0, 7)}`;
  console.log(`\n=== render_service_calendar  (Ex 603, ${month}) ===`);
  const cal = renderServiceCalendar(gtfs, { trainNumber: "Ex 603", month });
  assert(cal.status === "ok", `render_service_calendar status: ${cal.status}`);
  assert(cal.calendar.includes("Mo Tu We Th Fr Sa Su"), `calendar missing header row`);
  assert(cal.calendar.includes("●"), `calendar missing runs glyph`);
  assert(cal.totalRunningDays > 0, `Ex 603 should run on some days in ${month}`);
  console.log(cal.calendar);

  const badMonth = renderServiceCalendar(gtfs, { trainNumber: "Ex 603", month: "2026-13" });
  assert(badMonth.status === "invalid_month", `expected invalid_month, got ${badMonth.status}`);

  const unknownTrain = renderServiceCalendar(gtfs, { trainNumber: "XX 99999", month });
  assert(unknownTrain.status === "no_match", `expected no_match, got ${unknownTrain.status}`);

  // === v0.6: render_timetable_chart ===
  console.log(`\n=== render_timetable_chart  (Žilina, ${weekday}) ===`);
  const chart = renderTimetableChart(gtfs, { station: "Žilina", date: weekday });
  assert(chart.status === "ok", `render_timetable_chart status: ${chart.status}`);
  assert(chart.chart.includes("●"), `chart missing bar glyph`);
  assert(chart.totalDepartures > 10, `Žilina should have > 10 departures, got ${chart.totalDepartures}`);
  // Chart contains 24 hour buckets at minimum.
  const hourLines = chart.chart.split("\n").filter(l => /^\d{2} /.test(l));
  assert(hourLines.length >= 24, `chart should have 24 hour rows, got ${hourLines.length}`);
  console.log(chart.chart.split("\n").slice(0, 14).join("\n"));
  console.log("  …");

  // === v0.7: next_departures_from ===
  console.log(`\n=== next_departures_from (Žilina, now) ===`);
  const upcoming = nextDeparturesFrom(gtfs, {
    station: "Žilina",
    limit: 5,
    now: NOW,
  });
  if (upcoming.status === "ok") {
    assert(typeof upcoming.now === "string" && /^\d{2}:\d{2}$/.test(upcoming.now), `now not HH:MM`);
    // How many trains are still to leave is the timetable's to say: late on
    // 24 and 31 December none is, the last one leaves Žilina at 22:47.
    const zilinaToday = getTimetable(gtfs, {
      station: "Žilina",
      date: upcoming.date,
      offset: 0,
      limit: Number.POSITIVE_INFINITY,
      operator: null,
      trainTypes: null,
      wheelchairOnly: false,
      line: null,
    });
    assert(zilinaToday.status === "ok", `today's timetable: ${zilinaToday.status}`);
    const stillToLeave = zilinaToday.departures.filter(d => d.departureTime >= upcoming.now).length;
    assert(
      upcoming.found === stillToLeave && upcoming.departures.length === Math.min(5, stillToLeave),
      `next_departures_from returned ${upcoming.departures.length} of ${upcoming.found}, the timetable has ${stillToLeave} still to leave`,
    );
    // All returned departures must be ≥ "now".
    for (const dep of upcoming.departures) {
      assert(dep.departureTime >= upcoming.now, `next_departures leaked past departure: ${dep.departureTime} < ${upcoming.now}`);
    }
    const next = upcoming.departures[0];
    console.log(`now=${upcoming.now}, ${stillToLeave} still to leave` + (next ? `, first=${next.trainNumber} @ ${next.departureTime}` : ""));
  } else if (upcoming.status === "date_out_of_range") {
    // Running the smoke on a date outside the feed window is a known edge
    // case — don't fail the whole script, just note it.
    console.log("  date_out_of_range (expected if run off-feed)");
  } else {
    assert(false, `unexpected status: ${upcoming.status}`);
  }

  // === v0.7: get_trip_geojson ===
  console.log(`\n=== get_trip_geojson (Ex 603 trip) ===`);
  const geo = getTripGeojson(gtfs, { tripId: trip0.tripId, date: weekday });
  assert(geo.status === "ok", `get_trip_geojson status: ${geo.status}`);
  assert(geo.feature.type === "Feature", `not a GeoJSON Feature`);
  assert(geo.feature.geometry.type === "LineString", `not a LineString`);
  assert(geo.feature.geometry.coordinates.length >= 2, `LineString needs ≥2 points`);
  // Every coordinate should be [lon, lat] in sensible ranges for Slovakia.
  for (const [lon, lat] of geo.feature.geometry.coordinates) {
    assert(lon > 16 && lon < 23, `lon out of SK range: ${lon}`);
    assert(lat > 47 && lat < 50, `lat out of SK range: ${lat}`);
  }
  console.log(`  Feature with ${geo.feature.geometry.coordinates.length} points, skipped=${geo.skippedStops}`);

  // === v0.7: compare_trips ===
  console.log(`\n=== compare_trips (two Ex direct BA→KE) ===`);
  const ba2ke = direct.connections.slice(0, 2).map(c => c.tripId);
  assert(ba2ke.length === 2, `expected 2 trip ids for comparison, got ${ba2ke.length}`);
  const cmp = compareTrips(gtfs, { tripIds: ba2ke, date: weekday });
  assert(cmp.status === "ok", `compare_trips status: ${cmp.status}`);
  assert(cmp.trips.length === 2, `expected 2 comparison rows, got ${cmp.trips.length}`);
  const bothOk = cmp.trips.every(t => t.status === "ok");
  assert(bothOk, `at least one compared trip didn't resolve`);
  console.log(`  ${cmp.trips.map(t => t.status === "ok" ? `${t.trainNumber} ${t.durationMinutes}m` : t.status).join(" vs ")}`);

  // Too few, too many, bad ids — error paths.
  const tooFew = compareTrips(gtfs, { tripIds: ["1"], date: weekday });
  assert(tooFew.status === "too_few_trips", `expected too_few_trips, got ${tooFew.status}`);
  const tooMany = compareTrips(gtfs, { tripIds: ["1", "2", "3", "4", "5", "6"], date: weekday });
  assert(tooMany.status === "too_many_trips", `expected too_many_trips, got ${tooMany.status}`);
  const mixed = compareTrips(gtfs, { tripIds: [trip0.tripId, "99999999"], date: weekday });
  assert(mixed.status === "ok", `mixed trip_ids should still return ok`);
  const notFound = mixed.trips.find(t => t.status === "trip_not_found");
  assert(notFound !== undefined, `expected one trip_not_found row`);

  // === v0.7: find_reachable_stations ===
  console.log(`\n=== find_reachable_stations (Bratislava hl.st., ±90 min, direct) ===`);
  const reachDirect = findReachableStations(gtfs, {
    from: "Bratislava hl.st.",
    date: weekday,
    departureAfter: "06:00",
    withinMinutes: 90,
    maxTransfers: 0,
    minTransferMinutes: USUAL_WAIT.minTransferMinutes,
    offset: 0,
    limit: 200,
  });
  assert(reachDirect.status === "ok", `reach status: ${reachDirect.status}`);
  assert(reachDirect.stations.length > 5, `expected ≥5 reachable in 90 min, got ${reachDirect.stations.length}`);
  // Results must be sorted by duration ascending.
  for (let i = 1; i < reachDirect.stations.length; i++) {
    const prev = reachDirect.stations[i - 1];
    const curr = reachDirect.stations[i];
    assert(prev !== undefined && curr !== undefined, "pair");
    assert(curr.durationMinutes >= prev.durationMinutes, `reach not sorted at ${i}`);
  }
  // All direct-only results should have viaTransfer=null.
  const leakedTransfer = reachDirect.stations.find(
    (s) => !("viaTransfer" in s) || s.viaTransfer !== null,
  );
  assert(leakedTransfer === undefined, `direct-only leaked transfer: ${leakedTransfer?.stopName ?? ""}`);
  console.log(`  ${reachDirect.stations.length} stations within 90 min (direct)`);

  console.log(`\n=== find_reachable_stations (±180 min, 1 transfer) ===`);
  const reachWithTransfer = findReachableStations(gtfs, {
    from: "Bratislava hl.st.",
    date: weekday,
    departureAfter: "06:00",
    withinMinutes: 180,
    maxTransfers: 1,
    minTransferMinutes: USUAL_WAIT.minTransferMinutes,
    offset: 0,
    limit: 200,
  });
  assert(reachWithTransfer.status === "ok", `reach+1 status: ${reachWithTransfer.status}`);
  assert(
    reachWithTransfer.stations.length >= reachDirect.stations.length,
    `max_transfers=1 should reach at least as many stations as direct`,
  );
  console.log(`  ${reachWithTransfer.stations.length} stations within 180 min (up to 1 transfer)`);

  // === v0.8: render_trip_map — SVG route map ===
  console.log(`\n=== render_trip_map (Ex 603 trip) ===`);
  const tripMap = renderTripMap(gtfs, { tripId: trip0.tripId, date: weekday });
  assert(tripMap.status === "ok", `render_trip_map status: ${tripMap.status}`);
  assert(tripMap.svg.startsWith("<svg "), `svg doesn't start with <svg`);
  assert(tripMap.svg.endsWith("</svg>"), `svg doesn't close properly`);
  assert(tripMap.svg.includes("<polyline"), `svg missing route polyline`);
  assert(tripMap.svg.includes("<circle"), `svg missing stop circles`);
  assert(tripMap.svg.includes("Bratislava"), `svg missing origin label`);
  assert(tripMap.svg.includes("Košice"), `svg missing destination label`);
  // Ex route color from routes.txt is FF671F — verify it's picked up.
  assert(tripMap.svg.includes("#FF671F"), `svg missing route_color FF671F`);
  // No unescaped `&` — SVG treats raw ampersand as error.
  const badAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/.test(tripMap.svg);
  assert(!badAmp, `svg contains unescaped ampersand`);
  assert(tripMap.summary.stops >= 5, `summary.stops too small`);
  console.log(`  svg bytes=${tripMap.svg.length}, routeColor=${tripMap.summary.routeColor ?? "default"}, stops=${tripMap.summary.stops}`);

  const badTripMap = renderTripMap(gtfs, { tripId: "99999999", date: weekday });
  assert(badTripMap.status === "trip_not_found", `expected trip_not_found, got ${badTripMap.status}`);

  // === v0.8: render_reachable_map — isochrone SVG ===
  console.log(`\n=== render_reachable_map (Bratislava hl.st., ±90 min, direct) ===`);
  const reachMap = renderReachableMap(gtfs, {
    from: "Bratislava hl.st.",
    date: weekday,
    departureAfter: "06:00",
    withinMinutes: 90,
    maxTransfers: 0,
    minTransferMinutes: USUAL_WAIT.minTransferMinutes,
  });
  assert(reachMap.status === "ok", `render_reachable_map status: ${reachMap.status}`);
  assert(reachMap.svg.startsWith("<svg "), `reach svg not <svg>`);
  assert(reachMap.svg.includes("linearGradient"), `legend gradient missing`);
  assert(reachMap.svg.includes("<circle"), `no station dots drawn`);
  assert(reachMap.svg.includes("Bratislava hl.st."), `origin label missing`);
  // HSL interpolation must appear at least once (one station colored).
  assert(/hsl\(\d+,70%,45%\)/.test(reachMap.svg), `no HSL-colored station dots`);
  assert(reachMap.summary.plotted > 5, `plotted too small: ${reachMap.summary.plotted}`);
  console.log(`  svg bytes=${reachMap.svg.length}, plotted=${reachMap.summary.plotted}, unplottable=${reachMap.summary.unplottable}`);

  // Write both SVGs to /tmp so a human can eyeball them if they want.
  const { writeFileSync } = await import("node:fs");
  writeFileSync("/tmp/zssk-trip-map.svg", tripMap.svg);
  writeFileSync("/tmp/zssk-reach-map.svg", reachMap.svg);
  console.log(`  wrote /tmp/zssk-trip-map.svg and /tmp/zssk-reach-map.svg`);

  // === lists that go on past one answer ===
  console.log(`\n=== lists that go on past one answer (${weekday}) ===`);
  // Whatever the feed holds, a list read answer by answer, the way a client
  // follows nextOffset, is the list asked for whole: nothing lost and
  // nothing twice.
  const readToEnd = <T>(
    what: string,
    ask: (offset: number) => Readonly<{
      found: number;
      nextOffset: number | null;
      entries: ReadonlyArray<T>;
    }>,
  ): T[] => {
    const read: T[] = [];
    let answers = 0;
    let offset: number | null = 0;
    while (offset !== null) {
      const answer = ask(offset);
      answers += 1;
      read.push(...answer.entries);
      assert(
        answer.nextOffset === null
          ? read.length === answer.found
          : answer.entries.length > 0 && answer.nextOffset === read.length,
        `${what}: after ${read.length} of ${answer.found} the list goes on at ${answer.nextOffset}`,
      );
      offset = answer.nextOffset;
    }
    console.log(`${what}: ${read.length} in ${answers} answer(s)`);
    return read;
  };
  const sameList = (read: unknown, whole: unknown) =>
    JSON.stringify(read) === JSON.stringify(whole);
  const WHOLE = { offset: 0, limit: Number.POSITIVE_INFINITY };

  const bratislavaToTrnava = {
    from: "Bratislava",
    to: "Trnava",
    date: weekday,
    departureAfter: "00:00",
    arriveBy: null,
    operator: null,
    trainTypes: null,
    via: null,
    wheelchairOnly: false,
    sortBy: "earliest_departure" as SortBy,
    ...USUAL_WAIT,
  };
  const planToTrnava = { ...bratislavaToTrnava, ...MOST_CHANGES };
  const wholePlan = planTrip(gtfs, { ...planToTrnava, ...WHOLE });
  assert(wholePlan.status === "ok", `whole plan status: ${wholePlan.status}`);
  assert(
    wholePlan.found === wholePlan.journeys.length &&
      wholePlan.nextOffset === null,
    `a plan asked for whole says ${wholePlan.found} found, next ${wholePlan.nextOffset}, and holds ${wholePlan.journeys.length}`,
  );
  const planRead = readToEnd("plan_trip Bratislava → Trnava", (offset) => {
    const answer = planTrip(gtfs, { ...planToTrnava, offset, limit: 20 });
    assert(answer.status === "ok", `plan answer status: ${answer.status}`);
    return { ...answer, entries: answer.journeys };
  });
  assert(
    sameList(planRead, wholePlan.journeys),
    `plan_trip read in answers of 20 is not the whole list`,
  );

  const wholeDirect = findConnection(gtfs, {
    ...bratislavaToTrnava,
    ...WHOLE,
    line: null,
  });
  assert(wholeDirect.status === "ok", `whole direct: ${wholeDirect.status}`);
  const directRead = readToEnd("find_connection", (offset) => {
    const answer = findConnection(gtfs, {
      ...bratislavaToTrnava,
      line: null,
      offset,
      limit: 20,
    });
    assert(answer.status === "ok", `direct answer status: ${answer.status}`);
    return { ...answer, entries: answer.connections };
  });
  assert(
    sameList(directRead, wholeDirect.connections),
    `find_connection read in answers of 20 is not the whole list`,
  );

  const wholeChanges = findConnectionWithTransfer(gtfs, {
    ...bratislavaToTrnava,
    ...WHOLE,
  });
  assert(wholeChanges.status === "ok", `whole changes: ${wholeChanges.status}`);
  const changesRead = readToEnd("find_connection_with_transfer", (offset) => {
    const answer = findConnectionWithTransfer(gtfs, {
      ...bratislavaToTrnava,
      offset,
      limit: 20,
    });
    assert(answer.status === "ok", `changes answer status: ${answer.status}`);
    return { ...answer, entries: answer.itineraries };
  });
  assert(
    sameList(changesRead, wholeChanges.itineraries),
    `find_connection_with_transfer read in answers of 20 is not the whole list`,
  );

  // The station with the most calls in the feed has the longest timetable.
  const busiest = Array.from(gtfs.stopsById.values()).reduce((most, station) =>
    (gtfs.stopTimesByStop.get(station.stopId)?.length ?? 0) >
    (gtfs.stopTimesByStop.get(most.stopId)?.length ?? 0)
      ? station
      : most,
  );
  const anyTrain = {
    station: busiest.stopName,
    date: weekday,
    operator: null,
    trainTypes: null,
    wheelchairOnly: false,
    line: null,
  };
  const wholeDay = getTimetable(gtfs, { ...anyTrain, ...WHOLE });
  assert(wholeDay.status === "ok", `whole day status: ${wholeDay.status}`);
  const dayRead = readToEnd(`get_timetable ${busiest.stopName}`, (offset) => {
    const answer = getTimetable(gtfs, { ...anyTrain, offset, limit: 20 });
    assert(answer.status === "ok", `timetable answer: ${answer.status}`);
    return { ...answer, entries: answer.departures };
  });
  assert(
    sameList(dayRead, wholeDay.departures),
    `get_timetable read in answers of 20 is not the whole day`,
  );

  // Evening in Bratislava on that day, summer time or not: the next
  // departures are the rest of the day's timetable, however long the day.
  const evening = nextDeparturesFrom(gtfs, {
    station: busiest.stopName,
    limit: 50,
    now: new Date(`${weekday}T19:00:00Z`),
  });
  assert(evening.status === "ok", `evening departures: ${evening.status}`);
  const restOfDay = wholeDay.departures.filter(
    (departure) => departure.departureTime >= evening.now,
  );
  assert(
    evening.found === restOfDay.length &&
      sameList(evening.departures, restOfDay.slice(0, 50)),
    `next departures from ${evening.now}: ${evening.found} found, the timetable has ${restOfDay.length}`,
  );
  console.log(
    `next_departures_from ${busiest.stopName} at ${evening.now}: ${evening.found} still to leave`,
  );

  const wholeSearch = searchStations("st", gtfs.stopsById, WHOLE);
  const searchRead = readToEnd(`search_stations "st"`, (offset) => {
    const answer = searchStations("st", gtfs.stopsById, { offset, limit: 20 });
    return { ...answer, entries: answer.matches };
  });
  assert(
    sameList(searchRead, wholeSearch.matches),
    `search_stations read in answers of 20 is not the whole list`,
  );

  const nearRead = readToEnd("find_stations_nearby within 100 km", (offset) => {
    const answer = findStationsNearby(gtfs, {
      lat: BA_HL_ST_LAT,
      lon: BA_HL_ST_LON,
      radiusKm: 100,
      offset,
    });
    assert(answer.status === "ok", `nearby answer status: ${answer.status}`);
    return { ...answer, entries: answer.stations };
  });
  assert(
    new Set(nearRead.map((station) => station.stopId)).size === nearRead.length,
    `find_stations_nearby offers a station twice across its answers`,
  );
  for (const [index, station] of nearRead.entries()) {
    const before = nearRead[index - 1];
    assert(
      before === undefined || before.distanceKm <= station.distanceKm,
      `find_stations_nearby is out of order at ${station.stopName}`,
    );
  }

  const farReach = {
    from: busiest.stopName,
    date: weekday,
    departureAfter: "06:00",
    withinMinutes: 480,
    maxTransfers: 1 as const,
    minTransferMinutes: USUAL_WAIT.minTransferMinutes,
  };
  const wholeReach = findReachableStations(gtfs, { ...farReach, ...WHOLE });
  assert(wholeReach.status === "ok", `whole reach status: ${wholeReach.status}`);
  const reachRead = readToEnd("find_reachable_stations", (offset) => {
    const answer = findReachableStations(gtfs, {
      ...farReach,
      offset,
      limit: 200,
    });
    assert(answer.status === "ok", `reach answer status: ${answer.status}`);
    return { ...answer, entries: answer.stations };
  });
  assert(
    sameList(reachRead, wholeReach.stations),
    `find_reachable_stations read in answers of 200 is not the whole list`,
  );
  const farReachMap = renderReachableMap(gtfs, farReach);
  assert(farReachMap.status === "ok", `far map status: ${farReachMap.status}`);
  assert(
    farReachMap.summary.reachable === wholeReach.found,
    `the map draws ${farReachMap.summary.reachable} of ${wholeReach.found} reachable stations`,
  );
  console.log(`render_reachable_map: all ${wholeReach.found} stations drawn`);

  // === the last train of the day ===
  console.log(`\n=== the last train of the day (${weekday}) ===`);
  // Asked from the last train backwards, the list is the day's own list the
  // other way round, and it opens with the latest departure of them all.
  const latestFirst = planTrip(gtfs, {
    ...planToTrnava,
    ...WHOLE,
    sortBy: "latest_departure",
  });
  assert(latestFirst.status === "ok", `latest first: ${latestFirst.status}`);
  assert(
    latestFirst.journeys.length === wholePlan.journeys.length,
    `latest first holds ${latestFirst.journeys.length} journeys, the day has ${wholePlan.journeys.length}`,
  );
  for (const [index, journey] of latestFirst.journeys.entries()) {
    const before = latestFirst.journeys[index - 1];
    assert(
      before === undefined || before.departureTime >= journey.departureTime,
      `latest_departure is out of order at ${journey.departureTime}`,
    );
  }
  const lastDeparture = wholePlan.journeys
    .map((journey) => journey.departureTime)
    .sort()
    .at(-1);
  assert(
    latestFirst.journeys[0]?.departureTime === lastDeparture,
    `latest_departure opens with ${latestFirst.journeys[0]?.departureTime}, the last departure is ${lastDeparture}`,
  );
  console.log(`the last way from Bratislava to Trnava leaves at ${lastDeparture}`);

  // No journey with a change is offered that a journey of the next morning
  // with as many or fewer changes makes pointless: one that leaves no
  // earlier and arrives no later.
  // Checked between the fifteen busiest stations, both ways.
  const dayAfter = shiftDay(weekday, 1);
  const minutesOf = (time: string) =>
    Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const busyStations = Array.from(gtfs.stopsById.values())
    .sort(
      (a, b) =>
        (gtfs.stopTimesByStop.get(b.stopId)?.length ?? 0) -
        (gtfs.stopTimesByStop.get(a.stopId)?.length ?? 0),
    )
    .slice(0, 15);
  const busyPairs = busyStations.flatMap((origin) =>
    busyStations
      .filter((destination) => destination.stopId !== origin.stopId)
      .map((destination) => ({ origin, destination })),
  );
  let throughTheNight = 0;
  const dayPlans: Array<{
    question: typeof planToTrnava & typeof WHOLE;
    journeys: ReadonlyArray<Journey>;
  }> = [];
  for (const { origin, destination } of busyPairs) {
    const question = {
      ...planToTrnava,
      ...WHOLE,
      from: origin.stopName,
      to: destination.stopName,
    };
    const today = planTrip(gtfs, question);
    assert(
      today.status === "ok",
      `${origin.stopName} → ${destination.stopName}: ${today.status}`,
    );
    dayPlans.push({ question, journeys: today.journeys });
    const tomorrow = planTrip(gtfs, { ...question, date: dayAfter });
    // The day after the timetable ends has nothing to measure against.
    if (tomorrow.status !== "ok") continue;
    const rivals = tomorrow.journeys
      .filter((journey) => journey.legs[0].serviceDate === dayAfter)
      .map((journey) => ({
        changes: journey.changes,
        departs: minutesOf(journey.departureTime) + 24 * 60,
        arrives: minutesOf(journey.arrivalTime) + 24 * 60,
      }));
    for (const journey of today.journeys) {
      if (journey.changes === 0) continue;
      const departs = minutesOf(journey.departureTime);
      const arrives = minutesOf(journey.arrivalTime);
      if (arrives >= 24 * 60) throughTheNight += 1;
      const rival = rivals.find(
        (other) =>
          other.changes <= journey.changes &&
          other.departs >= departs &&
          other.arrives <= arrives &&
          (other.changes < journey.changes ||
            other.departs > departs ||
            other.arrives < arrives),
      );
      assert(
        rival === undefined,
        `${origin.stopName} → ${destination.stopName} ${journey.departureTime}–${journey.arrivalTime} with ${journey.changes} changes is offered though the next day has a journey with ${rival?.changes} from ${rival?.departs} to ${rival?.arrives} minutes`,
      );
    }
  }
  console.log(
    `journeys with a change that end after midnight: ${throughTheNight} offered, none beaten by the next morning`,
  );

  // === clocks after midnight ===
  console.log(`\n=== clocks after midnight (${weekday}) ===`);
  // A clock that is not on the searched date has the day and hour next to
  // it; one that is on it has nothing. What that day and hour must be is
  // worked out here from the clock alone, apart from the code under test.
  const daysOn = (days: number) =>
    new Date(Date.parse(`${weekday}T00:00:00Z`) + days * 86_400_000)
      .toISOString()
      .slice(0, 10);
  const spelledOut = (clock: string): string | undefined => {
    const days = Math.floor(minutesOf(clock) / (24 * 60));
    if (days === 0) return undefined;
    const hour = String(Number(clock.slice(0, 2)) - days * 24).padStart(2, "0");
    return `${daysOn(days)}T${hour}${clock.slice(2)}`;
  };
  type Timed = Readonly<{
    departureTime: string;
    arrivalTime: string;
    departureDateTime?: string;
    arrivalDateTime?: string;
  }>;
  const assertSpelledOut = (row: Timed, where: string) => {
    assert(
      row.departureDateTime === spelledOut(row.departureTime),
      `${where}: the departure at ${row.departureTime} says ${row.departureDateTime}`,
    );
    assert(
      row.arrivalDateTime === spelledOut(row.arrivalTime),
      `${where}: the arrival at ${row.arrivalTime} says ${row.arrivalDateTime}`,
    );
  };

  // The trains of the day that run past midnight, stop by stop. On a quiet
  // day the busiest stations may see none of them, so each is also asked
  // about as a journey: from its first stop after midnight to its last.
  const nightPlans: typeof dayPlans = [];
  for (const [tripId, calls] of gtfs.stopTimesByTrip) {
    const boarded = calls.find((call) => call.departureTime >= "24:00");
    const left = calls.at(-1);
    if (boarded === undefined || left === undefined) continue;
    const path = getTripGeojson(gtfs, { tripId, date: weekday });
    // Not every night train runs on this day.
    if (path.status !== "ok") continue;
    for (const stop of path.feature.properties.stops) {
      assertSpelledOut(stop, `trip ${tripId} at ${stop.stopName}`);
    }

    if (boarded === left) continue;
    const question = {
      ...planToTrnava,
      ...WHOLE,
      from: gtfs.stopsById.get(boarded.stopId)?.stopName ?? "",
      to: gtfs.stopsById.get(left.stopId)?.stopName ?? "",
    };
    const answer = planTrip(gtfs, question);
    // A name that towns far apart share is asked about elsewhere.
    if (answer.status !== "ok") continue;
    assert(
      answer.journeys.some(
        (journey) =>
          journey.legs[0].tripId === tripId &&
          journey.departureTime >= "24:00",
      ),
      `${question.from} → ${question.to}: the night train ${tripId} is not offered after midnight`,
    );
    nightPlans.push({ question, journeys: answer.journeys });
  }
  assert(nightPlans.length > 0, "no train of the day runs past midnight");
  const plans = [...dayPlans, ...nightPlans];
  console.log(
    `night trains checked stop by stop and asked about as journeys: ${nightPlans.length}`,
  );

  // Every journey and each of its legs. A booking link asks for the day
  // and hour its leg leaves.
  let endAfterMidnight = 0;
  let linksForTheNextDay = 0;
  for (const { question, journeys } of plans) {
    const where = `${question.from} → ${question.to}`;
    for (const journey of journeys) {
      assertSpelledOut(journey, where);
      if (journey.arrivalDateTime !== undefined) endAfterMidnight += 1;
      for (const leg of journey.legs) {
        assertSpelledOut(leg, `${where}, ${leg.trainNumber}`);
        const asked = new URL(leg.booking.url).searchParams;
        const leaves =
          leg.departureDateTime ?? `${weekday}T${leg.departureTime}`;
        assert(
          `${asked.get("date")}T${asked.get("time")}` === leaves,
          `${where}, ${leg.trainNumber} leaves at ${leaves}, its booking link asks for ${asked.get("date")} ${asked.get("time")}`,
        );
        if (leg.departureDateTime !== undefined) linksForTheNextDay += 1;
      }
    }
  }
  console.log(
    `journeys that end after midnight: ${endAfterMidnight}, each with its day and hour; booking links for the day after: ${linksForTheNextDay}`,
  );

  // A clock read in an answer can be sent back as a question. The latest
  // arrival of a night as a deadline gives the same list again; the first
  // departure after midnight as a start gives what leaves from then on.
  let deadlinesSentBack = 0;
  let startsSentBack = 0;
  for (const { question, journeys } of plans) {
    const where = `${question.from} → ${question.to}`;
    const latestArrival = journeys
      .map((journey) => journey.arrivalTime)
      .sort()
      .at(-1);
    if (latestArrival !== undefined && latestArrival >= "24:00") {
      const byThen = planTrip(gtfs, { ...question, arriveBy: latestArrival });
      assert(
        byThen.status === "ok" && sameList(byThen.journeys, journeys),
        `${where}: arrive_by ${latestArrival}, the day's latest arrival, does not give the day's list`,
      );
      deadlinesSentBack += 1;
    }
    const afterMidnight = journeys.filter(
      (journey) => journey.departureTime >= "24:00",
    );
    const firstAfterMidnight = afterMidnight[0]?.departureTime;
    if (firstAfterMidnight !== undefined) {
      const fromThen = planTrip(gtfs, {
        ...question,
        departureAfter: firstAfterMidnight,
      });
      assert(fromThen.status === "ok", `${where}: ${fromThen.status}`);
      assert(
        fromThen.journeys.every(
          (journey) => journey.departureTime >= firstAfterMidnight,
        ),
        `${where}: departure_after ${firstAfterMidnight} offers a journey that leaves sooner`,
      );
      // Direct trains are never dropped for another journey's sake.
      const offered = new Set(
        fromThen.journeys.map((journey) => JSON.stringify(journey)),
      );
      for (const journey of afterMidnight) {
        assert(
          journey.changes > 0 || offered.has(JSON.stringify(journey)),
          `${where}: departure_after ${firstAfterMidnight} loses the train at ${journey.departureTime}`,
        );
      }
      startsSentBack += 1;
    }
  }
  console.log(
    `clocks sent back as questions: ${deadlinesSentBack} deadlines and ${startsSentBack} starts after midnight`,
  );

  // Every station's timetable. One case is its own: a train of the day
  // before that pulled in before midnight and leaves after it. Its arrival
  // clock is later than its departure clock, and was the evening before.
  let leaveAfterMidnight = 0;
  let pulledInTheEveningBefore = 0;
  for (const station of gtfs.stopsById.values()) {
    const timetable = getTimetable(gtfs, {
      ...anyTrain,
      ...WHOLE,
      station: station.stopName,
    });
    // A name that several stations share is asked about elsewhere.
    if (timetable.status !== "ok") continue;
    for (const departure of timetable.departures) {
      const where = `${station.stopName}, ${departure.trainNumber}`;
      const arrivedTheEveningBefore =
        departure.arrivalTime > departure.departureTime;
      assert(
        departure.departureDateTime === spelledOut(departure.departureTime),
        `${where}: the departure at ${departure.departureTime} says ${departure.departureDateTime}`,
      );
      assert(
        departure.arrivalDateTime ===
          (arrivedTheEveningBefore
            ? `${daysOn(-1)}T${departure.arrivalTime}`
            : spelledOut(departure.arrivalTime)),
        `${where}: the arrival at ${departure.arrivalTime} says ${departure.arrivalDateTime}`,
      );
      if (departure.departureDateTime !== undefined) leaveAfterMidnight += 1;
      if (arrivedTheEveningBefore) pulledInTheEveningBefore += 1;
    }
  }
  console.log(
    `timetables: ${leaveAfterMidnight} departures after midnight, ${pulledInTheEveningBefore} trains that pulled in the evening before`,
  );

  // Where one can get to in the evening, and from midnight on where a
  // night train calls: asked from 24:00, every arrival is one of the day
  // after.
  const eveningReach = findReachableStations(gtfs, {
    ...farReach,
    ...WHOLE,
    departureAfter: "20:00",
  });
  const nightReach = findReachableStations(gtfs, {
    ...farReach,
    ...WHOLE,
    from: nightPlans[0]?.question.from ?? "",
    departureAfter: "24:00",
  });
  assert(
    eveningReach.status === "ok" && nightReach.status === "ok",
    `reach in the evening: ${eveningReach.status}, from midnight: ${nightReach.status}`,
  );
  for (const station of [...eveningReach.stations, ...nightReach.stations]) {
    assert(
      station.arrivalDateTime === spelledOut(station.arrivalTime),
      `${station.stopName} is reached at ${station.arrivalTime}, which says ${station.arrivalDateTime}`,
    );
  }
  assert(
    nightReach.found > 0 &&
      nightReach.stations.every((station) => station.arrivalTime >= "24:00"),
    `asked from midnight on, ${nightReach.found} stations are reached, or one of them before midnight`,
  );
  console.log(
    `from ${busiest.stopName} after 20:00: ${eveningReach.stations.filter((station) => station.arrivalDateTime !== undefined).length} of ${eveningReach.found} stations are reached after midnight; from ${nightReach.from} from 24:00 on: ${nightReach.found}`,
  );

  // === time to change trains ===
  console.log(`\n=== time to change trains (${weekday}) ===`);
  // The day's questions between busy stations asked again with more time
  // to change, with a short wait only, and with the widest window there
  // is. What must hold is worked out here from the journeys' own clocks.
  // The wait at each change of a journey: what the journey says it is, and
  // what the clocks of the two trains make it.
  const waitsOf = (journey: Journey) => {
    const said =
      journey.changes === 0
        ? []
        : journey.changes === 1
          ? [journey.transferWaitMinutes]
          : journey.transfers.map((transfer) => transfer.waitMinutes);
    return journey.legs.slice(1).map((leg, index) => ({
      said: said[index],
      byTheClocks:
        minutesOf(leg.departureTime) -
        minutesOf(journey.legs[index]?.arrivalTime ?? ""),
    }));
  };
  const everyWait = (journeys: ReadonlyArray<Journey>) =>
    journeys.flatMap((journey) =>
      waitsOf(journey).map((wait) => wait.byTheClocks),
    );
  const firstThere = (journeys: ReadonlyArray<Journey>) =>
    Math.min(...journeys.map((journey) => minutesOf(journey.arrivalTime)));
  const directTrains = (journeys: ReadonlyArray<Journey>) =>
    journeys.filter((journey) => journey.changes === 0);
  const MORE_TIME = { minTransferMinutes: 15, maxTransferMinutes: 180 };
  const SHORT_WAIT = { minTransferMinutes: 5, maxTransferMinutes: 30 };
  const ANY_WAIT = { minTransferMinutes: 0, maxTransferMinutes: 720 };
  let tightChanges = 0;
  let longWaits = 0;
  let underFiveMinutes = 0;
  let overThreeHours = 0;
  let exactWaits = 0;
  // Every fourth pair: all fifteen stations are still asked from.
  const waitPlans = dayPlans.filter((_, index) => index % 4 === 0);
  for (const { question, journeys: usual } of waitPlans) {
    const pair = `${question.from} → ${question.to}`;
    // What holds for any wait asked for: each change is as long as its two
    // clocks say and as long as asked, and direct trains are the same list.
    const journeysWith = (window: typeof USUAL_WAIT) => {
      const asked = `${window.minTransferMinutes}–${window.maxTransferMinutes} minutes to change`;
      const answer = planTrip(gtfs, { ...question, ...window });
      assert(answer.status === "ok", `${pair} with ${asked}: ${answer.status}`);
      for (const journey of answer.journeys) {
        for (const { said, byTheClocks } of waitsOf(journey)) {
          assert(
            said === byTheClocks &&
              byTheClocks >= window.minTransferMinutes &&
              byTheClocks <= window.maxTransferMinutes,
            `${pair} ${journey.departureTime}: a change of ${said} minutes (${byTheClocks} by the clocks), asked for ${asked}`,
          );
        }
      }
      assert(
        sameList(directTrains(answer.journeys), directTrains(usual)),
        `${pair}: direct trains differ with ${asked}`,
      );
      return answer.journeys;
    };
    assert(
      sameList(journeysWith(USUAL_WAIT), usual),
      `${pair}: asked again, the day's journeys are another list`,
    );
    const moreTime = journeysWith(MORE_TIME);
    const shortWait = journeysWith(SHORT_WAIT);
    const anyWait = journeysWith(ANY_WAIT);
    // A narrower window never gets one there sooner, a wider never later.
    assert(
      firstThere(moreTime) >= firstThere(usual) &&
        firstThere(shortWait) >= firstThere(usual) &&
        firstThere(anyWait) <= firstThere(usual),
      `${pair}: first there at minute ${firstThere(usual)}; with more time ${firstThere(moreTime)}, a short wait ${firstThere(shortWait)}, any wait ${firstThere(anyWait)}`,
    );
    tightChanges += everyWait(usual).filter((wait) => wait < 15).length;
    longWaits += everyWait(usual).filter((wait) => wait > 30).length;
    underFiveMinutes += everyWait(anyWait).filter((wait) => wait < 5).length;
    overThreeHours += everyWait(anyWait).filter((wait) => wait > 180).length;

    // The ends of the window count as inside it. Asked for exactly the
    // wait of a change just offered, that change is offered again; asked
    // for a minute less at most, or a minute more at least, it is gone
    // (journeysWith sees to that).
    const offered = usual.find((journey) => journey.changes === 1);
    if (offered === undefined) continue;
    const wait = offered.transferWaitMinutes;
    const trainsOf = (journey: Journey) =>
      journey.legs.map((leg) => `${leg.serviceDate} ${leg.tripId}`).join(" + ");
    assert(
      journeysWith({ minTransferMinutes: wait, maxTransferMinutes: wait }).some(
        (journey) => trainsOf(journey) === trainsOf(offered),
      ),
      `${pair} ${offered.departureTime}: the change of ${wait} minutes is not offered when exactly ${wait} are asked for`,
    );
    if (wait > 0) {
      journeysWith({ minTransferMinutes: 0, maxTransferMinutes: wait - 1 });
    }
    journeysWith({ minTransferMinutes: wait + 1, maxTransferMinutes: 720 });
    exactWaits++;
  }
  // The timetable has changes for the two inputs to act on.
  assert(
    tightChanges > 0 && longWaits > 0 && underFiveMinutes > 0 && exactWaits > 0,
    `between busy stations: ${tightChanges} changes under 15 minutes, ${longWaits} waits over 30, ${underFiveMinutes} changes under 5 once asked for, ${exactWaits} pairs with a change`,
  );
  console.log(
    `${waitPlans.length} pairs of busy stations: ${tightChanges} changes under 15 minutes give way when more time is asked for, ${longWaits} waits over half an hour when less; asked for any wait, ${underFiveMinutes} changes under 5 minutes and ${overThreeHours} waits over 3 hours are offered; in ${exactWaits} pairs a change is offered again when exactly its wait is asked for`,
  );

  // Reachable stations: the more time a change takes, the fewer stations
  // are reached, and none of them sooner.
  const reachedWith = (minTransferMinutes: number) => {
    const reach = findReachableStations(gtfs, {
      ...farReach,
      ...WHOLE,
      minTransferMinutes,
    });
    assert(
      reach.status === "ok",
      `reach with ${minTransferMinutes} minutes to change: ${reach.status}`,
    );
    return new Map(
      reach.stations.map((station) => [station.stopName, station.durationMinutes]),
    );
  };
  const reachByMinimum = [0, 5, 15, 30].map((minimum) => ({
    minimum,
    stations: reachedWith(minimum),
  }));
  for (const [index, { minimum, stations }] of reachByMinimum.entries()) {
    const looser = reachByMinimum[index - 1];
    if (looser === undefined) continue;
    for (const [station, minutes] of stations) {
      const before = looser.stations.get(station);
      assert(
        before !== undefined && before <= minutes,
        `${station} is reached in ${minutes} minutes with ${minimum} to change, in ${before} with ${looser.minimum}`,
      );
    }
  }
  const usualReach = reachByMinimum[1]?.stations ?? new Map<string, number>();
  const slowReach = reachByMinimum[3]?.stations ?? new Map<string, number>();
  assert(
    sameList([...usualReach], wholeReach.stations.map((station) => [station.stopName, station.durationMinutes])),
    `reach with the usual 5 minutes to change is not the list read before`,
  );
  const reachedLater = [...slowReach].filter(
    ([station, minutes]) => minutes > (usualReach.get(station) ?? minutes),
  ).length;
  assert(
    slowReach.size < usualReach.size || reachedLater > 0,
    `half an hour to change reaches the same ${slowReach.size} stations as five minutes, as soon`,
  );
  const slowMap = renderReachableMap(gtfs, { ...farReach, minTransferMinutes: 30 });
  assert(slowMap.status === "ok", `slow map status: ${slowMap.status}`);
  assert(
    slowMap.summary.reachable === slowReach.size,
    `the map with half an hour to change draws ${slowMap.summary.reachable} of ${slowReach.size} stations`,
  );
  console.log(
    `from ${busiest.stopName} in 8 hours: ${reachByMinimum.map(({ minimum, stations }) => `${stations.size} stations with ${minimum} minutes to change`).join(", ")}; ${reachedLater} of them later with 30 than with 5`,
  );

  // === journeys with two changes ===
  console.log(`\n=== journeys with two changes (${weekday}) ===`);
  // Between busy stations a third train seldom pays; between stations taken
  // evenly from the whole network it is often the only way. Every third
  // pair of the busy ones is asked about, and every pair of the others.
  const spreadStations = Array.from(gtfs.stopsById.values())
    .sort((a, b) => a.stopId.localeCompare(b.stopId))
    .filter((_, index) => index % 70 === 0);
  const spreadPlans = spreadStations.flatMap((origin) =>
    spreadStations.flatMap((destination) => {
      if (destination.stopId === origin.stopId) return [];
      const question = {
        ...planToTrnava,
        ...WHOLE,
        from: origin.stopName,
        to: destination.stopName,
      };
      const answer = planTrip(gtfs, question);
      // A name that towns far apart share is asked about elsewhere.
      return answer.status === "ok"
        ? [{ question, origin, journeys: answer.journeys, answer }]
        : [];
    }),
  );
  let twoChangeJourneys = 0;
  let pairsWithTwoChanges = 0;
  let reachedOnlyWithTwoChanges = 0;
  for (const { question, journeys } of [
    ...dayPlans.filter((_, index) => index % 3 === 0),
    ...spreadPlans,
  ]) {
    const pair = `${question.from} → ${question.to}`;
    // Asked for fewer changes, the search gives the same journeys less
    // the ones with more.
    for (const maxTransfers of [1, 0] as const) {
      const fewer = planTrip(gtfs, { ...question, maxTransfers });
      assert(
        fewer.status === "ok" &&
          sameList(
            fewer.journeys,
            journeys.filter((journey) => journey.changes <= maxTransfers),
          ),
        `${pair}: asked for at most ${maxTransfers} changes, the answer is not the day's journeys with that many`,
      );
    }

    const withTwoChanges = journeys.flatMap((journey) =>
      journey.changes === 2 ? [journey] : [],
    );
    for (const journey of withTwoChanges) {
      const when = `${pair} ${journey.departureTime}–${journey.arrivalTime}`;
      const [first, middle, last] = journey.legs;
      assert(
        first.toStop === middle.fromStop &&
          middle.toStop === last.fromStop &&
          journey.transfers[0].at === first.toStop &&
          journey.transfers[1].at === middle.toStop,
        `${when}: the trains do not meet where the journey says it changes`,
      );
      assert(
        new Set(journey.legs.map((leg) => `${leg.serviceDate} ${leg.tripId}`))
          .size === 3,
        `${when}: a train is ridden twice`,
      );
      assert(
        journey.departureTime === first.departureTime &&
          journey.arrivalTime === last.arrivalTime &&
          journey.totalDurationMinutes ===
            minutesOf(journey.arrivalTime) - minutesOf(journey.departureTime),
        `${when}: the journey's times are not those of its first and last train`,
      );
      for (const { said, byTheClocks } of waitsOf(journey)) {
        assert(
          said === byTheClocks &&
            byTheClocks >= USUAL_WAIT.minTransferMinutes &&
            byTheClocks <= USUAL_WAIT.maxTransferMinutes,
          `${when}: a change of ${said} minutes (${byTheClocks} by the clocks)`,
        );
      }
      // The second change buys something: no other journey of the answer
      // leaves no earlier and arrives no later.
      const rival = journeys.find(
        (other) =>
          other !== journey &&
          minutesOf(other.departureTime) >= minutesOf(journey.departureTime) &&
          minutesOf(other.arrivalTime) <= minutesOf(journey.arrivalTime),
      );
      assert(
        rival === undefined,
        `${when}: offered with two changes though ${rival?.departureTime}–${rival?.arrivalTime} with ${rival?.changes} leaves no earlier and arrives no later`,
      );
    }
    twoChangeJourneys += withTwoChanges.length;
    if (withTwoChanges.length > 0) pairsWithTwoChanges += 1;
    if (withTwoChanges.length === journeys.length && journeys.length > 0) {
      reachedOnlyWithTwoChanges += 1;
    }
  }

  // A journey put together from the other searches is never missed. A
  // train from the origin to its last stop, and a journey with one change
  // from there, are three trains: the day's list has a journey that leaves
  // no earlier than that train and is there no later.
  let chains = 0;
  for (const { question, origin, answer } of spreadPlans) {
    const nameOf = (call: { stopId: string }) =>
      gtfs.stopsById.get(call.stopId)?.stopName ?? "";
    for (const boarded of gtfs.stopTimesByStop.get(origin.stopId) ?? []) {
      const trip = gtfs.tripsById.get(boarded.tripId);
      const calls = gtfs.stopTimesByTrip.get(boarded.tripId) ?? [];
      const terminus = calls.at(-1);
      if (trip === undefined || terminus === undefined) continue;
      if (!serviceRunsOn(gtfs, trip.serviceId, toGtfsDate(weekday))) continue;
      // The search leaves a train neither in the town it set out from nor
      // when the train goes on to the destination itself.
      const atOrigin = calls.filter((call) =>
        answer.fromStations.includes(nameOf(call)),
      );
      const setsOut = Math.min(...atOrigin.map((call) => call.stopSequence));
      if (
        terminus.stopSequence <= boarded.stopSequence ||
        answer.fromStations.includes(nameOf(terminus)) ||
        calls.some(
          (call) =>
            call.stopSequence > setsOut &&
            answer.toStations.includes(nameOf(call)),
        )
      )
        continue;

      const arrives = minutesOf(terminus.arrivalTime);
      const onward = findConnectionWithTransfer(gtfs, {
        ...bratislavaToTrnava,
        ...WHOLE,
        from: nameOf(terminus),
        to: question.to,
        departureAfter: toClock(arrives + USUAL_WAIT.minTransferMinutes),
      });
      if (onward.status !== "ok") break;
      const rest = onward.itineraries.find(
        (itinerary) =>
          itinerary.legs[0].fromStop === nameOf(terminus) &&
          itinerary.legs[0].tripId !== boarded.tripId &&
          minutesOf(itinerary.departureTime) - arrives <=
            USUAL_WAIT.maxTransferMinutes &&
          !answer.fromStations.includes(itinerary.transferAt) &&
          itinerary.arrivalTime < "24:00",
      );
      if (rest === undefined) break;
      const leaves = Math.min(
        ...atOrigin.map((call) => minutesOf(call.departureTime)),
      );
      assert(
        answer.journeys.some(
          (journey) =>
            minutesOf(journey.departureTime) >= leaves &&
            minutesOf(journey.arrivalTime) <= minutesOf(rest.arrivalTime),
        ),
        `${question.from} → ${question.to}: train ${trip.shortName} to ${nameOf(terminus)}, then ${rest.departureTime}–${rest.arrivalTime} with a change at ${rest.transferAt}, is there by ${rest.arrivalTime}; no journey of the day's list that leaves as late is`,
      );
      chains += 1;
      break;
    }
  }
  // The timetable has journeys for all of this to act on.
  assert(
    twoChangeJourneys > 0 && reachedOnlyWithTwoChanges > 0 && chains > 0,
    `${twoChangeJourneys} journeys with two changes, ${reachedOnlyWithTwoChanges} pairs reached only so, ${chains} journeys put together from the other searches`,
  );
  console.log(
    `${spreadStations.length} stations across the network, ${spreadPlans.length} pairs, and every third pair of the busy ones: ${twoChangeJourneys} journeys with two changes in ${pairsWithTwoChanges} pairs, ${reachedOnlyWithTwoChanges} of them reached no other way; asked for fewer changes, each pair gives the same journeys less those; ${chains} journeys put together from the other searches, none missed`,
  );

  // === stations reached with two changes ===
  console.log(`\n=== stations reached with two changes (${weekday}) ===`);
  // The busiest station and stations taken evenly from the whole network,
  // each asked where eight hours get one to with one change and with two.
  const meansOneStation = (name: string) => {
    const match = resolvePlace(gtfs, name);
    return match.kind === "found" && match.place.stations.length === 1;
  };
  let namedWithTwoChanges = 0;
  let stationsOnlyWithTwoChanges = 0;
  let setAgainstJourneys = 0;
  let soonerThanAnyJourney = 0;
  for (const origin of [busiest, ...spreadStations]) {
    const question = { ...farReach, from: origin.stopName, ...WHOLE };
    const withOne = findReachableStations(gtfs, question);
    const withTwo = findReachableStations(gtfs, {
      ...question,
      maxTransfers: 2,
    });
    assert(
      withOne.status === "ok" && withTwo.status === "ok",
      `stations reached from ${origin.stopName}: ${withOne.status}, ${withTwo.status}`,
    );
    const asItWas = new Map(
      withOne.stations.map((station) => [station.stopId, station]),
    );
    const asItIs = new Map(
      withTwo.stations.map((station) => [station.stopId, station]),
    );

    // A second change loses no station and makes none slower.
    for (const station of withOne.stations) {
      const now = asItIs.get(station.stopId);
      assert(
        now !== undefined && now.durationMinutes <= station.durationMinutes,
        `${origin.stopName} → ${station.stopName}: ${station.durationMinutes} min with one change, ${now?.durationMinutes ?? "not reached"} with two allowed`,
      );
    }

    let compared = 0;
    for (const station of withTwo.stations) {
      const to = `${origin.stopName} → ${station.stopName}`;
      const was = asItWas.get(station.stopId);
      // Where a second change does not help, the station is as it was.
      if (!("viaTransfers" in station)) {
        assert(
          sameList(station, was),
          `${to}: no second change is named, yet it is not what one change at most gave`,
        );
        continue;
      }

      namedWithTwoChanges += 1;
      if (was === undefined) stationsOnlyWithTwoChanges += 1;
      assert(
        was === undefined || station.durationMinutes < was.durationMinutes,
        `${to}: two changes are named for ${station.durationMinutes} min, ${was?.durationMinutes} with fewer`,
      );
      assert(
        station.durationMinutes <= question.withinMinutes,
        `${to}: ${station.durationMinutes} min is past the time allowed`,
      );
      assert(
        !station.viaTransfers.includes(origin.stopName),
        `${to}: a change at the station set out from`,
      );

      // "Where can I get to" and "how do I get there" agree: the fastest
      // journey the route search has to the station is never faster, and
      // one that takes as long has two changes. It is slower only where
      // the way here leaves a train that goes on to the station for a
      // faster one, which the route search does not offer: 7 of some 3,650
      // stations on a day of the 2026/27 timetable. A few stations of each
      // origin are asked about, where both names mean one station to the
      // route search as well. A way that ends after midnight is left out:
      // the route search measures those against the next day's trains as
      // well, and drops one that a morning train beats.
      if (
        compared === 3 ||
        station.arrivalDateTime !== undefined ||
        !meansOneStation(origin.stopName) ||
        !meansOneStation(station.stopName)
      ) {
        continue;
      }
      compared += 1;
      const fastest = planTrip(gtfs, {
        ...planToTrnava,
        from: origin.stopName,
        to: station.stopName,
        departureAfter: question.departureAfter,
        sortBy: "shortest_trip",
        maxTransferMinutes: 720,
        offset: 0,
        limit: 1,
      });
      assert(fastest.status === "ok", `${to}: plan_trip says ${fastest.status}`);
      const journey = fastest.journeys[0];
      assert(
        journey !== undefined &&
          (journey.totalDurationMinutes > station.durationMinutes ||
            (journey.totalDurationMinutes === station.durationMinutes &&
              journey.changes === 2)),
        `${to}: reached in ${station.durationMinutes} min with two changes, the fastest journey takes ${journey?.totalDurationMinutes} with ${journey?.changes}`,
      );
      setAgainstJourneys += 1;
      if (journey.totalDurationMinutes > station.durationMinutes) {
        soonerThanAnyJourney += 1;
      }
    }
  }
  assert(
    namedWithTwoChanges > 0 &&
      setAgainstJourneys > 0 &&
      soonerThanAnyJourney * 10 <= setAgainstJourneys,
    `${namedWithTwoChanges} stations named with two changes, ${setAgainstJourneys} set against the route search, ${soonerThanAnyJourney} of them reached sooner than its fastest journey`,
  );

  // The long list is read to its end and drawn whole, as with one change.
  const farReachWithTwo = { ...farReach, maxTransfers: 2 as const };
  const wholeReachWithTwo = findReachableStations(gtfs, {
    ...farReachWithTwo,
    ...WHOLE,
  });
  assert(
    wholeReachWithTwo.status === "ok",
    `whole reach with two changes: ${wholeReachWithTwo.status}`,
  );
  const reachWithTwoRead = readToEnd("find_reachable_stations", (offset) => {
    const answer = findReachableStations(gtfs, {
      ...farReachWithTwo,
      offset,
      limit: 200,
    });
    assert(answer.status === "ok", `reach answer status: ${answer.status}`);
    return { ...answer, entries: answer.stations };
  });
  assert(
    sameList(reachWithTwoRead, wholeReachWithTwo.stations),
    `find_reachable_stations with two changes read in answers of 200 is not the whole list`,
  );
  const mapWithTwo = renderReachableMap(gtfs, farReachWithTwo);
  assert(
    mapWithTwo.status === "ok" &&
      mapWithTwo.summary.reachable === wholeReachWithTwo.found &&
      mapWithTwo.svg.includes("up to 2 transfers"),
    `the map with two changes does not draw the ${wholeReachWithTwo.found} stations reached`,
  );
  console.log(
    `${spreadStations.length + 1} origins: ${namedWithTwoChanges} stations named with two changes, ${stationsOnlyWithTwoChanges} of them reached only so; ${setAgainstJourneys} set against the fastest journey of the route search, ${soonerThanAnyJourney} sooner than it`,
  );
  console.log(
    `${busiest.stopName}, eight hours from 06:00: ${wholeReach.found} stations with one change, ${wholeReachWithTwo.found} with two, all read and all drawn`,
  );

  // === how much there is to read ===
  console.log(`\n=== how much there is to read (${weekday}) ===`);
  // What is checked here is the text a client receives, so the questions
  // go through the server, as a client's do: no answer carries layout, a
  // booking link is an operator and an address, and a route search asked
  // for a few journeys gives the first few of its list.
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(() => feed).connect(serverSide);
  const client = new Client({ name: "smoke", version: "0" });
  await client.connect(clientSide);
  type Asked = Record<string, unknown>;
  const bookingLinksIn = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value.flatMap(bookingLinksIn);
    if (value === null || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([key, inner]) =>
      key === "booking" ? [inner] : bookingLinksIn(inner),
    );
  };
  let bookingLinks = 0;
  const askServer = async (tool: string, question: Asked) => {
    const asked = `${tool} ${JSON.stringify(question)}`;
    const result = await client.callTool({ name: tool, arguments: question });
    assert(result.isError !== true, `the server refused ${asked}`);
    const blocks = result.content as ReadonlyArray<{ type: string; text?: string }>;
    const text = blocks.find((block) => block.type === "text")?.text ?? "";
    const body: Record<string, unknown> = JSON.parse(text);
    assert(
      text === JSON.stringify(body),
      `${asked} is answered with line breaks or indentation`,
    );
    for (const link of bookingLinksIn(body)) {
      bookingLinks += 1;
      assert(
        sameList(Object.keys(link as object), ["provider", "url"]),
        `${asked} has a booking link of ${JSON.stringify(link)}`,
      );
    }
    return { text, body };
  };
  // One answer of a route search: what it says of the whole list, and the
  // journeys it holds, under whichever name the tool lists them.
  const routeAnswer = async (tool: string, list: string, question: Asked) => {
    const { text, body } = await askServer(tool, question);
    assert(body.status === "ok", `${tool} ${JSON.stringify(question)}: ${body.status}`);
    return {
      bytes: text.length,
      laidOutBytes: JSON.stringify(body, null, 2).length,
      found: body.found as number,
      nextOffset: body.nextOffset as number | null,
      journeys: body[list] as ReadonlyArray<unknown>,
    };
  };
  const middleOf = (values: ReadonlyArray<number>) =>
    [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
  // Every twelfth pair: all fifteen stations are still asked from, and the
  // server does the same to every answer.
  const sizePlans = dayPlans.filter((_, index) => index % 12 === 0);
  const usualBytes: number[] = [];
  const laidOutBytes: number[] = [];
  const fiveJourneyBytes: number[] = [];
  let shorterAnswers = 0;
  let secondAnswers = 0;
  for (const { question, journeys: wholeDay } of sizePlans) {
    const pair = { from: question.from, to: question.to, date: question.date };
    for (const [tool, list] of [
      ["plan_trip", "journeys"],
      ["find_connection", "connections"],
      ["find_connection_with_transfer", "itineraries"],
    ] as const) {
      const asked = `${tool} ${question.from} → ${question.to}`;
      const usual = await routeAnswer(tool, list, pair);
      // The server adds nothing to the single search and leaves nothing out.
      if (tool === "plan_trip") {
        assert(
          usual.found === wholeDay.length &&
            sameList(usual.journeys, wholeDay.slice(0, 20)),
          `${asked}: the server's answer is not the first 20 of the day's ${wholeDay.length} journeys`,
        );
        usualBytes.push(usual.bytes);
        laidOutBytes.push(usual.laidOutBytes);
      }
      // Five journeys are the first five, and the list goes on after them
      // exactly when there are more.
      const five = await routeAnswer(tool, list, { ...pair, limit: 5 });
      assert(
        five.found === usual.found &&
          sameList(five.journeys, usual.journeys.slice(0, 5)) &&
          five.nextOffset === (usual.found > 5 ? 5 : null),
        `${asked}: five journeys asked for, ${five.journeys.length} of ${five.found} returned, going on at ${five.nextOffset}`,
      );
      if (tool === "plan_trip") fiveJourneyBytes.push(five.bytes);
      if (usual.found <= 5) continue;
      assert(
        five.bytes < usual.bytes,
        `${asked}: five journeys take ${five.bytes} bytes, ${usual.journeys.length} take ${usual.bytes}`,
      );
      shorterAnswers += 1;
      // A second short answer picks up where the first ended.
      if (usual.found <= 7) continue;
      const next = await routeAnswer(tool, list, { ...pair, limit: 7, offset: 7 });
      assert(
        sameList(next.journeys, usual.journeys.slice(7, 14)) &&
          next.nextOffset === (usual.found > 14 ? 14 : null),
        `${asked}: journeys 8 to 14 asked for, ${next.journeys.length} returned, going on at ${next.nextOffset}`,
      );
      secondAnswers += 1;
    }
  }
  assert(
    shorterAnswers > 0 && secondAnswers > 0,
    `no route search between busy stations has more than seven journeys`,
  );
  // Every other tool once, so none is left answering the old way.
  const firstLeg = sizePlans
    .flatMap(({ journeys }) => journeys)
    .find((journey) => journey.changes === 0)?.legs[0];
  assert(firstLeg !== undefined, `no direct train between busy stations`);
  const thatTrain = { trip_id: firstLeg.tripId, date: firstLeg.serviceDate };
  const thatNumber = { train_number: firstLeg.trainNumber, date: firstLeg.serviceDate };
  const atBusiest = { station: busiest.stopName, date: weekday };
  const otherQuestions: ReadonlyArray<readonly [string, Asked]> = [
    ["get_timetable", atBusiest],
    ["find_trip_by_number", thatNumber],
    ["find_stations_nearby", { lat: BA_HL_ST_LAT, lon: BA_HL_ST_LON }],
    ["search_stations", { query: "Bratislava" }],
    ["list_lines", {}],
    ["export_connection_as_ics", thatTrain],
    ["get_feed_info", {}],
    ["render_trip_route", thatTrain],
    [
      "render_service_calendar",
      { train_number: firstLeg.trainNumber, month: firstLeg.serviceDate.slice(0, 7) },
    ],
    ["render_timetable_chart", atBusiest],
    ["next_departures_from", { station: busiest.stopName }],
    ["get_trip_geojson", thatTrain],
    [
      "compare_trips",
      { trip_ids: [firstLeg.tripId, firstLeg.tripId], date: firstLeg.serviceDate },
    ],
    ["find_reachable_stations", { from: busiest.stopName, date: weekday, max_transfers: 2 }],
    ["render_trip_map", thatTrain],
    ["render_reachable_map", { from: busiest.stopName, date: weekday }],
    ["check_delay", { train_number: firstLeg.trainNumber }],
  ];
  for (const [tool, question] of otherQuestions) await askServer(tool, question);
  const askedTools = [
    "plan_trip",
    "find_connection",
    "find_connection_with_transfer",
    ...otherQuestions.map(([tool]) => tool),
  ];
  const serverTools = (await client.listTools()).tools.map((tool) => tool.name);
  assert(
    sameList([...askedTools].sort(), [...serverTools].sort()),
    `tools asked here: ${askedTools.length}, tools the server has: ${serverTools.length}`,
  );
  assert(bookingLinks > 0, `no answer carried a booking link`);
  const feedInfo = (await client.readResource({ uri: "zssk://feed/info" }))
    .contents[0];
  const feedInfoText =
    feedInfo !== undefined && "text" in feedInfo ? feedInfo.text : "";
  assert(
    feedInfoText === JSON.stringify(JSON.parse(feedInfoText)),
    `the feed's description is sent with line breaks or indentation`,
  );
  await client.close();
  console.log(
    `${sizePlans.length} pairs: a plan is ${middleOf(usualBytes)} bytes at the median (${middleOf(laidOutBytes)} laid out), ${middleOf(fiveJourneyBytes)} with five journeys; ${shorterAnswers} searches made shorter, ${secondAnswers} read on from the eighth journey; ${bookingLinks} booking links; all ${serverTools.length} tools answer without layout`,
  );

  // === operator error path ===
  const bogus = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      operator: "NoSuchOperator",
    }),
  );
  assert(
    bogus.status === "no_match_operator",
    `expected no_match_operator, got ${bogus.status}`,
  );

  // === lines of the regional transport systems ===
  // Structural only: which lines exist is the feed's business, and a feed
  // may carry none at all.
  for (const [tripId, sections] of gtfs.lineSectionsByTrip) {
    const sequences = new Set(
      (gtfs.stopTimesByTrip.get(tripId) ?? []).map((st) => st.stopSequence),
    );
    for (const section of sections) {
      assert(
        sequences.has(section.fromSequence) &&
          sequences.has(section.toSequence) &&
          section.fromSequence < section.toSequence,
        `line ${section.line} of trip ${tripId} does not fit the trip's stops`,
      );
    }
  }

  const lineList = listLines(gtfs, { station: null, network: null });
  assert(lineList.status === "ok", `list_lines: ${lineList.status}`);
  const listedLines = lineList.networks.flatMap((n) =>
    n.lines.map((l) => ({ ...l, network: n.network })),
  );
  for (const listed of listedLines) {
    assert(
      listed.trains >= 1 && listed.stations >= 2,
      `line ${listed.line} of ${listed.network} is listed without trains or stations`,
    );
    // Every line must be found again from its own terminal.
    const atTerminal = listLines(gtfs, {
      station: listed.terminals[0],
      network: listed.network,
    });
    assert(
      atTerminal.status === "ok" &&
        atTerminal.networks.some((n) =>
          n.lines.some((l) => l.line === listed.line),
        ),
      `line ${listed.line} of ${listed.network} is not listed at its terminal ${listed.terminals[0]}`,
    );
  }
  console.log(
    `  lines: ${listedLines.length} in ${lineList.networks.length} networks, ` +
      `${gtfs.lineSectionsByTrip.size} trains carry one`,
  );

  const bogusLine = findConnection(
    gtfs,
    fc({
      from: "Bratislava hl.st.",
      to: "Košice",
      date: weekday,
      line: "NoSuchLine",
    }),
  );
  assert(
    bogusLine.status === "no_match_line",
    `expected no_match_line, got ${bogusLine.status}`,
  );

  // A second start finds the copy the first one left and reads it. A run
  // told to fetch a new copy (CI is, with ZSSK_GTFS_REFRESH=1) did so at its
  // start; asked again here it would download twice, and give the data
  // portal a second chance to drop the connection and fail a run that had
  // passed.
  delete process.env.ZSSK_GTFS_REFRESH;
  const warmStart = Date.now();
  const restarted = await loadGtfs();
  const copyIsFresh =
    Date.now() - feed.downloadedAt.getTime() <= FEED_MAX_AGE_MS;
  assert(
    !copyIsFresh ||
      restarted.downloadedAt.getTime() === feed.downloadedAt.getTime(),
    "the second start downloaded the feed again though its copy was fresh",
  );
  console.log(`\n=== warm-cache reload: ${Date.now() - warmStart}ms ===`);
  console.log("\n[smoke] all assertions passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
