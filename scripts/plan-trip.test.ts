// Offline checks for the single route search (plan_trip) and for the
// journeys with a change it is built on. Each scenario is a hand-built feed
// small enough to work out the right answer on paper.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Route } from "../src/entities/route.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { planTrip } from "../src/use-cases/plan-trip.js";

const DAY = "2026-03-09";

type Call = readonly [stopName: string, time: string];
type FixtureTrain = Readonly<{ number: string; calls: ReadonlyArray<Call> }>;

const train = (number: string, ...calls: Call[]): FixtureTrain => ({
  number,
  calls,
});

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

// Trains keep the order they are listed in, the way the real feed keeps file
// order: a station's departures are not sorted by time.
function buildFeed(trains: ReadonlyArray<FixtureTrain>): GtfsIndex {
  const stopsById = new Map<string, Station>();
  const tripsById = new Map<string, Trip>();
  const routesById = new Map<string, Route>();
  const stopTimesByTrip = new Map<string, StopTime[]>();
  const stopTimesByStop = new Map<string, StopTime[]>();

  for (const fixture of trains) {
    const tripId = fixture.number;
    routesById.set(tripId, {
      routeId: tripId,
      agencyId: "0",
      shortName: fixture.number,
      longName: "",
      type: "2",
      color: null,
      textColor: null,
    });
    tripsById.set(tripId, {
      tripId,
      routeId: tripId,
      serviceId: "daily",
      headsign: fixture.calls.at(-1)?.[0] ?? "",
      shortName: fixture.number,
      directionId: "",
      wheelchairAccessible: 0,
    });

    const stopTimes = fixture.calls.map(
      ([stopName, time], index): StopTime => ({
        tripId,
        stopId: stopName.toLowerCase(),
        stopSequence: index + 1,
        arrivalTime: `${time}:00`,
        departureTime: `${time}:00`,
      }),
    );
    stopTimesByTrip.set(tripId, stopTimes);
    for (const [index, stopTime] of stopTimes.entries()) {
      stopsById.set(stopTime.stopId, {
        stopId: stopTime.stopId,
        stopName: fixture.calls[index]?.[0] ?? "",
        stopLat: 48,
        stopLon: 17,
        platformCode: null,
        locationType: 0,
      });
      const atStop = stopTimesByStop.get(stopTime.stopId) ?? [];
      atStop.push(stopTime);
      stopTimesByStop.set(stopTime.stopId, atStop);
    }
  }

  return {
    stopsById,
    tripsById,
    routesById,
    agenciesById: new Map([
      [
        "0",
        {
          agencyId: "0",
          agencyName: "Fixture Rail",
          agencyUrl: "",
          agencyTimezone: "Europe/Bratislava",
        },
      ],
    ]),
    stopTimesByTrip,
    stopTimesByStop,
    servicesById: new Map([
      [
        "daily",
        {
          serviceId: "daily",
          weekly: [true, true, true, true, true, true, true],
          startDate: "20260101",
          endDate: "20261231",
          dateExceptions: new Map(),
        },
      ],
    ]),
    lineSectionsByTrip: new Map(),
    feedVersion: "fixture",
    feedStartDate: "20260101",
    feedEndDate: "20261231",
  };
}

const ALFA_TO_ZETA = {
  from: "Alfa",
  to: "Zeta",
  date: DAY,
  departureAfter: "00:00",
  arriveBy: null,
  operator: null,
  trainTypes: null,
  via: null,
  wheelchairOnly: false,
  sortBy: "earliest_departure",
  minTransferMinutes: 5,
  maxTransferMinutes: 180,
  offset: 0,
  limit: 20,
} as const;

// The single search, asked as a client that leaves `max_transfers` out
// asks it: for as many changes as it goes to.
const PLAN_ALFA_TO_ZETA = { ...ALFA_TO_ZETA, maxTransfers: 2 } as const;

// What a journey looks like on a departure board: its clock times, where it
// changes, and the trains it uses.
type Summary = Readonly<{
  departs: string;
  arrives: string;
  changeAt: string | null;
  trains: ReadonlyArray<string>;
}>;

