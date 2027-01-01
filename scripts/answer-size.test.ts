// Offline checks for how much a client has to read: an answer carries no
// layout, says what a booking link is worth once instead of in every train,
// and holds as few journeys as the question asks for. One hand-built feed,
// asked the way a client asks: through the server.
import test, { after } from "node:test";
import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMcpServer } from "../src/adapters/mcp-server.js";
import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Route } from "../src/entities/route.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";

// A Monday.
const DAY = "2026-03-09";

type Call = readonly [stopName: string, minutes: number];
type FixtureTrain = Readonly<{ number: string; calls: ReadonlyArray<Call> }>;

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1);

// 25 direct trains Alfa → Beta and 25 journeys Gama → Delta with ten
// minutes to change at Hub, each half an hour apart from 05:00: five more
// than one answer holds.
const DEPARTS = (n: number) => 5 * 60 + 30 * (n - 1);
const TRAINS: ReadonlyArray<FixtureTrain> = [
  ...numbered(25).map((n) => ({
    number: `Os ${n}`,
    calls: [
      ["Alfa", DEPARTS(n)],
      ["Beta", DEPARTS(n) + 40],
    ] as const,
  })),
  ...numbered(25).map((n) => ({
    number: `R ${n}`,
    calls: [
      ["Gama", DEPARTS(n)],
      ["Hub", DEPARTS(n) + 20],
    ] as const,
  })),
  ...numbered(25).map((n) => ({
    number: `Ex ${n}`,
    calls: [
      ["Hub", DEPARTS(n) + 30],
      ["Delta", DEPARTS(n) + 50],
    ] as const,
  })),
];

// The stations lie a few kilometres apart on one line running east.
const STATION_NAMES = ["Alfa", "Beta", "Gama", "Hub", "Delta"] as const;
const longitudeOf = (stopName: string) =>
  17 + 0.05 * STATION_NAMES.findIndex((name) => name === stopName);

// Each category of train runs under its own operator, so every booking site
// there is gets linked to.
const OPERATORS = [
  { agencyId: "0", agencyName: "Fixture Rail", category: "Os" },
  { agencyId: "1", agencyName: "Fixture Jet", category: "R" },
  { agencyId: "2", agencyName: "Fixture Express", category: "Ex" },
] as const;
const agencyIdOf = (trainNumber: string) =>
  OPERATORS.find(({ category }) => trainNumber.startsWith(`${category} `))
    ?.agencyId ?? "";

// A train's category is the first word of its number, as in the real feed.
// The timetable runs every day for years, so the one tool that asks for
// "now" finds the feed in force whenever these checks run.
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
      agencyId: agencyIdOf(fixture.number),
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
      stopsById.set(stopTime.stopId, {
        stopId: stopTime.stopId,
        stopName,
        stopLat: 48,
        stopLon: longitudeOf(stopName),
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
      OPERATORS.map(({ agencyId, agencyName }) => [
        agencyId,
        { agencyId, agencyName, agencyUrl: "", agencyTimezone: "Europe/Bratislava" },
      ]),
    ),
    stopTimesByTrip,
    stopTimesByStop,
    servicesById: new Map([
      [
        "daily",
        {
          serviceId: "daily",
          weekly: [true, true, true, true, true, true, true],
          startDate: "20260101",
          endDate: "20991231",
          dateExceptions: new Map(),
        },
      ],
    ]),
    lineSectionsByTrip: new Map(),
    feedVersion: "fixture",
    feedStartDate: "20260101",
    feedEndDate: "20991231",
  };
}

// ─── The server as a client meets it ─────────────────────────────────────────

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
const server = createMcpServer(() => ({
  gtfs: buildFeed(TRAINS),
  source: "fixture",
  downloadedAt: new Date(),
  lastRefreshFailure: null,
}));
await server.connect(serverSide);
const client = new Client({ name: "answer-size-test", version: "0" });
await client.connect(clientSide);
after(() => client.close());

type Question = Readonly<Record<string, unknown>>;
type Body = Readonly<Record<string, unknown>>;
type Block = Readonly<{ type: string; text?: string }>;

