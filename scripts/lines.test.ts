// Offline checks for line numbers (S50, R10, ...) and the regional transport
// systems they belong to. Uses a hand-built feed that repeats what makes the
// real data awkward: a train has its line only on part of the route, may
// change it on the way, and two networks may use the same name for
// different lines.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { LineSection } from "../src/entities/line-section.js";
import type { Route } from "../src/entities/route.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import { findConnection } from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { findTripByNumber } from "../src/use-cases/find-trip-by-number.js";
import { getTimetable } from "../src/use-cases/get-timetable.js";
import { listLines } from "../src/use-cases/list-lines.js";

const DAY = "2026-03-09";

type Call = readonly [stopName: string, time: string];
type FixtureSection = readonly [
  line: string,
  network: string,
  fromStop: string,
  toStop: string,
];
type FixtureTrain = Readonly<{
  number: string;
  calls: ReadonlyArray<Call>;
  sections: ReadonlyArray<FixtureSection>;
}>;

const TRAINS: ReadonlyArray<FixtureTrain> = [
  {
    // Long-distance: a line at each end, inside two networks, none between.
    number: "R 700",
    calls: [
      ["Alfa", "07:00"],
      ["Beta", "07:15"],
      ["Gama", "07:30"],
      ["Delta", "07:50"],
      ["Epsilon", "08:10"],
      ["Zeta", "08:30"],
    ],
    sections: [
      ["R50", "IDS WEST", "Alfa", "Beta"],
      ["R50", "IDS NORTH", "Epsilon", "Zeta"],
    ],
  },
  {
    number: "Os 100",
    calls: [
      ["Alfa", "08:00"],
      ["Beta", "08:20"],
      ["Gama", "08:40"],
    ],
    sections: [["S1", "IDS WEST", "Alfa", "Gama"]],
  },
  {
    // The same line on a shorter run.
    number: "Os 102",
    calls: [
      ["Alfa", "12:00"],
      ["Beta", "12:20"],
    ],
    sections: [["S1", "IDS WEST", "Alfa", "Beta"]],
  },
  {
    // Another network's S1: same name, nothing else in common.
    number: "Os 900",
    calls: [
      ["Epsilon", "11:00"],
      ["Zeta", "11:20"],
    ],
    sections: [["S1", "IDS NORTH", "Epsilon", "Zeta"]],
  },
  {
    // Changes its line at Delta.
    number: "EN 400",
    calls: [
      ["Gama", "09:00"],
      ["Delta", "09:30"],
      ["Epsilon", "10:00"],
    ],
    sections: [
      ["R14", "IDS NORTH", "Gama", "Delta"],
      ["R10", "IDS NORTH", "Delta", "Epsilon"],
    ],
  },
  {
    number: "IC 500",
    calls: [
      ["Alfa", "06:00"],
      ["Zeta", "07:00"],
    ],
    sections: [],
  },
];

function buildFeed(trains: ReadonlyArray<FixtureTrain>): GtfsIndex {
  const stopsById = new Map<string, Station>();
  const tripsById = new Map<string, Trip>();
  const routesById = new Map<string, Route>();
  const stopTimesByTrip = new Map<string, StopTime[]>();
  const stopTimesByStop = new Map<string, StopTime[]>();
  const lineSectionsByTrip = new Map<string, LineSection[]>();

  for (const train of trains) {
    const tripId = train.number;
    routesById.set(tripId, {
      routeId: tripId,
      agencyId: "0",
      shortName: train.number,
      longName: "",
      type: "2",
      color: null,
      textColor: null,
    });
    tripsById.set(tripId, {
      tripId,
      routeId: tripId,
      serviceId: "daily",
      headsign: train.calls.at(-1)?.[0] ?? "",
      shortName: train.number,
      directionId: "",
      wheelchairAccessible: 0,
    });

    const stopTimes = train.calls.map(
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
        stopName: train.calls[index]?.[0] ?? "",
        stopLat: 48,
        stopLon: 17,
        platformCode: null,
        locationType: 0,
      });
      const atStop = stopTimesByStop.get(stopTime.stopId) ?? [];
      atStop.push(stopTime);
      stopTimesByStop.set(stopTime.stopId, atStop);
    }

    const sequenceOf = (stopName: string) =>
      train.calls.findIndex(([name]) => name === stopName) + 1;
    lineSectionsByTrip.set(
      tripId,
      train.sections.map(([line, network, fromStop, toStop]) => ({
        line,
        network,
        fromStopId: fromStop.toLowerCase(),
        toStopId: toStop.toLowerCase(),
        fromSequence: sequenceOf(fromStop),
        toSequence: sequenceOf(toStop),
      })),
    );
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
    lineSectionsByTrip,
    feedVersion: "fixture",
    feedStartDate: "20260101",
    feedEndDate: "20261231",
  };
}

