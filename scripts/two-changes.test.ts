// Offline checks for journeys with two changes: when the single route
// search offers one, which of several it keeps, and what it says about it.
// Each scenario is a hand-built feed small enough to work out on paper; the
// last part sets the search against a plain enumeration on random feeds.
import test from "node:test";
import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMcpServer } from "../src/adapters/mcp-server.js";
import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Route } from "../src/entities/route.js";
import type { Service } from "../src/entities/service.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import { findConnectionWithTwoTransfers } from "../src/use-cases/find-connection-with-two-transfers.js";
import { planTrip } from "../src/use-cases/plan-trip.js";

const MON = "2026-03-09";
const TUE = "2026-03-10";
const WED = "2026-03-11";
const THU = "2026-03-12";
const EVERY_DAY = [MON, TUE, WED, THU] as const;

// A stop of a fixture train: where, and when. A third value is the time it
// leaves when that differs from the time it arrives.
type Call =
  | readonly [stopName: string, time: string]
  | readonly [stopName: string, arrives: string, leaves: string];
type FixtureTrain = Readonly<{
  number: string;
  runsOn: ReadonlyArray<string>;
  agency: string;
  wheelchair: 0 | 1 | 2;
  calls: ReadonlyArray<Call>;
}>;

const daily = (number: string, ...calls: Call[]): FixtureTrain => ({
  number,
  runsOn: EVERY_DAY,
  agency: "Fixture Rail",
  wheelchair: 0,
  calls,
});

