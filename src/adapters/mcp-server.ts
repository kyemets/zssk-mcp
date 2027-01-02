import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { LoadedFeed } from "../entities/loaded-feed.js";
import { findConnection } from "../use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../use-cases/find-connection-with-transfer.js";
import { findTripByNumber } from "../use-cases/find-trip-by-number.js";
import { findStationsNearby } from "../use-cases/find-stations-nearby.js";
import { searchStations } from "../use-cases/search-stations.js";
import { exportIcs } from "../use-cases/export-ics.js";
import { renderTripRoute } from "../use-cases/render-trip-route.js";
import { renderServiceCalendar } from "../use-cases/render-service-calendar.js";
import { renderTimetableChart } from "../use-cases/render-timetable-chart.js";
import { nextDeparturesFrom } from "../use-cases/next-departures-from.js";
import { getTripGeojson } from "../use-cases/get-trip-geojson.js";
import { compareTrips } from "../use-cases/compare-trips.js";
import { findReachableStations } from "../use-cases/find-reachable-stations.js";
import { renderTripMap } from "../use-cases/render-trip-map.js";
import { renderReachableMap } from "../use-cases/render-reachable-map.js";
import { getTimetable } from "../use-cases/get-timetable.js";
import { planTrip } from "../use-cases/plan-trip.js";
import { listLines } from "../use-cases/list-lines.js";
import { checkDelay } from "../use-cases/check-delay.js";
import { getFeedWarning, buildFeedInfo } from "../use-cases/feed-status.js";

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
// A question counts its hours from the midnight that begins `date`, the way
// the answers do, so a clock read in an answer can be sent back: up to the
// end of the night after.
const TIME_REGEX = /^([0-3]\d|4[0-7]):[0-5]\d$/;
const SORT_BY_VALUES = [
  "earliest_departure",
  "earliest_arrival",
  "shortest_trip",
  "latest_departure",
] as const;

// A chat answer has room for about this many journeys, or this many
// stations that can be reached; `offset` brings the next ones. A question
// may ask for fewer journeys, never for more.
const MAX_JOURNEYS = 20;
const MAX_REACHABLE_STATIONS = 200;

// How long a change of trains takes unless the question says otherwise:
// time enough to cross a station, and a wait that is still one journey.
const USUAL_MIN_TRANSFER_MINUTES = 5;
const USUAL_MAX_TRANSFER_MINUTES = 180;
// The longest wait a question may ask for. Onward trains are looked for up
// to the service day after the date, which a wait of half a day stays
// within as long as the first train is there before noon of that day.
const LONGEST_TRANSFER_MINUTES = 720;

// What every answer with a list says about the rest of the list.
const MORE_NOTE =
  " The answer says how many results fit the question (`found`) and whether " +
  "the list goes on: `nextOffset` is null when it ends here, otherwise the " +
  "same call with `offset` set to it returns the results that follow.";

const OFFSET_INPUT = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    "Where in the list the answer starts. Default 0. Pass the `nextOffset` " +
      "of the previous answer to get the results that follow it.",
  );

// A question about the next train or two needs a few journeys, not twenty:
// five are about a third of the text of a usual answer.
const JOURNEY_LIMIT_INPUT = z
  .number()
  .int()
  .min(1)
  .max(MAX_JOURNEYS)
  .optional()
  .describe(
    `Most results in one answer, 1 to ${MAX_JOURNEYS}. Default ` +
      `${MAX_JOURNEYS}. Ask for as few as the question needs: the answer is ` +
      "that much shorter, and `nextOffset` still leads to the rest.",
  );

const OPERATOR_DESCRIPTION =
  "Optional operator filter. Accepts agency name substring or short code: " +
  "'ZSSK', 'RegioJet' (or 'RJ'), 'Leo Express' (or 'LE'), 'Trezka'. " +
  "If given and unknown, the tool returns a no_match_operator response " +
  "with the list of available agencies.";

const TRAIN_TYPES_DESCRIPTION =
  "Optional train-category filter. ZSSK categories: 'Os' (local), 'R' " +
  "(rýchlik), 'REX' (regional express), 'Ex' (expres), 'IC', 'EC', plus " +
  "private carriers 'RJ' (RegioJet), 'LE' (Leo Express). Case-insensitive. " +
  "Omit or pass [] to include all categories.";

const VIA_DESCRIPTION =
  "Optional intermediate station the journey must pass through, e.g. 'Žilina'. " +
  "One station, fuzzy-matched; a town's name shared by several stations is " +
  "reported as ambiguous. For direct search the trip must visit this " +
  "station strictly between from and to. For transfer search the via may be " +
  "the interchange itself or an intermediate of either leg.";

const PAST_MIDNIGHT_INPUT =
  " Hours run on past midnight up to 47:59, as they do in the answers: " +
  "25:30 is 01:30 on the morning after `date`.";

const DEPARTURE_AFTER_DESCRIPTION =
  "Earliest departure time HH:MM. Defaults to 00:00." +
  PAST_MIDNIGHT_INPUT +
  " From 24:00 on, only what is left of that date's timetable is searched; " +
  "the next morning's own trains are in the answer for the next date.";

