// Offline checks for how long a change of trains may take: a question can
// ask for more time to change than the usual five minutes, or less, and for
// a longer or shorter wait than the usual three hours. Each scenario is a
// hand-built feed small enough to work out on paper.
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
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { findReachableStations } from "../src/use-cases/find-reachable-stations.js";
import { planTrip } from "../src/use-cases/plan-trip.js";
import { renderReachableMap } from "../src/use-cases/render-reachable-map.js";

const MON = "2026-03-09";
const TUE = "2026-03-10";
const WED = "2026-03-11";
const THU = "2026-03-12";
const EVERY_DAY = [MON, TUE, WED, THU] as const;

// A stop of a fixture train: where, and when.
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
    feedEndDate: THU.replaceAll("-", ""),
  };
}

// How long a change takes when the question does not say.
const USUAL_WAIT = { minTransferMinutes: 5, maxTransferMinutes: 180 } as const;
type Wait = Readonly<{ minTransferMinutes: number; maxTransferMinutes: number }>;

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
  offset: 0,
  limit: 20,
} as const;

// The journeys with a change, each as the trains taken and the wait
// between them.
function changes(feed: GtfsIndex, wait: Wait) {
  const result = findConnectionWithTransfer(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    ...wait,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.itineraries.map((itinerary) => ({
    trains: itinerary.legs.map((leg) => leg.trainNumber).join(" + "),
    at: itinerary.transferAt,
    wait: itinerary.transferWaitMinutes,
  }));
}

// Every journey of the planner: its trains and, with a change, the wait.
function planned(feed: GtfsIndex, wait: Wait) {
  const result = planTrip(feed, {
    ...ALFA_TO_ZETA_ON_TUESDAY,
    ...wait,
    maxTransfers: 2,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.journeys.map((journey) => ({
    trains: journey.legs.map((leg) => leg.trainNumber).join(" + "),
    wait: journey.changes === 1 ? journey.transferWaitMinutes : null,
  }));
}

// ─── The least time to change ────────────────────────────────────────────────

// The first train of every scenario below: an hour from Alfa to the Hub.
const TO_THE_HUB = daily("Ex 1", ["Alfa", "08:00"], ["Hub", "09:00"]);
const FOUR_MINUTES_ON = daily("Os 10", ["Hub", "09:04"], ["Zeta", "09:50"]);
const FIVE_MINUTES_ON = daily("Os 11", ["Hub", "09:05"], ["Zeta", "10:00"]);
const SEVEN_MINUTES_ON = daily("Os 12", ["Hub", "09:07"], ["Zeta", "10:00"]);
const FORTY_MINUTES_ON = daily("Os 13", ["Hub", "09:40"], ["Zeta", "10:30"]);

test("unless asked otherwise a change takes five minutes at least", () => {
  const feed = buildFeed([TO_THE_HUB, FOUR_MINUTES_ON, FIVE_MINUTES_ON]);

  assert.deepEqual(changes(feed, USUAL_WAIT), [
    { trains: "Ex 1 + Os 11", at: "Hub", wait: 5 },
  ]);
});

test("asked for more time, a tight change gives way to the next train on", () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);

  assert.deepEqual(changes(feed, USUAL_WAIT), [
    { trains: "Ex 1 + Os 12", at: "Hub", wait: 7 },
  ]);
  assert.deepEqual(changes(feed, { ...USUAL_WAIT, minTransferMinutes: 15 }), [
    { trains: "Ex 1 + Os 13", at: "Hub", wait: 40 },
  ]);
});

test("a change of exactly the time asked for is taken", () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);

  assert.deepEqual(
    [7, 8].map(
      (minTransferMinutes) =>
        changes(feed, { ...USUAL_WAIT, minTransferMinutes })[0]?.wait,
    ),
    [7, 40],
  );
});

