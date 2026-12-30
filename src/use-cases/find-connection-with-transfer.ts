import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { Station } from "../entities/station.js";
import type { Trip } from "../entities/trip.js";
import type { StopTime } from "../entities/stop-time.js";
import { resolveStation } from "./resolve-station.js";
import { resolveAgencies } from "./resolve-agency.js";
import {
  serviceRunsOn,
  checkDateInRange,
  toMinutesGtfs,
  toClock,
  boardingServiceDays,
  onwardServiceDays,
  type ServiceDay,
} from "./service-calendar.js";
import { matchesTrainTypes, normalizeTrainTypes } from "./train-category.js";
import { buildBookingLink, type BookingLink } from "./booking-link.js";
import { detectBorderCrossing } from "./border-crossing.js";
import { buildBadges, type Badge } from "./badges.js";
import { linesBetween, type TrainLine } from "./train-lines.js";
import type { SortBy } from "./find-connection.js";

export type FindTransferInput = Readonly<{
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
  limit: number;
}>;

export type Leg = Readonly<{
  tripId: string;
  // Day the train's timetable belongs to — it can differ from the queried
  // date and between the two legs when the journey runs across midnight.
  // Trip-based tools take this as their `date`.
  serviceDate: string;
  trainNumber: string;
  trainName: string | null;
  // Line numbers the train carries on this leg; empty when the leg lies
  // outside every regional transport system.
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
  booking: BookingLink;
  badges: ReadonlyArray<Badge>;
}>;

export type Itinerary = Readonly<{
  departureTime: string;
  arrivalTime: string;
  transferAt: string;
  transferWaitMinutes: number;
  totalDurationMinutes: number;
  international: boolean;
  borderCountries: ReadonlyArray<string>;
  legs: readonly [Leg, Leg];
}>;

type StationCandidate = Readonly<{ stopId: string; stopName: string }>;
type Which = "from" | "to" | "via";

export type FindTransferResult =
  | Readonly<{
      status: "ok";
      date: string;
      from: string;
      to: string;
      via: string | null;
      sortBy: SortBy;
      itineraries: ReadonlyArray<Itinerary>;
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
      status: "date_out_of_range";
      date: string;
      feedStartDate: string;
      feedEndDate: string;
    }>;

// Policy: single transfer only, 5 min ≤ wait ≤ 180 min. Multi-leg search
// explodes combinatorially and the extra legs add more noise than value.
const MIN_TRANSFER_MINUTES = 5;
const MAX_TRANSFER_WAIT_MINUTES = 180;

// One way of changing trains, before it is decided whether it is worth
// offering: the two trains, where they meet, and the times that decide.
type Change = Readonly<{
  leg1Day: ServiceDay;
  leg1Trip: Trip;
  leg1Dep: StopTime;
  leg1Stops: ReadonlyArray<StopTime>;
  hub: StopTime;
  leg2Day: ServiceDay;
  leg2Trip: Trip;
  leg2Dep: StopTime;
  leg2Arr: StopTime;
  leg2Stops: ReadonlyArray<StopTime>;
  departMinutes: number;
  arriveMinutes: number;
  waitMinutes: number;
}>;

