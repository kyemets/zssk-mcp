// Offline checks that no answer ends silently: every list says how many
// entries were found and where it goes on, and can be read to its end.
// One hand-built feed, with each list long enough to need a second answer.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Route } from "../src/entities/route.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import { findConnection } from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { findReachableStations } from "../src/use-cases/find-reachable-stations.js";
import { findStationsNearby } from "../src/use-cases/find-stations-nearby.js";
import { getTimetable } from "../src/use-cases/get-timetable.js";
import { nextDeparturesFrom } from "../src/use-cases/next-departures-from.js";
import { planTrip } from "../src/use-cases/plan-trip.js";
import { renderReachableMap } from "../src/use-cases/render-reachable-map.js";
import { searchStations } from "../src/use-cases/search-stations.js";

// A Monday in winter: Bratislava is one hour ahead of UTC.
const DAY = "2026-03-09";
const atBratislavaClock = (time: string) =>
  new Date(`${DAY}T${time}:00+01:00`);

type Call = readonly [stopName: string, minutes: number];
type FixtureTrain = Readonly<{ number: string; calls: ReadonlyArray<Call> }>;

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1);

// 25 direct trains Alfa → Beta, half an hour apart from 05:00. No two take
// equally long, and the fastest are scattered over the day. The feed lists
// them latest first: it keeps no station's departures in time order.
const ALFA_DEPARTS = (n: number) => 5 * 60 + 30 * (n - 1);
const ALFA_TO_BETA_MINUTES = (n: number) => 40 + ((n * 7) % 25);
// 25 journeys Gama → Delta, each with one change at Hub and ten minutes to
// make it. A later onward train only arrives later, so it is never offered.
const GAMA_DEPARTS = ALFA_DEPARTS;
// 205 trains a day leave Uzol, one every seven minutes from 00:10 to 23:58.
const UZOL_DEPARTS = (n: number) => 10 + 7 * (n - 1);
// One train from Koreň calls at 205 stations a minute apart; each lies
// eleven metres past the one before.
const LIPA = (n: number) => `Lipa ${String(n).padStart(3, "0")}`;
const KOREN_DEPARTS = 6 * 60;

const TRAINS: ReadonlyArray<FixtureTrain> = [
  ...numbered(25)
    .reverse()
    .map((n) => ({
      number: `Os ${n}`,
      calls: [
        ["Alfa", ALFA_DEPARTS(n)],
        ["Beta", ALFA_DEPARTS(n) + ALFA_TO_BETA_MINUTES(n)],
      ] as const,
    })),
  ...numbered(25).map((n) => ({
    number: `R ${n}`,
    calls: [
      ["Gama", GAMA_DEPARTS(n)],
      ["Hub", GAMA_DEPARTS(n) + 20],
    ] as const,
  })),
  ...numbered(25).map((n) => ({
    number: `Ex ${n}`,
    calls: [
      ["Hub", GAMA_DEPARTS(n) + 30],
      ["Delta", GAMA_DEPARTS(n) + 50],
    ] as const,
  })),
  ...numbered(205).map((n) => ({
    number: `Rex ${n}`,
    calls: [
      ["Uzol", UZOL_DEPARTS(n)],
      ["Koniec", UZOL_DEPARTS(n) + 5],
    ] as const,
  })),
  {
    number: "Zr 900",
    calls: [
      ["Koreň", KOREN_DEPARTS],
      ...numbered(205).map((n) => [LIPA(n), KOREN_DEPARTS + n] as const),
    ],
  },
];