test("asked for less time, a change of under five minutes is offered", () => {
  const feed = buildFeed([TO_THE_HUB, FOUR_MINUTES_ON, FORTY_MINUTES_ON]);

  assert.deepEqual(changes(feed, USUAL_WAIT), [
    { trains: "Ex 1 + Os 13", at: "Hub", wait: 40 },
  ]);
  assert.deepEqual(changes(feed, { ...USUAL_WAIT, minTransferMinutes: 4 }), [
    { trains: "Ex 1 + Os 10", at: "Hub", wait: 4 },
  ]);
});

const THE_SAME_MINUTE = daily("Os 14", ["Hub", "09:00"], ["Zeta", "09:45"]);

test("asked for no time at all, a train that leaves as the first one arrives is offered", () => {
  const feed = buildFeed([TO_THE_HUB, THE_SAME_MINUTE]);

  assert.deepEqual(changes(feed, { ...USUAL_WAIT, minTransferMinutes: 1 }), []);
  assert.deepEqual(changes(feed, { ...USUAL_WAIT, minTransferMinutes: 0 }), [
    { trains: "Ex 1 + Os 14", at: "Hub", wait: 0 },
  ]);
});

// ─── The longest wait ────────────────────────────────────────────────────────

const EARLY_TO_THE_HUB = daily("Os 3", ["Alfa", "06:00"], ["Hub", "07:00"]);
const THREE_HOURS_ON = daily("R 31", ["Hub", "10:00"], ["Zeta", "11:00"]);
// A minute later and faster: were it inside the wait, it would be the
// only journey worth taking.
const A_MINUTE_PAST_THREE_HOURS = daily(
  "R 32",
  ["Hub", "10:01"],
  ["Zeta", "10:50"],
);
const FOUR_AND_A_HALF_HOURS_ON = daily(
  "R 33",
  ["Hub", "11:30"],
  ["Zeta", "12:30"],
);

test("unless asked otherwise a wait is three hours at most", () => {
  const feed = buildFeed([
    EARLY_TO_THE_HUB,
    THREE_HOURS_ON,
    A_MINUTE_PAST_THREE_HOURS,
  ]);

  assert.deepEqual(changes(feed, USUAL_WAIT), [
    { trains: "Os 3 + R 31", at: "Hub", wait: 180 },
  ]);
});

test("asked to wait longer, a journey with a wait of over three hours is offered", () => {
  const feed = buildFeed([EARLY_TO_THE_HUB, FOUR_AND_A_HALF_HOURS_ON]);

  assert.deepEqual(changes(feed, USUAL_WAIT), []);
  assert.deepEqual(changes(feed, { ...USUAL_WAIT, maxTransferMinutes: 270 }), [
    { trains: "Os 3 + R 33", at: "Hub", wait: 270 },
  ]);
});

test("a wait a minute longer than asked for is left out", () => {
  const feed = buildFeed([EARLY_TO_THE_HUB, FOUR_AND_A_HALF_HOURS_ON]);

  assert.deepEqual(
    changes(feed, { ...USUAL_WAIT, maxTransferMinutes: 269 }),
    [],
  );
});

test("asked not to wait long, a journey with a long wait is left out", () => {
  const feed = buildFeed([TO_THE_HUB, FORTY_MINUTES_ON]);

  assert.deepEqual(changes(feed, USUAL_WAIT), [
    { trains: "Ex 1 + Os 13", at: "Hub", wait: 40 },
  ]);
  assert.deepEqual(changes(feed, { ...USUAL_WAIT, maxTransferMinutes: 30 }), []);
});

// The two trains share Mid and the Hub: 50 minutes to change at Mid, 40 at
// the Hub.
const CALLS_AT_MID = daily(
  "R 5",
  ["Alfa", "08:00"],
  ["Mid", "08:30"],
  ["Hub", "09:00"],
);
const ON_FROM_MID = daily(
  "Os 51",
  ["Mid", "09:20"],
  ["Hub", "09:40"],
  ["Zeta", "10:30"],
);

