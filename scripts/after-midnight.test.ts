// Offline checks for clocks that do not fall on the searched date: a moment
// written as 27:10 says next to it which day and hour that really is, the
// booking link names that day, and a question may name such a clock. Each
// scenario is a hand-built feed small enough to work out on paper.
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
import { compareTrips } from "../src/use-cases/compare-trips.js";
import { findConnection } from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { findReachableStations } from "../src/use-cases/find-reachable-stations.js";
import { findTripByNumber } from "../src/use-cases/find-trip-by-number.js";
import { getTimetable } from "../src/use-cases/get-timetable.js";
import { getTripGeojson } from "../src/use-cases/get-trip-geojson.js";
import { nextDeparturesFrom } from "../src/use-cases/next-departures-from.js";
import { planTrip } from "../src/use-cases/plan-trip.js";
import { renderTripRoute } from "../src/use-cases/render-trip-route.js";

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
    feedEndDate: THU.replaceAll("-", ""),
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

type Timed = Readonly<{
  departureTime: string;
  arrivalTime: string;
  departureDateTime?: string;
  arrivalDateTime?: string;
}>;

// The clocks of a row and, where it has them, the day and hour spelled out
// next to them. A field that is absent stays absent.
function when(row: Timed): Record<string, string> {
  const shown: Record<string, string> = {
    departureTime: row.departureTime,
    arrivalTime: row.arrivalTime,
  };
  if (row.departureDateTime !== undefined) {
    shown.departureDateTime = row.departureDateTime;
  }
  if (row.arrivalDateTime !== undefined) {
    shown.arrivalDateTime = row.arrivalDateTime;
  }
  return shown;
}

// The day and hour a booking link asks the operator's site for.
function bookedFor(row: Readonly<{ booking: Readonly<{ url: string }> }>) {
  const asked = new URL(row.booking.url).searchParams;
  return { date: asked.get("date"), time: asked.get("time") };
}

