import type { GtfsIndex } from "../entities/gtfs-index.js";
import { pageOfList } from "./page-of-list.js";
import { resolveStation } from "./resolve-station.js";
import { resolveAgencies } from "./resolve-agency.js";
import {
  serviceRunsOn,
  checkDateInRange,
  toMinutesGtfs,
  toClock,
  dateTimesOffDate,
  type DateTimesOffDate,
  boardingServiceDays,
} from "./service-calendar.js";
import { matchesTrainTypes, normalizeTrainTypes } from "./train-category.js";
import {
  knownLines,
  linesBetween,
  resolveLine,
  type TrainLine,
} from "./train-lines.js";

export type GetTimetableInput = Readonly<{
  station: string;
  date: string;
  // Which part of the list the answer holds (see Page).
  offset: number;
  limit: number;
  operator: string | null;
  trainTypes: ReadonlyArray<string> | null;
  wheelchairOnly: boolean;
  line: string | null;
}>;

export type Departure = Readonly<{
  tripId: string;
  // Day the train's timetable belongs to — the day before `date` for a train
  // that started before midnight. Trip-based tools take this as their `date`.
  serviceDate: string;
  trainNumber: string;
  trainName: string | null;
  // The line number the train leaves this station under, if it has one here.
  lines: ReadonlyArray<TrainLine>;
  agency: string;
  headsign: string;
  departureTime: string;
  arrivalTime: string;
  platformCode: string | null;
  wheelchairAccessible: 0 | 1 | 2;
}> &
  DateTimesOffDate;

type StationCandidate = Readonly<{ stopId: string; stopName: string }>;

export type GetTimetableResult =
  | Readonly<{
      status: "ok";
      station: string;
      date: string;
      found: number;
      nextOffset: number | null;
      departures: ReadonlyArray<Departure>;
    }>
  | Readonly<{
      status: "ambiguous";
      candidates: ReadonlyArray<StationCandidate>;
    }>
  | Readonly<{ status: "no_match" }>
  | Readonly<{
      status: "no_match_operator";
      operator: string;
      available: ReadonlyArray<string>;
    }>
  | Readonly<{
      status: "no_match_line";
      line: string;
      available: ReadonlyArray<string>;
    }>
  | Readonly<{
      status: "date_out_of_range";
      date: string;
      feedStartDate: string;
      feedEndDate: string;
    }>;

export function getTimetable(
  gtfs: GtfsIndex,
  input: GetTimetableInput,
): GetTimetableResult {
  const dateCheck = checkDateInRange(gtfs, input.date);
  if (!dateCheck.ok) {
    return {
      status: "date_out_of_range",
      date: input.date,
      feedStartDate: dateCheck.feedStartDate,
      feedEndDate: dateCheck.feedEndDate,
    };
  }

  const match = resolveStation(input.station, gtfs.stopsById);
  if (match.kind === "none") return { status: "no_match" };
  if (match.kind === "ambiguous") {
    return {
      status: "ambiguous",
      candidates: match.candidates.map((s) => ({
        stopId: s.stopId,
        stopName: s.stopName,
      })),
    };
  }

  const allowedAgencyIds = resolveOperator(input.operator, gtfs);
  if (allowedAgencyIds === "no_match") {
    return {
      status: "no_match_operator",
      operator: input.operator ?? "",
      available: Array.from(gtfs.agenciesById.values()).map(
        (a) => a.agencyName,
      ),
    };
  }

  const wantedLine = resolveLine(gtfs, input.line);
  if (wantedLine === "no_match") {
    return {
      status: "no_match_line",
      line: input.line ?? "",
      available: knownLines(gtfs),
    };
  }

  const allowedTypes = normalizeTrainTypes(input.trainTypes);
  const stopTimes = gtfs.stopTimesByStop.get(match.station.stopId) ?? [];
  const departures: Departure[] = [];

  for (const day of boardingServiceDays(input.date)) {
    for (const st of stopTimes) {
      // The day before only contributes what leaves after midnight.
      const departureMinutes =
        toMinutesGtfs(st.departureTime) + day.offsetMinutes;
      if (departureMinutes < 0) continue;
      const arrivalMinutes = toMinutesGtfs(st.arrivalTime) + day.offsetMinutes;

      const trip = gtfs.tripsById.get(st.tripId);
      if (!trip) continue;
      if (!serviceRunsOn(gtfs, trip.serviceId, day.gtfsDate)) continue;
      if (input.wheelchairOnly && trip.wheelchairAccessible !== 1) continue;

      // Skip terminus rows: GTFS stores arrival_time == departure_time there,
      // which would leak as a phantom departure.
      const tripStops = gtfs.stopTimesByTrip.get(st.tripId);
      const lastStop = tripStops?.[tripStops.length - 1];
      if (lastStop && st.stopSequence === lastStop.stopSequence) continue;

      const route = gtfs.routesById.get(trip.routeId);
      if (allowedAgencyIds && !(route && allowedAgencyIds.has(route.agencyId)))
        continue;
      if (!matchesTrainTypes(route, allowedTypes)) continue;

      // A board shows what the train is called as it leaves, so only the
      // stretch to its next stop counts: where a train changes its line here,
      // that is the new one.
      const nextStop = tripStops?.find(
        (other) => other.stopSequence > st.stopSequence,
      );
      const lines = nextStop
        ? linesBetween(gtfs, {
            tripId: trip.tripId,
            fromSequence: st.stopSequence,
            toSequence: nextStop.stopSequence,
          })
        : [];
      if (wantedLine && !lines.some((l) => l.line === wantedLine)) continue;

      const trainNumber = (
        route?.shortName ||
        trip.shortName ||
        trip.tripId
      ).trim();
      const agencyName = route
        ? (gtfs.agenciesById.get(route.agencyId)?.agencyName ?? "")
        : "";

      departures.push({
        tripId: trip.tripId,
        serviceDate: day.isoDate,
        trainNumber,
        trainName: route?.longName ? route.longName : null,
        lines,
        agency: agencyName,
        headsign: trip.headsign,
        departureTime: toClock(departureMinutes),
        arrivalTime: toClock(arrivalMinutes),
        // A train that pulled in before midnight and leaves after it has
        // its arrival on the evening before the date.
        ...dateTimesOffDate(input.date, {
          departMinutes: departureMinutes,
          arrivalMinutes,
        }),
        // ŽSR feed has no per-trip platform data — fall back to the station's
        // default platform_code when present.
        platformCode: match.station.platformCode,
        wheelchairAccessible: trip.wheelchairAccessible,
      });
    }
  }

  departures.sort((a, b) => a.departureTime.localeCompare(b.departureTime));
  const page = pageOfList(departures, input);
  return {
    status: "ok",
    station: match.station.stopName,
    date: input.date,
    found: page.found,
    nextOffset: page.nextOffset,
    departures: page.entries,
  };
}

function resolveOperator(
  operator: string | null,
  gtfs: GtfsIndex,
): ReadonlySet<string> | null | "no_match" {
  if (!operator) return null;
  const match = resolveAgencies(operator, gtfs.agenciesById);
  if (match.kind === "none") return "no_match";
  return new Set(match.agencies.map((a) => a.agencyId));
}