test("two trains that meet twice are changed between where the wait still fits", () => {
  const feed = buildFeed([CALLS_AT_MID, ON_FROM_MID]);

  assert.deepEqual(changes(feed, USUAL_WAIT), [
    { trains: "R 5 + Os 51", at: "Mid", wait: 50 },
  ]);
  assert.deepEqual(changes(feed, { ...USUAL_WAIT, maxTransferMinutes: 45 }), [
    { trains: "R 5 + Os 51", at: "Hub", wait: 40 },
  ]);
});

const EVENING_TO_THE_HUB = daily("R 6", ["Alfa", "20:00"], ["Hub", "22:00"]);
const WEDNESDAY_MORNING_ON = onlyOn(
  [WED],
  "Os 62",
  ["Hub", "04:00"],
  ["Zeta", "05:00"],
);

test("a wait asked for may run through the night to the next day's train", () => {
  const feed = buildFeed([EVENING_TO_THE_HUB, WEDNESDAY_MORNING_ON]);
  const overnight = (maxTransferMinutes: number) => {
    const result = findConnectionWithTransfer(feed, {
      ...ALFA_TO_ZETA_ON_TUESDAY,
      ...USUAL_WAIT,
      maxTransferMinutes,
    });
    assert(result.status === "ok");
    return result.itineraries.map((itinerary) => ({
      wait: itinerary.transferWaitMinutes,
      arrives: itinerary.arrivalTime,
      arrivesOn: itinerary.arrivalDateTime,
      secondTrainOf: itinerary.legs[1].serviceDate,
    }));
  };

  assert.deepEqual(overnight(359), []);
  assert.deepEqual(overnight(360), [
    {
      wait: 360,
      arrives: "29:00",
      arrivesOn: `${WED}T05:00`,
      secondTrainOf: WED,
    },
  ]);
});

// ─── The planner ─────────────────────────────────────────────────────────────

const SLOW_DIRECT = daily("R 7", ["Alfa", "08:10"], ["Zeta", "11:00"]);

test("the planner offers the change that leaves the time asked for", () => {
  const feed = buildFeed([
    TO_THE_HUB,
    SEVEN_MINUTES_ON,
    FORTY_MINUTES_ON,
    SLOW_DIRECT,
  ]);

  assert.deepEqual(planned(feed, USUAL_WAIT), [
    { trains: "Ex 1 + Os 12", wait: 7 },
    { trains: "R 7", wait: null },
  ]);
  assert.deepEqual(planned(feed, { ...USUAL_WAIT, minTransferMinutes: 15 }), [
    { trains: "Ex 1 + Os 13", wait: 40 },
    { trains: "R 7", wait: null },
  ]);
});

test("the planner is left with direct trains when no change fits the wait asked for", () => {
  const feed = buildFeed([
    TO_THE_HUB,
    SEVEN_MINUTES_ON,
    FORTY_MINUTES_ON,
    SLOW_DIRECT,
  ]);

  assert.deepEqual(
    planned(feed, { minTransferMinutes: 15, maxTransferMinutes: 30 }),
    [{ trains: "R 7", wait: null }],
  );
});

// ─── Stations that can be reached ────────────────────────────────────────────

const FROM_ALFA_WITH_A_CHANGE = {
  from: "Alfa",
  date: TUE,
  departureAfter: "00:00",
  withinMinutes: 180,
  maxTransfers: 1,
} as const;

// Where one gets to from Alfa, and how long it takes.
function reached(feed: GtfsIndex, minTransferMinutes: number) {
  const result = findReachableStations(feed, {
    ...FROM_ALFA_WITH_A_CHANGE,
    minTransferMinutes,
    offset: 0,
    limit: 200,
  });
  assert(result.status === "ok");
  return result.stations.map((station) => ({
    station: station.stopName,
    minutes: station.durationMinutes,
    changingAt:
      "viaTransfer" in station ? station.viaTransfer : station.viaTransfers,
  }));
}