// What comes back for a question: whether it was refused, the blocks of the
// answer, and its text exactly as the client receives it.
async function ask(tool: string, question: Question) {
  const result = await client.callTool({ name: tool, arguments: question });
  const blocks = result.content as ReadonlyArray<Block>;
  const text = blocks.find((block) => block.type === "text")?.text ?? "";
  return { refused: result.isError === true, blocks, text };
}

// The answer to a question the server accepts, read as a client reads it.
async function answerTo(tool: string, question: Question): Promise<Body> {
  const { refused, text } = await ask(tool, question);
  assert.equal(refused, false, `${tool} refused: ${text}`);
  return JSON.parse(text);
}

const ALFA_TO_BETA = { from: "Alfa", to: "Beta", date: DAY } as const;
const GAMA_TO_DELTA = { from: "Gama", to: "Delta", date: DAY } as const;

// One question for every tool the server has.
const A_QUESTION_FOR: Readonly<Record<string, Question>> = {
  plan_trip: GAMA_TO_DELTA,
  find_connection: ALFA_TO_BETA,
  find_connection_with_transfer: GAMA_TO_DELTA,
  get_timetable: { station: "Alfa", date: DAY },
  find_trip_by_number: { train_number: "Os 1", date: DAY },
  find_stations_nearby: { lat: 48, lon: 17, radius_km: 50 },
  search_stations: { query: "a" },
  list_lines: {},
  export_connection_as_ics: { trip_id: "Os 1", date: DAY },
  get_feed_info: {},
  render_trip_route: { trip_id: "Os 1", date: DAY },
  render_service_calendar: { train_number: "Os 1", month: "2026-03" },
  render_timetable_chart: { station: "Alfa", date: DAY },
  next_departures_from: { station: "Alfa" },
  get_trip_geojson: { trip_id: "Os 1", date: DAY },
  compare_trips: { trip_ids: ["Os 1", "Os 2"], date: DAY },
  find_reachable_stations: { from: "Gama", date: DAY, max_transfers: 1 },
  render_trip_map: { trip_id: "Os 1", date: DAY },
  render_reachable_map: { from: "Gama", date: DAY, max_transfers: 1 },
  check_delay: { train_number: "Os 1" },
};

// Every question gets a full answer, so the text looked at is a real one.
// Three tools have none to give here: the fixture has no lines, the feed's
// description carries no status, and delays are a stub.
const STATUS_OTHER_THAN_OK: Readonly<Record<string, string | undefined>> = {
  list_lines: "no_match_network",
  get_feed_info: undefined,
  check_delay: "not_implemented",
};

// JSON with nothing in it but the data: no line breaks, no indentation.
const withoutLayout = (text: string) => JSON.stringify(JSON.parse(text));

// ─── Nothing in an answer is there for layout ────────────────────────────────

test("there is a question here for every tool the server has", async () => {
  const { tools } = await client.listTools();

  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    Object.keys(A_QUESTION_FOR).sort(),
  );
});

test("every tool's answer is JSON without line breaks or indentation", async () => {
  for (const [tool, question] of Object.entries(A_QUESTION_FOR)) {
    const { refused, text } = await ask(tool, question);

    assert.equal(refused, false, `${tool} refused: ${text}`);
    assert.equal(text, withoutLayout(text), `${tool} answers with layout`);
    assert.equal(
      JSON.parse(text).status,
      tool in STATUS_OTHER_THAN_OK ? STATUS_OTHER_THAN_OK[tool] : "ok",
      tool,
    );
  }
});

test("an answer without layout still says everything it did", async () => {
  const body = await answerTo("plan_trip", GAMA_TO_DELTA);
  const journeys = body.journeys as ReadonlyArray<Body>;
  const legs = journeys[0]?.legs as ReadonlyArray<Body>;

  assert.equal(body.status, "ok");
  assert.equal(journeys[0]?.changes, 1);
  assert.deepEqual(
    legs.map((leg) => [leg.trainNumber, leg.departureTime, leg.arrivalTime]),
    [
      ["R 1", "05:00", "05:20"],
      ["Ex 1", "05:30", "05:50"],
    ],
  );
});

test("a map is still sent as a picture, ahead of its text", async () => {
  const { blocks, text } = await ask(
    "render_trip_map",
    A_QUESTION_FOR.render_trip_map ?? {},
  );

  assert.deepEqual(
    blocks.map((block) => block.type),
    ["image", "text"],
  );
  assert.match(String(JSON.parse(text).svg), /^<svg/);
});

