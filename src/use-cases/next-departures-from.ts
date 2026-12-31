import type { GtfsIndex } from "../entities/gtfs-index.js";
import { WHOLE_LIST } from "./page-of-list.js";
import {
  getTimetable,
  type Departure,
  type GetTimetableResult,
} from "./get-timetable.js";

export type NextDeparturesInput = Readonly<{
  station: string;
  limit: number;
  // The moment "next" is counted from.
  now: Date;
}>;

export type NextDeparturesResult =
  | Readonly<{
      status: "ok";
      station: string;
      date: string;
      now: string;
      // How many trains are still to leave today, in this answer or not.
      found: number;
      departures: ReadonlyArray<Departure>;
    }>
  | Exclude<GetTimetableResult, { status: "ok" }>;

// Convenience wrapper: "now" = current wall-clock in Europe/Bratislava, date
// = same-day in that zone. The feed's times are all in Europe/Bratislava, so
// comparing a Bratislava-local HH:MM against the feed's HH:MM is apples to
// apples on any host timezone.
export function nextDeparturesFrom(
  gtfs: GtfsIndex,
  input: NextDeparturesInput,
): NextDeparturesResult {
  const baDate = formatBaDate(input.now);
  const baTime = formatBaTime(input.now);

  // The whole day is read and cut here: the busiest stations have more
  // departures a day than any fixed number of rows, and the evening ones
  // come last.
  const full = getTimetable(gtfs, {
    station: input.station,
    date: baDate,
    ...WHOLE_LIST,
    operator: null,
    trainTypes: null,
    wheelchairOnly: false,
    line: null,
  });

  if (full.status !== "ok") return full;

  const upcoming = full.departures.filter(d => d.departureTime >= baTime);
  return {
    status: "ok",
    station: full.station,
    date: full.date,
    now: baTime,
    found: upcoming.length,
    departures: upcoming.slice(0, input.limit),
  };
}

// Host-timezone-agnostic "today in Bratislava" helpers via Intl so users in
// Kyiv or Los Angeles still see the same day the feed uses.
function formatBaDate(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Bratislava",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  return `${findPart(parts, "year")}-${findPart(parts, "month")}-${findPart(parts, "day")}`;
}

function formatBaTime(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  return `${findPart(parts, "hour")}:${findPart(parts, "minute")}`;
}

function findPart(parts: ReadonlyArray<Intl.DateTimeFormatPart>, type: string): string {
  const p = parts.find(x => x.type === type);
  return p ? p.value : "00";
}
