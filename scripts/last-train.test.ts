// Offline checks for the question "when is the last train?": the order that
// starts with the latest departure, and what a journey that runs on into the
// next morning is measured against. Each scenario is a hand-built feed small
// enough to work out the right answer on paper.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Route } from "../src/entities/route.js";
import type { Service } from "../src/entities/service.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import { findConnection } from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { planTrip } from "../src/use-cases/plan-trip.js";

const MON = "2026-03-09";
const TUE = "2026-03-10";
const WED = "2026-03-11";
const EVERY_DAY = [MON, TUE, WED] as const;

type Call = readonly [stopName: string, time: string];
type FixtureTrain = Readonly<{
  number: string;
  runsOn: ReadonlyArray<string>;
  calls: ReadonlyArray<Call>;
}>;

const daily = (number: string, ...calls: Call[]): FixtureTrain => ({
  number,
  runsOn: EVERY_DAY,
  calls,
});

const onlyOn = (
  runsOn: ReadonlyArray<string>,
  number: string,
  ...calls: Call[]
): FixtureTrain => ({ number, runsOn, calls });

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

// A train's category is the first word of its number, as in the real feed,
// and it runs on exactly the days it names. Trains keep the order they are
// listed in: a station's departures are not sorted by time.
function buildFeed(
  trains: ReadonlyArray<FixtureTrain>,
  lastDay: string,
): GtfsIndex {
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
      agencyId: "0",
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
    servicesById,
    lineSectionsByTrip: new Map(),
    feedVersion: "fixture",
    feedStartDate: "20260301",
    feedEndDate: lastDay.replaceAll("-", ""),
  };
}

const ALFA_TO_ZETA_ON_TUESDAY = {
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
  offset: 0,
  limit: 20,
} as const;

// What a journey looks like on a departure board: its clock times, where it
// changes, and the trains it uses.
type Summary = Readonly<{
  departs: string;
  arrives: string;
  changeAt: string | null;
  trains: ReadonlyArray<string>;
}>;

