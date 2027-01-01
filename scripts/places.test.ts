// Offline checks for searching by the name of a town rather than of one
// station. Each scenario is a hand-built feed small enough to work out the
// right answer on paper.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Route } from "../src/entities/route.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import { findConnection } from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { planTrip } from "../src/use-cases/plan-trip.js";
import { resolvePlace } from "../src/use-cases/resolve-place.js";
import { resolveStation } from "../src/use-cases/resolve-station.js";

const DAY = "2026-03-09";

// Where each fixture station lies. A hundredth of a degree of latitude is
// about 1.1 km, so the stations of one town sit a few kilometres apart and
// namesakes elsewhere are hundreds of kilometres away.
const WHERE: Readonly<Record<string, readonly [lat: number, lon: number]>> = {
  // Brod: a town with three stations and no station called just "Brod".
  "Brod hl.st.": [48.0, 17.0],
  "Brod-Juh": [48.03, 17.0],
  "Brod mesto": [48.05, 17.0],
  // A village next door whose name merely starts with the same letters.
  "Brodská Ves": [48.02, 17.03],
  // Kras: a station of exactly that name, a halt beside it, a namesake far off.
  Kras: [49.0, 18.0],
  "Kras zast.": [49.01, 18.0],
  "Kras n.Vodou": [47.9, 21.0],
  // Lipa: two towns that share a first word and nothing else.
  "Lipa n.Vodou": [48.0, 19.0],
  "Lipa n.Horou": [49.3, 21.0],
  "Žiar n.Hronom": [48.6, 18.85],
  "Žiar n.Hronom zast.": [48.61, 18.86],
  "Dub n.Vodou": [48.2, 18.0],
  Dubnica: [48.9, 18.2],
  Alfa: [48.5, 17.0],
  Beta: [48.3, 17.0],
  Zeta: [48.8, 17.0],
  Omega: [48.4, 17.5],
};

type Call = readonly [stopName: string, time: string];
type FixtureTrain = Readonly<{ number: string; calls: ReadonlyArray<Call> }>;