// Koreň and the Lipa stations lie within 2.3 km of each other; everything
// else is far to the north-east.
function coordinatesOf(stopName: string): readonly [lat: number, lon: number] {
  if (stopName === "Koreň") return [48, 17];
  if (stopName.startsWith("Lipa ")) {
    return [48 + Number(stopName.slice(5)) * 0.0001, 17];
  }
  return [49.5, 19];
}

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
      ([stopName, minutes], index): StopTime => ({
        tripId,
        stopId: stopName.toLowerCase(),
        stopSequence: index + 1,
        arrivalTime: `${clock(minutes)}:00`,
        departureTime: `${clock(minutes)}:00`,
      }),
    );
    stopTimesByTrip.set(tripId, stopTimes);
    for (const [index, stopTime] of stopTimes.entries()) {
      const stopName = fixture.calls[index]?.[0] ?? "";
      const [stopLat, stopLon] = coordinatesOf(stopName);
      stopsById.set(stopTime.stopId, {
        stopId: stopTime.stopId,
        stopName,
        stopLat,
        stopLon,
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

const FEED = buildFeed(TRAINS);

const ANY_TRAIN = {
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
} as const;
const ALFA_TO_BETA = { ...ANY_TRAIN, from: "Alfa", to: "Beta" } as const;
const GAMA_TO_DELTA = { ...ANY_TRAIN, from: "Gama", to: "Delta" } as const;
const ANSWER_OF_20 = { offset: 0, limit: 20 } as const;

// The single search, as far as these checks look at it: what it says about
// the whole list, and the trains of each journey in the answer.
function planned(query: Omit<Parameters<typeof planTrip>[1], "maxTransfers">) {
  const result = planTrip(FEED, { ...query, maxTransfers: 2 });
  assert(result.status === "ok");
  return {
    found: result.found,
    nextOffset: result.nextOffset,
    trains: result.journeys.map((journey) =>
      journey.legs.map((leg) => leg.trainNumber),
    ),
  };
}

function timetableOf(station: string, page: { offset: number; limit: number }) {
  const result = getTimetable(FEED, {
    station,
    date: DAY,
    operator: null,
    trainTypes: null,
    wheelchairOnly: false,
    line: null,
    ...page,
  });
  assert(result.status === "ok");
  return {
    found: result.found,
    nextOffset: result.nextOffset,
    trains: result.departures.map((departure) => departure.trainNumber),
  };
}

// ---------------------------------------------------------------------------
// Route searches
// ---------------------------------------------------------------------------

test("a journey list longer than one answer says how many were found and where it goes on", () => {
  const answer = planned({ ...ALFA_TO_BETA, ...ANSWER_OF_20 });

  assert.equal(answer.found, 25);
  assert.equal(answer.nextOffset, 20);
  assert.deepEqual(
    answer.trains,
    numbered(20).map((n) => [`Os ${n}`]),
  );
});

test("asking from where the list went on returns the rest and says it has ended", () => {
  const answer = planned({ ...ALFA_TO_BETA, offset: 20, limit: 20 });

  assert.deepEqual(answer, {
    found: 25,
    nextOffset: null,
    trains: [["Os 21"], ["Os 22"], ["Os 23"], ["Os 24"], ["Os 25"]],
  });
});

test("a journey list that fits in one answer says nothing follows", () => {
  // From noon on, Os 15 to Os 25 are left.
  const answer = planned({
    ...ALFA_TO_BETA,
    ...ANSWER_OF_20,
    departureAfter: "12:00",
  });

  assert.equal(answer.found, 11);
  assert.equal(answer.nextOffset, null);
  assert.equal(answer.trains.length, 11);
});

test("an offset past the end of the list gives no journeys and still the count", () => {
  const answer = planned({ ...ALFA_TO_BETA, offset: 40, limit: 20 });

  assert.deepEqual(answer, { found: 25, nextOffset: null, trains: [] });
});

test("the answers put together are the whole list, each journey once, in the order asked for", () => {
  const read: string[][] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    assert(read.length < 25, "the list goes on past its end");
    const answer = planned({
      ...ALFA_TO_BETA,
      sortBy: "shortest_trip",
      offset,
      limit: 20,
    });
    read.push(...answer.trains);
    offset = answer.nextOffset;
  }

  const fastestFirst = numbered(25).sort(
    (a, b) => ALFA_TO_BETA_MINUTES(a) - ALFA_TO_BETA_MINUTES(b),
  );
  assert.deepEqual(
    read,
    fastestFirst.map((n) => [`Os ${n}`]),
  );
});

test("the single search cuts its own list, not the lists it is built from", () => {
  // Every Gama → Delta journey has a change, so the list comes from the
  // search for changes; it must be asked for all of it.
  const answer = planned({ ...GAMA_TO_DELTA, offset: 20, limit: 20 });

  assert.deepEqual(answer, {
    found: 25,
    nextOffset: null,
    trains: [
      ["R 21", "Ex 21"],
      ["R 22", "Ex 22"],
      ["R 23", "Ex 23"],
      ["R 24", "Ex 24"],
      ["R 25", "Ex 25"],
    ],
  });
});

test("direct trains are counted and continued the same way", () => {
  const answers = [0, 20].map((offset) => {
    const result = findConnection(FEED, {
      ...ALFA_TO_BETA,
      line: null,
      offset,
      limit: 20,
    });
    assert(result.status === "ok");
    return {
      found: result.found,
      nextOffset: result.nextOffset,
      trains: result.connections.map((connection) => connection.trainNumber),
    };
  });

  assert.deepEqual(answers, [
    { found: 25, nextOffset: 20, trains: numbered(20).map((n) => `Os ${n}`) },
    {
      found: 25,
      nextOffset: null,
      trains: ["Os 21", "Os 22", "Os 23", "Os 24", "Os 25"],
    },
  ]);
});

test("journeys with a change are counted and continued the same way", () => {
  const answers = [0, 20].map((offset) => {
    const result = findConnectionWithTransfer(FEED, {
      ...GAMA_TO_DELTA,
      offset,
      limit: 20,
    });
    assert(result.status === "ok");
    return {
      found: result.found,
      nextOffset: result.nextOffset,
      firstTrains: result.itineraries.map(
        (itinerary) => itinerary.legs[0].trainNumber,
      ),
    };
  });

  assert.deepEqual(answers, [
    {
      found: 25,
      nextOffset: 20,
      firstTrains: numbered(20).map((n) => `R ${n}`),
    },
    {
      found: 25,
      nextOffset: null,
      firstTrains: ["R 21", "R 22", "R 23", "R 24", "R 25"],
    },
  ]);
});

// ---------------------------------------------------------------------------
// Timetables
// ---------------------------------------------------------------------------

test("a timetable says how many trains leave and where the list goes on", () => {
  const answer = timetableOf("Alfa", ANSWER_OF_20);

  assert.equal(answer.found, 25);
  assert.equal(answer.nextOffset, 20);
  assert.deepEqual(
    answer.trains,
    numbered(20).map((n) => `Os ${n}`),
  );
});

test("a timetable can be read in answers of any size", () => {
  assert.deepEqual(timetableOf("Alfa", { offset: 10, limit: 10 }), {
    found: 25,
    nextOffset: 20,
    trains: numbered(10).map((n) => `Os ${n + 10}`),
  });
  assert.deepEqual(timetableOf("Alfa", { offset: 20, limit: 10 }), {
    found: 25,
    nextOffset: null,
    trains: ["Os 21", "Os 22", "Os 23", "Os 24", "Os 25"],
  });
});

test("a list that ends exactly where the answer does says nothing follows", () => {
  assert.deepEqual(timetableOf("Alfa", { offset: 20, limit: 5 }), {
    found: 25,
    nextOffset: null,
    trains: ["Os 21", "Os 22", "Os 23", "Os 24", "Os 25"],
  });
});

test("a day with more than 200 departures can be read to its end", () => {
  assert.deepEqual(timetableOf("Uzol", { offset: 200, limit: 200 }), {
    found: 205,
    nextOffset: null,
    trains: ["Rex 201", "Rex 202", "Rex 203", "Rex 204", "Rex 205"],
  });
});

test("the next departures say how many trains are still to leave today", () => {
  const result = nextDeparturesFrom(FEED, {
    station: "Alfa",
    limit: 10,
    now: atBratislavaClock("03:00"),
  });
  assert(result.status === "ok");

  assert.equal(result.now, "03:00");
  assert.equal(result.found, 25);
  assert.deepEqual(
    result.departures.map((departure) => departure.trainNumber),
    numbered(10).map((n) => `Os ${n}`),
  );
});

test("late in the evening a very busy station still has its next departures", () => {
  // The 200th train of the day leaves Uzol at 23:23; nine leave from 23:00.
  const result = nextDeparturesFrom(FEED, {
    station: "Uzol",
    limit: 50,
    now: atBratislavaClock("23:00"),
  });
  assert(result.status === "ok");

  assert.equal(result.found, 9);
  assert.deepEqual(
    result.departures.map((departure) => departure.departureTime),
    [
      "23:02",
      "23:09",
      "23:16",
      "23:23",
      "23:30",
      "23:37",
      "23:44",
      "23:51",
      "23:58",
    ],
  );
});

// ---------------------------------------------------------------------------
// Stations
// ---------------------------------------------------------------------------

test("a station search says how many names fit and where the list goes on", () => {
  const first = searchStations("Lipa", FEED.stopsById, ANSWER_OF_20);
  assert.equal(first.found, 205);
  assert.equal(first.nextOffset, 20);
  assert.deepEqual(
    first.matches.map((match) => match.stopName),
    numbered(20).map(LIPA),
  );

  const last = searchStations("Lipa", FEED.stopsById, {
    offset: 200,
    limit: 20,
  });
  assert.equal(last.found, 205);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(
    last.matches.map((match) => match.stopName),
    [201, 202, 203, 204, 205].map(LIPA),
  );
});

test("stations nearby are counted beyond the 50 one answer holds", () => {
  const answers = [0, 200].map((offset) => {
    const result = findStationsNearby(FEED, {
      lat: 48,
      lon: 17,
      radiusKm: 10,
      offset,
    });
    assert(result.status === "ok");
    return {
      found: result.found,
      nextOffset: result.nextOffset,
      names: result.stations.map((station) => station.stopName),
    };
  });

  // Koreň itself and the 205 Lipa stations, nearest first.
  assert.deepEqual(answers, [
    {
      found: 206,
      nextOffset: 50,
      names: ["Koreň", ...numbered(49).map(LIPA)],
    },
    {
      found: 206,
      nextOffset: null,
      names: [200, 201, 202, 203, 204, 205].map(LIPA),
    },
  ]);
});

const FROM_KOREN = {
  from: "Koreň",
  date: DAY,
  departureAfter: "00:00",
  withinMinutes: 480,
  maxTransfers: 0,
  minTransferMinutes: 5,
} as const;

test("reachable stations are counted beyond what one answer holds", () => {
  const answers = [0, 200].map((offset) => {
    const result = findReachableStations(FEED, {
      ...FROM_KOREN,
      offset,
      limit: 200,
    });
    assert(result.status === "ok");
    return {
      found: result.found,
      nextOffset: result.nextOffset,
      names: result.stations.map((station) => station.stopName),
    };
  });

  assert.deepEqual(answers, [
    { found: 205, nextOffset: 200, names: numbered(200).map(LIPA) },
    {
      found: 205,
      nextOffset: null,
      names: [201, 202, 203, 204, 205].map(LIPA),
    },
  ]);
});

test("the reachability map draws every station, not the first 200", () => {
  const result = renderReachableMap(FEED, FROM_KOREN);
  assert(result.status === "ok");

  assert.equal(result.summary.reachable, 205);
  assert.equal(result.summary.plotted, 205);
});