function directTrains(
  feed: GtfsIndex,
  query: Partial<Parameters<typeof findConnection>[1]>,
): ReadonlyArray<Summary> {
  const result = findConnection(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    line: null,
    ...query,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return [];
  return result.connections.map((connection) => ({
    departs: connection.departureTime,
    arrives: connection.arrivalTime,
    changeAt: null,
    trains: [connection.trainNumber],
  }));
}

function journeysWithAChange(
  feed: GtfsIndex,
  query: Partial<Parameters<typeof findConnectionWithTransfer>[1]>,
): ReadonlyArray<Summary> {
  const result = findConnectionWithTransfer(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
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
  const result = planTrip(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    maxTransfers: 2,
    ...query,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return [];
  return result.journeys.map((journey) => ({
    departs: journey.departureTime,
    arrives: journey.arrivalTime,
    changeAt: journey.changes === 1 ? journey.transferAt : null,
    trains: journey.legs.map((leg) => leg.trainNumber),
  }));
}

const LATEST_FIRST = { sortBy: "latest_departure" } as const;

// ---------------------------------------------------------------------------
// The order that starts with the last train
// ---------------------------------------------------------------------------

// Three trains through the day and one after midnight, listed in no order.
const THROUGH_THE_DAY = buildFeed(
  [
    daily("Os 2", ["Alfa", "12:00"], ["Zeta", "13:00"]),
    daily("Os 9", ["Alfa", "24:10"], ["Zeta", "24:50"]),
    daily("Os 3", ["Alfa", "21:00"], ["Zeta", "22:00"]),
    daily("Os 1", ["Alfa", "06:00"], ["Zeta", "07:00"]),
  ],
  WED,
);

test("direct trains come back from the last to leave to the first", () => {
  const trains = directTrains(THROUGH_THE_DAY, {
    ...LATEST_FIRST,
    departureAfter: "05:00",
  });

  assert.deepEqual(
    trains.map((train) => train.departs),
    ["24:10", "21:00", "12:00", "06:00"],
  );
});

test("the train that leaves after midnight is the day's last; the one still on the road from the day before comes at the end", () => {
  const trains = directTrains(THROUGH_THE_DAY, LATEST_FIRST);

  // Tuesday's own Os 9 leaves at 24:10. Monday's Os 9 leaves at 00:10 on
  // Tuesday morning: the earliest train of the date, so the last in this order.
  assert.deepEqual(
    trains.map((train) => train.departs),
    ["24:10", "21:00", "12:00", "06:00", "00:10"],
  );
});

test("journeys with a change come back from the last to leave to the first", () => {
  const feed = buildFeed(
    [
      daily("Os 13", ["Alfa", "08:30"], ["Beta", "09:00"], ["Sigma", "09:20"]),
      daily("Os 15", ["Alfa", "09:30"], ["Beta", "10:00"], ["Sigma", "10:20"]),
      daily("R 20", ["Beta", "09:10"], ["Zeta", "10:00"]),
      daily("R 24", ["Beta", "10:10"], ["Zeta", "11:00"]),
    ],
    WED,
  );

  assert.deepEqual(journeysWithAChange(feed, LATEST_FIRST), [
    { departs: "09:30", arrives: "11:00", changeAt: "Beta", trains: ["Os 15", "R 24"] },
    { departs: "08:30", arrives: "10:00", changeAt: "Beta", trains: ["Os 13", "R 20"] },
  ]);
});

test("the single search starts with the last way to leave, direct or not", () => {
  const feed = buildFeed(
    [
      daily("Os 41", ["Alfa", "07:00"], ["Zeta", "09:30"]),
      daily("Os 43", ["Alfa", "18:00"], ["Zeta", "19:00"]),
      daily("Os 45", ["Alfa", "20:00"], ["Beta", "20:30"], ["Sigma", "20:50"]),
      daily("R 46", ["Beta", "20:40"], ["Zeta", "21:10"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, LATEST_FIRST), [
    { departs: "20:00", arrives: "21:10", changeAt: "Beta", trains: ["Os 45", "R 46"] },
    { departs: "18:00", arrives: "19:00", changeAt: null, trains: ["Os 43"] },
    { departs: "07:00", arrives: "09:30", changeAt: null, trains: ["Os 41"] },
  ]);
});

test("of two trains that leave together the one that arrives sooner comes first", () => {
  const feed = buildFeed(
    [
      daily("Os 51", ["Alfa", "10:00"], ["Zeta", "12:00"]),
      daily("Ex 52", ["Alfa", "10:00"], ["Zeta", "11:00"]),
      daily("Os 53", ["Alfa", "15:00"], ["Zeta", "17:00"]),
    ],
    WED,
  );
  const expected = ["Os 53", "Ex 52", "Os 51"];

  assert.deepEqual(
    directTrains(feed, LATEST_FIRST).map((train) => train.trains[0]),
    expected,
  );
  assert.deepEqual(
    plannedJourneys(feed, LATEST_FIRST).map((journey) => journey.trains[0]),
    expected,
  );
});

test("a change that leaves with a direct train and arrives sooner comes before it", () => {
  const feed = buildFeed(
    [
      daily("Os 71", ["Alfa", "10:00"], ["Zeta", "13:00"]),
      daily("Os 73", ["Alfa", "10:00"], ["Beta", "10:30"], ["Sigma", "10:50"]),
      daily("R 74", ["Beta", "10:40"], ["Zeta", "11:30"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, LATEST_FIRST), [
    { departs: "10:00", arrives: "11:30", changeAt: "Beta", trains: ["Os 73", "R 74"] },
    { departs: "10:00", arrives: "13:00", changeAt: null, trains: ["Os 71"] },
  ]);
});

test("with arrive_by the first journey is the last one that still gets there in time", () => {
  const feed = buildFeed(
    [
      daily("Os 61", ["Alfa", "06:00"], ["Zeta", "07:00"]),
      daily("Os 62", ["Alfa", "12:00"], ["Zeta", "13:00"]),
      daily("Os 63", ["Alfa", "16:30"], ["Zeta", "17:30"]),
      daily("Os 64", ["Alfa", "21:00"], ["Zeta", "22:00"]),
    ],
    WED,
  );

  const journeys = plannedJourneys(feed, { ...LATEST_FIRST, arriveBy: "17:00" });

  assert.deepEqual(
    journeys.map((journey) => journey.departs),
    ["12:00", "06:00"],
  );
});

test("a list in this order goes on where the answer stopped", () => {
  // 25 trains, half an hour apart from 05:00.
  const feed = buildFeed(
    Array.from({ length: 25 }, (_, index) =>
      daily(
        `Os ${index + 1}`,
        ["Alfa", clock(300 + index * 30)],
        ["Zeta", clock(340 + index * 30)],
      ),
    ),
    WED,
  );

  const first = planTrip(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    ...LATEST_FIRST,
    maxTransfers: 2,
  });
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  assert.equal(first.journeys[0]?.departureTime, "17:00");
  assert.equal(first.nextOffset, 20);

  const rest = plannedJourneys(feed, { ...LATEST_FIRST, offset: 20 });
  assert.deepEqual(
    rest.map((journey) => journey.departs),
    ["07:00", "06:30", "06:00", "05:30", "05:00"],
  );
});

// ---------------------------------------------------------------------------
// A journey that runs on into the next morning
// ---------------------------------------------------------------------------

// A night train to a junction and the first morning train on from there:
// leave Alfa at 22:50, reach Zeta at 07:00 the next day.
const NIGHT_TRAIN = daily("R 801", ["Alfa", "22:50"], ["Hub", "29:00"]);
const MORNING_FROM_HUB = daily("Os 802", ["Hub", "05:30"], ["Zeta", "07:00"]);
const THROUGH_THE_NIGHT: Summary = {
  departs: "22:50",
  arrives: "31:00",
  changeAt: "Hub",
  trains: ["R 801", "Os 802"],
};
// The direct morning express: 05:00 to 06:30, every day.
const MORNING_EXPRESS: Summary = {
  departs: "05:00",
  arrives: "06:30",
  changeAt: null,
  trains: ["Ex 803"],
};

test("a journey with a change is left out when a direct train of the next morning leaves later and arrives sooner", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      daily("Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    WED,
  );

  // Wednesday's express leaves at 29:00 on Tuesday's clock and is there at
  // 30:30: half an hour before the night's journey ends.
  assert.deepEqual(plannedJourneys(feed, {}), [MORNING_EXPRESS]);
});

test("a journey through the night stays when the next morning's direct train gets there later", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      daily("Os 804", ["Alfa", "05:00"], ["Zeta", "07:30"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, {}), [
    { departs: "05:00", arrives: "07:30", changeAt: null, trains: ["Os 804"] },
    THROUGH_THE_NIGHT,
  ]);
});

test("a train that does not run the next day takes nothing out", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      onlyOn([MON, TUE], "Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, {}), [
    MORNING_EXPRESS,
    THROUGH_THE_NIGHT,
  ]);
});

test("asked from the evening on, a journey is still measured against the whole next morning", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      daily("Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, { departureAfter: "20:00" }), []);
  assert.deepEqual(
    journeysWithAChange(feed, { departureAfter: "20:00" }),
    [THROUGH_THE_NIGHT],
  );
});

test("the next morning's train has to fit the question as well", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      daily("Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    WED,
  );

  // Asked for R and Os trains only, the express is not a way to travel.
  assert.deepEqual(plannedJourneys(feed, { trainTypes: ["R", "Os"] }), [
    THROUGH_THE_NIGHT,
  ]);
});

test("on the last day of the timetable a journey through the night is still offered", () => {
  const feed = buildFeed(
    [
      onlyOn([MON, TUE], "R 801", ["Alfa", "22:50"], ["Hub", "29:00"]),
      onlyOn([MON, TUE], "Os 802", ["Hub", "29:30"], ["Zeta", "31:00"]),
      onlyOn([MON, TUE], "Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    TUE,
  );

  assert.deepEqual(plannedJourneys(feed, {}), [
    MORNING_EXPRESS,
    THROUGH_THE_NIGHT,
  ]);
});

// Two ways to change: early every morning by way of Mid, and through the
// night by way of Hub.
const TWO_WAYS_TO_CHANGE = [
  NIGHT_TRAIN,
  MORNING_FROM_HUB,
  daily("Os 805", ["Alfa", "04:00"], ["Mid", "04:30"], ["Sigma", "04:50"]),
  daily("Os 806", ["Mid", "04:40"], ["Zeta", "06:00"]),
];
const EARLY_BY_WAY_OF_MID: Summary = {
  departs: "04:00",
  arrives: "06:00",
  changeAt: "Mid",
  trains: ["Os 805", "Os 806"],
};

test("a journey with a change is left out when the next morning's journey with a change leaves later and arrives sooner", () => {
  const feed = buildFeed(TWO_WAYS_TO_CHANGE, WED);

  // Wednesday's journey by way of Mid runs from 28:00 to 30:00 on Tuesday's
  // clock; the night's journey takes from 22:50 to 31:00.
  assert.deepEqual(journeysWithAChange(feed, {}), [EARLY_BY_WAY_OF_MID]);
  assert.deepEqual(plannedJourneys(feed, {}), [EARLY_BY_WAY_OF_MID]);
});

test("a journey through the night stays when the next morning's journey with a change does not run", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      onlyOn([MON, TUE], "Os 805", ["Alfa", "04:00"], ["Mid", "04:30"], ["Sigma", "04:50"]),
      daily("Os 806", ["Mid", "04:40"], ["Zeta", "06:00"]),
    ],
    WED,
  );

  assert.deepEqual(journeysWithAChange(feed, {}), [
    EARLY_BY_WAY_OF_MID,
    THROUGH_THE_NIGHT,
  ]);
});

test("the search for changes alone keeps a journey that only a direct train beats", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      daily("Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    WED,
  );

  assert.deepEqual(journeysWithAChange(feed, {}), [THROUGH_THE_NIGHT]);
});

test("a direct train is offered even when one of the next morning gets there sooner", () => {
  const feed = buildFeed(
    [
      daily("R 811", ["Alfa", "23:00"], ["Zeta", "33:00"]),
      daily("Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, { departureAfter: "01:00" }), [
    MORNING_EXPRESS,
    { departs: "23:00", arrives: "33:00", changeAt: null, trains: ["R 811"] },
  ]);
});

test("the last way to leave is not a detour through the night", () => {
  const feed = buildFeed(
    [
      NIGHT_TRAIN,
      MORNING_FROM_HUB,
      daily("Ex 803", ["Alfa", "05:00"], ["Zeta", "06:30"]),
      daily("Os 820", ["Alfa", "20:00"], ["Zeta", "21:30"]),
    ],
    WED,
  );

  assert.deepEqual(plannedJourneys(feed, LATEST_FIRST), [
    { departs: "20:00", arrives: "21:30", changeAt: null, trains: ["Os 820"] },
    MORNING_EXPRESS,
  ]);
});