const train = (number: string, ...calls: Call[]): FixtureTrain => ({
  number,
  calls,
});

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
      const stopName = fixture.calls[index]?.[0] ?? "";
      const position = WHERE[stopName];
      assert.ok(position, `fixture station without a position: ${stopName}`);
      stopsById.set(stopTime.stopId, {
        stopId: stopTime.stopId,
        stopName,
        stopLat: position[0],
        stopLon: position[1],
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

// Brod hl.st. sees five trains, Brod-Juh four, Brod mesto three: that is the
// order the town's stations are tried in.
const BROD = buildFeed([
  train("R 1", ["Brod hl.st.", "08:00"], ["Brod-Juh", "08:06"], ["Beta", "08:30"], ["Zeta", "09:30"]),
  train("Os 2", ["Brod mesto", "08:20"], ["Brod-Juh", "08:26"], ["Zeta", "09:50"]),
  train("R 3", ["Brod hl.st.", "10:00"], ["Zeta", "11:00"]),
  train("Os 4", ["Brod hl.st.", "22:00"], ["Omega", "22:40"]),
  train("Os 5", ["Omega", "05:00"], ["Brod hl.st.", "05:40"]),
  train("Os 6", ["Brodská Ves", "12:00"], ["Zeta", "13:00"]),
  train("R 7", ["Beta", "08:40"], ["Zeta", "09:10"]),
  train("Os 8", ["Brod mesto", "08:10"], ["Beta", "08:35"]),
  train("R 11", ["Zeta", "07:00"], ["Beta", "08:00"], ["Brod-Juh", "08:24"], ["Brod hl.st.", "08:30"]),
  train("Os 12", ["Zeta", "09:00"], ["Brod-Juh", "09:54"], ["Brod mesto", "10:00"]),
]);

// The halt sees three trains, the station that carries the town's name one.
const KRAS = buildFeed([
  train("Os 21", ["Alfa", "07:00"], ["Kras zast.", "07:50"], ["Kras", "07:55"]),
  train("Os 22", ["Alfa", "09:00"], ["Kras zast.", "09:50"]),
  train("Os 23", ["Alfa", "11:00"], ["Kras zast.", "11:50"]),
  train("Os 24", ["Alfa", "13:00"], ["Kras n.Vodou", "16:00"]),
]);

const LIPA = buildFeed([
  train("Os 31", ["Alfa", "07:00"], ["Lipa n.Vodou", "08:00"]),
  train("Os 32", ["Alfa", "09:00"], ["Lipa n.Horou", "12:00"]),
]);

const ANY_TRAIN = {
  date: DAY,
  departureAfter: "00:00",
  arriveBy: null,
  operator: null,
  trainTypes: null,
  via: null,
  wheelchairOnly: false,
  sortBy: "earliest_departure" as const,
  minTransferMinutes: 5,
  maxTransferMinutes: 180,
  offset: 0,
  limit: 20,
};

type Question = Readonly<{
  from: string;
  to: string;
  departureAfter?: string;
  arriveBy?: string;
}>;

function directTrains(feed: GtfsIndex, question: Question) {
  const result = findConnection(feed, { ...ANY_TRAIN, line: null, ...question });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result;
}

function journeysWithAChange(feed: GtfsIndex, question: Question) {
  const result = findConnectionWithTransfer(feed, { ...ANY_TRAIN, ...question });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result;
}

const stationNames = (stations: ReadonlyArray<Station>) =>
  stations.map((station) => station.stopName);

function placeOf(feed: GtfsIndex, name: string) {
  const match = resolvePlace(feed, name);
  assert.equal(match.kind, "found");
  if (match.kind !== "found") throw new Error("unreachable");
  return match.place;
}

// ── What a typed name stands for ──────────────────────────────────────────

test("a name that several nearby stations begin with stands for all of them, busiest first", () => {
  assert.deepEqual(stationNames(placeOf(BROD, "Brod").stations), [
    "Brod hl.st.",
    "Brod-Juh",
    "Brod mesto",
  ]);
});

test("a station whose name only starts with the same letters is not part of the place", () => {
  assert.ok(
    !stationNames(placeOf(BROD, "Brod").stations).includes("Brodská Ves"),
  );
});

test("the place is called by the part of the name that was typed, in the feed's spelling", () => {
  const feed = buildFeed([
    train("Os 41", ["Alfa", "07:00"], ["Žiar n.Hronom zast.", "07:50"], ["Žiar n.Hronom", "07:55"]),
    train("Os 42", ["Alfa", "09:00"], ["Žiar n.Hronom", "09:55"]),
  ]);

  assert.equal(placeOf(feed, "ziar").name, "Žiar");
});

test("the station that carries exactly the name comes first, then its neighbours", () => {
  assert.deepEqual(stationNames(placeOf(KRAS, "Kras").stations), [
    "Kras",
    "Kras zast.",
  ]);
});

test("a full station name means that one station", () => {
  assert.deepEqual(stationNames(placeOf(BROD, "Brod-Juh").stations), [
    "Brod-Juh",
  ]);
});

test("a partly typed name still finds its station", () => {
  assert.deepEqual(stationNames(placeOf(BROD, "Brodsk").stations), [
    "Brodská Ves",
  ]);
});

test("towns that share a first word across the country stay ambiguous", () => {
  const match = resolvePlace(LIPA, "Lipa");

  assert.equal(match.kind, "ambiguous");
  if (match.kind !== "ambiguous") throw new Error("unreachable");
  assert.deepEqual(stationNames(match.candidates).sort(), [
    "Lipa n.Horou",
    "Lipa n.Vodou",
  ]);
});

test("a name no station begins with is not found", () => {
  assert.equal(resolvePlace(BROD, "Nowhere").kind, "none");
});

test("for a single station, a whole word beats a longer word that starts the same", () => {
  const feed = buildFeed([
    train("Os 51", ["Alfa", "07:00"], ["Dub n.Vodou", "08:00"]),
    train("Os 52", ["Alfa", "09:00"], ["Dubnica", "10:00"]),
  ]);

  const match = resolveStation("Dub", feed.stopsById);

  assert.equal(match.kind, "unique");
  if (match.kind !== "unique") throw new Error("unreachable");
  assert.equal(match.station.stopName, "Dub n.Vodou");
});

// ── Direct trains ─────────────────────────────────────────────────────────

test("trains from every station of the place are found", () => {
  const result = directTrains(BROD, { from: "Brod", to: "Zeta" });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.fromStop, c.departureTime]),
    [
      ["R 1", "Brod hl.st.", "08:00"],
      ["Os 2", "Brod-Juh", "08:26"],
      ["R 3", "Brod hl.st.", "10:00"],
    ],
  );
});

test("a train that has left the busiest station by departure_after is offered from the next one", () => {
  const result = directTrains(BROD, {
    from: "Brod",
    to: "Zeta",
    departureAfter: "08:03",
  });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.fromStop, c.departureTime]),
    [
      ["R 1", "Brod-Juh", "08:06"],
      ["Os 2", "Brod-Juh", "08:26"],
      ["R 3", "Brod hl.st.", "10:00"],
    ],
  );
});