const ARRIVE_BY_DESCRIPTION =
  "Optional latest arrival time HH:MM at the destination. Filters out " +
  "connections that arrive after this time." +
  PAST_MIDNIGHT_INPUT +
  " '25:00' asks to be there by one in the morning.";

const TRANSFER_MINUTES_INPUT = z
  .number()
  .int()
  .min(0)
  .max(LONGEST_TRANSFER_MINUTES)
  .optional();

const MIN_TRANSFER_DESCRIPTION =
  "Least time to change trains, in whole minutes from 0 to " +
  `${LONGEST_TRANSFER_MINUTES}. Default ${USUAL_MIN_TRANSFER_MINUTES}. ` +
  "Raise it for someone who needs longer to cross a station ('at least 15 " +
  "minutes to change'): a tight change then gives way to a later onward " +
  "train. Lower it to see every change the timetable shows; the feed does " +
  "not say whether one that tight can be made.";

const MAX_TRANSFER_DESCRIPTION =
  "Longest wait for the next train at a change, in whole minutes from 0 to " +
  `${LONGEST_TRANSFER_MINUTES}. Default ${USUAL_MAX_TRANSFER_MINUTES}. ` +
  "Lower it for 'no more than half an hour between trains'; raise it when " +
  "nothing is found, since a small station can have hours between its " +
  "trains. A value below min_transfer_minutes is refused.";

const MIN_TRANSFER_WITH_A_CHANGE_DESCRIPTION =
  MIN_TRANSFER_DESCRIPTION + " Only matters with max_transfers of 1 or 2.";

const PLAN_MAX_TRANSFERS_DESCRIPTION =
  "Most changes of trains a journey may have: 0 for direct trains only, 1, " +
  "or 2. Default 2, which is also the most the search goes to.";

const WHEELCHAIR_DESCRIPTION =
  "Optional accessibility filter. When true, only trips explicitly marked " +
  "wheelchair-accessible in the feed (wheelchair_accessible=1) are returned. " +
  "Trips with unknown status (0) are excluded. Default false.";

const SORT_BY_DESCRIPTION =
  "How to sort results. 'earliest_departure' (default) sorts by departure " +
  "time ascending. 'earliest_arrival' sorts by when you land at the " +
  "destination. 'shortest_trip' sorts by total travel duration. " +
  "'latest_departure' starts with the last train of the day and goes " +
  "backwards: use it for 'when is the last train?', and together with " +
  "arrive_by for 'when do I have to leave to be there by then?'.";

const FROM_DESCRIPTION =
  "Where the journey starts: a station ('Bratislava hl.st.', 'Žilina') or a " +
  "town with several stations ('Bratislava', 'Wien').";

const TO_DESCRIPTION =
  "Where the journey ends: a station or a town with several stations.";

// How a typed name is read against the feed's spelling, for every tool
// that takes a station.
const NAME_SPELLING_NOTE =
  "Case, diacritics, hyphens and dots do not matter, and a word the feed " +
  "cuts short may be written in full: 'Nove Mesto nad Vahom' finds 'Nové " +
  "Mesto n.Váhom', 'Bratislava hlavná stanica' finds 'Bratislava hl.st.'.";

const STATION_DESCRIPTION = `Station name, fuzzy-matched. ${NAME_SPELLING_NOTE}`;

const PLACE_NOTE =
  " `from` and `to` are fuzzy-matched. " +
  NAME_SPELLING_NOTE +
  " A " +
  "name that several nearby stations begin with ('Bratislava', 'Zvolen', " +
  "'Wien') stands for all of them; `fromStations` and `toStations` list " +
  "which. A train that calls at several of them is offered once, and " +
  "`fromStop`/`toStop` say where it is boarded and left: the station named " +
  "exactly as typed, else the busiest one that still fits departure_after " +
  "and arrive_by. A full station name pins that station. Names shared by " +
  "towns far apart come back as `ambiguous` with the stations to choose from.";

const LINES_NOTE =
  " Results carry `lines`: the line numbers (e.g. 'S50') the train runs under " +
  "there, each with its regional transport system; empty outside those " +
  "systems. list_lines explains them.";

// Said here once instead of in every link: the sentence repeated in each
// train was a sixth of a journey list.
const BOOKING_NOTE =
  " Every train in the answer has a `booking` link to its operator's booking " +
  "site with the journey filled in. The link is best-effort: the site may " +
  "ignore what is filled in and open its home page, and the form is then " +
  "filled in by hand.";

const OVERNIGHT_NOTE =
  " Trains that set off the evening before and call here after midnight are " +
  "included; every result carries `serviceDate`, the day its timetable " +
  "belongs to. Pass that, not the searched date, to trip_id-based tools.";

const DATE_TIME_NOTE =
  " Times count from the midnight that begins the date asked for, so 27:10 " +
  "is 03:10 the next morning. A time that falls on another day has " +
  "`departureDateTime` or `arrivalDateTime` next to it with the calendar " +
  "day and hour, e.g. '2027-01-13T03:10'; a time without one is on the " +
  "date itself.";

