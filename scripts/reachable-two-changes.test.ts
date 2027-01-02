// Offline checks for stations reached with two changes: when the search for
// reachable stations names one, which way to it is kept, and what the map
// and a client see of it. Each scenario is a hand-built feed small enough to
// work out on paper; the last part sets the search against a plain
// enumeration on random feeds.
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
import { findReachableStations } from "../src/use-cases/find-reachable-stations.js";
import { renderReachableMap } from "../src/use-cases/render-reachable-map.js";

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
  fixture: FixtureTrain,
): FixtureTrain => ({ ...fixture, runsOn });

// A train runs on exactly the days it names, and the departures of a
// station are kept in the order the trains are given.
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
      agencyId: "Fixture Rail",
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
        stopLat: 48 + stopsById.size / 10,
        stopLon: 17 + stopsById.size / 10,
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
        "Fixture Rail",
        {
          agencyId: "Fixture Rail",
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

const FROM_ALFA = {
  from: "Alfa",
  date: TUE,
  departureAfter: "00:00",
  withinMinutes: 180,
  maxTransfers: 2,
  minTransferMinutes: 5,
} as const;

type Question = Partial<Parameters<typeof renderReachableMap>[1]>;

// A reached station the way a traveller would put it: how long it takes,
// when one is there, and where the trains are changed on the way.
type Reached = Readonly<{
  station: string;
  minutes: number;
  arrives: string;
  changingAt: ReadonlyArray<string>;
}>;

function reached(feed: GtfsIndex, question: Question): ReadonlyArray<Reached> {
  const result = findReachableStations(feed, {
    ...FROM_ALFA,
    ...question,
    offset: 0,
    limit: 200,
  });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result.stations.map((station) => ({
    station: station.stopName,
    minutes: station.durationMinutes,
    arrives: station.arrivalTime,
    changingAt:
      "viaTransfers" in station
        ? station.viaTransfers
        : station.viaTransfer === null
          ? []
          : [station.viaTransfer],
  }));
}

// What the list says of one station, or nothing when it is not reached.
const reachedAt = (
  feed: GtfsIndex,
  station: string,
  question: Question,
): Reached | undefined =>
  reached(feed, question).find((row) => row.station === station);

// Three trains end to end: ten minutes to change at Beta, fifteen at Gama.
const FIRST = daily("Os 1", ["Alfa", "08:00"], ["Beta", "08:30"]);
const MIDDLE = daily("R 2", ["Beta", "08:40"], ["Gama", "09:30"]);
const LAST = daily("Os 3", ["Gama", "09:45"], ["Zeta", "10:15"]);
const CHAIN = [FIRST, MIDDLE, LAST];

const BETA: Reached = {
  station: "Beta",
  minutes: 30,
  arrives: "08:30",
  changingAt: [],
};
const GAMA: Reached = {
  station: "Gama",
  minutes: 90,
  arrives: "09:30",
  changingAt: ["Beta"],
};
const ZETA_BY_THE_CHAIN: Reached = {
  station: "Zeta",
  minutes: 135,
  arrives: "10:15",
  changingAt: ["Beta", "Gama"],
};

// ─── What reaching a station with two changes is ─────────────────────────────

test("a station two changes away is reached, both changes named in order", () => {
  assert.deepEqual(reached(buildFeed(CHAIN), {}), [
    BETA,
    GAMA,
    ZETA_BY_THE_CHAIN,
  ]);
});

test("a station two changes away is not reached with fewer changes allowed", () => {
  const feed = buildFeed(CHAIN);

  assert.deepEqual(reached(feed, { maxTransfers: 1 }), [BETA, GAMA]);
  assert.deepEqual(reached(feed, { maxTransfers: 0 }), [BETA]);
});

test("the two changes are named in a list of their own, a single one as before", () => {
  const result = findReachableStations(buildFeed(CHAIN), {
    ...FROM_ALFA,
    offset: 0,
    limit: 200,
  });
  assert(result.status === "ok");

  assert.deepEqual(result.stations, [
    {
      stopId: "beta",
      stopName: "Beta",
      durationMinutes: 30,
      arrivalTime: "08:30",
      viaTransfer: null,
    },
    {
      stopId: "gama",
      stopName: "Gama",
      durationMinutes: 90,
      arrivalTime: "09:30",
      viaTransfer: "Beta",
    },
    {
      stopId: "zeta",
      stopName: "Zeta",
      durationMinutes: 135,
      arrivalTime: "10:15",
      viaTransfers: ["Beta", "Gama"],
    },
  ]);
});

test("the answer says how many changes were allowed", () => {
  const result = findReachableStations(buildFeed(CHAIN), {
    ...FROM_ALFA,
    offset: 0,
    limit: 200,
  });
  assert(result.status === "ok");

  assert.equal(result.maxTransfers, 2);
});

test("the station set out from is not among those reached", () => {
  const feed = buildFeed([
    FIRST,
    MIDDLE,
    daily("Os 3", ["Gama", "09:45"], ["Alfa", "10:15"], ["Zeta", "10:45"]),
  ]);

  assert.deepEqual(
    reached(feed, {}).map((row) => row.station),
    ["Beta", "Zeta", "Gama"],
  );
});

// ─── The time to change ──────────────────────────────────────────────────────

// Twenty minutes to change at Beta, five at Gama.
const SLOW_MIDDLE = daily("R 4", ["Beta", "08:50"], ["Gama", "09:40"]);
const GAMA_LATER: Reached = { ...GAMA, minutes: 100, arrives: "09:40" };

test("the second change is made in exactly the time asked for", () => {
  const feed = buildFeed([FIRST, SLOW_MIDDLE, LAST]);

  assert.deepEqual(reached(feed, { minTransferMinutes: 5 }), [
    BETA,
    GAMA_LATER,
    ZETA_BY_THE_CHAIN,
  ]);
});

test("a second change shorter than asked for is not made", () => {
  const feed = buildFeed([FIRST, SLOW_MIDDLE, LAST]);

  assert.deepEqual(reached(feed, { minTransferMinutes: 6 }), [
    BETA,
    GAMA_LATER,
  ]);
});

test("a first change shorter than asked for leaves nothing beyond it", () => {
  assert.deepEqual(reached(buildFeed(CHAIN), { minTransferMinutes: 11 }), [
    BETA,
  ]);
});

test("a later third train is taken when the first leaves too soon", () => {
  const feed = buildFeed([
    FIRST,
    SLOW_MIDDLE,
    LAST,
    daily("Os 5", ["Gama", "10:00"], ["Zeta", "10:30"]),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", { minTransferMinutes: 6 }), {
    station: "Zeta",
    minutes: 150,
    arrives: "10:30",
    changingAt: ["Beta", "Gama"],
  });
});

test("the third train is caught from the earliest arrival at the second change", () => {
  // Only the faster of the two middle trains is at Gama in time for Os 3.
  const slowerMiddle = daily("Os 6", ["Beta", "08:35"], ["Gama", "09:50"]);

  for (const trains of [
    [FIRST, MIDDLE, slowerMiddle, LAST],
    [FIRST, slowerMiddle, MIDDLE, LAST],
  ]) {
    assert.deepEqual(
      reachedAt(buildFeed(trains), "Zeta", {}),
      ZETA_BY_THE_CHAIN,
    );
  }
});

test("the second change is not made at the station set out from", () => {
  // Out to Beta and back to Alfa in time for the first train of the next
  // day, which is not one to set out on when asked about this day.
  const feed = buildFeed([
    daily("Os 1", ["Alfa", "22:00"], ["Beta", "22:30"]),
    daily("Os 2", ["Beta", "22:40"], ["Alfa", "23:10"]),
    daily("Os 3", ["Alfa", "00:20"], ["Zeta", "00:50"]),
  ]);

  assert.deepEqual(
    reached(feed, { departureAfter: "21:00", withinMinutes: 240 }),
    [{ station: "Beta", minutes: 30, arrives: "22:30", changingAt: [] }],
  );
});

// ─── Which way to a station is kept ──────────────────────────────────────────

test("two changes are named when they get there sooner than a direct train", () => {
  const feed = buildFeed([
    ...CHAIN,
    daily("Os 7", ["Alfa", "08:00"], ["Zeta", "10:30"]),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", {}), ZETA_BY_THE_CHAIN);
});

test("two changes are named when they get there sooner than one change", () => {
  const feed = buildFeed([
    ...CHAIN,
    daily("Os 8", ["Alfa", "08:00"], ["Hub", "09:00"]),
    daily("Os 9", ["Hub", "09:10"], ["Zeta", "10:20"]),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", {}), ZETA_BY_THE_CHAIN);
});

test("a direct train that takes as long is named instead of two changes", () => {
  const direct = {
    station: "Zeta",
    minutes: 135,
    arrives: "14:15",
    changingAt: [],
  };
  const laterDirect = daily("Os 7", ["Alfa", "12:00"], ["Zeta", "14:15"]);

  // Whichever of the two the feed holds first.
  assert.deepEqual(
    reachedAt(buildFeed([...CHAIN, laterDirect]), "Zeta", {}),
    direct,
  );
  assert.deepEqual(
    reachedAt(buildFeed([laterDirect, ...CHAIN]), "Zeta", {}),
    direct,
  );
});

test("one change that takes as long is named instead of two changes", () => {
  const withOneChange = {
    station: "Zeta",
    minutes: 135,
    arrives: "14:15",
    changingAt: ["Hub"],
  };
  const laterWithOneChange = [
    daily("Os 8", ["Alfa", "12:00"], ["Hub", "13:00"]),
    daily("Os 9", ["Hub", "13:10"], ["Zeta", "14:15"]),
  ];

  assert.deepEqual(
    reachedAt(buildFeed([...CHAIN, ...laterWithOneChange]), "Zeta", {}),
    withOneChange,
  );
  assert.deepEqual(
    reachedAt(buildFeed([...laterWithOneChange, ...CHAIN]), "Zeta", {}),
    withOneChange,
  );
});

test("a train ridden through a station is not changed for itself there", () => {
  // The middle train goes on to Zeta: that is one change, at Beta.
  const feed = buildFeed([
    FIRST,
    daily(
      "R 2",
      ["Beta", "08:40"],
      ["Gama", "09:30", "09:40"],
      ["Zeta", "10:15"],
    ),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", {}), {
    station: "Zeta",
    minutes: 135,
    arrives: "10:15",
    changingAt: ["Beta"],
  });
});

test("of two ways with two changes the one that takes less time is kept", () => {
  const feed = buildFeed([
    ...CHAIN,
    daily("Os 11", ["Alfa", "12:00"], ["Delta", "12:30"]),
    daily("R 12", ["Delta", "12:40"], ["Eta", "13:20"]),
    daily("Os 13", ["Eta", "13:30"], ["Zeta", "14:00"]),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", {}), {
    station: "Zeta",
    minutes: 120,
    arrives: "14:00",
    changingAt: ["Delta", "Eta"],
  });
});

// ─── The time allowed ────────────────────────────────────────────────────────

test("a station exactly the time allowed away is reached", () => {
  assert.deepEqual(
    reachedAt(buildFeed(CHAIN), "Zeta", { withinMinutes: 135 }),
    ZETA_BY_THE_CHAIN,
  );
});

test("a station a minute further than the time allowed is not reached", () => {
  assert.equal(
    reachedAt(buildFeed(CHAIN), "Zeta", { withinMinutes: 134 }),
    undefined,
  );
});

test("a third train leaving as the time allowed runs out is not taken", () => {
  // The last train is at Zeta the minute it leaves Gama, the way the feed
  // writes two stations less than a minute apart.
  const feed = buildFeed([
    FIRST,
    MIDDLE,
    daily("Os 3", ["Gama", "10:15"], ["Zeta", "10:15"]),
  ]);

  assert.equal(reachedAt(feed, "Zeta", { withinMinutes: 135 }), undefined);
  assert.deepEqual(
    reachedAt(feed, "Zeta", { withinMinutes: 136 }),
    ZETA_BY_THE_CHAIN,
  );
});

// ─── Across midnight ─────────────────────────────────────────────────────────

const EVENING_FIRST = daily("Os 1", ["Alfa", "22:00"], ["Beta", "22:30"]);
const EVENING_MIDDLE = daily("R 2", ["Beta", "22:40"], ["Gama", "23:30"]);
const AFTER_MIDNIGHT = daily("Os 3", ["Gama", "00:10"], ["Zeta", "00:40"]);
const LATE = { departureAfter: "21:00", withinMinutes: 240 } as const;

test("the third train can be one of the day after", () => {
  const feed = buildFeed([
    EVENING_FIRST,
    EVENING_MIDDLE,
    onlyOn([WED], AFTER_MIDNIGHT),
  ]);
  const result = findReachableStations(feed, {
    ...FROM_ALFA,
    ...LATE,
    offset: 0,
    limit: 200,
  });
  assert(result.status === "ok");

  assert.deepEqual(result.stations.at(-1), {
    stopId: "zeta",
    stopName: "Zeta",
    durationMinutes: 160,
    arrivalTime: "24:40",
    arrivalDateTime: "2026-03-11T00:40",
    viaTransfers: ["Beta", "Gama"],
  });
});

test("a third train that does not run the day after is not taken", () => {
  const feed = buildFeed([
    EVENING_FIRST,
    EVENING_MIDDLE,
    onlyOn([MON, TUE, THU], AFTER_MIDNIGHT),
  ]);

  assert.equal(reachedAt(feed, "Zeta", LATE), undefined);
});

test("a third train written past midnight in the day's own timetable is taken", () => {
  const feed = buildFeed([
    EVENING_FIRST,
    EVENING_MIDDLE,
    onlyOn([TUE], daily("Os 3", ["Gama", "24:10"], ["Zeta", "24:40"])),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", LATE), {
    station: "Zeta",
    minutes: 160,
    arrives: "24:40",
    changingAt: ["Beta", "Gama"],
  });
});

test("after a first train of the day before, the other two are of the day", () => {
  const feed = buildFeed([
    onlyOn([MON], daily("Os 1", ["Alfa", "24:10"], ["Beta", "24:40"])),
    onlyOn([TUE], daily("R 2", ["Beta", "00:50"], ["Gama", "01:30"])),
    onlyOn([TUE], daily("Os 3", ["Gama", "01:40"], ["Zeta", "02:10"])),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", {}), {
    station: "Zeta",
    minutes: 120,
    arrives: "02:10",
    changingAt: ["Beta", "Gama"],
  });
});

test("a third train of the day before, written past midnight, is taken", () => {
  const feed = buildFeed([
    onlyOn([TUE], daily("Os 1", ["Alfa", "00:10"], ["Beta", "00:40"])),
    onlyOn([TUE], daily("R 2", ["Beta", "00:50"], ["Gama", "01:30"])),
    onlyOn([MON], daily("Os 3", ["Gama", "25:40"], ["Zeta", "26:10"])),
  ]);

  assert.deepEqual(reachedAt(feed, "Zeta", {}), {
    station: "Zeta",
    minutes: 120,
    arrives: "02:10",
    changingAt: ["Beta", "Gama"],
  });
});

// ─── The map ─────────────────────────────────────────────────────────────────

function drawn(feed: GtfsIndex, question: Question) {
  const result = renderReachableMap(feed, { ...FROM_ALFA, ...question });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") throw new Error("unreachable");
  return result;
}

test("the map draws the stations two changes away", () => {
  const feed = buildFeed(CHAIN);

  assert.deepEqual(drawn(feed, {}).summary, {
    reachable: 3,
    withinMinutes: 180,
    maxTransfers: 2,
    plotted: 3,
    unplottable: 0,
  });
  assert.equal(drawn(feed, { maxTransfers: 1 }).summary.reachable, 2);
});

test("a dot of the map names both changes", () => {
  const { svg } = drawn(buildFeed(CHAIN), {});

  assert.ok(svg.includes("<title>◇ Zeta · 135 min · via Beta, Gama</title>"));
  assert.ok(svg.includes("<title>◇ Gama · 90 min · via Beta</title>"));
  assert.ok(svg.includes("<title>● Beta · 30 min</title>"));
});

test("the map says how many changes it allowed", () => {
  const feed = buildFeed(CHAIN);
  const line = (maxTransfers: 0 | 1 | 2, stations: number) =>
    `2026-03-10 · within 180 min · ${
      ["direct only", "up to 1 transfer", "up to 2 transfers"][maxTransfers]
    } · ${stations} stations plotted`;

  assert.ok(drawn(feed, {}).svg.includes(line(2, 3)));
  assert.ok(drawn(feed, { maxTransfers: 1 }).svg.includes(line(1, 2)));
  assert.ok(drawn(feed, { maxTransfers: 0 }).svg.includes(line(0, 1)));
});

// ─── As a client meets it ────────────────────────────────────────────────────

type ToolAnswer = Readonly<{ refused: boolean; text: string }>;

// The server as a client meets it: its own checks of the question included.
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
  const client = new Client({ name: "reachable-two-changes", version: "0" });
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

const OVER_MCP = { from: "Alfa", date: TUE, within_minutes: 180 };
const REACHABILITY_TOOLS = ["find_reachable_stations", "render_reachable_map"];

test("a client asking for two changes gets the stations two changes away", async () => {
  const answer = await ask(buildFeed(CHAIN), "find_reachable_stations", {
    ...OVER_MCP,
    max_transfers: 2,
  });

  assert.equal(answer.refused, false);
  const body = JSON.parse(answer.text) as {
    maxTransfers: number;
    found: number;
    stations: ReadonlyArray<unknown>;
  };
  assert.equal(body.maxTransfers, 2);
  assert.equal(body.found, 3);
  assert.deepEqual(body.stations.at(-1), {
    stopId: "zeta",
    stopName: "Zeta",
    durationMinutes: 135,
    arrivalTime: "10:15",
    viaTransfers: ["Beta", "Gama"],
  });
});

test("a client that says nothing of changes still gets direct trains only", async () => {
  const answer = await ask(buildFeed(CHAIN), "find_reachable_stations", OVER_MCP);

  const body = JSON.parse(answer.text) as {
    maxTransfers: number;
    stations: ReadonlyArray<{ stopName: string }>;
  };
  assert.equal(body.maxTransfers, 0);
  assert.deepEqual(
    body.stations.map((station) => station.stopName),
    ["Beta"],
  );
});

test("the map a client asks for with two changes allows two", async () => {
  const answer = await ask(buildFeed(CHAIN), "render_reachable_map", {
    ...OVER_MCP,
    max_transfers: 2,
  });

  assert.equal(answer.refused, false);
  assert.ok(answer.text.includes("up to 2 transfers"), answer.text);
  assert.ok(answer.text.includes("via Beta, Gama"), answer.text);
});

test("the map a client asks for without a word of changes draws direct trains only", async () => {
  const answer = await ask(buildFeed(CHAIN), "render_reachable_map", OVER_MCP);

  assert.equal(answer.refused, false);
  assert.ok(
    answer.text.includes("direct only · 1 stations plotted"),
    answer.text,
  );
});

test("more than two changes are refused, with the choices there are", async () => {
  for (const tool of REACHABILITY_TOOLS) {
    const answer = await ask(buildFeed(CHAIN), tool, {
      ...OVER_MCP,
      max_transfers: 3,
    });

    assert.equal(answer.refused, true, tool);
    assert.ok(
      answer.text.endsWith("expected one of 0|1|2 at max_transfers"),
      answer.text,
    );
  }
});

test("the tools say that two changes can be asked for and how they are named", async () => {
  const tools = await overMcp(buildFeed(CHAIN), async (client) =>
    (await client.listTools()).tools,
  );

  for (const name of REACHABILITY_TOOLS) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    const inputs = tool.inputSchema.properties as Record<
      string,
      { enum?: ReadonlyArray<number>; description?: string }
    >;
    assert.deepEqual(inputs.max_transfers?.enum, [0, 1, 2], name);
    assert.ok(
      inputs.max_transfers?.description?.includes("2 = allow two"),
      inputs.max_transfers?.description,
    );
    assert.ok(
      inputs.min_transfer_minutes?.description?.endsWith(
        "Only matters with max_transfers of 1 or 2.",
      ),
      inputs.min_transfer_minutes?.description,
    );
  }

  const search = tools.find(
    (candidate) => candidate.name === "find_reachable_stations",
  );
  assert.ok(search?.description?.includes("`viaTransfers`"));
  assert.ok(search?.description?.includes("Direct-only by default"));
});

// ─── Against a plain enumeration ─────────────────────────────────────────────

// The search looks for a third train only from the earliest arrival at each
// station its first two trains get to, and never asks whether the third is
// one of those two over again. Here every three trains are tried one after
// another on feeds made by chance, each told apart by its number, and both
// have to come to the same stations, times and changes.
const STATIONS = [
  "Alfa",
  "Beta",
  "Gama",
  "Delta",
  "Epsilon",
  "Zeta",
  "Eta",
  "Theta",
  "Iota",
  "Kappa",
  "Lambda",
  "Sigma",
];
const DAY = 24 * 60;

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

type PlainCall = Readonly<{ stop: string; arrives: number; leaves: number }>;
type PlainTrain = Readonly<{
  number: string;
  // Whether it runs the day before the date asked about, on it, the day after.
  runs: readonly [boolean, boolean, boolean];
  calls: ReadonlyArray<PlainCall>;
}>;

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

// Trains round the clock, so that some run past midnight and the days
// either side of the date matter.
function feedByChance(random: () => number): ReadonlyArray<PlainTrain> {
  const pick = (count: number) => Math.floor(random() * count);
  return Array.from({ length: 70 }, (_, index) => {
    const unused = [...STATIONS];
    const stops = Array.from({ length: 2 + pick(3) }, () => {
      const [stop] = unused.splice(pick(unused.length), 1);
      if (stop === undefined) throw new Error("more stops than stations");
      return stop;
    });
    let minute = pick(DAY);
    return {
      number: `Os ${index + 1}`,
      runs: [pick(4) > 0, pick(4) > 0, pick(4) > 0],
      calls: stops.map((stop) => {
        const arrives = (minute += 6 + pick(30));
        const leaves = (minute += pick(4));
        return { stop, arrives, leaves };
      }),
    };
  });
}

function asFeed(trains: ReadonlyArray<PlainTrain>): GtfsIndex {
  return buildFeed(
    trains.map((train) => ({
      number: train.number,
      runsOn: [MON, TUE, WED].filter((_, day) => train.runs[day]),
      calls: train.calls.map(
        (call) => [call.stop, clock(call.arrives), clock(call.leaves)] as const,
      ),
    })),
  );
}

type PlainQuestion = Readonly<{
  from: string;
  after: number;
  within: number;
  minWait: number;
}>;

// A way to a station: how long it takes, when it is there, where the
// trains are changed.
type PlainWay = Readonly<{
  minutes: number;
  arrives: number;
  changingAt: ReadonlyArray<string>;
}>;

// Every way to every station on one, two or three trains, by the rules the
// tool states: the first train is one of the date or of the day before and
// leaves no sooner than asked; each change takes at least the time asked
// for; every train leaves before the time allowed runs out and the last one
// arrives within it; the station set out from is neither changed at nor
// arrived at.
function waysByEnumeration(
  trains: ReadonlyArray<PlainTrain>,
  question: PlainQuestion,
): ReadonlyMap<string, ReadonlyArray<PlainWay>> {
  const ways = new Map<string, PlainWay[]>();
  const runsOf = (days: ReadonlyArray<number>) =>
    trains.flatMap((train) =>
      days
        .filter((day) => train.runs[day + 1])
        .map((day) => ({ train, shift: day * DAY })),
    );
  const firstRuns = runsOf([-1, 0]);
  const laterRuns = runsOf([-1, 0, 1]);

  for (const first of firstRuns) {
    for (const [at, boarded] of first.train.calls.entries()) {
      if (boarded.stop !== question.from) continue;
      const leaves = boarded.leaves + first.shift;
      if (leaves < question.after) continue;
      const end = leaves + question.within;

      // Where a ride begun at one call of a train gets to, and when.
      const rides = (
        run: (typeof laterRuns)[number],
        from: number,
      ): ReadonlyArray<Readonly<{ stop: string; arrives: number }>> =>
        run.train.calls
          .slice(from + 1)
          .map((call) => ({ stop: call.stop, arrives: call.arrives + run.shift }))
          .filter(
            (call) =>
              call.stop !== question.from &&
              call.arrives > leaves &&
              call.arrives <= end,
          );
      // The trains other than those already ridden that can be boarded at
      // a station after arriving there.
      const boardable = (
        stop: string,
        arrives: number,
        ridden: ReadonlyArray<string>,
      ) =>
        laterRuns.flatMap((run) =>
          ridden.includes(run.train.number)
            ? []
            : run.train.calls.flatMap((call, index) =>
                call.stop === stop &&
                call.leaves + run.shift - arrives >= question.minWait &&
                call.leaves + run.shift < end
                  ? [{ run, index }]
                  : [],
              ),
        );
      const note = (
        stop: string,
        arrives: number,
        changingAt: ReadonlyArray<string>,
      ) => {
        const known = ways.get(stop) ?? [];
        known.push({ minutes: arrives - leaves, arrives, changingAt });
        ways.set(stop, known);
      };

      for (const one of rides(first, at)) {
        note(one.stop, one.arrives, []);
        if (one.arrives >= end) continue;
        for (const second of boardable(one.stop, one.arrives, [
          first.train.number,
        ])) {
          for (const two of rides(second.run, second.index)) {
            note(two.stop, two.arrives, [one.stop]);
            for (const third of boardable(two.stop, two.arrives, [
              first.train.number,
              second.run.train.number,
            ])) {
              for (const three of rides(third.run, third.index)) {
                note(three.stop, three.arrives, [one.stop, two.stop]);
              }
            }
          }
        }
      }
    }
  }
  return ways;
}

test("on feeds made by chance the search reaches what trying every three trains reaches", () => {
  let questions = 0;
  let withTwoChanges = 0;
  let pastMidnight = 0;

  for (let seed = 1; seed <= 12; seed += 1) {
    const random = seeded(seed);
    const trains = feedByChance(random);
    const feed = asFeed(trains);

    for (const from of STATIONS) {
      for (const after of [0, 9 * 60, 21 * 60]) {
        for (const [within, minWait] of [
          [60, 5],
          [150, 0],
          [240, 12],
          [480, 5],
        ] as const) {
          const question = { from, after, within, minWait };
          const label = `seed ${seed}, ${JSON.stringify(question)}`;
          const ways = waysByEnumeration(trains, question);
          const found = reached(feed, {
            from,
            departureAfter: clock(after),
            withinMinutes: within,
            minTransferMinutes: minWait,
          });
          questions += 1;

          assert.deepEqual(
            found.map((row) => row.station).sort(),
            [...ways.keys()].sort(),
            label,
          );
          for (const row of found) {
            const to = ways.get(row.station) ?? [];
            const fewest = (changes: number) =>
              Math.min(
                ...to
                  .filter((way) => way.changingAt.length <= changes)
                  .map((way) => way.minutes),
              );
            const where = `${label}, to ${row.station}`;

            // The shortest time of all, and two changes only where they
            // beat every way with fewer.
            assert.equal(row.minutes, fewest(2), where);
            assert.equal(row.changingAt.length === 2, fewest(2) < fewest(1), where);
            // The way named is one of those that take that long.
            assert.ok(
              to.some(
                (way) =>
                  way.minutes === row.minutes &&
                  clock(way.arrives) === row.arrives &&
                  way.changingAt.join() === row.changingAt.join(),
              ),
              `${where}: ${JSON.stringify(row)}`,
            );

            if (row.changingAt.length === 2) withTwoChanges += 1;
            if (row.arrives >= "24:00") pastMidnight += 1;
          }
        }
      }
    }
  }

  // Enough of what is being checked turned up to call it checked.
  assert.equal(questions, 12 * STATIONS.length * 3 * 4);
  assert.ok(withTwoChanges > 500, `${withTwoChanges} with two changes`);
  assert.ok(pastMidnight > 1000, `${pastMidnight} past midnight`);
});