test("a train into the place is left at its busiest station", () => {
  const result = directTrains(BROD, { from: "Zeta", to: "Brod" });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.toStop, c.arrivalTime]),
    [
      ["R 11", "Brod hl.st.", "08:30"],
      ["Os 12", "Brod-Juh", "09:54"],
    ],
  );
});

test("a train that reaches the busiest station after arrive_by is left one station earlier", () => {
  const result = directTrains(BROD, {
    from: "Zeta",
    to: "Brod",
    arriveBy: "08:27",
  });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.toStop, c.arrivalTime]),
    [["R 11", "Brod-Juh", "08:24"]],
  );
});

test("the answer names the place and lists the stations it covered", () => {
  const result = directTrains(BROD, { from: "brod", to: "Zeta" });

  assert.equal(result.from, "Brod");
  assert.deepEqual(result.fromStations, ["Brod hl.st.", "Brod-Juh", "Brod mesto"]);
  assert.equal(result.to, "Zeta");
  assert.deepEqual(result.toStations, ["Zeta"]);
});

test("the station named as typed is used before a busier neighbour", () => {
  const result = directTrains(KRAS, { from: "Alfa", to: "Kras" });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.toStop, c.arrivalTime])[0],
    ["Os 21", "Kras", "07:55"],
  );
});

test("trains that call only at the neighbour of the named station are found", () => {
  const result = directTrains(KRAS, { from: "Alfa", to: "Kras" });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.toStop]).slice(1),
    [
      ["Os 22", "Kras zast."],
      ["Os 23", "Kras zast."],
    ],
  );
});

test("a full station name pins the search to that station", () => {
  const result = directTrains(BROD, { from: "Brod-Juh", to: "Zeta" });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.fromStop, c.departureTime]),
    [
      ["R 1", "Brod-Juh", "08:06"],
      ["Os 2", "Brod-Juh", "08:26"],
    ],
  );
});

test("a station name typed in full pins the search to that station", () => {
  const result = directTrains(BROD, { from: "Brod hlavná stanica", to: "Zeta" });

  assert.deepEqual(result.fromStations, ["Brod hl.st."]);
  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.fromStop]),
    [
      ["R 1", "Brod hl.st."],
      ["R 3", "Brod hl.st."],
    ],
  );
});

test("a station typed with a space for its hyphen pins the search to that station", () => {
  const result = directTrains(BROD, { from: "Brod Juh", to: "Zeta" });

  assert.deepEqual(result.fromStations, ["Brod-Juh"]);
});

test("a station of the place can itself be the other end", () => {
  const result = directTrains(BROD, { from: "Brod", to: "Brod-Juh" });

  assert.deepEqual(
    result.connections.map((c) => [c.trainNumber, c.fromStop, c.toStop]),
    [
      ["R 1", "Brod hl.st.", "Brod-Juh"],
      ["Os 2", "Brod mesto", "Brod-Juh"],
    ],
  );
});

test("far namesakes are reported as ambiguous, with the stations to choose from", () => {
  const result = findConnection(LIPA, {
    ...ANY_TRAIN,
    line: null,
    from: "Alfa",
    to: "Lipa",
  });

  assert.equal(result.status, "ambiguous");
  if (result.status !== "ambiguous") throw new Error("unreachable");
  assert.equal(result.which, "to");
  assert.deepEqual(result.candidates.map((c) => c.stopName).sort(), [
    "Lipa n.Horou",
    "Lipa n.Vodou",
  ]);
});

// ── Journeys with a change ────────────────────────────────────────────────

// Brod hl.st. sees four trains, Brod-Juh two, Brod mesto one.
const CHANGE_FROM_BROD = buildFeed([
  train("Os 61", ["Brod hl.st.", "08:00"], ["Brod-Juh", "08:06"], ["Beta", "08:30"]),
  train("R 62", ["Beta", "08:40"], ["Zeta", "09:10"]),
  train("Os 63", ["Brod mesto", "07:00"], ["Brod hl.st.", "07:10"]),
  train("R 64", ["Brod hl.st.", "07:20"], ["Omega", "08:00"]),
  train("Os 65", ["Brod hl.st.", "21:00"], ["Brod-Juh", "21:06"]),
]);