const SERVICE_DATE_DESCRIPTION =
  "Service date YYYY-MM-DD: the `serviceDate` of the result the trip_id came " +
  "from. For a train that set off before midnight it is the day before the " +
  "date that was searched.";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// A misspelt input, or one borrowed from another tool, used to be dropped
// and the question answered without it: every train, for a traveller who
// asked for those a wheelchair gets on. It is refused instead, with the
// names that do exist, so the question can be put again as it was meant.
function onlyTheseInputs<Shape extends z.ZodRawShape>(shape: Shape) {
  const names = Object.keys(shape);
  const taken =
    names.length === 0
      ? "This tool takes no inputs."
      : `This tool takes: ${names.join(", ")}.`;
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const unknown = issue.keys.map((key) => `\`${key}\``).join(", ");
      return `No such input: ${unknown}. ${taken}`;
    },
  });
}

export function createMcpServer(currentFeed: () => LoadedFeed): McpServer {
  const server = new McpServer({ name: "zssk-mcp", version: "0.8.0" });

  // Each request is answered from the copy of the feed that is current when
  // it arrives. Asking for it is also what gets an old copy replaced.
  const answer = (run: (gtfs: GtfsIndex) => object) => {
    const { gtfs } = currentFeed();
    return respond(gtfs, run(gtfs));
  };
  const answerWithSvg = <T extends { status: string } & { svg?: string }>(
    run: (gtfs: GtfsIndex) => T,
  ) => {
    const { gtfs } = currentFeed();
    return respondWithSvg(gtfs, run(gtfs));
  };

  server.registerTool(
    "plan_trip",
    {
      title: "Plan a trip",
      description:
        "Plan a journey between two Slovak railway stations or towns on a given date: " +
        "direct trains and journeys with one or two changes, in one list. " +
        "Start here for any 'how do I get from A to B' question. Every " +
        "direct train is listed; a journey with changes is listed only when " +
        "no journey with as many or fewer changes leaves no earlier and " +
        "arrives no later. `max_transfers` sets the most changes looked for. " +
        "Each journey has `changes` (0, 1 or 2), its total duration and a " +
        "leg in `legs` for each train. With one change it says where " +
        "(`transferAt`) and how long the wait is (`transferWaitMinutes`); " +
        "with two, `transfers` holds `at` and `waitMinutes` for each, in " +
        "order. A wait is 5 to 180 minutes unless `min_transfer_minutes` " +
        "and `max_transfer_minutes` say otherwise. One answer holds 20 " +
        "journeys, or as few as `limit` asks for." +
        MORE_NOTE +
        PLACE_NOTE +
        LINES_NOTE +
        BOOKING_NOTE +
        OVERNIGHT_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        from: z.string().min(1).describe(FROM_DESCRIPTION),
        to: z.string().min(1).describe(TO_DESCRIPTION),
        date: z
          .string()
          .regex(DATE_REGEX)
          .describe("Travel date in YYYY-MM-DD format."),
        departure_after: z
          .string()
          .regex(TIME_REGEX)
          .optional()
          .describe(DEPARTURE_AFTER_DESCRIPTION),
        arrive_by: z
          .string()
          .regex(TIME_REGEX)
          .optional()
          .describe(ARRIVE_BY_DESCRIPTION),
        operator: z.string().min(1).optional().describe(OPERATOR_DESCRIPTION),
        train_types: z
          .array(z.string().min(1))
          .optional()
          .describe(TRAIN_TYPES_DESCRIPTION),
        via: z.string().min(1).optional().describe(VIA_DESCRIPTION),
        wheelchair_only: z
          .boolean()
          .optional()
          .describe(WHEELCHAIR_DESCRIPTION),
        sort_by: z
          .enum(SORT_BY_VALUES)
          .optional()
          .describe(SORT_BY_DESCRIPTION),
        min_transfer_minutes: TRANSFER_MINUTES_INPUT.describe(
          MIN_TRANSFER_DESCRIPTION,
        ),
        max_transfer_minutes: TRANSFER_MINUTES_INPUT.describe(
          MAX_TRANSFER_DESCRIPTION,
        ),
        max_transfers: z
          .literal([0, 1, 2])
          .optional()
          .describe(PLAN_MAX_TRANSFERS_DESCRIPTION),
        limit: JOURNEY_LIMIT_INPUT,
        offset: OFFSET_INPUT,
      }),
    },
    async (args) => {
      const wait = transferWait(args);
      return answer((gtfs) =>
        planTrip(gtfs, {
          from: args.from,
          to: args.to,
          date: args.date,
          departureAfter: args.departure_after ?? "00:00",
          arriveBy: args.arrive_by ?? null,
          operator: args.operator ?? null,
          trainTypes: args.train_types ?? null,
          via: args.via ?? null,
          wheelchairOnly: args.wheelchair_only ?? false,
          sortBy: args.sort_by ?? "earliest_departure",
          ...wait,
          maxTransfers: args.max_transfers ?? 2,
          offset: args.offset ?? 0,
          limit: args.limit ?? MAX_JOURNEYS,
        }),
      );
    },
  );

  server.registerTool(
    "find_connection",
    {
      title: "Find direct train connection",
      description:
        "Find DIRECT train connections between two Slovak railway stations or towns " +
        "on a given date. " +
        "Use it when only direct trains are wanted or to filter by line; " +
        "plan_trip also offers journeys with a change. One answer holds 20 " +
        "trains, or as few as `limit` asks for." +
        MORE_NOTE +
        PLACE_NOTE +
        LINES_NOTE +
        BOOKING_NOTE +
        OVERNIGHT_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        from: z.string().min(1).describe(FROM_DESCRIPTION),
        to: z.string().min(1).describe(TO_DESCRIPTION),
        date: z
          .string()
          .regex(DATE_REGEX)
          .describe("Travel date in YYYY-MM-DD format."),
        departure_after: z
          .string()
          .regex(TIME_REGEX)
          .optional()
          .describe(DEPARTURE_AFTER_DESCRIPTION),
        arrive_by: z
          .string()
          .regex(TIME_REGEX)
          .optional()
          .describe(ARRIVE_BY_DESCRIPTION),
        operator: z.string().min(1).optional().describe(OPERATOR_DESCRIPTION),
        train_types: z
          .array(z.string().min(1))
          .optional()
          .describe(TRAIN_TYPES_DESCRIPTION),
        via: z.string().min(1).optional().describe(VIA_DESCRIPTION),
        wheelchair_only: z
          .boolean()
          .optional()
          .describe(WHEELCHAIR_DESCRIPTION),
        sort_by: z
          .enum(SORT_BY_VALUES)
          .optional()
          .describe(SORT_BY_DESCRIPTION),
        limit: JOURNEY_LIMIT_INPUT,
        offset: OFFSET_INPUT,
        line: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional line filter, e.g. 'S50' or 'R10': keep only trains that " +
              "run under this line number somewhere between from and to. " +
              "Case-insensitive. An unknown line returns no_match_line with " +
              "the lines that exist; list_lines describes them.",
          ),
      }),
    },
    async (args) =>
      answer((gtfs) =>
        findConnection(gtfs, {
          from: args.from,
          to: args.to,
          date: args.date,
          departureAfter: args.departure_after ?? "00:00",
          arriveBy: args.arrive_by ?? null,
          operator: args.operator ?? null,
          trainTypes: args.train_types ?? null,
          via: args.via ?? null,
          wheelchairOnly: args.wheelchair_only ?? false,
          sortBy: args.sort_by ?? "earliest_departure",
          line: args.line ?? null,
          offset: args.offset ?? 0,
          limit: args.limit ?? MAX_JOURNEYS,
        }),
      ),
  );

  server.registerTool(
    "find_connection_with_transfer",
    {
      title: "Find train connection with one transfer",
      description:
        "Find journeys with exactly one change between two Slovak stations or " +
        "towns, waiting 5 to 180 minutes at the interchange unless " +
        "`min_transfer_minutes` and `max_transfer_minutes` say otherwise. A " +
        "train that reaches the destination by itself is never used as the " +
        "first leg, and no change is made inside the town being left. Two " +
        "trains that share several stations are offered once, changing where " +
        "the wait is longest, and a journey is left out when another leaves " +
        "no earlier and arrives no later. plan_trip gives these together " +
        "with direct trains. One answer holds 20 journeys, or as few as " +
        "`limit` asks for." +
        MORE_NOTE +
        PLACE_NOTE +
        LINES_NOTE +
        BOOKING_NOTE +
        OVERNIGHT_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        from: z.string().min(1).describe(FROM_DESCRIPTION),
        to: z.string().min(1).describe(TO_DESCRIPTION),
        date: z.string().regex(DATE_REGEX).describe("Travel date YYYY-MM-DD."),
        departure_after: z
          .string()
          .regex(TIME_REGEX)
          .optional()
          .describe(DEPARTURE_AFTER_DESCRIPTION),
        arrive_by: z
          .string()
          .regex(TIME_REGEX)
          .optional()
          .describe(ARRIVE_BY_DESCRIPTION),
        operator: z.string().min(1).optional().describe(OPERATOR_DESCRIPTION),
        train_types: z
          .array(z.string().min(1))
          .optional()
          .describe(TRAIN_TYPES_DESCRIPTION),
        via: z.string().min(1).optional().describe(VIA_DESCRIPTION),
        wheelchair_only: z
          .boolean()
          .optional()
          .describe(WHEELCHAIR_DESCRIPTION),
        sort_by: z
          .enum(SORT_BY_VALUES)
          .optional()
          .describe(SORT_BY_DESCRIPTION),
        min_transfer_minutes: TRANSFER_MINUTES_INPUT.describe(
          MIN_TRANSFER_DESCRIPTION,
        ),
        max_transfer_minutes: TRANSFER_MINUTES_INPUT.describe(
          MAX_TRANSFER_DESCRIPTION,
        ),
        limit: JOURNEY_LIMIT_INPUT,
        offset: OFFSET_INPUT,
      }),
    },
    async (args) => {
      const wait = transferWait(args);
      return answer((gtfs) =>
        findConnectionWithTransfer(gtfs, {
          from: args.from,
          to: args.to,
          date: args.date,
          departureAfter: args.departure_after ?? "00:00",
          arriveBy: args.arrive_by ?? null,
          operator: args.operator ?? null,
          trainTypes: args.train_types ?? null,
          via: args.via ?? null,
          wheelchairOnly: args.wheelchair_only ?? false,
          sortBy: args.sort_by ?? "earliest_departure",
          ...wait,
          offset: args.offset ?? 0,
          limit: args.limit ?? MAX_JOURNEYS,
        }),
      );
    },
  );

  server.registerTool(
    "get_timetable",
    {
      title: "Station timetable",
      description:
        "List departures from a Slovak railway station on a given date, sorted by time." +
        MORE_NOTE +
        LINES_NOTE +
        OVERNIGHT_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        station: z.string().min(1).describe(STATION_DESCRIPTION),
        date: z
          .string()
          .regex(DATE_REGEX)
          .describe("Date in YYYY-MM-DD format."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max rows to return. Default 20."),
        offset: OFFSET_INPUT,
        operator: z.string().min(1).optional().describe(OPERATOR_DESCRIPTION),
        train_types: z
          .array(z.string().min(1))
          .optional()
          .describe(TRAIN_TYPES_DESCRIPTION),
        wheelchair_only: z
          .boolean()
          .optional()
          .describe(WHEELCHAIR_DESCRIPTION),
        line: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional line filter, e.g. 'S50': keep only trains that leave " +
              "this station under this line number. Case-insensitive. An " +
              "unknown line returns no_match_line with the lines that exist.",
          ),
      }),
    },
    async (args) =>
      answer((gtfs) =>
        getTimetable(gtfs, {
          station: args.station,
          date: args.date,
          offset: args.offset ?? 0,
          limit: args.limit ?? 20,
          operator: args.operator ?? null,
          trainTypes: args.train_types ?? null,
          wheelchairOnly: args.wheelchair_only ?? false,
          line: args.line ?? null,
        }),
      ),
  );

  server.registerTool(
    "find_trip_by_number",
    {
      title: "Look up a trip by train number",
      description:
        "Return the full stop list for one or more trips matching a human train " +
        "number (e.g. 'Ex 603', 'R 681', 'RJ 1046') on a given date. Matches against " +
        "both route_short_name and trip_short_name so either form works." +
        LINES_NOTE +
        BOOKING_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        train_number: z
          .string()
          .min(1)
          .describe(
            "Train number as printed on the ticket, e.g. 'Ex 603' or just '603'.",
          ),
        date: z.string().regex(DATE_REGEX).describe("Service date YYYY-MM-DD."),
        wheelchair_only: z
          .boolean()
          .optional()
          .describe(WHEELCHAIR_DESCRIPTION),
      }),
    },
    async (args) =>
      answer((gtfs) =>
        findTripByNumber(gtfs, {
          trainNumber: args.train_number,
          date: args.date,
          wheelchairOnly: args.wheelchair_only ?? false,
        }),
      ),
  );

  server.registerTool(
    "find_stations_nearby",
    {
      title: "Find stations near a coordinate",
      description:
        "Return stations within a given radius of a lat/lon, sorted by distance, " +
        "50 to an answer. " +
        "Uses haversine on station coordinates from stops.txt. Stations with unknown " +
        "coordinates in the feed are skipped." +
        MORE_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        lat: z
          .number()
          .min(-90)
          .max(90)
          .describe("Latitude in decimal degrees (WGS-84)."),
        lon: z
          .number()
          .min(-180)
          .max(180)
          .describe("Longitude in decimal degrees (WGS-84)."),
        radius_km: z
          .number()
          .positive()
          .max(500)
          .optional()
          .describe("Search radius in km. Default 10, max 500."),
        offset: OFFSET_INPUT,
      }),
    },
    async (args) =>
      answer((gtfs) =>
        findStationsNearby(gtfs, {
          lat: args.lat,
          lon: args.lon,
          radiusKm: args.radius_km ?? 10,
          offset: args.offset ?? 0,
        }),
      ),
  );

  server.registerTool(
    "search_stations",
    {
      title: "Search stations by name",
      description:
        "Autocomplete-style search. Returns every station whose name the query " +
        "fits, best first (whole name > whole words > a word still being typed " +
        "> letters inside the name), up to `limit`. Use this to browse " +
        "candidates before picking a from/to/via value. " +
        NAME_SPELLING_NOTE +
        MORE_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        query: z
          .string()
          .min(1)
          .describe("All or part of a station name."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max rows. Default 20."),
        offset: OFFSET_INPUT,
      }),
    },
    async (args) =>
      answer((gtfs) =>
        searchStations(args.query, gtfs.stopsById, {
          offset: args.offset ?? 0,
          limit: args.limit ?? 20,
        }),
      ),
  );

  server.registerTool(
    "list_lines",
    {
      title: "Lines of the regional transport systems",
      description:
        "List the line numbers (S50, R10, ...) used inside Slovakia's regional " +
        "integrated transport systems, grouped by system, with each line's " +
        "terminals, number of stations and number of trains. A line is " +
        "identified by system and name together: two systems may both have " +
        "an 'S1'. Long-distance trains outside these systems have no line. " +
        "Use it to see which lines call at a station or what a line number " +
        "means, then pass the line to find_connection or get_timetable.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        station: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional station name (fuzzy matched): only lines that call there.",
          ),
        network: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional transport system, e.g. 'IDS BK' or just 'východ'. Case- " +
              "and diacritic-insensitive. An unknown one returns " +
              "no_match_network with the systems that exist.",
          ),
      }),
    },
    async (args) =>
      answer((gtfs) =>
        listLines(gtfs, {
          station: args.station ?? null,
          network: args.network ?? null,
        }),
      ),
  );

  server.registerTool(
    "export_connection_as_ics",
    {
      title: "Export trip as iCal (.ics)",
      description:
        "Return an RFC-5545 VEVENT block for a trip_id + date so the user can " +
        "drop it into Google Calendar / Apple Calendar / Outlook. Handles GTFS " +
        "post-midnight times (>= 24:00) by bumping the calendar date.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        trip_id: z
          .string()
          .min(1)
          .describe(
            "The GTFS trip_id — take this from a previous find_connection / find_trip_by_number result.",
          ),
        date: z.string().regex(DATE_REGEX).describe(SERVICE_DATE_DESCRIPTION),
      }),
    },
    async (args) =>
      answer((gtfs) =>
        exportIcs(gtfs, { tripId: args.trip_id, date: args.date }),
      ),
  );

  server.registerTool(
    "get_feed_info",
    {
      title: "GTFS feed metadata",
      description:
        "Return the loaded feed's version, validity window, agency list, dataset " +
        "counts, and any expiry warning, plus where and when this copy was " +
        "downloaded and why the last refresh failed, if it did. Identical payload " +
        "to the zssk://feed/info " +
        "resource — provided as a tool so agents without MCP-resource support can " +
        "still access it.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({}),
    },
    async () => {
      const feed = currentFeed();
      return respond(feed.gtfs, buildFeedInfo(feed));
    },
  );

  server.registerTool(
    "render_trip_route",
    {
      title: "ASCII timeline of a trip's stops",
      description:
        "Return a multi-line fixed-width block showing the full stop list of a trip: " +
        "header line with train number/route/date, meta line with duration and badges, " +
        "then one line per stop with time and a ● marker connected by │. Intended for " +
        "direct rendering in a chat message. Structured `summary` preserved alongside." +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        trip_id: z
          .string()
          .min(1)
          .describe("The GTFS trip_id (from a find_connection / find_trip_by_number result)."),
        date: z.string().regex(DATE_REGEX).describe(SERVICE_DATE_DESCRIPTION),
      }),
    },
    async (args) => answer((gtfs) => renderTripRoute(gtfs, { tripId: args.trip_id, date: args.date })),
  );

  server.registerTool(
    "render_service_calendar",
    {
      title: "Monthly calendar of when a train runs",
      description:
        "Render a month grid (Mo–Su columns, weeks as rows) marking each day with ● if " +
        "the train runs or · if not. Matches train number against route_short_name / " +
        "trip_short_name. Handy to ask 'does Ex 603 run on Sundays?' at a glance.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        train_number: z
          .string()
          .min(1)
          .describe("Human train number, e.g. 'Ex 603', 'R 681', 'RJ 1046'."),
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .describe("Month as YYYY-MM, e.g. '2026-04'."),
      }),
    },
    async (args) => answer((gtfs) => renderServiceCalendar(gtfs, {
      trainNumber: args.train_number,
      month: args.month,
    })),
  );

  server.registerTool(
    "render_timetable_chart",
    {
      title: "Hourly histogram of station departures",
      description:
        "Visualize the density of departures from a station across 24 hours as a " +
        "fixed-width chart (`HH ●●●●● (N)`). Skips terminus rows (pure arrivals). " +
        "Post-midnight GTFS times (>= 24:00) keep their bucket so the chart reflects " +
        "actual same-service-day operations. Trains of the previous service day " +
        "that leave after midnight count in the early-morning hours.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        station: z.string().min(1).describe(STATION_DESCRIPTION),
        date: z.string().regex(DATE_REGEX).describe("Date YYYY-MM-DD."),
      }),
    },
    async (args) => answer((gtfs) => renderTimetableChart(gtfs, {
      station: args.station,
      date: args.date,
    })),
  );

  server.registerTool(
    "next_departures_from",
    {
      title: "Next departures from a station (right now)",
      description:
        "Convenience wrapper over get_timetable. Uses 'now' in Europe/Bratislava to " +
        "pick today's date and the current HH:MM, then returns the next `limit` " +
        "departures from a fuzzy-matched station. Useful for 'what's next at Žilina?'. " +
        "`found` says how many trains are still to leave today; get_timetable " +
        "lists the whole day." +
        LINES_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        station: z.string().min(1).describe(STATION_DESCRIPTION),
        limit: z.number().int().min(1).max(50).optional().describe("Max rows. Default 10."),
      }),
    },
    async (args) => answer((gtfs) => nextDeparturesFrom(gtfs, {
      station: args.station,
      limit: args.limit ?? 10,
      now: new Date(),
    })),
  );

  server.registerTool(
    "get_trip_geojson",
    {
      title: "Trip path as GeoJSON",
      description:
        "Return an RFC-7946 GeoJSON Feature with a LineString geometry tracing the " +
        "trip's stop coordinates (lon/lat). Stops missing coordinates in the feed " +
        "are skipped and reported in `skippedStops`. Drop the `feature` object into " +
        "any Leaflet/Mapbox/etc layer to draw the route on a map." +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        trip_id: z.string().min(1).describe("GTFS trip_id (from a prior connection/trip result)."),
        date: z.string().regex(DATE_REGEX).describe(SERVICE_DATE_DESCRIPTION),
      }),
    },
    async (args) => answer((gtfs) => getTripGeojson(gtfs, { tripId: args.trip_id, date: args.date })),
  );

  server.registerTool(
    "compare_trips",
    {
      title: "Side-by-side comparison of 2-5 trips",
      description:
        "Take 2 to 5 trip_ids and one date, return a structured array with the full " +
        "metadata per trip (train number, duration, stops, operator, accessibility, " +
        "international flag, booking link, badges). Individual trips can come back " +
        "as `trip_not_found` or `not_running` without aborting the whole comparison. " +
        "Does NOT rank — returns numbers, leaves the judgment to the caller." +
        BOOKING_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        trip_ids: z.array(z.string().min(1)).min(2).max(5).describe("Between 2 and 5 GTFS trip_ids."),
        date: z.string().regex(DATE_REGEX).describe(SERVICE_DATE_DESCRIPTION),
      }),
    },
    async (args) => answer((gtfs) => compareTrips(gtfs, { tripIds: args.trip_ids, date: args.date })),
  );

  server.registerTool(
    "find_reachable_stations",
    {
      title: "Stations reachable within N minutes",
      description:
        "Return every station reachable from `from` on `date` starting after " +
        "`departure_after`, with total travel time ≤ `within_minutes`. Direct-only " +
        "by default (`max_transfers=0`); set `max_transfers` to 1 or 2 to include " +
        "that many changes, each with at least 5 minutes to change or the " +
        "`min_transfer_minutes` asked for. A station reached with one change " +
        "names it in `viaTransfer`; one reached with two names both, in order, " +
        "in `viaTransfers` instead, and only where that is faster than every " +
        "way with fewer changes. Results sorted by shortest duration, 200 to " +
        "an answer." +
        MORE_NOTE +
        DATE_TIME_NOTE,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        from: z.string().min(1).describe("Departure station name (fuzzy matched)."),
        date: z.string().regex(DATE_REGEX).describe("Date YYYY-MM-DD."),
        departure_after: z.string().regex(TIME_REGEX).optional().describe(DEPARTURE_AFTER_DESCRIPTION),
        within_minutes: z.number().int().min(10).max(480).optional().describe("Travel-time budget in minutes. Default 120, max 480 (8h)."),
        max_transfers: z.literal([0, 1, 2]).optional().describe("0 = direct only (default), 1 = allow one change, 2 = allow two."),
        min_transfer_minutes: TRANSFER_MINUTES_INPUT.describe(MIN_TRANSFER_WITH_A_CHANGE_DESCRIPTION),
        offset: OFFSET_INPUT,
      }),
    },
    async (args) => answer((gtfs) => findReachableStations(gtfs, {
      from: args.from,
      date: args.date,
      departureAfter: args.departure_after ?? "00:00",
      withinMinutes: args.within_minutes ?? 120,
      maxTransfers: args.max_transfers ?? 0,
      minTransferMinutes: args.min_transfer_minutes ?? USUAL_MIN_TRANSFER_MINUTES,
      offset: args.offset ?? 0,
      limit: MAX_REACHABLE_STATIONS,
    })),
  );

  server.registerTool(
    "render_trip_map",
    {
      title: "Render a trip as an SVG map",
      description:
        "Produce a self-contained SVG map of the trip's geographic path. Station " +
        "coordinates are projected with equirectangular + cos(lat) correction. The " +
        "route line uses the GTFS `route_color` when set (ZSSK populates it for " +
        "TATRAN / KRIVÁŇ etc.), otherwise a default. Endpoints get full labels, " +
        "intermediates get time only in a staggered placement to avoid collisions. " +
        "Response includes both an `image` content item (mimeType=image/svg+xml) and " +
        "a `text` item with the raw SVG + structured summary for clients that don't " +
        "render SVG inline.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        trip_id: z.string().min(1).describe("GTFS trip_id (from a prior connection/trip result)."),
        date: z.string().regex(DATE_REGEX).describe(SERVICE_DATE_DESCRIPTION),
      }),
    },
    async (args) => answerWithSvg((gtfs) => renderTripMap(gtfs, {
      tripId: args.trip_id,
      date: args.date,
    })),
  );

  server.registerTool(
    "render_reachable_map",
    {
      title: "Render reachable stations as an SVG isochrone map",
      description:
        "Run find_reachable_stations and render all it finds as a dot map. The origin is " +
        "marked with a bold ring; each reachable station is a colored dot (green=fast, " +
        "red=slow on a linear HSL scale from 0 to within_minutes). Stations reached " +
        "with a transfer or two are visually identical to direct ones — the `via` " +
        "info is in the per-dot tooltip. Response mirrors render_trip_map: both " +
        "image and text.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        from: z.string().min(1).describe("Origin station name (fuzzy matched)."),
        date: z.string().regex(DATE_REGEX).describe("Date YYYY-MM-DD."),
        departure_after: z.string().regex(TIME_REGEX).optional().describe(DEPARTURE_AFTER_DESCRIPTION),
        within_minutes: z.number().int().min(10).max(480).optional().describe("Travel-time budget in minutes. Default 120."),
        max_transfers: z.literal([0, 1, 2]).optional().describe("0 = direct only, 1 = allow one change, 2 = allow two."),
        min_transfer_minutes: TRANSFER_MINUTES_INPUT.describe(MIN_TRANSFER_WITH_A_CHANGE_DESCRIPTION),
      }),
    },
    async (args) => answerWithSvg((gtfs) => renderReachableMap(gtfs, {
      from: args.from,
      date: args.date,
      departureAfter: args.departure_after ?? "00:00",
      withinMinutes: args.within_minutes ?? 120,
      maxTransfers: args.max_transfers ?? 0,
      minTransferMinutes: args.min_transfer_minutes ?? USUAL_MIN_TRANSFER_MINUTES,
    })),
  );

  server.registerTool(
    "check_delay",
    {
      title: "Check train delay (stub)",
      description:
        "Stub endpoint. Real-time delay information is not yet wired up — returns a " +
        "not_implemented payload so the tool contract is public from v1.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: onlyTheseInputs({
        train_number: z
          .string()
          .min(1)
          .describe("Train number, e.g. 'R 605' or 'Ex 42'."),
      }),
    },
    async (args) =>
      answer(() => checkDelay({ trainNumber: args.train_number })),
  );

  server.registerResource(
    "feed-info",
    "zssk://feed/info",
    {
      title: "GTFS feed metadata",
      description:
        "Feed version, validity, agencies, dataset sizes, expiry warning, " +
        "download time and source, last failed refresh.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(buildFeedInfo(currentFeed())),
        },
      ],
    }),
  );

  return server;
}

