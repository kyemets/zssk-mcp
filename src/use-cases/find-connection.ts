import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { Station } from "../entities/station.js";
import { pageOfList } from "./page-of-list.js";
import { resolvePlace } from "./resolve-place.js";
import { resolveStation } from "./resolve-station.js";
import { resolveAgencies } from "./resolve-agency.js";
import {
  serviceRunsOn,
  checkDateInRange,
  toMinutesGtfs,
  toClock,
  momentAt,
  dateTimesOffDate,
  type DateTimesOffDate,
  boardingServiceDays,
} from "./service-calendar.js";
import { matchesTrainTypes, normalizeTrainTypes } from "./train-category.js";
import { buildBookingLink, type BookingLink } from "./booking-link.js";
import {
  detectBorderCrossing,
  type BorderCrossing,
} from "./border-crossing.js";
import { buildBadges, type Badge } from "./badges.js";
import {
  knownLines,
  linesBetween,
  resolveLine,
  type TrainLine,
} from "./train-lines.js";

export type SortBy =
  | "earliest_departure"
  | "earliest_arrival"
  | "shortest_trip"
  // From the last train of the day backwards: the answer to "how late can
  // I leave?", and with arriveBy to "when must I leave to be there in time?".
  | "latest_departure";

export type FindConnectionInput = Readonly<{
  from: string;
  to: string;
  date: string;
  departureAfter: string;
  arriveBy: string | null;
  operator: string | null;
  trainTypes: ReadonlyArray<string> | null;
  via: string | null;
  wheelchairOnly: boolean;
  sortBy: SortBy;
  line: string | null;
  // Which part of the list the answer holds (see Page).
  offset: number;
  limit: number;
}>;

export type Connection = Readonly<{
  tripId: string;
  // Day the train's timetable belongs to — the day before `date` for a train
  // that started before midnight. Trip-based tools take this as their `date`.
  serviceDate: string;
  trainNumber: string;
  trainName: string | null;
  // Line numbers the train carries between fromStop and toStop; empty when
  // that stretch lies outside every regional transport system.
  lines: ReadonlyArray<TrainLine>;
  agency: string;
  headsign: string;
  fromStop: string;
  toStop: string;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  intermediateStops: number;
  wheelchairAccessible: 0 | 1 | 2;
  international: boolean;
  borderCountries: ReadonlyArray<string>;
  booking: BookingLink;
  badges: ReadonlyArray<Badge>;
}> &
  DateTimesOffDate;

type StationCandidate = Readonly<{ stopId: string; stopName: string }>;
type Which = "from" | "to" | "via";

export type FindConnectionResult =
  | Readonly<{
      status: "ok";
      date: string;
      // What `from` and `to` were taken to mean: a station's name or a
      // town's, and the stations it covers. Each connection says in
      // fromStop/toStop which of them the train is boarded and left at.
      from: string;
      fromStations: ReadonlyArray<string>;
      to: string;
      toStations: ReadonlyArray<string>;
      via: string | null;
      sortBy: SortBy;
      found: number;
      nextOffset: number | null;
      connections: ReadonlyArray<Connection>;
    }>
  | Readonly<{
      status: "ambiguous";
      which: Which;
      candidates: ReadonlyArray<StationCandidate>;
    }>
  | Readonly<{ status: "no_match"; which: Which }>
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