test("a station reached by a change allows the time asked for to change", () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);
  const hub = { station: "Hub", minutes: 60, changingAt: null };

  assert.deepEqual(reached(feed, 5), [
    hub,
    { station: "Zeta", minutes: 120, changingAt: "Hub" },
  ]);
  assert.deepEqual(reached(feed, 15), [
    hub,
    { station: "Zeta", minutes: 150, changingAt: "Hub" },
  ]);
  assert.deepEqual(reached(feed, 45), [hub]);
});

test("a station is reached by a change of exactly the time asked for", () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);
  const minutesToZeta = (minTransferMinutes: number) =>
    reached(feed, minTransferMinutes).find((row) => row.station === "Zeta")
      ?.minutes;

  assert.deepEqual([minutesToZeta(7), minutesToZeta(8)], [120, 150]);
});

test("the map of reachable stations allows the same time to change", () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);
  const drawn = (minTransferMinutes: number) => {
    const result = renderReachableMap(feed, {
      ...FROM_ALFA_WITH_A_CHANGE,
      minTransferMinutes,
    });
    assert(result.status === "ok");
    return result.summary.reachable;
  };

  assert.deepEqual([drawn(5), drawn(45)], [2, 1]);
});

// ─── The question as a client asks it ────────────────────────────────────────

type ToolAnswer = Readonly<{
  refused: boolean;
  // The answer as the client reads it: the JSON text of its text block, or
  // the reason the question was refused.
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
  const client = new Client({ name: "transfer-wait-test", version: "0" });
  await client.connect(clientSide);

  const result = await client.callTool({ name: tool, arguments: question });
  await client.close();

  const blocks = result.content as ReadonlyArray<{ type: string; text?: string }>;
  const text = blocks.find((block) => block.type === "text")?.text ?? "";
  if (result.isError === true) return { refused: true, body: { text } };
  return { refused: false, body: JSON.parse(text) };
}

const ROUTE_SEARCHES = ["plan_trip", "find_connection_with_transfer"] as const;
const ALFA_TO_ZETA = { from: "Alfa", to: "Zeta", date: TUE } as const;

// The waits of the journeys with a change in an answer of either search.
function waitsIn(answer: ToolAnswer): ReadonlyArray<number> {
  assert.equal(answer.refused, false);
  const rows = (answer.body.journeys ?? answer.body.itineraries) as ReadonlyArray<
    Readonly<{ transferWaitMinutes?: number }>
  >;
  return rows.flatMap((row) => row.transferWaitMinutes ?? []);
}

test("a question that names no wait is answered with five minutes to three hours", async () => {
  const tightest = buildFeed([TO_THE_HUB, FOUR_MINUTES_ON, FIVE_MINUTES_ON]);
  const longest = buildFeed([
    EARLY_TO_THE_HUB,
    THREE_HOURS_ON,
    A_MINUTE_PAST_THREE_HOURS,
  ]);

  for (const tool of ROUTE_SEARCHES) {
    assert.deepEqual(
      [
        waitsIn(await askOverMcp(tightest, tool, ALFA_TO_ZETA)),
        waitsIn(await askOverMcp(longest, tool, ALFA_TO_ZETA)),
      ],
      [[5], [180]],
      tool,
    );
  }
});

test("min_transfer_minutes asks either route search for more time to change", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);

  for (const tool of ROUTE_SEARCHES) {
    const answer = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      min_transfer_minutes: 15,
    });

    assert.deepEqual(waitsIn(answer), [40], tool);
  }
});

test("max_transfer_minutes lets either route search wait longer", async () => {
  const feed = buildFeed([EARLY_TO_THE_HUB, FOUR_AND_A_HALF_HOURS_ON]);

  for (const tool of ROUTE_SEARCHES) {
    const answer = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      max_transfer_minutes: 270,
    });

    assert.deepEqual(waitsIn(answer), [270], tool);
  }
});

test("a least time to change that is longer than the longest wait is refused", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON]);

  for (const tool of ROUTE_SEARCHES) {
    const answer = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      min_transfer_minutes: 30,
      max_transfer_minutes: 20,
    });

    assert.equal(answer.refused, true, tool);
    assert.match(
      String(answer.body.text),
      /min_transfer_minutes \(30\).*max_transfer_minutes \(20\)/,
      tool,
    );
  }
});