export function findConnectionWithTransfer(
  gtfs: GtfsIndex,
  input: FindTransferInput,
): FindTransferResult {
  const dateCheck = checkDateInRange(gtfs, input.date);
  if (!dateCheck.ok) {
    return {
      status: "date_out_of_range",
      date: input.date,
      feedStartDate: dateCheck.feedStartDate,
      feedEndDate: dateCheck.feedEndDate,
    };
  }

  const fromMatch = resolveStation(input.from, gtfs.stopsById);
  if (fromMatch.kind === "none") return { status: "no_match", which: "from" };
  if (fromMatch.kind === "ambiguous") {
    return {
      status: "ambiguous",
      which: "from",
      candidates: fromMatch.candidates.map(toCandidate),
    };
  }

  const toMatch = resolveStation(input.to, gtfs.stopsById);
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
  const leg2Days = onwardServiceDays(input.date);
  const fromId = fromMatch.station.stopId;
  const toId = toMatch.station.stopId;
  const allowedTypes = normalizeTrainTypes(input.trainTypes);

  // Every way to change once that fits the question. Most are thrown away
  // below, so only what that choice needs is kept; legs are built for the
  // journeys that survive it.
  const changes: Change[] = [];

  for (const leg1Day of boardingServiceDays(input.date)) {
    for (const leg1Dep of gtfs.stopTimesByStop.get(fromId) ?? []) {
      const leg1DepMinutes =
        toMinutesGtfs(leg1Dep.departureTime) + leg1Day.offsetMinutes;
      if (leg1DepMinutes < afterMinutes) continue;

      const leg1Trip = gtfs.tripsById.get(leg1Dep.tripId);
      if (!leg1Trip) continue;
      if (!serviceRunsOn(gtfs, leg1Trip.serviceId, leg1Day.gtfsDate)) continue;
      if (input.wheelchairOnly && leg1Trip.wheelchairAccessible !== 1) continue;
      if (allowedAgencyIds && !agencyAllowed(gtfs, leg1Trip, allowedAgencyIds))
        continue;
      if (!matchesTrainTypes(gtfs.routesById.get(leg1Trip.routeId), allowedTypes))
        continue;

      const leg1Stops = gtfs.stopTimesByTrip.get(leg1Dep.tripId);
      if (!leg1Stops) continue;

      const reachesToDirectly = leg1Stops.some(
        (st) => st.stopId === toId && st.stopSequence > leg1Dep.stopSequence,
      );
      if (reachesToDirectly) continue;

      for (const intermediate of leg1Stops) {
        if (intermediate.stopSequence <= leg1Dep.stopSequence) continue;
        if (intermediate.stopId === fromId || intermediate.stopId === toId)
          continue;

        const hubArrivalMinutes =
          toMinutesGtfs(intermediate.arrivalTime) + leg1Day.offsetMinutes;
        for (const leg2Dep of gtfs.stopTimesByStop.get(intermediate.stopId) ??
          []) {
          if (leg2Dep.tripId === leg1Dep.tripId) continue;

          // The wait window is far shorter than a day, so at most one
          // service day can put this departure inside it.
          const leg2DepGtfsMinutes = toMinutesGtfs(leg2Dep.departureTime);
          const leg2Day = leg2Days.find((day) => {
            const wait =
              leg2DepGtfsMinutes + day.offsetMinutes - hubArrivalMinutes;
            return (
              wait >= MIN_TRANSFER_MINUTES && wait <= MAX_TRANSFER_WAIT_MINUTES
            );
          });
          if (!leg2Day) continue;
          const leg2DepMinutes = leg2DepGtfsMinutes + leg2Day.offsetMinutes;

          const leg2Trip = gtfs.tripsById.get(leg2Dep.tripId);
          if (!leg2Trip) continue;
          if (!serviceRunsOn(gtfs, leg2Trip.serviceId, leg2Day.gtfsDate))
            continue;
          if (input.wheelchairOnly && leg2Trip.wheelchairAccessible !== 1)
            continue;
          if (
            allowedAgencyIds &&
            !agencyAllowed(gtfs, leg2Trip, allowedAgencyIds)
          )
            continue;
          if (
            !matchesTrainTypes(
              gtfs.routesById.get(leg2Trip.routeId),
              allowedTypes,
            )
          )
            continue;

          const leg2Stops = gtfs.stopTimesByTrip.get(leg2Dep.tripId);
          if (!leg2Stops) continue;
          const leg2Arr = leg2Stops.find(
            (st) => st.stopId === toId && st.stopSequence > leg2Dep.stopSequence,
          );
          if (!leg2Arr) continue;
          const leg2ArrMinutes =
            toMinutesGtfs(leg2Arr.arrivalTime) + leg2Day.offsetMinutes;
          if (arriveByMinutes !== null && leg2ArrMinutes > arriveByMinutes)
            continue;

          if (viaStopId) {
            const isInterchange = intermediate.stopId === viaStopId;
            const onLeg1 =
              !isInterchange &&
              leg1Stops.some(
                (st) =>
                  st.stopId === viaStopId &&
                  st.stopSequence > leg1Dep.stopSequence &&
                  st.stopSequence < intermediate.stopSequence,
              );
            const onLeg2 =
              !isInterchange &&
              !onLeg1 &&
              leg2Stops.some(
                (st) =>
                  st.stopId === viaStopId &&
                  st.stopSequence > leg2Dep.stopSequence &&
                  st.stopSequence < leg2Arr.stopSequence,
              );
            if (!isInterchange && !onLeg1 && !onLeg2) continue;
          }

          changes.push({
            leg1Day,
            leg1Trip,
            leg1Dep,
            leg1Stops,
            hub: intermediate,
            leg2Day,
            leg2Trip,
            leg2Dep,
            leg2Arr,
            leg2Stops,
            departMinutes: leg1DepMinutes,
            arriveMinutes: leg2ArrMinutes,
            waitMinutes: leg2DepMinutes - hubArrivalMinutes,
          });
        }
      }
    }
  }

  // Two trains that share several stations offer a change at each of them,
  // and it is the same journey every time. Keep the change with the longest
  // wait: the arrival is the same, and it leaves the most slack if the first
  // train runs late.
  const byTrains = new Map<string, Change>();
  for (const change of changes) {
    const trains = JSON.stringify([
      change.leg1Day.gtfsDate,
      change.leg1Dep.tripId,
      change.leg1Dep.stopSequence,
      change.leg2Day.gtfsDate,
      change.leg2Dep.tripId,
    ]);
    const kept = byTrains.get(trains);
    if (!kept || change.waitMinutes > kept.waitMinutes) {
      byTrains.set(trains, change);
    }
  }
  const distinct = Array.from(byTrains.values());

  // A journey is worth offering only if no other leaves no earlier and
  // arrives no later. Without this the answer fills up with every slower
  // way of catching the same onward train.
  const worthTaking = distinct.filter(
    (change) =>
      !distinct.some(
        (other) =>
          other.departMinutes >= change.departMinutes &&
          other.arriveMinutes <= change.arriveMinutes &&
          (other.departMinutes > change.departMinutes ||
            other.arriveMinutes < change.arriveMinutes),
      ),
  );

  const itineraries = worthTaking.map((change): Itinerary => {
    const hubStation = gtfs.stopsById.get(change.hub.stopId);
    const leg1Border = detectBorderCrossing(
      change.leg1Stops,
      change.leg1Trip.headsign,
      gtfs,
    );
    const leg2Border = detectBorderCrossing(
      change.leg2Stops,
      change.leg2Trip.headsign,
      gtfs,
    );
    const allCountries = Array.from(
      new Set([...leg1Border.countries, ...leg2Border.countries]),
    ).sort();

    return {
      departureTime: toClock(change.departMinutes),
      arrivalTime: toClock(change.arriveMinutes),
      transferAt: hubStation?.stopName ?? change.hub.stopId,
      transferWaitMinutes: change.waitMinutes,
      totalDurationMinutes: change.arriveMinutes - change.departMinutes,
      international: allCountries.length > 0,
      borderCountries: allCountries,
      legs: [
        makeLeg(
          gtfs,
          change.leg1Trip,
          change.leg1Dep,
          change.hub,
          fromMatch.station,
          hubStation,
          input.date,
          change.leg1Day,
        ),
        makeLeg(
          gtfs,
          change.leg2Trip,
          change.leg2Dep,
          change.leg2Arr,
          hubStation,
          toMatch.station,
          input.date,
          change.leg2Day,
        ),
      ],
    };
  });

  sortItineraries(itineraries, input.sortBy);

  return {
    status: "ok",
    date: input.date,
    from: fromMatch.station.stopName,
    to: toMatch.station.stopName,
    via: viaStopName,
    sortBy: input.sortBy,
    itineraries: itineraries.slice(0, input.limit),
  };
}

