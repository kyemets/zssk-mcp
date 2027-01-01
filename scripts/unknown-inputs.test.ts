// Offline checks for an input a tool does not have: a misspelt name or one
// borrowed from another tool is refused, with the names that do exist,
// instead of being dropped and the question answered without it. One small
// hand-built feed, asked the way a client asks: through the server.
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

// Two trains from Alfa to Beta, an hour apart: enough for every tool to have
// a question it answers. The timetable runs every day for years, so the one
// tool that asks for "now" finds the feed in force whenever these checks run.
const TRAINS = [
  { number: "Os 1", departs: "08:00:00", arrives: "08:40:00" },
  { number: "Os 2", departs: "09:00:00", arrives: "09:40:00" },
] as const;
const STATIONS = [
  { stopId: "alfa", stopName: "Alfa", stopLon: 17 },
  { stopId: "beta", stopName: "Beta", stopLon: 17.05 },
] as const;

function buildFeed(): GtfsIndex {
  const tripsById = new Map<string, Trip>();
  const routesById = new Map<string, Route>();
  const stopTimesByTrip = new Map<string, StopTime[]>();
  const stopTimesByStop = new Map<string, StopTime[]>(
    STATIONS.map(({ stopId }) => [stopId, []]),
  );

  for (const { number, departs, arrives } of TRAINS) {
    routesById.set(number, {
      routeId: number,
      agencyId: "0",
      shortName: number,
      longName: "",
      type: "2",
      color: null,
      textColor: null,
    });
    tripsById.set(number, {
      tripId: number,
      routeId: number,
      serviceId: "daily",
      headsign: "Beta",
      shortName: number,
      directionId: "",
      wheelchairAccessible: 0,
    });
    const stopTimes: StopTime[] = [
      {
        tripId: number,
        stopId: "alfa",
        stopSequence: 1,
        arrivalTime: departs,
        departureTime: departs,
      },
      {
        tripId: number,
        stopId: "beta",
        stopSequence: 2,
        arrivalTime: arrives,
        departureTime: arrives,
      },
    ];
    stopTimesByTrip.set(number, stopTimes);
    for (const stopTime of stopTimes) {
      stopTimesByStop.get(stopTime.stopId)?.push(stopTime);
    }
  }

  return {
    stopsById: new Map(
      STATIONS.map((station): [string, Station] => [
        station.stopId,
        { ...station, stopLat: 48, platformCode: null, locationType: 0 },
      ]),
    ),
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
  gtfs: buildFeed(),
  source: "fixture",
  downloadedAt: new Date(),
  lastRefreshFailure: null,
}));
await server.connect(serverSide);
const client = new Client({ name: "unknown-inputs-test", version: "0" });
await client.connect(clientSide);
after(() => client.close());

type Question = Readonly<Record<string, unknown>>;

// What comes back for a question: whether it was refused, and the text of
// the answer or of the refusal exactly as the client receives it.
async function ask(tool: string, question: Question) {
  const result = await client.callTool({ name: tool, arguments: question });
  const blocks = result.content as ReadonlyArray<{ type: string; text?: string }>;
  const text = blocks.find((block) => block.type === "text")?.text ?? "";
  return { refused: result.isError === true, text };
}

const ALFA_TO_BETA = { from: "Alfa", to: "Beta", date: DAY } as const;

// One question for every tool the server has, with nothing in it the tool
// does not take.
const A_QUESTION_FOR: Readonly<Record<string, Question>> = {
  plan_trip: ALFA_TO_BETA,
  find_connection: ALFA_TO_BETA,
  find_connection_with_transfer: ALFA_TO_BETA,
  get_timetable: { station: "Alfa", date: DAY },
  find_trip_by_number: { train_number: "Os 1", date: DAY },
  find_stations_nearby: { lat: 48, lon: 17 },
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
  find_reachable_stations: { from: "Alfa", date: DAY },
  render_trip_map: { trip_id: "Os 1", date: DAY },
  render_reachable_map: { from: "Alfa", date: DAY },
  check_delay: { train_number: "Os 1" },
};
const TOOLS = Object.keys(A_QUESTION_FOR);