test("the feed's description read as a resource has no layout either", async () => {
  const { contents } = await client.readResource({ uri: "zssk://feed/info" });
  const resource = contents[0];
  const text = resource !== undefined && "text" in resource ? resource.text : "";

  assert.equal(JSON.parse(text).feedVersion, "fixture");
  assert.equal(text, withoutLayout(text));
});

// ─── What a booking link is worth is said once ───────────────────────────────

// Every booking link in an answer, however deep it sits.
function bookingLinksIn(value: unknown): ReadonlyArray<Body> {
  if (Array.isArray(value)) return value.flatMap(bookingLinksIn);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "booking" ? [inner as Body] : bookingLinksIn(inner),
  );
}

const TOOLS_WITH_BOOKING_LINKS = [
  "compare_trips",
  "find_connection",
  "find_connection_with_transfer",
  "find_trip_by_number",
  "plan_trip",
];

test("a booking link is an operator and an address, nothing more", async () => {
  const bookingSites = new Set<unknown>();
  for (const tool of TOOLS_WITH_BOOKING_LINKS) {
    const links = bookingLinksIn(
      await answerTo(tool, A_QUESTION_FOR[tool] ?? {}),
    );

    assert.notEqual(links.length, 0, `${tool} returns no booking link`);
    for (const link of links) {
      assert.deepEqual(Object.keys(link), ["provider", "url"], tool);
      bookingSites.add(link.provider);
    }
  }

  assert.deepEqual([...bookingSites].sort(), ["Leo Express", "RegioJet", "ZSSK"]);
});

test("a tool says what a booking link is worth exactly when its answers have one", async () => {
  const { tools } = await client.listTools();
  const explainsTheLink = tools
    .filter((tool) => /best-effort/i.test(tool.description ?? ""))
    .map((tool) => tool.name);
  const returnsALink: string[] = [];
  for (const [tool, question] of Object.entries(A_QUESTION_FOR)) {
    const links = bookingLinksIn(await answerTo(tool, question));
    if (links.length > 0) returnsALink.push(tool);
  }

  assert.deepEqual(returnsALink.sort(), TOOLS_WITH_BOOKING_LINKS);
  assert.deepEqual(explainsTheLink.sort(), TOOLS_WITH_BOOKING_LINKS);
});

// ─── A question can ask for fewer journeys ───────────────────────────────────

// The three route searches, each with a question that has 25 answers, and
// the name of the list in its answer.
const ROUTE_SEARCHES = [
  { tool: "plan_trip", list: "journeys", question: ALFA_TO_BETA },
  { tool: "plan_trip", list: "journeys", question: GAMA_TO_DELTA },
  { tool: "find_connection", list: "connections", question: ALFA_TO_BETA },
  {
    tool: "find_connection_with_transfer",
    list: "itineraries",
    question: GAMA_TO_DELTA,
  },
] as const;
type RouteSearch = (typeof ROUTE_SEARCHES)[number];

// One answer of a route search, as far as these checks look at it: what it
// says about the whole list, and each journey as the text spells it.
async function page(search: RouteSearch, asked: Question) {
  const body = await answerTo(search.tool, { ...search.question, ...asked });
  assert.equal(body.status, "ok");
  return {
    found: body.found,
    nextOffset: body.nextOffset as number | null,
    journeys: (body[search.list] as ReadonlyArray<unknown>).map((journey) =>
      JSON.stringify(journey),
    ),
  };
}

// The whole list, read in answers of the size asked for.
async function wholeList(search: RouteSearch, asked: Question) {
  const journeys: string[] = [];
  let answers = 0;
  for (let offset: number | null = 0; offset !== null; answers += 1) {
    const answer = await page(search, { ...asked, offset });
    journeys.push(...answer.journeys);
    offset = answer.nextOffset;
  }
  return { journeys, answers };
}

test("each route search takes a limit of 1 to 20 journeys, and may go without", async () => {
  const { tools } = await client.listTools();

  for (const name of new Set(ROUTE_SEARCHES.map((search) => search.tool))) {
    const schema = tools.find((tool) => tool.name === name)?.inputSchema;
    const limit = schema?.properties?.limit as Body | undefined;

    assert.equal(limit?.type, "integer", name);
    assert.equal(limit?.minimum, 1, name);
    assert.equal(limit?.maximum, 20, name);
    assert.equal(schema?.required?.includes("limit"), false, name);
  }
});