export function findConnection(
  gtfs: GtfsIndex,
  input: FindConnectionInput,
): FindConnectionResult {
  const dateCheck = checkDateInRange(gtfs, input.date);
  if (!dateCheck.ok) {
    return {
      status: "date_out_of_range",
      date: input.date,
      feedStartDate: dateCheck.feedStartDate,
      feedEndDate: dateCheck.feedEndDate,
    };
  }

  const fromMatch = resolvePlace(gtfs, input.from);
  if (fromMatch.kind === "none") return { status: "no_match", which: "from" };
  if (fromMatch.kind === "ambiguous") {
    return {
      status: "ambiguous",
      which: "from",
      candidates: fromMatch.candidates.map(toCandidate),
    };
  }

  const toMatch = resolvePlace(gtfs, input.to);
  if (toMatch.kind === "none") return { status: "no_match", which: "to" };
  if (toMatch.kind === "ambiguous") {
    return {
      status: "ambiguous",
      which: "to",
      candidates: toMatch.candidates.map(toCandidate),
    };
  }

  let viaStopId: string | null = null;
  let viaStopName: string | null = null;
  if (input.via) {
    const viaMatch = resolveStation(input.via, gtfs.stopsById);
    if (viaMatch.kind === "none") return { status: "no_match", which: "via" };
    if (viaMatch.kind === "ambiguous") {
      return {
        status: "ambiguous",
        which: "via",
        candidates: viaMatch.candidates.map(toCandidate),
      };
    }
    viaStopId = viaMatch.station.stopId;
    viaStopName = viaMatch.station.stopName;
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

  const afterMinutes = toMinutesGtfs(input.departureAfter);
  const arriveByMinutes = input.arriveBy ? toMinutesGtfs(input.arriveBy) : null;
  const fromStations = fromMatch.place.stations;
  const toStations = toMatch.place.stations;
  const wantedLine = resolveLine(gtfs, input.line);
  if (wantedLine === "no_match") {
    return {
      status: "no_match_line",
      line: input.line ?? "",
      available: knownLines(gtfs),
    };
  }

  const allowedTypes = normalizeTrainTypes(input.trainTypes);

  const connections: Connection[] = [];

  for (const day of boardingServiceDays(input.date)) {
    // A train that calls at several stations of the place being left is
    // offered once: from the first of them, in the place's order, where it
    // still fits the question.
    const offered = new Set<string>();

    for (const fromStation of fromStations) {
      for (const depart of gtfs.stopTimesByStop.get(fromStation.stopId) ?? []) {
        if (offered.has(depart.tripId)) continue;
        const departMinutes =
          toMinutesGtfs(depart.departureTime) + day.offsetMinutes;
        if (departMinutes < afterMinutes) continue;

        const trip = gtfs.tripsById.get(depart.tripId);
        if (!trip) continue;
        if (!serviceRunsOn(gtfs, trip.serviceId, day.gtfsDate)) continue;
        if (input.wheelchairOnly && trip.wheelchairAccessible !== 1) continue;

        const route = gtfs.routesById.get(trip.routeId);
        if (
          allowedAgencyIds &&
          !(route && allowedAgencyIds.has(route.agencyId))
        )
          continue;
        if (!matchesTrainTypes(route, allowedTypes)) continue;

        const tripStops = gtfs.stopTimesByTrip.get(depart.tripId);
        if (!tripStops) continue;

        // Likewise it is left at the first station of the place it is bound
        // for, in that place's order, that fits the question.
        const alighting = toStations
          .flatMap((toStation) => {
            const arrival = tripStops.find(
              (st) =>
                st.stopId === toStation.stopId &&
                st.stopSequence > depart.stopSequence,
            );
            if (!arrival) return [];
            return {
              toStation,
              arrival,
              arrivalMinutes:
                toMinutesGtfs(arrival.arrivalTime) + day.offsetMinutes,
              lines: linesBetween(gtfs, {
                tripId: trip.tripId,
                fromSequence: depart.stopSequence,
                toSequence: arrival.stopSequence,
              }),
            };
          })
          .find(
            ({ arrival, arrivalMinutes, lines }) =>
              (arriveByMinutes === null || arrivalMinutes <= arriveByMinutes) &&
              (viaStopId === null ||
                tripStops.some(
                  (st) =>
                    st.stopId === viaStopId &&
                    st.stopSequence > depart.stopSequence &&
                    st.stopSequence < arrival.stopSequence,
                )) &&
              (wantedLine === null ||
                lines.some((l) => l.line === wantedLine)),
          );
        if (!alighting) continue;
        const { toStation, arrival, arrivalMinutes, lines } = alighting;
        offered.add(depart.tripId);

        const trainNumber = (
          route?.shortName ||
          trip.shortName ||
          trip.tripId
        ).trim();
        const trainName = route?.longName ? route.longName : null;
        const agency = route
          ? gtfs.agenciesById.get(route.agencyId)
          : undefined;
        const agencyName = agency?.agencyName ?? "";
        const border: BorderCrossing = detectBorderCrossing(
          tripStops,
          trip.headsign,
          gtfs,
        );
        const booking = buildBookingLink(agency, {
          from: fromStation.stopName,
          to: toStation.stopName,
          leaves: momentAt(input.date, departMinutes),
        });

        connections.push({
          tripId: trip.tripId,
          serviceDate: day.isoDate,
          trainNumber,
          trainName,
          lines,
          agency: agencyName,
          headsign: trip.headsign,
          fromStop: fromStation.stopName,
          toStop: toStation.stopName,
          departureTime: toClock(departMinutes),
          arrivalTime: toClock(arrivalMinutes),
          ...dateTimesOffDate(input.date, { departMinutes, arrivalMinutes }),
          durationMinutes: arrivalMinutes - departMinutes,
          intermediateStops: arrival.stopSequence - depart.stopSequence - 1,
          wheelchairAccessible: trip.wheelchairAccessible,
          international: border.international,
          borderCountries: border.countries,
          booking,
          badges: buildBadges({
            wheelchairAccessible: trip.wheelchairAccessible,
            international: border.international,
            borderCountries: border.countries,
            trainNumber,
          }),
        });
      }
    }
  }

  sortConnections(connections, input.sortBy);
  const page = pageOfList(connections, input);
  return {
    status: "ok",
    date: input.date,
    from: fromMatch.place.name,
    fromStations: fromStations.map((station) => station.stopName),
    to: toMatch.place.name,
    toStations: toStations.map((station) => station.stopName),
    via: viaStopName,
    sortBy: input.sortBy,
    found: page.found,
    nextOffset: page.nextOffset,
    connections: page.entries,
  };
}

function sortConnections(connections: Connection[], sortBy: SortBy): void {
  switch (sortBy) {
    case "earliest_departure":
      connections.sort((a, b) =>
        a.departureTime.localeCompare(b.departureTime),
      );
      return;
    case "earliest_arrival":
      connections.sort(
        (a, b) =>
          a.arrivalTime.localeCompare(b.arrivalTime) ||
          a.departureTime.localeCompare(b.departureTime),
      );
      return;
    case "shortest_trip":
      connections.sort(
        (a, b) =>
          a.durationMinutes - b.durationMinutes ||
          a.departureTime.localeCompare(b.departureTime),
      );
      return;
    case "latest_departure":
      connections.sort(
        (a, b) =>
          b.departureTime.localeCompare(a.departureTime) ||
          a.durationMinutes - b.durationMinutes,
      );
      return;
  }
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

function toCandidate(s: Station): StationCandidate {
  return { stopId: s.stopId, stopName: s.stopName };
}