// Brod hl.st. sees two trains, Brod-Juh one.
const CHANGE_TO_BROD = buildFeed([
  train("Os 71", ["Alfa", "07:00"], ["Beta", "07:30"]),
  train("R 72", ["Beta", "07:40"], ["Brod-Juh", "08:24"], ["Brod hl.st.", "08:30"]),
  train("Os 73", ["Omega", "05:00"], ["Brod hl.st.", "05:40"]),
  train("R 74", ["Omega", "06:00"], ["Brod-Juh", "06:50"]),
  train("Os 75", ["Brod-Juh", "07:00"], ["Brod hl.st.", "07:06"]),
  train("Os 76", ["Zeta", "04:00"], ["Brod hl.st.", "04:50"]),
]);

const asRows = (result: ReturnType<typeof journeysWithAChange>) =>
  result.itineraries.map((journey) => [
    journey.legs[0].trainNumber,
    journey.legs[0].fromStop,
    journey.departureTime,
    journey.transferAt,
    journey.legs[1].trainNumber,
    journey.legs[1].toStop,
    journey.arrivalTime,
  ]);

test("a first train that calls at two stations of the place makes one journey, from the busiest", () => {
  const result = journeysWithAChange(CHANGE_FROM_BROD, {
    from: "Brod",
    to: "Zeta",
  });

  assert.deepEqual(asRows(result), [
    ["Os 61", "Brod hl.st.", "08:00", "Beta", "R 62", "Zeta", "09:10"],
  ]);
});

test("the first train is boarded at the next station once it has left the busiest", () => {
  const result = journeysWithAChange(CHANGE_FROM_BROD, {
    from: "Brod",
    to: "Zeta",
    departureAfter: "08:03",
  });

  assert.deepEqual(asRows(result), [
    ["Os 61", "Brod-Juh", "08:06", "Beta", "R 62", "Zeta", "09:10"],
  ]);
});

test("changing trains inside the place being left is not a journey with a change", () => {
  const result = journeysWithAChange(CHANGE_FROM_BROD, {
    from: "Brod",
    to: "Omega",
  });

  assert.deepEqual(asRows(result), []);
});

test("a train that reaches the place being travelled to is not a first leg", () => {
  const result = journeysWithAChange(CHANGE_TO_BROD, {
    from: "Omega",
    to: "Brod",
  });

  assert.deepEqual(asRows(result), []);
});

test("the second train is left at the busiest station of the place", () => {
  const result = journeysWithAChange(CHANGE_TO_BROD, {
    from: "Alfa",
    to: "Brod",
  });

  assert.deepEqual(asRows(result), [
    ["Os 71", "Alfa", "07:00", "Beta", "R 72", "Brod hl.st.", "08:30"],
  ]);
});

test("the second train is left one station earlier when the busiest comes after arrive_by", () => {
  const result = journeysWithAChange(CHANGE_TO_BROD, {
    from: "Alfa",
    to: "Brod",
    arriveBy: "08:27",
  });

  assert.deepEqual(asRows(result), [
    ["Os 71", "Alfa", "07:00", "Beta", "R 72", "Brod-Juh", "08:24"],
  ]);
});

test("a journey with a change lists the stations each name covered", () => {
  const result = journeysWithAChange(CHANGE_FROM_BROD, {
    from: "Brod",
    to: "Zeta",
  });

  assert.equal(result.from, "Brod");
  assert.deepEqual(result.fromStations, ["Brod hl.st.", "Brod-Juh", "Brod mesto"]);
  assert.deepEqual(result.toStations, ["Zeta"]);
});

// ── The single search ─────────────────────────────────────────────────────

test("the plan mixes trains from all stations of the place, direct and with a change", () => {
  const result = planTrip(BROD, {
    ...ANY_TRAIN,
    from: "Brod",
    to: "Zeta",
    maxTransfers: 2,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  assert.deepEqual(
    result.journeys.map((journey) => [
      journey.legs.map((leg) => leg.trainNumber).join(" + "),
      journey.legs[0].fromStop,
      journey.departureTime,
      journey.arrivalTime,
    ]),
    [
      ["R 1", "Brod hl.st.", "08:00", "09:30"],
      ["Os 8 + R 7", "Brod mesto", "08:10", "09:10"],
      ["Os 2", "Brod-Juh", "08:26", "09:50"],
      ["R 3", "Brod hl.st.", "10:00", "11:00"],
    ],
  );
});

test("the plan lists the stations each name covered", () => {
  const result = planTrip(BROD, {
    ...ANY_TRAIN,
    from: "Brod",
    to: "Zeta",
    maxTransfers: 2,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  assert.equal(result.from, "Brod");
  assert.deepEqual(result.fromStations, ["Brod hl.st.", "Brod-Juh", "Brod mesto"]);
  assert.deepEqual(result.toStations, ["Zeta"]);
});