test("a least time to change equal to the longest wait asks for exactly that wait", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);

  for (const tool of ROUTE_SEARCHES) {
    const answer = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      min_transfer_minutes: 40,
      max_transfer_minutes: 40,
    });

    assert.deepEqual(waitsIn(answer), [40], tool);
  }
});

test("a longest wait shorter than the usual five minutes needs the least time named too", async () => {
  const feed = buildFeed([TO_THE_HUB, FOUR_MINUTES_ON]);

  for (const tool of ROUTE_SEARCHES) {
    const alone = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      max_transfer_minutes: 4,
    });
    const withTheLeast = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      min_transfer_minutes: 2,
      max_transfer_minutes: 4,
    });

    assert.equal(alone.refused, true, tool);
    assert.match(String(alone.body.text), /min_transfer_minutes \(5\)/, tool);
    assert.deepEqual(waitsIn(withTheLeast), [4], tool);
  }
});

test("a wait that is not a whole number of minutes from 0 to 720 is refused", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON]);

  for (const tool of ROUTE_SEARCHES) {
    for (const name of ["min_transfer_minutes", "max_transfer_minutes"]) {
      for (const minutes of [-1, 721, 7.5, "15"]) {
        const answer = await askOverMcp(feed, tool, {
          ...ALFA_TO_ZETA,
          [name]: minutes,
        });

        assert.equal(answer.refused, true, `${tool} ${name}: ${minutes}`);
      }
    }
  }
});

test("no time to change and a wait of half a day are the widest that can be asked for", async () => {
  const feed = buildFeed([TO_THE_HUB, THE_SAME_MINUTE]);

  for (const tool of ROUTE_SEARCHES) {
    const answer = await askOverMcp(feed, tool, {
      ...ALFA_TO_ZETA,
      min_transfer_minutes: 0,
      max_transfer_minutes: 720,
    });

    assert.deepEqual(waitsIn(answer), [0], tool);
  }
});

const FROM_ALFA_IN_THREE_HOURS = {
  from: "Alfa",
  date: TUE,
  within_minutes: 180,
  max_transfers: 1,
} as const;

test("find_reachable_stations takes min_transfer_minutes", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);

  const usual = await askOverMcp(
    feed,
    "find_reachable_stations",
    FROM_ALFA_IN_THREE_HOURS,
  );
  const unhurried = await askOverMcp(feed, "find_reachable_stations", {
    ...FROM_ALFA_IN_THREE_HOURS,
    min_transfer_minutes: 45,
  });

  assert.deepEqual([usual.body.found, unhurried.body.found], [2, 1]);
});

test("render_reachable_map takes min_transfer_minutes", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON, FORTY_MINUTES_ON]);
  const drawn = async (question: Readonly<Record<string, unknown>>) => {
    const answer = await askOverMcp(feed, "render_reachable_map", question);
    assert.equal(answer.refused, false);
    return (answer.body.summary as Readonly<{ reachable: number }>).reachable;
  };

  assert.deepEqual(
    [
      await drawn(FROM_ALFA_IN_THREE_HOURS),
      await drawn({ ...FROM_ALFA_IN_THREE_HOURS, min_transfer_minutes: 45 }),
    ],
    [2, 1],
  );
});

test("the reachability tools refuse a time to change outside 0 to 720 minutes", async () => {
  const feed = buildFeed([TO_THE_HUB, SEVEN_MINUTES_ON]);

  for (const tool of ["find_reachable_stations", "render_reachable_map"]) {
    for (const minutes of [-1, 721, 7.5]) {
      const answer = await askOverMcp(feed, tool, {
        ...FROM_ALFA_IN_THREE_HOURS,
        min_transfer_minutes: minutes,
      });

      assert.equal(answer.refused, true, `${tool}: ${minutes}`);
    }
  }
});