const feed = buildFeed(TRAINS);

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
  line: null,
  offset: 0,
  limit: 20,
} as const;

const WHOLE_DAY = {
  date: DAY,
  offset: 0,
  limit: 50,
  operator: null,
  trainTypes: null,
  wheelchairOnly: false,
  line: null,
} as const;

// Lines of each train in a direct search, keyed by train number.
function connectionLines(
  query: Readonly<{ from: string; to: string; line: string | null }>,
) {
  const result = findConnection(feed, { ...ANY_TRAIN, ...query });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return Object.fromEntries(
    result.connections.map((c) => [c.trainNumber, c.lines]),
  );
}

// Lines of each departure on a station board, keyed by train number.
function boardLines(query: Readonly<{ station: string; line: string | null }>) {
  const result = getTimetable(feed, { ...WHOLE_DAY, ...query });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return Object.fromEntries(
    result.departures.map((d) => [d.trainNumber, d.lines]),
  );
}

const R50_WEST = { line: "R50", network: "IDS WEST", from: "Alfa", to: "Beta" };
const R50_NORTH = {
  line: "R50",
  network: "IDS NORTH",
  from: "Epsilon",
  to: "Zeta",
};
const S1_WEST = { line: "S1", network: "IDS WEST", from: "Alfa", to: "Gama" };
const S1_NORTH = {
  line: "S1",
  network: "IDS NORTH",
  from: "Epsilon",
  to: "Zeta",
};
const R14 = { line: "R14", network: "IDS NORTH", from: "Gama", to: "Delta" };
const R10 = { line: "R10", network: "IDS NORTH", from: "Delta", to: "Epsilon" };

test("a connection shows the lines on the stretch that is ridden", () => {
  const lines = connectionLines({ from: "Alfa", to: "Gama", line: null });

  // R 700 is R50 again further on, but not between Alfa and Gama.
  assert.deepEqual(lines["R 700"], [R50_WEST]);
  assert.deepEqual(lines["Os 100"], [S1_WEST]);
});

test("a ride through two networks shows both, in the order they come", () => {
  const lines = connectionLines({ from: "Alfa", to: "Zeta", line: null });

  assert.deepEqual(lines["R 700"], [R50_WEST, R50_NORTH]);
});

test("a ride between two networks has no line", () => {
  const lines = connectionLines({ from: "Beta", to: "Delta", line: null });

  assert.deepEqual(lines["R 700"], []);
});

test("a train outside every network has no line", () => {
  const lines = connectionLines({ from: "Alfa", to: "Zeta", line: null });

  assert.deepEqual(lines["IC 500"], []);
});

test("a search can be narrowed to a line, however it is typed", () => {
  const lines = connectionLines({ from: "Alfa", to: "Beta", line: "s 1" });

  assert.deepEqual(Object.keys(lines).sort(), ["Os 100", "Os 102"]);
});

test("a line filter looks at the ridden stretch, not the whole train", () => {
  const lines = connectionLines({ from: "Beta", to: "Delta", line: "R50" });

  assert.deepEqual(lines, {});
});

test("an unknown line is reported with the lines that exist", () => {
  const result = findConnection(feed, {
    ...ANY_TRAIN,
    from: "Alfa",
    to: "Beta",
    line: "X9",
  });

  assert.deepEqual(result, {
    status: "no_match_line",
    line: "X9",
    available: ["R10", "R14", "R50", "S1"],
  });
});

test("a station board shows the line each train leaves under", () => {
  assert.deepEqual(boardLines({ station: "Alfa", line: null }), {
    "IC 500": [],
    "R 700": [R50_WEST],
    "Os 100": [S1_WEST],
    "Os 102": [{ ...S1_WEST, to: "Beta" }],
  });
});