// A train's category is the first word of its number, as in the real feed,
// and it runs on exactly the days it names.
function buildFeed(trains: ReadonlyArray<FixtureTrain>): GtfsIndex {
  const stopsById = new Map<string, Station>();
  const tripsById = new Map<string, Trip>();
  const routesById = new Map<string, Route>();
  const servicesById = new Map<string, Service>();
  const stopTimesByTrip = new Map<string, StopTime[]>();
  const stopTimesByStop = new Map<string, StopTime[]>();

  for (const fixture of trains) {
    const tripId = fixture.number;
    routesById.set(tripId, {
      routeId: tripId,
      agencyId: fixture.agency,
      shortName: fixture.number,
      longName: "",
      type: "2",
      color: null,
      textColor: null,
    });
    servicesById.set(tripId, {
      serviceId: tripId,
      weekly: [false, false, false, false, false, false, false],
      startDate: "00000000",
      endDate: "99999999",
      dateExceptions: new Map(
        fixture.runsOn.map((day) => [day.replaceAll("-", ""), 1]),
      ),
    });
    tripsById.set(tripId, {
      tripId,
      routeId: tripId,
      serviceId: tripId,
      headsign: fixture.calls.at(-1)?.[0] ?? "",
      shortName: fixture.number,
      directionId: "",
      wheelchairAccessible: fixture.wheelchair,
    });

    const stopTimes = fixture.calls.map(
      ([stopName, arrives, leaves], index): StopTime => ({
        tripId,
        stopId: stopName.toLowerCase(),
        stopSequence: index + 1,
        arrivalTime: `${arrives}:00`,
        departureTime: `${leaves ?? arrives}:00`,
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
    agenciesById: new Map(
      [...new Set(trains.map((fixture) => fixture.agency))].map((name) => [
        name,
        {
          agencyId: name,
          agencyName: name,
          agencyUrl: "",
          agencyTimezone: "Europe/Bratislava",
        },
      ]),
    ),
    stopTimesByTrip,
    stopTimesByStop,
    servicesById,
    lineSectionsByTrip: new Map(),
    feedVersion: "fixture",
    feedStartDate: "20260301",
    feedEndDate: THU.replaceAll("-", ""),
  };
}

const ALFA_TO_ZETA = {
  from: "Alfa",
  to: "Zeta",
  date: TUE,
  departureAfter: "00:00",
  arriveBy: null,
  operator: null,
  trainTypes: null,
  via: null,
  wheelchairOnly: false,
  sortBy: "earliest_departure",
  minTransferMinutes: 5,
  maxTransferMinutes: 180,
  maxTransfers: 2,
  offset: 0,
  limit: 20,
} as const;

type Question = Partial<Parameters<typeof planTrip>[1]>;

// A journey the way a departure board would put it: when, how many changes,
// where and for how long, and on which trains.
type Summary = Readonly<{
  departs: string;
  arrives: string;
  changes: number;
  changeAt: ReadonlyArray<string>;
  waits: ReadonlyArray<number>;
  trains: ReadonlyArray<string>;
}>;

function planned(feed: GtfsIndex, question: Question): ReadonlyArray<Summary> {
  const result = planTrip(feed, { ...ALFA_TO_ZETA, ...question });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.journeys.map((journey) => ({
    departs: journey.departureTime,
    arrives: journey.arrivalTime,
    changes: journey.changes,
    changeAt:
      journey.changes === 0
        ? []
        : journey.changes === 1
          ? [journey.transferAt]
          : journey.transfers.map((transfer) => transfer.at),
    waits:
      journey.changes === 0
        ? []
        : journey.changes === 1
          ? [journey.transferWaitMinutes]
          : journey.transfers.map((transfer) => transfer.waitMinutes),
    trains: journey.legs.map((leg) => leg.trainNumber),
  }));
}

// The clocks alone, for lists where only the choice of journeys matters.
const times = (journeys: ReadonlyArray<Summary>) =>
  journeys.map(
    (journey) => `${journey.departs}–${journey.arrives} (${journey.changes})`,
  );

// Three trains end to end: ten minutes to change at Beta, fifteen at Gama.
const FIRST = daily("Os 1", ["Alfa", "08:00"], ["Beta", "08:30"]);
const MIDDLE = daily("R 2", ["Beta", "08:40"], ["Gama", "09:30"]);
const LAST = daily("Os 3", ["Gama", "09:45"], ["Zeta", "10:15"]);
const CHAIN = [FIRST, MIDDLE, LAST];
const THE_CHAIN: Summary = {
  departs: "08:00",
  arrives: "10:15",
  changes: 2,
  changeAt: ["Beta", "Gama"],
  waits: [10, 15],
  trains: ["Os 1", "R 2", "Os 3"],
};

// ─── What a journey with two changes is ──────────────────────────────────────

test("three trains end to end make a journey where no fewer would do", () => {
  assert.deepEqual(planned(buildFeed(CHAIN), {}), [THE_CHAIN]);
});

test("the journey says where each change is and how long it takes, and has a leg for each train", () => {
  const result = planTrip(buildFeed(CHAIN), ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.found, 1);
  const journey = result.journeys[0];
  assert.ok(journey);
  assert.equal(journey.changes, 2);
  if (journey.changes !== 2) return;
  assert.equal(journey.departureTime, "08:00");
  assert.equal(journey.arrivalTime, "10:15");
  assert.equal(journey.totalDurationMinutes, 135);
  assert.deepEqual(journey.transfers, [
    { at: "Beta", waitMinutes: 10 },
    { at: "Gama", waitMinutes: 15 },
  ]);
  assert.equal("transferAt" in journey, false);
  assert.equal("transferWaitMinutes" in journey, false);
  assert.deepEqual(
    journey.legs.map((leg) => ({
      train: leg.trainNumber,
      from: leg.fromStop,
      to: leg.toStop,
      departs: leg.departureTime,
      arrives: leg.arrivalTime,
      minutes: leg.durationMinutes,
      serviceDate: leg.serviceDate,
    })),
    [
      { train: "Os 1", from: "Alfa", to: "Beta", departs: "08:00", arrives: "08:30", minutes: 30, serviceDate: TUE },
      { train: "R 2", from: "Beta", to: "Gama", departs: "08:40", arrives: "09:30", minutes: 50, serviceDate: TUE },
      { train: "Os 3", from: "Gama", to: "Zeta", departs: "09:45", arrives: "10:15", minutes: 30, serviceDate: TUE },
    ],
  );
  for (const leg of journey.legs) {
    const asked = new URL(leg.booking.url).searchParams;
    assert.equal(asked.get("date"), TUE);
    assert.equal(asked.get("time"), leg.departureTime);
  }
});

test("a journey with one change keeps the shape it had", () => {
  const feed = buildFeed([
    FIRST,
    daily("R 4", ["Beta", "08:45"], ["Zeta", "09:50"]),
  ]);

  const result = planTrip(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const journey = result.journeys[0];
  assert.ok(journey);
  assert.equal(journey.changes, 1);
  if (journey.changes !== 1) return;
  assert.equal(journey.transferAt, "Beta");
  assert.equal(journey.transferWaitMinutes, 15);
  assert.equal("transfers" in journey, false);
});

// ─── How many changes are looked for ─────────────────────────────────────────

const DIRECT = daily("Ex 10", ["Alfa", "06:00"], ["Zeta", "09:00"]);
const TO_THE_HUB = daily("R 11", ["Alfa", "07:00"], ["Hub", "08:00"]);
const FROM_THE_HUB = daily("R 12", ["Hub", "08:10"], ["Zeta", "09:40"]);
const ALL_THREE_KINDS = [DIRECT, TO_THE_HUB, FROM_THE_HUB, ...CHAIN];

test("two changes are looked for unless fewer are asked for", () => {
  const feed = buildFeed(ALL_THREE_KINDS);

  assert.deepEqual(times(planned(feed, { maxTransfers: 2 })), [
    "06:00–09:00 (0)",
    "07:00–09:40 (1)",
    "08:00–10:15 (2)",
  ]);
  assert.deepEqual(times(planned(feed, { maxTransfers: 1 })), [
    "06:00–09:00 (0)",
    "07:00–09:40 (1)",
  ]);
  assert.deepEqual(times(planned(feed, { maxTransfers: 0 })), [
    "06:00–09:00 (0)",
  ]);
});

test("asked for at most one change, three trains end to end are no journey", () => {
  const feed = buildFeed(CHAIN);

  assert.deepEqual(planned(feed, { maxTransfers: 1 }), []);
  assert.deepEqual(planned(feed, { maxTransfers: 0 }), []);
});

test("the count and the next page take journeys with two changes in", () => {
  const result = planTrip(buildFeed(ALL_THREE_KINDS), {
    ...ALFA_TO_ZETA,
    offset: 1,
    limit: 1,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.found, 3);
  assert.equal(result.nextOffset, 2);
  assert.deepEqual(
    result.journeys.map((journey) => journey.changes),
    [1],
  );
});

test("what cannot be understood is refused the same way however many changes are asked for", () => {
  const feed = buildFeed(CHAIN);

  for (const maxTransfers of [0, 1, 2] as const) {
    assert.deepEqual(
      planTrip(feed, { ...ALFA_TO_ZETA, maxTransfers, to: "Nowhere" }),
      { status: "no_match", which: "to" },
    );
    assert.deepEqual(
      planTrip(feed, { ...ALFA_TO_ZETA, maxTransfers, via: "Nowhere" }),
      { status: "no_match", which: "via" },
    );
    assert.deepEqual(
      planTrip(feed, { ...ALFA_TO_ZETA, maxTransfers, date: "2030-01-01" }),
      {
        status: "date_out_of_range",
        date: "2030-01-01",
        feedStartDate: "20260301",
        feedEndDate: "20260312",
      },
    );
  }
});

// ─── Which journeys are worth offering ───────────────────────────────────────

test("a second change has to buy something: it is not offered when a journey with fewer leaves no earlier and arrives no later", () => {
  const beatenBy = (...rival: FixtureTrain[]) =>
    times(planned(buildFeed([...CHAIN, ...rival]), {})).includes(
      "08:00–10:15 (2)",
    ) === false;

  // A direct train: at the same times, leaving later, arriving earlier.
  assert.equal(beatenBy(daily("Ex 9", ["Alfa", "08:00"], ["Zeta", "10:15"])), true);
  assert.equal(beatenBy(daily("Ex 9", ["Alfa", "08:10"], ["Zeta", "10:15"])), true);
  assert.equal(beatenBy(daily("Ex 9", ["Alfa", "08:00"], ["Zeta", "10:00"])), true);
  // One that leaves earlier, or arrives later, leaves it its use.
  assert.equal(beatenBy(daily("Ex 9", ["Alfa", "07:59"], ["Zeta", "10:00"])), false);
  assert.equal(beatenBy(daily("Ex 9", ["Alfa", "08:10"], ["Zeta", "10:16"])), false);

  // A journey with one change, judged the same way.
  const oneChange = (leaves: string, arrives: string) => [
    daily("R 7", ["Alfa", leaves], ["Hub", "09:00"]),
    daily("Os 8", ["Hub", "09:10"], ["Zeta", arrives]),
  ];
  assert.equal(beatenBy(...oneChange("08:00", "10:15")), true);
  assert.equal(beatenBy(...oneChange("08:05", "10:10")), true);
  assert.equal(beatenBy(...oneChange("07:55", "10:10")), false);
  assert.equal(beatenBy(...oneChange("08:05", "10:20")), false);
});

test("a journey with fewer changes stays when one with two beats it", () => {
  const feed = buildFeed([
    daily("Os 5", ["Alfa", "07:55"], ["Zeta", "11:00"]),
    daily("R 7", ["Alfa", "07:58"], ["Hub", "09:00"]),
    daily("Os 8", ["Hub", "09:10"], ["Zeta", "10:30"]),
    ...CHAIN,
  ]);

  assert.deepEqual(times(planned(feed, {})), [
    "07:55–11:00 (0)",
    "07:58–10:30 (1)",
    "08:00–10:15 (2)",
  ]);
});

test("of journeys with two changes only those that no other beats are offered", () => {
  const feed = buildFeed([
    // An earlier first train and a later last one join the same middle train.
    daily("Os 0", ["Alfa", "07:30"], ["Beta", "08:00"]),
    ...CHAIN,
    daily("Os 4", ["Gama", "10:15"], ["Zeta", "10:45"]),
    // An hour later, the same again.
    daily("Os 11", ["Alfa", "09:00"], ["Beta", "09:30"]),
    daily("R 12", ["Beta", "09:40"], ["Gama", "10:30"]),
    daily("Os 13", ["Gama", "10:45"], ["Zeta", "11:15"]),
  ]);

  assert.deepEqual(planned(feed, {}), [
    THE_CHAIN,
    {
      departs: "09:00",
      arrives: "11:15",
      changes: 2,
      changeAt: ["Beta", "Gama"],
      waits: [10, 15],
      trains: ["Os 11", "R 12", "Os 13"],
    },
  ]);
});

test("the same departure and arrival is one journey: the one whose shorter change is the longest", () => {
  const feed = buildFeed([
    FIRST,
    daily("R 2", ["Beta", "08:36"], ["Gama", "09:10"]), // waits 6 and 50
    daily("R 4", ["Beta", "09:00"], ["Gama", "09:40"]), // waits 30 and 20
    daily("R 6", ["Beta", "09:20"], ["Gama", "09:53"]), // waits 50 and 7
    daily("Os 3", ["Gama", "10:00"], ["Zeta", "10:30"]),
  ]);

  assert.deepEqual(planned(feed, {}), [
    {
      departs: "08:00",
      arrives: "10:30",
      changes: 2,
      changeAt: ["Beta", "Gama"],
      waits: [30, 20],
      trains: ["Os 1", "R 4", "Os 3"],
    },
  ]);
});

test("trains that share several stations are changed where that leaves the most time", () => {
  const feed = buildFeed([
    daily("Os 1", ["Alfa", "08:00"], ["Beta", "08:20"], ["Gama", "08:40"], ["Sigma", "09:00"]),
    daily("R 2", ["Beta", "08:50"], ["Gama", "09:00"], ["Delta", "09:30"], ["Epsilon", "09:55"]),
    daily("Os 3", ["Delta", "10:00"], ["Epsilon", "10:20"], ["Zeta", "10:40"]),
  ]);

  assert.deepEqual(planned(feed, {}), [
    {
      departs: "08:00",
      arrives: "10:40",
      changes: 2,
      changeAt: ["Beta", "Delta"],
      waits: [30, 30],
      trains: ["Os 1", "R 2", "Os 3"],
    },
  ]);
});

test("a train that goes on to the destination itself is not left for a faster way", () => {
  // The first train goes all the way, slowly.
  const slowDirect = buildFeed([
    daily("Os 1", ["Alfa", "08:00"], ["Beta", "08:30"], ["Zeta", "12:00"]),
    MIDDLE,
    LAST,
  ]);
  assert.deepEqual(times(planned(slowDirect, {})), ["08:00–12:00 (0)"]);

  // The middle train does.
  const slowOnward = buildFeed([
    FIRST,
    daily("R 2", ["Beta", "08:40"], ["Gama", "09:30"], ["Zeta", "11:30"]),
    LAST,
  ]);
  assert.deepEqual(times(planned(slowOnward, {})), ["08:00–11:30 (1)"]);
});

test("getting off in the town being left is no change", () => {
  const throughTheTown = buildFeed([
    daily("Os 1", ["Alfa", "08:00"], ["Alfa mesto", "08:05"], ["Beta", "08:30"]),
    daily("R 2", ["Alfa mesto", "08:20"], ["Gama", "09:00"]),
    daily("Os 3", ["Gama", "09:10"], ["Zeta", "09:40"]),
  ]);
  const backToTheTown = buildFeed([
    daily("Os 1", ["Alfa", "08:00"], ["Beta", "08:30"]),
    daily("R 2", ["Beta", "08:40"], ["Alfa mesto", "09:10"]),
    daily("Os 3", ["Alfa mesto", "09:20"], ["Zeta", "10:00"]),
  ]);

  for (const feed of [throughTheTown, backToTheTown]) {
    const result = findConnectionWithTwoTransfers(feed, ALFA_TO_ZETA);
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.deepEqual(result.itineraries, []);
  }
  assert.deepEqual(times(planned(throughTheTown, {})), ["08:20–09:40 (1)"]);
  assert.deepEqual(times(planned(backToTheTown, {})), ["09:20–10:00 (0)"]);
});

test("a train that stands at a station is not changed for itself", () => {
  const feed = buildFeed([
    daily("Os 1", ["Alfa", "08:00"], ["Beta", "08:30", "08:40"], ["Gama", "09:30"]),
    LAST,
  ]);

  const result = findConnectionWithTwoTransfers(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.itineraries, []);
  assert.deepEqual(times(planned(feed, {})), ["08:00–10:15 (1)"]);
});

test("the first train is boarded at the first station of the town being left, by the town's own order", () => {
  const feed = buildFeed([
    daily("Os 1", ["Alfa mesto", "07:55"], ["Alfa", "08:00"], ["Beta", "08:30"]),
    MIDDLE,
    LAST,
  ]);

  const result = planTrip(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.fromStations, ["Alfa", "Alfa mesto"]);
  assert.deepEqual(
    result.journeys.map((journey) => [
      journey.departureTime,
      journey.legs[0]?.fromStop,
    ]),
    [["08:00", "Alfa"]],
  );
});

test("the last train is left at the first station of the town travelled to, by the town's own order", () => {
  const feed = buildFeed([
    FIRST,
    MIDDLE,
    daily("Os 3", ["Gama", "09:45"], ["Zeta predmestie", "10:05"], ["Zeta", "10:15"]),
  ]);

  const result = planTrip(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.toStations, ["Zeta", "Zeta predmestie"]);
  assert.deepEqual(
    result.journeys.map((journey) => [
      journey.arrivalTime,
      journey.legs.at(-1)?.toStop,
    ]),
    [["10:15", "Zeta"]],
  );
});

// ─── What is asked of the journey ────────────────────────────────────────────

test("each of the two changes takes no less and no more time than asked", () => {
  const feed = buildFeed(CHAIN);
  const offered = (minTransferMinutes: number, maxTransferMinutes: number) =>
    planned(feed, { minTransferMinutes, maxTransferMinutes }).length === 1;

  assert.equal(offered(10, 15), true);
  // Ten minutes at Beta are too few, fifteen at Gama too many.
  assert.equal(offered(11, 15), false);
  assert.equal(offered(10, 14), false);
  assert.equal(offered(5, 180), true);
  assert.equal(offered(15, 180), false);
  assert.equal(offered(5, 10), false);
});

test("each of the three trains has to be one that was asked for", () => {
  for (const position of [0, 1, 2]) {
    const withOne = (change: Partial<FixtureTrain>) =>
      buildFeed(
        CHAIN.map((fixture, index) =>
          index === position ? { ...fixture, ...change } : fixture,
        ),
      );
    const withAllBut = (change: Partial<FixtureTrain>) =>
      buildFeed(
        CHAIN.map((fixture, index) =>
          index === position ? fixture : { ...fixture, ...change },
        ),
      );

    // Another operator's train in the chain.
    const otherOperator = withOne({ agency: "Other Rail" });
    assert.equal(planned(otherOperator, {}).length, 1);
    assert.equal(planned(otherOperator, { operator: "Fixture Rail" }).length, 0);

    // A train with no place for a wheelchair.
    const noWheelchair = withAllBut({ wheelchair: 1 });
    assert.equal(planned(noWheelchair, {}).length, 1);
    assert.equal(planned(noWheelchair, { wheelchairOnly: true }).length, 0);
  }

  const feed = buildFeed(CHAIN);
  assert.equal(planned(feed, { trainTypes: ["Os", "R"] }).length, 1);
  assert.equal(planned(feed, { trainTypes: ["Os"] }).length, 0);
  assert.equal(planned(feed, { trainTypes: ["R"] }).length, 0);
  assert.equal(
    planned(
      buildFeed(CHAIN.map((fixture) => ({ ...fixture, wheelchair: 1 as const }))),
      { wheelchairOnly: true },
    ).length,
    1,
  );
});

test("a station to go through may be either change or a stop of any of the three trains", () => {
  const feed = buildFeed([
    daily("Os 1", ["Alfa", "08:00"], ["Pri", "08:15"], ["Beta", "08:30"]),
    daily("R 2", ["Beta", "08:40"], ["Sec", "09:00"], ["Gama", "09:30"]),
    daily("Os 3", ["Gama", "09:45"], ["Ter", "10:00"], ["Zeta", "10:15"]),
    daily("Os 90", ["Elsewhere", "08:00"], ["Beta", "08:35"]),
  ]);

  for (const via of ["Pri", "Beta", "Sec", "Gama", "Ter"]) {
    assert.deepEqual(times(planned(feed, { via })), ["08:00–10:15 (2)"], via);
  }
  assert.deepEqual(planned(feed, { via: "Elsewhere" }), []);
});

test("a stop the train made before it was boarded, or makes after it is left, is not gone through", () => {
  const feed = buildFeed([
    daily("Os 1", ["Before", "07:40"], ["Alfa", "08:00"], ["Beta", "08:30"], ["Beyond", "08:50"]),
    daily("R 2", ["Earlier", "08:20"], ["Beta", "08:40"], ["Gama", "09:30"], ["Further", "09:50"]),
    daily("Os 3", ["Sooner", "09:30"], ["Gama", "09:45"], ["Zeta", "10:15"], ["Past", "10:30"]),
  ]);

  assert.equal(planned(feed, {}).length, 1);
  for (const via of ["Before", "Beyond", "Earlier", "Further", "Sooner", "Past"]) {
    assert.deepEqual(planned(feed, { via }), [], via);
  }
});

test("the stations the journey starts and ends at are not gone through", () => {
  const feed = buildFeed(CHAIN);

  assert.deepEqual(planned(feed, { via: "Alfa" }), []);
  assert.deepEqual(planned(feed, { via: "Zeta" }), []);
});

test("asked to go through a station, the search takes the later train that does", () => {
  const feed = buildFeed([
    ...CHAIN,
    daily("Os 5", ["Gama", "09:50"], ["Ter", "10:10"], ["Zeta", "10:30"]),
  ]);

  assert.deepEqual(times(planned(feed, {})), ["08:00–10:15 (2)"]);
  assert.deepEqual(planned(feed, { via: "Ter" }), [
    {
      departs: "08:00",
      arrives: "10:30",
      changes: 2,
      changeAt: ["Beta", "Gama"],
      waits: [10, 20],
      trains: ["Os 1", "R 2", "Os 5"],
    },
  ]);
});

test("asked to go through a station further along the middle train, the search stays on it that far", () => {
  const feed = buildFeed([
    FIRST,
    daily("R 2", ["Beta", "08:40"], ["Gama", "09:30"], ["Sec", "09:50"], ["Delta", "10:10"]),
    LAST,
    daily("Os 7", ["Delta", "10:20"], ["Zeta", "10:50"]),
  ]);
  const toDelta: Summary = {
    departs: "08:00",
    arrives: "10:50",
    changes: 2,
    changeAt: ["Beta", "Delta"],
    waits: [10, 10],
    trains: ["Os 1", "R 2", "Os 7"],
  };

  assert.deepEqual(times(planned(feed, {})), ["08:00–10:15 (2)"]);
  assert.deepEqual(planned(feed, { via: "Sec" }), [toDelta]);
  assert.deepEqual(planned(feed, { via: "Delta" }), [toDelta]);
});

test("a time to leave after and a time to be there by choose among the journeys", () => {
  const feed = buildFeed([
    ...CHAIN,
    daily("Os 11", ["Alfa", "09:00"], ["Beta", "09:30"]),
    daily("R 12", ["Beta", "09:40"], ["Gama", "10:30"]),
    daily("Os 13", ["Gama", "10:45"], ["Zeta", "11:15"]),
  ]);
  const both = ["08:00–10:15 (2)", "09:00–11:15 (2)"];

  assert.deepEqual(times(planned(feed, {})), both);
  assert.deepEqual(times(planned(feed, { departureAfter: "08:00" })), both);
  assert.deepEqual(times(planned(feed, { departureAfter: "08:01" })), [both[1]]);
  assert.deepEqual(times(planned(feed, { departureAfter: "09:01" })), []);
  assert.deepEqual(times(planned(feed, { arriveBy: "11:15" })), both);
  assert.deepEqual(times(planned(feed, { arriveBy: "11:14" })), [both[0]]);
  assert.deepEqual(times(planned(feed, { arriveBy: "10:14" })), []);
});

test("a last train that is at the town's main station too late is left at the station before it", () => {
  const feed = buildFeed([
    FIRST,
    MIDDLE,
    daily("Os 3", ["Gama", "09:45"], ["Zeta predmestie", "10:05"], ["Zeta", "10:15"]),
  ]);

  assert.deepEqual(
    times(planned(feed, { arriveBy: "10:10" })),
    ["08:00–10:05 (2)"],
  );
});

test("journeys with two changes take their place in every order of the list", () => {
  const feed = buildFeed([
    ...ALL_THREE_KINDS,
    daily("Ex 20", ["Alfa", "12:00"], ["Zeta", "15:30"]),
  ]);

  assert.deepEqual(times(planned(feed, { sortBy: "earliest_departure" })), [
    "06:00–09:00 (0)",
    "07:00–09:40 (1)",
    "08:00–10:15 (2)",
    "12:00–15:30 (0)",
  ]);
  assert.deepEqual(times(planned(feed, { sortBy: "latest_departure" })), [
    "12:00–15:30 (0)",
    "08:00–10:15 (2)",
    "07:00–09:40 (1)",
    "06:00–09:00 (0)",
  ]);
  assert.deepEqual(times(planned(feed, { sortBy: "shortest_trip" })), [
    "08:00–10:15 (2)",
    "07:00–09:40 (1)",
    "06:00–09:00 (0)",
    "12:00–15:30 (0)",
  ]);
  assert.deepEqual(times(planned(feed, { sortBy: "earliest_arrival" })), [
    "06:00–09:00 (0)",
    "07:00–09:40 (1)",
    "08:00–10:15 (2)",
    "12:00–15:30 (0)",
  ]);
});

// ─── Across midnight ─────────────────────────────────────────────────────────

test("a journey that changes past midnight goes on with the next day's trains and says which day it arrives", () => {
  const feed = buildFeed([
    daily("Os 1", ["Alfa", "22:00"], ["Beta", "23:00"]),
    daily("R 2", ["Beta", "23:30"], ["Gama", "24:30"]),
    daily("Os 3", ["Gama", "00:50"], ["Zeta", "01:30"]),
  ]);

  const result = planTrip(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.journeys.length, 1);
  const journey = result.journeys[0];
  assert.ok(journey);
  assert.equal(journey.changes, 2);
  if (journey.changes !== 2) return;
  assert.equal(journey.departureTime, "22:00");
  assert.equal(journey.arrivalTime, "25:30");
  assert.equal(journey.departureDateTime, undefined);
  assert.equal(journey.arrivalDateTime, `${WED}T01:30`);
  assert.equal(journey.totalDurationMinutes, 210);
  assert.deepEqual(journey.transfers, [
    { at: "Beta", waitMinutes: 30 },
    { at: "Gama", waitMinutes: 20 },
  ]);
  assert.deepEqual(
    journey.legs.map((leg) => [
      leg.trainNumber,
      leg.serviceDate,
      leg.departureTime,
      leg.arrivalTime,
    ]),
    [
      ["Os 1", TUE, "22:00", "23:00"],
      ["R 2", TUE, "23:30", "24:30"],
      ["Os 3", WED, "24:50", "25:30"],
    ],
  );
  const lastLeg = journey.legs[2];
  assert.equal(lastLeg.departureDateTime, `${WED}T00:50`);
  assert.equal(new URL(lastLeg.booking.url).searchParams.get("date"), WED);
});

// An evening journey with long waits that is there at 04:40 the next morning.
const THROUGH_THE_NIGHT = [
  daily("Os 1", ["Alfa", "22:00"], ["Beta", "22:30"]),
  daily("R 2", ["Beta", "24:50"], ["Gama", "25:30"]),
  daily("Os 3", ["Gama", "28:00"], ["Zeta", "28:40"]),
];
const onlyOn = (runsOn: ReadonlyArray<string>, fixture: FixtureTrain) => ({
  ...fixture,
  runsOn,
});

test("a journey through the night is not offered when the next morning's direct train is there no later", () => {
  const morningTrain = daily("Ex 9", ["Alfa", "03:00"], ["Zeta", "04:30"]);

  assert.deepEqual(
    times(planned(buildFeed([...THROUGH_THE_NIGHT, morningTrain]), {})),
    ["03:00–04:30 (0)"],
  );
  // Without a train on Wednesday morning the night is the only way.
  assert.deepEqual(
    times(
      planned(
        buildFeed([...THROUGH_THE_NIGHT, onlyOn([TUE], morningTrain)]),
        {},
      ),
    ),
    ["03:00–04:30 (0)", "22:00–28:40 (2)"],
  );
});

test("nor when the next morning's journey with one change is", () => {
  const morning = [
    daily("R 7", ["Alfa", "02:30"], ["Hub", "03:30"]),
    daily("Os 8", ["Hub", "03:40"], ["Zeta", "04:35"]),
  ];

  assert.deepEqual(
    times(planned(buildFeed([...THROUGH_THE_NIGHT, ...morning]), {})),
    ["02:30–04:35 (1)"],
  );
  assert.deepEqual(
    times(
      planned(
        buildFeed([
          ...THROUGH_THE_NIGHT,
          ...morning.map((fixture) => onlyOn([TUE], fixture)),
        ]),
        {},
      ),
    ),
    ["02:30–04:35 (1)", "22:00–28:40 (2)"],
  );
});

test("a next morning's journey with one change that is there at the same minute is enough", () => {
  const morning = [
    daily("R 7", ["Alfa", "02:30"], ["Hub", "03:30"]),
    daily("Os 8", ["Hub", "03:40"], ["Zeta", "04:40"]),
  ];

  assert.deepEqual(
    times(planned(buildFeed([...THROUGH_THE_NIGHT, ...morning]), {})),
    ["02:30–04:40 (1)"],
  );
});

test("the next morning is looked at from its start, whatever hour the question asks from", () => {
  const morning = [
    daily("R 7", ["Alfa", "02:30"], ["Hub", "03:30"]),
    daily("Os 8", ["Hub", "03:40"], ["Zeta", "04:35"]),
  ];

  assert.deepEqual(
    planned(buildFeed([...THROUGH_THE_NIGHT, ...morning]), {
      departureAfter: "20:00",
    }),
    [],
  );
  assert.deepEqual(
    times(planned(buildFeed(THROUGH_THE_NIGHT), { departureAfter: "20:00" })),
    ["22:00–28:40 (2)"],
  );
});

test("on the last day of the timetable a journey through the night is still offered", () => {
  assert.deepEqual(
    times(planned(buildFeed(THROUGH_THE_NIGHT), { date: THU })),
    ["22:00–28:40 (2)"],
  );
});

test("nor when the next morning's journey with two changes is", () => {
  const morning = [
    daily("Os 21", ["Alfa", "02:00"], ["Delta", "02:30"]),
    daily("R 22", ["Delta", "02:40"], ["Epsilon", "03:10"]),
    daily("Os 23", ["Epsilon", "03:20"], ["Zeta", "04:00"]),
  ];

  assert.deepEqual(
    times(planned(buildFeed([...THROUGH_THE_NIGHT, ...morning]), {})),
    ["02:00–04:00 (2)"],
  );
  assert.deepEqual(
    times(
      planned(
        buildFeed([
          ...THROUGH_THE_NIGHT,
          ...morning.map((fixture) => onlyOn([TUE], fixture)),
        ]),
        {},
      ),
    ),
    ["02:00–04:00 (2)", "22:00–28:40 (2)"],
  );
});

test("a train of the evening before that is still on the road after midnight can be the first of the three", () => {
  const feed = buildFeed([
    daily("Os 1", ["Alfa", "24:10"], ["Beta", "24:40"]),
    daily("R 2", ["Beta", "00:50"], ["Gama", "01:30"]),
    daily("Os 3", ["Gama", "01:45"], ["Zeta", "02:15"]),
  ]);

  const result = planTrip(feed, ALFA_TO_ZETA);

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  // Monday's train at ten past midnight on Tuesday, and Tuesday's own a day on.
  assert.deepEqual(
    result.journeys.map((journey) => [
      journey.departureTime,
      journey.arrivalTime,
      journey.legs.map((leg) => leg.serviceDate),
    ]),
    [
      ["00:10", "02:15", [MON, TUE, TUE]],
      ["24:10", "26:15", [TUE, WED, WED]],
    ],
  );
});

// ─── As a client meets it ────────────────────────────────────────────────────

type ToolAnswer = Readonly<{
  refused: boolean;
  text: string;
}>;

async function overMcp<T>(
  feed: GtfsIndex,
  use: (client: Client) => Promise<T>,
): Promise<T> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(() => ({
    gtfs: feed,
    source: "fixture",
    downloadedAt: new Date(),
    lastRefreshFailure: null,
  }));
  await server.connect(serverSide);
  const client = new Client({ name: "two-changes-test", version: "0" });
  await client.connect(clientSide);
  const result = await use(client);
  await client.close();
  return result;
}

async function ask(
  feed: GtfsIndex,
  tool: string,
  question: Readonly<Record<string, unknown>>,
): Promise<ToolAnswer> {
  return overMcp(feed, async (client) => {
    const result = await client.callTool({ name: tool, arguments: question });
    const blocks = result.content as ReadonlyArray<{
      type: string;
      text?: string;
    }>;
    return {
      refused: result.isError === true,
      text: blocks.find((block) => block.type === "text")?.text ?? "",
    };
  });
}

const OVER_MCP = { from: "Alfa", to: "Zeta", date: TUE };

test("asked plainly, the server plans with up to two changes", async () => {
  const answer = await ask(buildFeed(CHAIN), "plan_trip", OVER_MCP);

  assert.equal(answer.refused, false);
  const body = JSON.parse(answer.text) as {
    found: number;
    journeys: ReadonlyArray<Record<string, unknown>>;
  };
  assert.equal(body.found, 1);
  const journey = body.journeys[0];
  assert.ok(journey);
  assert.deepEqual(Object.keys(journey), [
    "changes",
    "departureTime",
    "arrivalTime",
    "transfers",
    "totalDurationMinutes",
    "international",
    "borderCountries",
    "legs",
  ]);
  assert.equal(journey.changes, 2);
  assert.deepEqual(journey.transfers, [
    { at: "Beta", waitMinutes: 10 },
    { at: "Gama", waitMinutes: 15 },
  ]);
  assert.equal((journey.legs as ReadonlyArray<unknown>).length, 3);
});

test("the server takes the most changes a traveller will make", async () => {
  const feed = buildFeed(ALL_THREE_KINDS);
  const changesWith = async (maxTransfers: number) => {
    const answer = await ask(feed, "plan_trip", {
      ...OVER_MCP,
      max_transfers: maxTransfers,
    });
    assert.equal(answer.refused, false);
    const body = JSON.parse(answer.text) as {
      journeys: ReadonlyArray<{ changes: number }>;
    };
    return body.journeys.map((journey) => journey.changes);
  };

  assert.deepEqual(await changesWith(2), [0, 1, 2]);
  assert.deepEqual(await changesWith(1), [0, 1]);
  assert.deepEqual(await changesWith(0), [0]);
});

test("a number of changes the search does not go to is refused", async () => {
  const feed = buildFeed(CHAIN);

  for (const maxTransfers of [3, -1, 1.5, "2", null]) {
    const answer = await ask(feed, "plan_trip", {
      ...OVER_MCP,
      max_transfers: maxTransfers,
    });
    assert.equal(answer.refused, true, String(maxTransfers));
    assert.ok(
      answer.text.endsWith("expected one of 0|1|2 at max_transfers"),
      answer.text,
    );
  }
});

test("the tool list says what max_transfers may be and that two changes are the most", async () => {
  const tools = await overMcp(buildFeed(CHAIN), async (client) => {
    const listed = await client.listTools();
    return listed.tools;
  });
  const planTripTool = tools.find((tool) => tool.name === "plan_trip");
  assert.ok(planTripTool);
  const input = (
    planTripTool.inputSchema.properties as Record<
      string,
      { enum?: ReadonlyArray<number>; description?: string }
    >
  ).max_transfers;
  assert.ok(input);
  assert.deepEqual(input.enum, [0, 1, 2]);
  assert.ok(input.description?.includes("Default 2"), input.description);
  assert.ok(planTripTool.description?.includes("two changes"));
  assert.ok(planTripTool.description?.includes("`transfers`"));
});

test("the search for journeys with one change still makes no more than one", async () => {
  const answer = await ask(
    buildFeed(ALL_THREE_KINDS),
    "find_connection_with_transfer",
    OVER_MCP,
  );

  assert.equal(answer.refused, false);
  const body = JSON.parse(answer.text) as {
    itineraries: ReadonlyArray<{ legs: ReadonlyArray<unknown> }>;
  };
  assert.deepEqual(
    body.itineraries.map((itinerary) => itinerary.legs.length),
    [2],
  );
});

// ─── Against a plain enumeration ─────────────────────────────────────────────

// The search keeps, for every middle train, the best way on from each of
// its stops, and never looks at most combinations of three trains. Here
// every combination is looked at, on feeds made by chance, and both have to
// come to the same journeys.
const STATIONS = ["Alfa", "Beta", "Gama", "Delta", "Epsilon", "Zeta", "Eta", "Theta"];

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

type PlainCall = Readonly<{ stop: string; arrives: number; leaves: number }>;
type PlainTrain = Readonly<{ number: string; calls: ReadonlyArray<PlainCall> }>;

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

function feedByChance(random: () => number): ReadonlyArray<PlainTrain> {
  const pick = (count: number) => Math.floor(random() * count);
  return Array.from({ length: 28 }, (_, index) => {
    const unused = [...STATIONS];
    const stops = Array.from({ length: 2 + pick(4) }, () => {
      const [stop] = unused.splice(pick(unused.length), 1);
      if (stop === undefined) throw new Error("more stops than stations");
      return stop;
    });
    let minute = 6 * 60 + pick(11 * 60);
    return {
      number: `${["Os", "R", "Ex"][pick(3)]} ${index + 1}`,
      calls: stops.map((stop) => {
        const arrives = (minute += 8 + pick(35));
        const leaves = (minute += pick(4));
        return { stop, arrives, leaves };
      }),
    };
  });
}

type PlainQuestion = Readonly<{
  from: string;
  to: string;
  via: string | null;
  after: number;
  arriveBy: number | null;
  minWait: number;
  maxWait: number;
}>;

// Every three trains that can be ridden one after another under the rules
// of the search, as "leaves–arrives" with the longest shorter change there
// is among the ways of riding at those times.
function byEnumeration(
  trains: ReadonlyArray<PlainTrain>,
  asked: PlainQuestion,
): Map<string, number> {
  const found: Array<Readonly<{ leaves: number; arrives: number; slack: number }>> = [];
  const goesOnTo = (fixture: PlainTrain, fromIndex: number, stop: string) =>
    fixture.calls.findIndex(
      (call, index) => index > fromIndex && call.stop === stop,
    );
  const between = (fixture: PlainTrain, fromIndex: number, toIndex: number) =>
    fixture.calls.some(
      (call, index) =>
        index > fromIndex && index < toIndex && call.stop === asked.via,
    );
  const inTime = (wait: number) =>
    wait >= asked.minWait && wait <= asked.maxWait;

  for (const first of trains) {
    const boardAt = first.calls.findIndex((call) => call.stop === asked.from);
    if (boardAt < 0) continue;
    const boarding = first.calls[boardAt];
    if (!boarding || boarding.leaves < asked.after) continue;
    if (goesOnTo(first, boardAt, asked.to) >= 0) continue;

    for (let hub1At = boardAt + 1; hub1At < first.calls.length; hub1At++) {
      const hub1 = first.calls[hub1At];
      if (!hub1) continue;
      for (const middle of trains) {
        if (middle === first) continue;
        const joinAt = middle.calls.findIndex((call) => call.stop === hub1.stop);
        const joining = middle.calls[joinAt];
        if (!joining || !inTime(joining.leaves - hub1.arrives)) continue;
        if (goesOnTo(middle, joinAt, asked.to) >= 0) continue;

        for (let hub2At = joinAt + 1; hub2At < middle.calls.length; hub2At++) {
          const hub2 = middle.calls[hub2At];
          if (!hub2 || hub2.stop === asked.from) continue;
          for (const last of trains) {
            if (last === middle) continue;
            const onAt = last.calls.findIndex((call) => call.stop === hub2.stop);
            const on = last.calls[onAt];
            if (!on || !inTime(on.leaves - hub2.arrives)) continue;
            const offAt = goesOnTo(last, onAt, asked.to);
            const off = last.calls[offAt];
            if (!off) continue;
            if (asked.arriveBy !== null && off.arrives > asked.arriveBy) continue;
            const goesThrough =
              asked.via === null ||
              hub1.stop === asked.via ||
              hub2.stop === asked.via ||
              between(first, boardAt, hub1At) ||
              between(middle, joinAt, hub2At) ||
              between(last, onAt, offAt);
            if (!goesThrough) continue;
            found.push({
              leaves: boarding.leaves,
              arrives: off.arrives,
              slack: Math.min(
                joining.leaves - hub1.arrives,
                on.leaves - hub2.arrives,
              ),
            });
          }
        }
      }
    }
  }

  const worthTaking = new Map<string, number>();
  for (const journey of found) {
    const beaten = found.some(
      (other) =>
        other.leaves >= journey.leaves &&
        other.arrives <= journey.arrives &&
        (other.leaves > journey.leaves || other.arrives < journey.arrives),
    );
    if (beaten) continue;
    const key = `${clock(journey.leaves)}–${clock(journey.arrives)}`;
    worthTaking.set(key, Math.max(worthTaking.get(key) ?? 0, journey.slack));
  }
  return worthTaking;
}

test("on feeds made by chance the search finds what looking at every three trains finds", () => {
  const random = seeded(20270101);
  const pick = <T>(options: ReadonlyArray<T>): T => {
    const option = options[Math.floor(random() * options.length)];
    if (option === undefined) throw new Error("nothing to pick from");
    return option;
  };
  let questions = 0;
  let withJourneys = 0;
  let journeys = 0;
  let throughAStation = 0;

  for (let round = 0; round < 40; round++) {
    const trains = feedByChance(random);
    const feed = buildFeed(
      trains.map((fixture) =>
        daily(
          fixture.number,
          ...fixture.calls.map(
            (call): Call => [call.stop, clock(call.arrives), clock(call.leaves)],
          ),
        ),
      ),
    );

    for (const from of STATIONS) {
      for (const to of STATIONS) {
        if (from === to) continue;
        const asked: PlainQuestion = {
          from,
          to,
          via: pick([null, null, ...STATIONS.filter((s) => s !== from && s !== to)]),
          after: pick([0, 0, 9 * 60, 12 * 60]),
          arriveBy: pick([null, null, 15 * 60, 18 * 60]),
          minWait: pick([5, 5, 12]),
          maxWait: pick([45, 180, 180]),
        };
        const expected = byEnumeration(trains, asked);

        const result = findConnectionWithTwoTransfers(feed, {
          ...ALFA_TO_ZETA,
          from,
          to,
          via: asked.via,
          departureAfter: clock(asked.after),
          arriveBy: asked.arriveBy === null ? null : clock(asked.arriveBy),
          minTransferMinutes: asked.minWait,
          maxTransferMinutes: asked.maxWait,
        });
        assert.equal(result.status, "ok");
        if (result.status !== "ok") return;

        const label = `round ${round}: ${JSON.stringify(asked)}`;
        assert.deepEqual(
          result.itineraries
            .map((it) => `${it.departureTime}–${it.arrivalTime}`)
            .sort(),
          [...expected.keys()].sort(),
          label,
        );
        for (const itinerary of result.itineraries) {
          const key = `${itinerary.departureTime}–${itinerary.arrivalTime}`;
          assert.equal(
            Math.min(...itinerary.transfers.map((t) => t.waitMinutes)),
            expected.get(key),
            `${label}: ${key}`,
          );
          // The journey holds together: each train is left where the next
          // is boarded, after the wait it says.
          const [first, middle, last] = itinerary.legs;
          assert.equal(first.toStop, middle.fromStop, label);
          assert.equal(middle.toStop, last.fromStop, label);
          assert.deepEqual(
            itinerary.transfers.map((t) => t.at),
            [first.toStop, middle.toStop],
            label,
          );
          assert.equal(first.fromStop, from, label);
          assert.equal(last.toStop, to, label);
        }

        questions++;
        journeys += result.itineraries.length;
        if (result.itineraries.length > 0) withJourneys++;
        if (result.itineraries.length > 0 && asked.via !== null) throughAStation++;
      }
    }
  }

  // The comparison is worth something only if there was something to find.
  assert.equal(questions, 40 * 56);
  assert.ok(withJourneys > 400, `${withJourneys} questions had a journey`);
  assert.ok(journeys > 800, `${journeys} journeys in all`);
  assert.ok(throughAStation > 50, `${throughAStation} with a via had a journey`);
});