function directTrains(feed: GtfsIndex) {
  const result = findConnection(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    line: null,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.connections;
}

function journeysWithAChange(feed: GtfsIndex) {
  const result = findConnectionWithTransfer(feed, ALFA_TO_ZETA_ON_TUESDAY);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.itineraries;
}

function plannedJourneys(feed: GtfsIndex) {
  const result = planTrip(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    maxTransfers: 2,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.journeys;
}

const NIGHT_TRAIN = daily("R 1", ["Alfa", "27:10"], ["Zeta", "29:33"]);
const EVENING_TRAIN = daily(
  "R 2",
  ["Alfa", "22:50"],
  ["Mid", "23:30"],
  ["Zeta", "25:30"],
);
const NOON_TRAIN = daily("Os 3", ["Alfa", "12:00"], ["Zeta", "13:00"]);
const TO_THE_HUB_OVERNIGHT = daily("R 801", ["Alfa", "22:50"], ["Hub", "29:00"]);
const MORNING_FROM_THE_HUB = daily("Os 802", ["Hub", "05:30"], ["Zeta", "07:00"]);

// ─── Direct trains ───────────────────────────────────────────────────────────

test("a train that leaves after midnight says which day and hour that is; Monday's, already under way, needs no such help", () => {
  const trains = directTrains(buildFeed([NIGHT_TRAIN]));

  assert.deepEqual(
    trains.map((train) => [train.serviceDate, when(train)]),
    [
      [MON, { departureTime: "03:10", arrivalTime: "05:33" }],
      [
        TUE,
        {
          departureTime: "27:10",
          arrivalTime: "29:33",
          departureDateTime: "2026-03-11T03:10",
          arrivalDateTime: "2026-03-11T05:33",
        },
      ],
    ],
  );
});

test("a train that leaves in the evening and arrives after midnight has only its arrival spelled out", () => {
  const trains = directTrains(buildFeed([EVENING_TRAIN]));

  assert.deepEqual(trains.map(when), [
    {
      departureTime: "22:50",
      arrivalTime: "25:30",
      arrivalDateTime: "2026-03-11T01:30",
    },
  ]);
});

test("a train that runs within the day has nothing added", () => {
  const trains = directTrains(buildFeed([NOON_TRAIN]));

  assert.deepEqual(trains.map(when), [
    { departureTime: "12:00", arrivalTime: "13:00" },
  ]);
});

test("a clock of 48:00 or later is two days on", () => {
  const feed = buildFeed([
    onlyOn([TUE], "R 4", ["Alfa", "47:50"], ["Zeta", "48:30"]),
  ]);

  assert.deepEqual(directTrains(feed).map(when), [
    {
      departureTime: "47:50",
      arrivalTime: "48:30",
      departureDateTime: "2026-03-11T23:50",
      arrivalDateTime: "2026-03-12T00:30",
    },
  ]);
});

test("midnight at the start of the date is on it; midnight at its end is the day after", () => {
  const feed = buildFeed([
    onlyOn([TUE], "R 5", ["Alfa", "00:00"], ["Zeta", "24:00"]),
  ]);

  assert.deepEqual(directTrains(feed).map(when), [
    {
      departureTime: "00:00",
      arrivalTime: "24:00",
      arrivalDateTime: "2026-03-11T00:00",
    },
  ]);
});

// ─── Journeys with a change ──────────────────────────────────────────────────

test("a journey with a change says it for the journey and for each leg", () => {
  const feed = buildFeed([TO_THE_HUB_OVERNIGHT, MORNING_FROM_THE_HUB]);
  const journeys = journeysWithAChange(feed);

  assert.deepEqual(
    journeys.map((journey) => ({
      journey: when(journey),
      legs: journey.legs.map((leg) => [leg.serviceDate, when(leg)]),
    })),
    [
      {
        journey: {
          departureTime: "22:50",
          arrivalTime: "31:00",
          arrivalDateTime: "2026-03-11T07:00",
        },
        legs: [
          [
            TUE,
            {
              departureTime: "22:50",
              arrivalTime: "29:00",
              arrivalDateTime: "2026-03-11T05:00",
            },
          ],
          [
            WED,
            {
              departureTime: "29:30",
              arrivalTime: "31:00",
              departureDateTime: "2026-03-11T05:30",
              arrivalDateTime: "2026-03-11T07:00",
            },
          ],
        ],
      },
    ],
  );
});

test("the single search says it for a direct train and its leg alike", () => {
  const journeys = plannedJourneys(buildFeed([NIGHT_TRAIN]));

  const afterMidnight = {
    departureTime: "27:10",
    arrivalTime: "29:33",
    departureDateTime: "2026-03-11T03:10",
    arrivalDateTime: "2026-03-11T05:33",
  };
  assert.deepEqual(
    journeys.map((journey) => [when(journey), journey.legs.map(when)]),
    [
      [
        { departureTime: "03:10", arrivalTime: "05:33" },
        [{ departureTime: "03:10", arrivalTime: "05:33" }],
      ],
      [afterMidnight, [afterMidnight]],
    ],
  );
});

test("the single search says it for a journey with a change", () => {
  const feed = buildFeed([
    NOON_TRAIN,
    TO_THE_HUB_OVERNIGHT,
    MORNING_FROM_THE_HUB,
  ]);

  assert.deepEqual(plannedJourneys(feed).map(when), [
    { departureTime: "12:00", arrivalTime: "13:00" },
    {
      departureTime: "22:50",
      arrivalTime: "31:00",
      arrivalDateTime: "2026-03-11T07:00",
    },
  ]);
});

// ─── Timetables ──────────────────────────────────────────────────────────────

const AFTER_MIDNIGHT_LOCAL = daily("Os 7", ["Alfa", "24:10"], ["Zeta", "24:50"]);

function timetableOf(feed: GtfsIndex, station: string) {
  const result = getTimetable(feed, {
    station,
    date: TUE,
    offset: 0,
    limit: 20,
    operator: null,
    trainTypes: null,
    wheelchairOnly: false,
    line: null,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.departures;
}

test("a station's timetable says it for a departure after midnight", () => {
  const departures = timetableOf(buildFeed([AFTER_MIDNIGHT_LOCAL]), "Alfa");

  assert.deepEqual(
    departures.map((departure) => [departure.serviceDate, when(departure)]),
    [
      [MON, { departureTime: "00:10", arrivalTime: "00:10" }],
      [
        TUE,
        {
          departureTime: "24:10",
          arrivalTime: "24:10",
          departureDateTime: "2026-03-11T00:10",
          arrivalDateTime: "2026-03-11T00:10",
        },
      ],
    ],
  );
});

test("a train that pulled in before midnight and leaves after it says its arrival was the evening before", () => {
  const feed = buildFeed([
    daily("Os 8", ["Alfa", "23:30"], ["Mid", "23:57", "24:03"], ["Zeta", "24:30"]),
  ]);

  assert.deepEqual(
    timetableOf(feed, "Mid").map((departure) => [
      departure.serviceDate,
      when(departure),
    ]),
    [
      [
        MON,
        {
          departureTime: "00:03",
          arrivalTime: "23:57",
          arrivalDateTime: "2026-03-09T23:57",
        },
      ],
      [
        TUE,
        {
          departureTime: "24:03",
          arrivalTime: "23:57",
          departureDateTime: "2026-03-11T00:03",
        },
      ],
    ],
  );
});

test("the next departures late in the evening say it for the trains after midnight", () => {
  const result = nextDeparturesFrom(buildFeed([AFTER_MIDNIGHT_LOCAL]), {
    station: "Alfa",
    limit: 10,
    // 23:50 on Tuesday in Bratislava.
    now: new Date("2026-03-10T22:50:00Z"),
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.departures.map(when), [
    {
      departureTime: "24:10",
      arrivalTime: "24:10",
      departureDateTime: "2026-03-11T00:10",
      arrivalDateTime: "2026-03-11T00:10",
    },
  ]);
});

// ─── Where one can get to ────────────────────────────────────────────────────

test("a station reached after midnight says which day and hour that is", () => {
  const result = findReachableStations(buildFeed([EVENING_TRAIN]), {
    from: "Alfa",
    date: TUE,
    departureAfter: "22:00",
    withinMinutes: 240,
    maxTransfers: 0,
    minTransferMinutes: 5,
    offset: 0,
    limit: 200,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(
    result.stations.map(({ stopName, arrivalTime, arrivalDateTime }) =>
      arrivalDateTime === undefined
        ? { stopName, arrivalTime }
        : { stopName, arrivalTime, arrivalDateTime },
    ),
    [
      { stopName: "Mid", arrivalTime: "23:30" },
      {
        stopName: "Zeta",
        arrivalTime: "25:30",
        arrivalDateTime: "2026-03-11T01:30",
      },
    ],
  );
});

// ─── One train ───────────────────────────────────────────────────────────────

test("a train looked up by its number says it for the run and for each stop", () => {
  const result = findTripByNumber(buildFeed([EVENING_TRAIN]), {
    trainNumber: "R 2",
    date: TUE,
    wheelchairOnly: false,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(
    result.trips.map((trip) => ({
      run: when(trip),
      stops: trip.stops.map((stop) => [stop.stopName, when(stop)]),
    })),
    [
      {
        run: {
          departureTime: "22:50",
          arrivalTime: "25:30",
          arrivalDateTime: "2026-03-11T01:30",
        },
        stops: [
          ["Alfa", { departureTime: "22:50", arrivalTime: "22:50" }],
          ["Mid", { departureTime: "23:30", arrivalTime: "23:30" }],
          [
            "Zeta",
            {
              departureTime: "25:30",
              arrivalTime: "25:30",
              departureDateTime: "2026-03-11T01:30",
              arrivalDateTime: "2026-03-11T01:30",
            },
          ],
        ],
      },
    ],
  );
});

test("trains set side by side say it too", () => {
  const result = compareTrips(buildFeed([EVENING_TRAIN, NOON_TRAIN]), {
    tripIds: ["R 2", "Os 3"],
    date: TUE,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(
    result.trips.map((trip) => (trip.status === "ok" ? when(trip) : null)),
    [
      {
        departureTime: "22:50",
        arrivalTime: "25:30",
        arrivalDateTime: "2026-03-11T01:30",
      },
      { departureTime: "12:00", arrivalTime: "13:00" },
    ],
  );
});

test("a train's route as GeoJSON says it for each stop", () => {
  const result = getTripGeojson(buildFeed([EVENING_TRAIN]), {
    tripId: "R 2",
    date: TUE,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(
    result.feature.properties.stops.map((stop) => [stop.stopName, when(stop)]),
    [
      ["Alfa", { departureTime: "22:50", arrivalTime: "22:50" }],
      ["Mid", { departureTime: "23:30", arrivalTime: "23:30" }],
      [
        "Zeta",
        {
          departureTime: "25:30",
          arrivalTime: "25:30",
          departureDateTime: "2026-03-11T01:30",
          arrivalDateTime: "2026-03-11T01:30",
        },
      ],
    ],
  );
});

test("a train's route diagram says it in its summary and draws the timetable's own clocks", () => {
  const result = renderTripRoute(buildFeed([EVENING_TRAIN]), {
    tripId: "R 2",
    date: TUE,
  });

  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(when(result.summary), {
    departureTime: "22:50",
    arrivalTime: "25:30",
    arrivalDateTime: "2026-03-11T01:30",
  });
  assert.match(result.route, /25:30 {2}● Zeta/);
  assert.doesNotMatch(result.route, /2026-03-11/);
});

// ─── Booking links ───────────────────────────────────────────────────────────

test("the booking link of a train that leaves after midnight names the day and hour it leaves", () => {
  const trains = directTrains(buildFeed([NIGHT_TRAIN]));

  assert.deepEqual(trains.map(bookedFor), [
    { date: TUE, time: "03:10" },
    { date: WED, time: "03:10" },
  ]);
});

test("the booking link of each leg names the day and hour that leg leaves", () => {
  const feed = buildFeed([TO_THE_HUB_OVERNIGHT, MORNING_FROM_THE_HUB]);

  assert.deepEqual(
    journeysWithAChange(feed).map((journey) => journey.legs.map(bookedFor)),
    [
      [
        { date: TUE, time: "22:50" },
        { date: WED, time: "05:30" },
      ],
    ],
  );
});

test("the booking link of a train looked up by its number names the day it sets off", () => {
  const feed = buildFeed([AFTER_MIDNIGHT_LOCAL, NOON_TRAIN]);

  const byNumber = findTripByNumber(feed, {
    trainNumber: "Os 7",
    date: TUE,
    wheelchairOnly: false,
  });
  const sideBySide = compareTrips(feed, { tripIds: ["Os 7", "Os 3"], date: TUE });

  assert.equal(byNumber.status, "ok");
  assert.equal(sideBySide.status, "ok");
  if (byNumber.status !== "ok" || sideBySide.status !== "ok") return;
  assert.deepEqual(byNumber.trips.map(bookedFor), [
    { date: WED, time: "00:10" },
  ]);
  assert.deepEqual(
    sideBySide.trips.map((trip) => (trip.status === "ok" ? bookedFor(trip) : null)),
    [
      { date: WED, time: "00:10" },
      { date: TUE, time: "12:00" },
    ],
  );
});

test("the booking link of a train within the day is the searched date and its clock", () => {
  const trains = directTrains(buildFeed([NOON_TRAIN]));

  assert.deepEqual(trains.map(bookedFor), [{ date: TUE, time: "12:00" }]);
});

// ─── Questions that name a clock after midnight ──────────────────────────────

type ToolAnswer = Readonly<{
  refused: boolean;
  // The answer as the client reads it: the JSON text of the first block.
  body: Readonly<Record<string, unknown>>;
}>;

// The server as a client meets it: its own checks of the question included.
async function askOverMcp(
  feed: GtfsIndex,
  tool: string,
  question: Readonly<Record<string, unknown>>,
): Promise<ToolAnswer> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(() => ({
    gtfs: feed,
    source: "fixture",
    downloadedAt: new Date(),
    lastRefreshFailure: null,
  }));
  await server.connect(serverSide);
  const client = new Client({ name: "after-midnight-test", version: "0" });
  await client.connect(clientSide);

  const result = await client.callTool({ name: tool, arguments: question });
  await client.close();

  const blocks = result.content as ReadonlyArray<{ type: string; text?: string }>;
  const text = blocks.find((block) => block.type === "text")?.text ?? "";
  if (result.isError === true) return { refused: true, body: { text } };
  return { refused: false, body: JSON.parse(text) };
}

const LATE_EVENING = daily("R 9", ["Alfa", "22:00"], ["Zeta", "24:30"]);

test("an arrival deadline after midnight keeps the journeys that are there by then", async () => {
  const feed = buildFeed([NOON_TRAIN, LATE_EVENING, EVENING_TRAIN]);

  const answer = await askOverMcp(feed, "plan_trip", {
    from: "Alfa",
    to: "Zeta",
    date: TUE,
    arrive_by: "25:00",
  });

  assert.equal(answer.refused, false);
  assert.deepEqual(
    (answer.body.journeys as ReadonlyArray<Timed>).map(when),
    [
      { departureTime: "12:00", arrivalTime: "13:00" },
      {
        departureTime: "22:00",
        arrivalTime: "24:30",
        arrivalDateTime: "2026-03-11T00:30",
      },
    ],
  );
});

test("an arrival deadline after midnight reaches a second train of the next morning, and stops there", async () => {
  const feed = buildFeed([
    daily("R 811", ["Alfa", "22:50"], ["Hub", "23:40"]),
    daily("R 812", ["Alfa", "23:30"], ["Hub", "24:25"]),
    daily("Os 821", ["Hub", "00:20"], ["Zeta", "00:50"]),
    daily("Os 822", ["Hub", "00:40"], ["Zeta", "01:10"]),
  ]);
  const route = { from: "Alfa", to: "Zeta", date: TUE };
  const journeysBy = async (deadline: string) => {
    const answer = await askOverMcp(feed, "find_connection_with_transfer", {
      ...route,
      arrive_by: deadline,
    });
    assert.equal(answer.refused, false);
    return (answer.body.itineraries as ReadonlyArray<Timed>).map(
      (journey) => `${journey.departureTime}–${journey.arrivalTime}`,
    );
  };

  assert.deepEqual(await journeysBy("25:00"), ["22:50–24:50"]);
  assert.deepEqual(await journeysBy("25:10"), ["22:50–24:50", "23:30–25:10"]);
});

test("asked from midnight on, the day's own night trains are what is left", async () => {
  const feed = buildFeed([NOON_TRAIN, NIGHT_TRAIN]);

  const answer = await askOverMcp(feed, "plan_trip", {
    from: "Alfa",
    to: "Zeta",
    date: TUE,
    departure_after: "24:00",
  });

  assert.equal(answer.refused, false);
  assert.deepEqual(
    (answer.body.journeys as ReadonlyArray<Timed>).map(
      (journey) => journey.departureTime,
    ),
    ["27:10"],
  );
});

test("every tool that takes a departure time takes one after midnight", async () => {
  const feed = buildFeed([NOON_TRAIN, NIGHT_TRAIN]);
  const route = { from: "Alfa", to: "Zeta", date: TUE };
  const origin = { from: "Alfa", date: TUE, within_minutes: 240 };

  const answers = await Promise.all([
    askOverMcp(feed, "find_connection", { ...route, departure_after: "24:00" }),
    askOverMcp(feed, "find_connection", { ...route, arrive_by: "30:00" }),
    askOverMcp(feed, "find_connection_with_transfer", {
      ...route,
      departure_after: "24:00",
      arrive_by: "30:00",
    }),
    askOverMcp(feed, "find_reachable_stations", {
      ...origin,
      departure_after: "24:00",
    }),
    askOverMcp(feed, "render_reachable_map", {
      ...origin,
      departure_after: "24:00",
    }),
  ]);

  assert.deepEqual(
    answers.map((answer) => [answer.refused, answer.body.status]),
    [
      [false, "ok"],
      [false, "ok"],
      [false, "ok"],
      [false, "ok"],
      [false, "ok"],
    ],
  );
});

test("a time that is no clock of the day or of the night after it is refused", async () => {
  const feed = buildFeed([NOON_TRAIN]);
  const route = { from: "Alfa", to: "Zeta", date: TUE };

  const answers = await Promise.all(
    ["48:00", "24:60", "7:30", "2500"].map((time) =>
      askOverMcp(feed, "plan_trip", { ...route, arrive_by: time }),
    ),
  );

  assert.deepEqual(
    answers.map((answer) => answer.refused),
    [true, true, true, true],
  );
});

test("the last minute of the night after is still taken", async () => {
  const feed = buildFeed([NOON_TRAIN]);

  const answer = await askOverMcp(feed, "plan_trip", {
    from: "Alfa",
    to: "Zeta",
    date: TUE,
    arrive_by: "47:59",
  });

  assert.deepEqual([answer.refused, answer.body.status], [false, "ok"]);
});