// The inputs each tool takes, as the tool list tells a client.
const { tools: toolList } = await client.listTools();
const INPUTS_OF = new Map(
  toolList.map((tool) => [
    tool.name,
    Object.keys(tool.inputSchema.properties ?? {}),
  ]),
);
const inputsOf = (tool: string) => INPUTS_OF.get(tool) ?? [];

// How a refusal reads for inputs a tool does not have: it names them, then
// the ones that can be sent instead.
const REFUSAL_OF = (tool: string) =>
  `MCP error -32602: Input validation error: Invalid arguments for tool ${tool}: `;
const noSuchInput = (tool: string, names: ReadonlyArray<string>) =>
  `No such input: ${names.map((name) => `\`${name}\``).join(", ")}. ` +
  (inputsOf(tool).length === 0
    ? "This tool takes no inputs."
    : `This tool takes: ${inputsOf(tool).join(", ")}.`);

// ─── What has not changed ────────────────────────────────────────────────────

test("there is a question here for every tool the server has", () => {
  assert.deepEqual([...INPUTS_OF.keys()].sort(), [...TOOLS].sort());
});

test("a question with nothing but the inputs a tool has is answered", async () => {
  for (const tool of TOOLS) {
    const { refused, text } = await ask(tool, A_QUESTION_FOR[tool] ?? {});

    assert.equal(refused, false, `${tool} refused: ${text}`);
  }
});

test("a tool without inputs is asked with no arguments at all", async () => {
  const result = await client.callTool({ name: "get_feed_info" });

  assert.notEqual(result.isError, true);
});

test("what is wrong with an input a tool has is said as it was", async () => {
  const noDate = await ask("plan_trip", { from: "Alfa", to: "Beta" });
  const noJourneys = await ask("plan_trip", { ...ALFA_TO_BETA, limit: 0 });

  assert.equal(
    noDate.text,
    REFUSAL_OF("plan_trip") +
      "Invalid input: expected string, received undefined at date",
  );
  assert.equal(
    noJourneys.text,
    REFUSAL_OF("plan_trip") + "Too small: expected number to be >=1 at limit",
  );
});

// ─── An input a tool does not have ───────────────────────────────────────────

test("every tool refuses an input it does not have", async () => {
  for (const tool of TOOLS) {
    const question = { ...A_QUESTION_FOR[tool], no_such_input: true };
    const { refused, text } = await ask(tool, question);

    assert.equal(refused, true, `${tool} answered: ${text.slice(0, 80)}`);
  }
});

test("the refusal names the input and the inputs the tool does take", async () => {
  for (const tool of TOOLS) {
    const question = { ...A_QUESTION_FOR[tool], no_such_input: true };
    const { text } = await ask(tool, question);

    assert.equal(text, REFUSAL_OF(tool) + noSuchInput(tool, ["no_such_input"]));
  }
});

test("a tool that takes inputs lists them, one that takes none says so", async () => {
  const planTrip = await ask("plan_trip", { ...ALFA_TO_BETA, line: "S50" });
  const feedInfo = await ask("get_feed_info", { verbose: true });

  assert.equal(
    planTrip.text,
    REFUSAL_OF("plan_trip") +
      "No such input: `line`. This tool takes: from, to, date, " +
      "departure_after, arrive_by, operator, train_types, via, " +
      "wheelchair_only, sort_by, min_transfer_minutes, " +
      "max_transfer_minutes, max_transfers, limit, offset.",
  );
  assert.equal(
    feedInfo.text,
    REFUSAL_OF("get_feed_info") +
      "No such input: `verbose`. This tool takes no inputs.",
  );
});

test("inputs a tool does not have are named together", async () => {
  const { refused, text } = await ask("get_timetable", {
    station: "Alfa",
    date: DAY,
    operators: "Fixture Rail",
    departure_after: "08:30",
  });

  assert.equal(refused, true);
  assert.equal(
    text,
    REFUSAL_OF("get_timetable") +
      noSuchInput("get_timetable", ["operators", "departure_after"]),
  );
});

test("an input is refused whatever it carries", async () => {
  for (const value of [true, false, null, "", 0, [], {}]) {
    const { refused, text } = await ask("plan_trip", {
      ...ALFA_TO_BETA,
      wheelchair: value,
    });

    assert.equal(refused, true, `answered with ${JSON.stringify(value)}`);
    assert.equal(
      text,
      REFUSAL_OF("plan_trip") + noSuchInput("plan_trip", ["wheelchair"]),
    );
  }
});

// The mistakes that used to pass: each of these got an answer to the
// question without it, which read as an answer to the question with it.
const NEARLY_RIGHT: ReadonlyArray<readonly [tool: string, name: string, value: unknown]> = [
  ["plan_trip", "wheelchair", true],
  ["plan_trip", "wheelchairOnly", true],
  ["plan_trip", "Wheelchair_only", true],
  ["plan_trip", "departure_afer", "18:00"],
  ["plan_trip", "departureAfter", "18:00"],
  ["plan_trip", "train_type", ["Ex"]],
  ["plan_trip", "arrival_by", "12:00"],
  ["find_connection", "operators", "Fixture Rail"],
  ["find_connection_with_transfer", "min_transfer", 10],
  ["get_timetable", "operators", "Fixture Rail"],
  ["get_timetable", "train_type", ["Os"]],
  ["search_stations", "max", 5],
  ["find_stations_nearby", "radius", 10],
  ["find_reachable_stations", "within", 60],
  ["find_reachable_stations", "max_transfer", 1],
];

test("a name that is nearly right is refused, not taken for the right one", async () => {
  for (const [tool, name, value] of NEARLY_RIGHT) {
    const question = { ...A_QUESTION_FOR[tool], [name]: value };
    const { refused, text } = await ask(tool, question);

    assert.equal(refused, true, `${tool} took ${name}`);
    assert.equal(text, REFUSAL_OF(tool) + noSuchInput(tool, [name]));
  }
});

test("an input of another tool is refused by a tool that lacks it", async () => {
  const everyInput = [...new Set(TOOLS.flatMap(inputsOf))];
  let borrowed = 0;

  for (const tool of TOOLS) {
    const lacking = everyInput.filter((name) => !inputsOf(tool).includes(name));
    for (const name of lacking) {
      const question = { ...A_QUESTION_FOR[tool], [name]: "x" };
      const { refused, text } = await ask(tool, question);

      assert.equal(refused, true, `${tool} took ${name}`);
      assert.equal(text, REFUSAL_OF(tool) + noSuchInput(tool, [name]));
      borrowed += 1;
    }
  }

  // The ones most easily borrowed: a list that takes no `limit`, a board of
  // departures that is always for now, a direct search asked about a change.
  assert.ok(!inputsOf("find_reachable_stations").includes("limit"));
  assert.ok(!inputsOf("next_departures_from").includes("date"));
  assert.ok(!inputsOf("find_connection").includes("max_transfer_minutes"));
  assert.ok(borrowed > 300, `only ${borrowed} borrowed inputs tried`);
});

test("an input that is not there and one that is wrong are both reported", async () => {
  const { refused, text } = await ask("plan_trip", {
    ...ALFA_TO_BETA,
    limit: 0,
    wheelchair: true,
  });

  assert.equal(refused, true);
  assert.ok(
    text.includes("Too small: expected number to be >=1 at limit"),
    text,
  );
  assert.ok(text.includes(noSuchInput("plan_trip", ["wheelchair"])), text);
});

test("the tool list says of every tool that it takes no other input", () => {
  for (const tool of toolList) {
    assert.equal(
      tool.inputSchema.additionalProperties,
      false,
      `${tool.name} does not say so`,
    );
  }
});