test("where a train changes its line, the board shows the new one", () => {
  const lines = boardLines({ station: "Delta", line: null });

  assert.deepEqual(lines["EN 400"], [R10]);
  // R 700 passes Delta between its two networks.
  assert.deepEqual(lines["R 700"], []);
});

test("a station board can be narrowed to a line", () => {
  assert.deepEqual(boardLines({ station: "Alfa", line: "S1" }), {
    "Os 100": [S1_WEST],
    "Os 102": [{ ...S1_WEST, to: "Beta" }],
  });
  // The other network's S1 is found the same way, at its own stations.
  assert.deepEqual(boardLines({ station: "Epsilon", line: "S1" }), {
    "Os 900": [S1_NORTH],
  });
});

test("an unknown line on a station board is reported too", () => {
  const result = getTimetable(feed, {
    ...WHOLE_DAY,
    station: "Alfa",
    line: "X9",
  });

  assert.deepEqual(result, {
    status: "no_match_line",
    line: "X9",
    available: ["R10", "R14", "R50", "S1"],
  });
});

test("a train looked up by number shows every stretch with a line", () => {
  const result = findTripByNumber(feed, {
    trainNumber: "EN 400",
    date: DAY,
    wheelchairOnly: false,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  assert.deepEqual(result.trips[0]?.lines, [R14, R10]);
});

test("each leg of a journey with a change shows its own lines", () => {
  const { line: _, ...anyTrain } = ANY_TRAIN;
  const result = findConnectionWithTransfer(feed, {
    ...anyTrain,
    from: "Alfa",
    to: "Epsilon",
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  const viaGama = result.itineraries.find(
    (itinerary) =>
      itinerary.legs[0].trainNumber === "Os 100" &&
      itinerary.legs[1].trainNumber === "EN 400",
  );
  assert.deepEqual(viaGama?.legs[0].lines, [S1_WEST]);
  assert.deepEqual(viaGama?.legs[1].lines, [R14, R10]);
});

test("lines are listed by network, same names kept apart", () => {
  const result = listLines(feed, { station: null, network: null });

  assert.deepEqual(result, {
    status: "ok",
    station: null,
    networks: [
      {
        network: "IDS NORTH",
        lines: [
          { line: "R10", terminals: ["Delta", "Epsilon"], stations: 2, trains: 1 },
          // Trains run both ways, so the terminals come in alphabetical order.
          { line: "R14", terminals: ["Delta", "Gama"], stations: 2, trains: 1 },
          { line: "R50", terminals: ["Epsilon", "Zeta"], stations: 2, trains: 1 },
          { line: "S1", terminals: ["Epsilon", "Zeta"], stations: 2, trains: 1 },
        ],
      },
      {
        network: "IDS WEST",
        lines: [
          { line: "R50", terminals: ["Alfa", "Beta"], stations: 2, trains: 1 },
          // Its longest run gives the terminals; both runs count as trains.
          { line: "S1", terminals: ["Alfa", "Gama"], stations: 3, trains: 2 },
        ],
      },
    ],
  });
});

test("lines can be listed for one station", () => {
  const result = listLines(feed, { station: "gama", network: null });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  assert.equal(result.station, "Gama");
  // R 700 stops at Gama too, but between its networks.
  assert.deepEqual(
    result.networks.map((n) => [n.network, n.lines.map((l) => l.line)]),
    [
      ["IDS NORTH", ["R14"]],
      ["IDS WEST", ["S1"]],
    ],
  );
});

test("lines can be listed for one network, however it is typed", () => {
  const result = listLines(feed, { station: null, network: "north" });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  assert.deepEqual(
    result.networks.map((n) => n.network),
    ["IDS NORTH"],
  );
});

test("an unknown network is reported with the networks that exist", () => {
  const result = listLines(feed, { station: null, network: "IDS SOUTH" });

  assert.deepEqual(result, {
    status: "no_match_network",
    network: "IDS SOUTH",
    available: ["IDS NORTH", "IDS WEST"],
  });
});

test("an unknown station is reported when listing lines", () => {
  const result = listLines(feed, { station: "Omega", network: null });

  assert.deepEqual(result, { status: "no_match" });
});