function journeysWithAChange(
  feed: GtfsIndex,
  query: Partial<Parameters<typeof findConnectionWithTransfer>[1]>,
): ReadonlyArray<Summary> {
  const result = findConnectionWithTransfer(feed, {
    ...ALFA_TO_ZETA,
    ...query,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return [];
  return result.itineraries.map((itinerary) => ({
    departs: itinerary.departureTime,
    arrives: itinerary.arrivalTime,
    changeAt: itinerary.transferAt,
    trains: itinerary.legs.map((leg) => leg.trainNumber),
  }));
}

function plannedJourneys(
  feed: GtfsIndex,
  query: Partial<Parameters<typeof planTrip>[1]>,
): ReadonlyArray<Summary> {
  const result = planTrip(feed, { ...PLAN_ALFA_TO_ZETA, ...query });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return [];
  return result.journeys.map((journey) => ({
    departs: journey.departureTime,
    arrives: journey.arrivalTime,
    changeAt: journey.changes === 1 ? journey.transferAt : null,
    trains: journey.legs.map((leg) => leg.trainNumber),
  }));
}

// ---------------------------------------------------------------------------
// Journeys with a change
// ---------------------------------------------------------------------------

test("two trains that share several stations make one journey, changed where the wait is longest", () => {
  const feed = buildFeed([
    train("Os 1", ["Alfa", "08:00"], ["Beta", "08:20"], ["Gama", "08:40"], ["Sigma", "09:00"]),
    train("R 2", ["Beta", "08:50"], ["Gama", "09:00"], ["Zeta", "09:30"]),
  ]);

  const result = findConnectionWithTransfer(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.itineraries.length, 1);
  assert.equal(result.itineraries[0]?.transferAt, "Beta");
  assert.equal(result.itineraries[0]?.transferWaitMinutes, 30);
  assert.equal(result.itineraries[0]?.departureTime, "08:00");
  assert.equal(result.itineraries[0]?.arrivalTime, "09:30");
});

// Four ways to pair two morning trains with two onward ones, plus a later
// pair. Only two are worth taking.
const MORNING = buildFeed([
  train("Os 11", ["Alfa", "08:00"], ["Beta", "08:30"], ["Sigma", "08:50"]),
  train("Os 13", ["Alfa", "08:30"], ["Beta", "09:00"], ["Sigma", "09:20"]),
  train("Os 15", ["Alfa", "09:30"], ["Beta", "10:00"], ["Sigma", "10:20"]),
  train("R 20", ["Beta", "09:10"], ["Zeta", "10:00"]),
  train("R 22", ["Beta", "09:40"], ["Zeta", "10:30"]),
  train("R 24", ["Beta", "10:10"], ["Zeta", "11:00"]),
]);

test("a journey is left out when another leaves no earlier and arrives no later", () => {
  const journeys = journeysWithAChange(MORNING, {});

  // Os 11 + R 20 arrives with Os 13 + R 20 but leaves half an hour sooner;
  // anything onto R 22 arrives later than the same train onto R 20.
  assert.ok(!journeys.some((j) => j.trains[0] === "Os 11"));
  assert.ok(!journeys.some((j) => j.trains[1] === "R 22"));
});

test("journeys that trade a later start for a later arrival both stay", () => {
  assert.deepEqual(journeysWithAChange(MORNING, {}), [
    { departs: "08:30", arrives: "10:00", changeAt: "Beta", trains: ["Os 13", "R 20"] },
    { departs: "09:30", arrives: "11:00", changeAt: "Beta", trains: ["Os 15", "R 24"] },
  ]);
});

test("the soonest onward train is found however many leave the change station", () => {
  // Seven onward trains inside the waiting window, listed latest first.
  const feed = buildFeed([
    train("Os 31", ["Alfa", "08:00"], ["Beta", "08:30"], ["Sigma", "09:00"]),
    train("R 47", ["Beta", "10:30"], ["Zeta", "11:20"]),
    train("R 46", ["Beta", "10:10"], ["Zeta", "11:00"]),
    train("R 45", ["Beta", "09:50"], ["Zeta", "10:40"]),
    train("R 44", ["Beta", "09:30"], ["Zeta", "10:20"]),
    train("R 43", ["Beta", "09:10"], ["Zeta", "10:00"]),
    train("R 42", ["Beta", "08:50"], ["Zeta", "09:40"]),
    train("R 41", ["Beta", "08:40"], ["Zeta", "09:30"]),
  ]);

  assert.deepEqual(journeysWithAChange(feed, {}), [
    { departs: "08:00", arrives: "09:30", changeAt: "Beta", trains: ["Os 31", "R 41"] },
  ]);
});

// A busy corridor: a train from Alfa every ten minutes, each calling at four
// stations where an onward train to Zeta also calls every ten minutes. That
// is over two thousand ways to change. The first trains of the day are
// listed last.
const FIRST_TRAIN = 5 * 60;
const BUSY = buildFeed([
  ...Array.from({ length: 30 }, (_, index) => {
    const start = FIRST_TRAIN + 10 * (29 - index);
    return train(
      `Os ${1000 + start}`,
      ["Alfa", clock(start)],
      ["Kappa", clock(start + 10)],
      ["Lambda", clock(start + 20)],
      ["Omikron", clock(start + 30)],
      ["Ypsilon", clock(start + 40)],
      ["Sigma", clock(start + 50)],
    );
  }),
  ...Array.from({ length: 48 }, (_, index) => {
    const start = FIRST_TRAIN + 5 + 10 * index;
    return train(
      `R ${2000 + start}`,
      ["Kappa", clock(start)],
      ["Lambda", clock(start + 10)],
      ["Omikron", clock(start + 20)],
      ["Ypsilon", clock(start + 30)],
      ["Zeta", clock(start + 60)],
    );
  }),
]);

test("a busy pair of stations is searched to the end, not cut off part-way", () => {
  const journeys = journeysWithAChange(BUSY, {});

  // Each train from Alfa is best continued by the onward train five minutes
  // behind it, so the day's journeys are simply one per train from Alfa.
  assert.deepEqual(
    journeys.map((j) => [j.departs, j.arrives]),
    Array.from({ length: 20 }, (_, index) => [
      clock(FIRST_TRAIN + 10 * index),
      clock(FIRST_TRAIN + 10 * index + 75),
    ]),
  );
});

test("no more journeys with a change come back than were asked for", () => {
  assert.equal(journeysWithAChange(BUSY, { limit: 3 }).length, 3);
});

// ---------------------------------------------------------------------------
// plan_trip: direct trains and journeys with a change in one answer
// ---------------------------------------------------------------------------

const MIXED = buildFeed([
  // A slow direct train, overtaken by changing at Beta.
  train("Os 100", ["Alfa", "08:00"], ["Beta", "08:40"], ["Zeta", "10:00"]),
  train("Os 101", ["Alfa", "08:10"], ["Beta", "08:40"], ["Sigma", "09:10"]),
  train("R 200", ["Beta", "08:50"], ["Zeta", "09:40"]),
  // A change that the next direct train beats.
  train("Os 103", ["Alfa", "08:50"], ["Beta", "09:20"], ["Sigma", "09:50"]),
  train("R 202", ["Beta", "09:30"], ["Zeta", "10:40"]),
  train("R 300", ["Alfa", "09:00"], ["Zeta", "10:30"]),
  // A change that leaves and arrives together with a direct train.
  train("Os 105", ["Alfa", "12:00"], ["Beta", "12:30"], ["Sigma", "13:00"]),
  train("R 204", ["Beta", "12:40"], ["Zeta", "13:30"]),
  train("R 310", ["Alfa", "12:00"], ["Zeta", "13:30"]),
  // Omega has no direct train from Alfa.
  train("R 400", ["Beta", "09:00"], ["Omega", "09:50"]),
]);

test("direct trains and journeys with a change come back as one list in time order", () => {
  assert.deepEqual(plannedJourneys(MIXED, {}), [
    { departs: "08:00", arrives: "10:00", changeAt: null, trains: ["Os 100"] },
    { departs: "08:10", arrives: "09:40", changeAt: "Beta", trains: ["Os 101", "R 200"] },
    { departs: "09:00", arrives: "10:30", changeAt: null, trains: ["R 300"] },
    { departs: "12:00", arrives: "13:30", changeAt: null, trains: ["R 310"] },
  ]);
});

test("a journey with a change is left out when a direct train leaves no earlier and arrives no later", () => {
  // Os 103 + R 202 leaves at 08:50 and arrives at 10:40; R 300 leaves ten
  // minutes later and is there ten minutes sooner. Among journeys with a
  // change it is a fair offer; next to the direct train it is not.
  assert.ok(
    journeysWithAChange(MIXED, {}).some((j) => j.trains.includes("Os 103")),
  );

  const journeys = plannedJourneys(MIXED, {});
  assert.ok(journeys.some((j) => j.trains.includes("R 300")));
  assert.ok(!journeys.some((j) => j.trains.includes("Os 103")));
});

test("a journey with a change that only ties with a direct train is left out", () => {
  const journeys = plannedJourneys(MIXED, { departureAfter: "11:00" });

  assert.deepEqual(journeys, [
    { departs: "12:00", arrives: "13:30", changeAt: null, trains: ["R 310"] },
  ]);
});

test("a direct train stays in the answer even when changing gets there sooner", () => {
  const journeys = plannedJourneys(MIXED, {});

  assert.ok(journeys.some((j) => j.trains.length === 1 && j.trains[0] === "Os 100"));
});

test("stations with no direct train between them get journeys with a change only", () => {
  // Os 100 and Os 101 both reach Beta at 08:40 for R 400; the later start wins.
  assert.deepEqual(plannedJourneys(MIXED, { to: "Omega" }), [
    { departs: "08:10", arrives: "09:50", changeAt: "Beta", trains: ["Os 101", "R 400"] },
  ]);
});

test("a journey says how many changes it has and how long it takes", () => {
  const result = planTrip(MIXED, PLAN_ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [direct, withChange] = result.journeys;
  assert.equal(direct?.changes, 0);
  assert.equal(direct?.totalDurationMinutes, 120);
  assert.equal(direct?.legs.length, 1);
  assert.equal(direct?.legs[0]?.fromStop, "Alfa");
  assert.equal(direct?.legs[0]?.toStop, "Zeta");

  assert.equal(withChange?.changes, 1);
  if (withChange?.changes !== 1) return;
  assert.equal(withChange.totalDurationMinutes, 90);
  assert.equal(withChange.transferWaitMinutes, 10);
  assert.equal(withChange.legs.length, 2);
  assert.equal(withChange.legs[0].toStop, "Beta");
  assert.equal(withChange.legs[1].fromStop, "Beta");
});

test("the shortest journey comes first when sorting by duration, whichever kind it is", () => {
  const journeys = plannedJourneys(MIXED, { sortBy: "shortest_trip" });

  assert.deepEqual(
    journeys.map((j) => j.departs),
    ["08:10", "09:00", "12:00", "08:00"],
  );
});

test("the earliest arrival comes first when sorting by arrival, whichever kind it is", () => {
  const journeys = plannedJourneys(MIXED, { sortBy: "earliest_arrival" });

  assert.deepEqual(
    journeys.map((j) => j.arrives),
    ["09:40", "10:00", "10:30", "13:30"],
  );
});

test("a change is judged against every direct train of the day, not only those that fit in the answer", () => {
  const feed = buildFeed([
    train("R 1", ["Alfa", "07:00"], ["Zeta", "09:00"]),
    train("Os 2", ["Alfa", "08:50"], ["Beta", "09:20"], ["Sigma", "09:50"]),
    train("R 3", ["Beta", "09:30"], ["Zeta", "10:40"]),
    // Slow enough not to beat the change itself...
    train("Os 4", ["Alfa", "08:55"], ["Zeta", "11:00"]),
    // ...but this one does, and it is the third direct train of the day.
    train("R 5", ["Alfa", "09:00"], ["Zeta", "10:30"]),
  ]);

  assert.deepEqual(
    plannedJourneys(feed, { limit: 2 }).map((j) => j.trains),
    [["R 1"], ["Os 4"]],
  );
});

test("a station nobody knows is reported, with which end of the journey it was", () => {
  assert.deepEqual(planTrip(MIXED, { ...PLAN_ALFA_TO_ZETA, to: "Nowhere" }), {
    status: "no_match",
    which: "to",
  });
});

test("an unknown operator is reported with the operators that exist", () => {
  assert.deepEqual(planTrip(MIXED, { ...PLAN_ALFA_TO_ZETA, operator: "NoSuchRail" }), {
    status: "no_match_operator",
    operator: "NoSuchRail",
    available: ["Fixture Rail"],
  });
});

test("a date outside the timetable is reported with the dates it covers", () => {
  assert.deepEqual(planTrip(MIXED, { ...PLAN_ALFA_TO_ZETA, date: "2030-01-01" }), {
    status: "date_out_of_range",
    date: "2030-01-01",
    feedStartDate: "20260101",
    feedEndDate: "20261231",
  });
});