test("an answer holds 20 journeys when the question names no limit", async () => {
  for (const search of ROUTE_SEARCHES) {
    const answer = await page(search, {});

    assert.equal(answer.journeys.length, 20, search.tool);
    assert.equal(answer.found, 25, search.tool);
    assert.equal(answer.nextOffset, 20, search.tool);
  }
});

test("an answer holds as many journeys as asked for and says where the list goes on", async () => {
  for (const search of ROUTE_SEARCHES) {
    const usual = await page(search, {});
    const short = await page(search, { limit: 5 });

    assert.deepEqual(short.journeys, usual.journeys.slice(0, 5), search.tool);
    assert.equal(short.found, 25, search.tool);
    assert.equal(short.nextOffset, 5, search.tool);
  }
});

test("a single journey can be asked for", async () => {
  for (const search of ROUTE_SEARCHES) {
    const answer = await page(search, { limit: 1 });

    assert.equal(answer.journeys.length, 1, search.tool);
    assert.equal(answer.nextOffset, 1, search.tool);
  }
});

test("a limit of 20 is the answer a question without one gets", async () => {
  for (const search of ROUTE_SEARCHES) {
    const usual = await ask(search.tool, search.question);
    const twenty = await ask(search.tool, { ...search.question, limit: 20 });

    assert.equal(twenty.text, usual.text, search.tool);
  }
});

test("answers of any size put together are the whole list, each journey once", async () => {
  for (const search of ROUTE_SEARCHES) {
    const usual = await wholeList(search, {});

    assert.equal(usual.journeys.length, 25, search.tool);
    assert.equal(new Set(usual.journeys).size, 25, search.tool);
    for (const [limit, answers] of [
      [1, 25],
      [7, 4],
      [20, 2],
    ] as const) {
      const read = await wholeList(search, { limit });

      assert.deepEqual(read.journeys, usual.journeys, search.tool);
      assert.equal(read.answers, answers, `${search.tool}, ${limit} at a time`);
    }
  }
});

test("short answers follow the order asked for", async () => {
  for (const search of ROUTE_SEARCHES) {
    const latestFirst = { sort_by: "latest_departure" };
    const usual = await wholeList(search, latestFirst);
    const short = await wholeList(search, { ...latestFirst, limit: 7 });
    const earliestFirst = await wholeList(search, {});

    assert.deepEqual(short.journeys, usual.journeys, search.tool);
    assert.equal(short.answers, 4, search.tool);
    assert.notDeepEqual(usual.journeys, earliestFirst.journeys, search.tool);
  }
});

test("a short answer says the list goes on until it holds the last journey", async () => {
  for (const search of ROUTE_SEARCHES) {
    const oneLeft = await page(search, { offset: 19, limit: 5 });
    const exactlyTheRest = await page(search, { offset: 20, limit: 5 });
    const roomToSpare = await page(search, { offset: 20, limit: 10 });

    assert.equal(oneLeft.journeys.length, 5, search.tool);
    assert.equal(oneLeft.nextOffset, 24, search.tool);
    assert.equal(exactlyTheRest.journeys.length, 5, search.tool);
    assert.equal(exactlyTheRest.nextOffset, null, search.tool);
    assert.deepEqual(roomToSpare, exactlyTheRest, search.tool);
  }
});

test("a limit outside 1 to 20, or not a whole number, is refused", async () => {
  for (const search of ROUTE_SEARCHES) {
    for (const limit of [0, 21, -1, 2.5, "5"]) {
      const { refused, text } = await ask(search.tool, {
        ...search.question,
        limit,
      });

      assert.equal(refused, true, `${search.tool} took a limit of ${limit}`);
      assert.match(text, /limit/, search.tool);
    }
  }
});

test("five journeys are a fraction of the text twenty are", async () => {
  for (const search of ROUTE_SEARCHES) {
    const usual = await ask(search.tool, search.question);
    const short = await ask(search.tool, { ...search.question, limit: 5 });

    assert.ok(
      short.text.length * 3 < usual.text.length,
      `${search.tool}: ${short.text.length} of ${usual.text.length} bytes`,
    );
  }
});