// The wait a question asks for at the change, with the usual one where it
// names none. The two ends are held against each other here: the schema
// sees one input at a time.
function transferWait(
  args: Readonly<{
    min_transfer_minutes?: number | undefined;
    max_transfer_minutes?: number | undefined;
  }>,
): Readonly<{ minTransferMinutes: number; maxTransferMinutes: number }> {
  const minTransferMinutes =
    args.min_transfer_minutes ?? USUAL_MIN_TRANSFER_MINUTES;
  const maxTransferMinutes =
    args.max_transfer_minutes ?? USUAL_MAX_TRANSFER_MINUTES;
  if (minTransferMinutes > maxTransferMinutes) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `min_transfer_minutes (${minTransferMinutes}) is more than ` +
        `max_transfer_minutes (${maxTransferMinutes})`,
    );
  }
  return { minTransferMinutes, maxTransferMinutes };
}

// The text is read by a program or a model, not on a screen: it carries no
// line breaks or indentation, which were over a third of a journey list.
function respond(gtfs: GtfsIndex, result: object) {
  const warning = getFeedWarning(gtfs);
  const payload = warning ? { ...result, _feed_warning: warning } : result;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

// SVG-returning tools: attach BOTH the structured payload (for reasoning)
// AND the raw SVG as an image content item (for inline rendering in
// capable clients). Clients that don't render image/svg+xml fall back to
// the text payload which still contains the SVG string.
function respondWithSvg<T extends { status: string } & { svg?: string }>(
  gtfs: GtfsIndex,
  result: T,
) {
  const warning = getFeedWarning(gtfs);
  const payload = warning ? { ...result, _feed_warning: warning } : result;
  const text = { type: "text" as const, text: JSON.stringify(payload) };
  if (result.status !== "ok" || !result.svg) {
    return { content: [text] };
  }
  const image = {
    type: "image" as const,
    data: Buffer.from(result.svg, "utf8").toString("base64"),
    mimeType: "image/svg+xml",
  };
  return { content: [image, text] };
}

export async function startStdio(server: McpServer): Promise<void> {
  await server.connect(new StdioServerTransport());
}