function sortItineraries(itineraries: Itinerary[], sortBy: SortBy): void {
  switch (sortBy) {
    case "earliest_departure":
      itineraries.sort(
        (a, b) =>
          a.departureTime.localeCompare(b.departureTime) ||
          a.totalDurationMinutes - b.totalDurationMinutes,
      );
      return;
    case "earliest_arrival":
      itineraries.sort(
        (a, b) =>
          a.arrivalTime.localeCompare(b.arrivalTime) ||
          a.totalDurationMinutes - b.totalDurationMinutes,
      );
      return;
    case "shortest_trip":
      itineraries.sort(
        (a, b) =>
          a.totalDurationMinutes - b.totalDurationMinutes ||
          a.departureTime.localeCompare(b.departureTime),
      );
      return;
  }
}

function makeLeg(
  gtfs: GtfsIndex,
  trip: Trip,
  dep: StopTime,
  arr: StopTime,
  fromStation: Station | undefined,
  toStation: Station | undefined,
  date: string,
  day: ServiceDay,
): Leg {
  const route = gtfs.routesById.get(trip.routeId);
  const trainNumber = (
    route?.shortName ||
    trip.shortName ||
    trip.tripId
  ).trim();
  const agency = route ? gtfs.agenciesById.get(route.agencyId) : undefined;
  const agencyName = agency?.agencyName ?? "";
  const fromName = fromStation?.stopName ?? dep.stopId;
  const toName = toStation?.stopName ?? arr.stopId;
  const departMinutes = toMinutesGtfs(dep.departureTime) + day.offsetMinutes;
  const arrivalMinutes = toMinutesGtfs(arr.arrivalTime) + day.offsetMinutes;
  return {
    tripId: trip.tripId,
    serviceDate: day.isoDate,
    trainNumber,
    trainName: route?.longName ? route.longName : null,
    lines: linesBetween(gtfs, {
      tripId: trip.tripId,
      fromSequence: dep.stopSequence,
      toSequence: arr.stopSequence,
    }),
    agency: agencyName,
    headsign: trip.headsign,
    fromStop: fromName,
    toStop: toName,
    departureTime: toClock(departMinutes),
    arrivalTime: toClock(arrivalMinutes),
    durationMinutes: arrivalMinutes - departMinutes,
    intermediateStops: arr.stopSequence - dep.stopSequence - 1,
    wheelchairAccessible: trip.wheelchairAccessible,
    booking: buildBookingLink(agency, {
      from: fromName,
      to: toName,
      date,
      departureTime: toClock(departMinutes),
    }),
    badges: buildBadges({
      wheelchairAccessible: trip.wheelchairAccessible,
      trainNumber,
    }),
  };
}

function agencyAllowed(
  gtfs: GtfsIndex,
  trip: Trip,
  allowed: ReadonlySet<string>,
): boolean {
  const route = gtfs.routesById.get(trip.routeId);
  return route !== undefined && allowed.has(route.agencyId);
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
