import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { Station } from "../entities/station.js";
import type { Trip } from "../entities/trip.js";
import type { StopTime } from "../entities/stop-time.js";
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
  onwardServiceDays,
  followingServiceDays,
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
  // How long the change may take, in minutes from the first train's arrival
  // to the second one's departure: time enough to cross the station, and a
  // wait the traveller is ready for.
  minTransferMinutes: number;
  maxTransferMinutes: number;
  // Which part of the list the answer holds (see Page).
  offset: number;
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
}> &
  DateTimesOffDate;

export type Itinerary = Readonly<{
  departureTime: string;
  arrivalTime: string;
  transferAt: string;
  transferWaitMinutes: number;
  totalDurationMinutes: number;
  international: boolean;
  borderCountries: ReadonlyArray<string>;
  legs: readonly [Leg, Leg];
}> &
  DateTimesOffDate;

type StationCandidate = Readonly<{ stopId: string; stopName: string }>;
type Which = "from" | "to" | "via";

export type FindTransferResult =
  | Readonly<{
      status: "ok";
      date: string;
      // What `from` and `to` were taken to mean: a station's name or a
      // town's, and the stations it covers. Each leg says in fromStop/toStop
      // which of them the train is boarded and left at.
      from: string;
      fromStations: ReadonlyArray<string>;
      to: string;
      toStations: ReadonlyArray<string>;
      via: string | null;
      sortBy: SortBy;
      found: number;
      nextOffset: number | null;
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

// One change only here. Journeys with two are looked for on their own, in
// find-connection-with-two-transfers.ts, and share with this search what
// the question means.

// The question apart from how its answer is ordered and cut.
export type TransferQuestion = Omit<
  FindTransferInput,
  "sortBy" | "offset" | "limit"
>;

// A question taken to mean something: the stations its places stand for,
// the trains that may be ridden, and its clocks as minutes of the date.
export type UnderstoodQuestion = Readonly<{
  fromName: string;
  fromStations: ReadonlyArray<Station>;
  fromIds: ReadonlySet<string>;
  toName: string;
  toStations: ReadonlyArray<Station>;
  toIds: ReadonlySet<string>;
  viaStopId: string | null;
  viaStopName: string | null;
  allowedAgencyIds: ReadonlySet<string> | null;
  allowedTypes: ReadonlySet<string> | null;
  afterMinutes: number;
  arriveByMinutes: number | null;
}>;

export type QuestionRefusal = Exclude<FindTransferResult, { status: "ok" }>;

export function understandQuestion(
  gtfs: GtfsIndex,
  input: TransferQuestion,
): Readonly<{ status: "ok"; question: UnderstoodQuestion }> | QuestionRefusal {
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

  const fromStations = fromMatch.place.stations;
  const toStations = toMatch.place.stations;
  return {
    status: "ok",
    question: {
      fromName: fromMatch.place.name,
      fromStations,
      fromIds: new Set(fromStations.map((station) => station.stopId)),
      toName: toMatch.place.name,
      toStations,
      toIds: new Set(toStations.map((station) => station.stopId)),
      viaStopId,
      viaStopName,
      allowedAgencyIds,
      allowedTypes: normalizeTrainTypes(input.trainTypes),
      afterMinutes: toMinutesGtfs(input.departureAfter),
      arriveByMinutes: input.arriveBy ? toMinutesGtfs(input.arriveBy) : null,
    },
  };
}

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
  const understood = understandQuestion(gtfs, input);
  if (understood.status !== "ok") return understood;
  const {
    fromStations,
    toStations,
    fromIds,
    toIds,
    viaStopId,
    allowedAgencyIds,
    allowedTypes,
    afterMinutes,
    arriveByMinutes,
  } = understood.question;
  const leg2Days = onwardServiceDays(input.date);

  // Every way to change once that fits the question, boards a train of the
  // given service day and is there by `latestArrival`. Most are thrown away
  // below, so only what that choice needs is kept; legs are built for the
  // journeys that survive it.
  const changesBoardedOn = (
    leg1Day: ServiceDay,
    latestArrival: number | null,
  ): Change[] => {
    const changes: Change[] = [];

    // Where each train can still be boarded in the place being left. A
    // train's calls keep the place's order, so the first one found before
    // a change station is the one to board at.
    const boardings = new Map<string, StopTime[]>();
    for (const fromStation of fromStations) {
      for (const call of gtfs.stopTimesByStop.get(fromStation.stopId) ?? []) {
        const departs =
          toMinutesGtfs(call.departureTime) + leg1Day.offsetMinutes;
        if (departs < afterMinutes) continue;
        if (latestArrival !== null && departs > latestArrival) continue;
        boardings.set(call.tripId, [
          ...(boardings.get(call.tripId) ?? []),
          call,
        ]);
      }
    }

    for (const [leg1TripId, leg1Boardings] of boardings) {
      const leg1Trip = gtfs.tripsById.get(leg1TripId);
      if (!leg1Trip) continue;
      if (!serviceRunsOn(gtfs, leg1Trip.serviceId, leg1Day.gtfsDate)) continue;
      if (input.wheelchairOnly && leg1Trip.wheelchairAccessible !== 1) continue;
      if (allowedAgencyIds && !agencyAllowed(gtfs, leg1Trip, allowedAgencyIds))
        continue;
      if (!matchesTrainTypes(gtfs.routesById.get(leg1Trip.routeId), allowedTypes))
        continue;

      const leg1Stops = gtfs.stopTimesByTrip.get(leg1TripId);
      if (!leg1Stops) continue;

      // A train that reaches the destination by itself is a direct train,
      // not a first leg.
      const earliestBoarding = Math.min(
        ...leg1Boardings.map((call) => call.stopSequence),
      );
      const reachesToDirectly = leg1Stops.some(
        (st) => toIds.has(st.stopId) && st.stopSequence > earliestBoarding,
      );
      if (reachesToDirectly) continue;

      for (const intermediate of leg1Stops) {
        // Changing inside the place being left is no change at all: the
        // second train could have been boarded there to begin with.
        if (fromIds.has(intermediate.stopId)) continue;
        const leg1Dep = leg1Boardings.find(
          (call) => call.stopSequence < intermediate.stopSequence,
        );
        if (!leg1Dep) continue;
        const leg1DepMinutes =
          toMinutesGtfs(leg1Dep.departureTime) + leg1Day.offsetMinutes;

        const hubArrivalMinutes =
          toMinutesGtfs(intermediate.arrivalTime) + leg1Day.offsetMinutes;
        for (const leg2Dep of gtfs.stopTimesByStop.get(intermediate.stopId) ??
          []) {
          if (leg2Dep.tripId === leg1TripId) continue;

          // The longest wait that can be asked for is shorter than a day,
          // so at most one service day can put this departure inside it.
          const leg2DepGtfsMinutes = toMinutesGtfs(leg2Dep.departureTime);
          const leg2Day = leg2Days.find((day) => {
            const wait =
              leg2DepGtfsMinutes + day.offsetMinutes - hubArrivalMinutes;
            return (
              wait >= input.minTransferMinutes &&
              wait <= input.maxTransferMinutes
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

          // The second train is left at the first station of the place
          // being travelled to, in that place's order, that fits the
          // question. A `via` may be the change station or lie on either leg.
          const leg2Arr = toStations
            .flatMap(
              (toStation) =>
                leg2Stops.find(
                  (st) =>
                    st.stopId === toStation.stopId &&
                    st.stopSequence > leg2Dep.stopSequence,
                ) ?? [],
            )
            .find(
              (arrival) =>
                (latestArrival === null ||
                  toMinutesGtfs(arrival.arrivalTime) + leg2Day.offsetMinutes <=
                    latestArrival) &&
                (viaStopId === null ||
                  intermediate.stopId === viaStopId ||
                  leg1Stops.some(
                    (st) =>
                      st.stopId === viaStopId &&
                      st.stopSequence > leg1Dep.stopSequence &&
                      st.stopSequence < intermediate.stopSequence,
                  ) ||
                  leg2Stops.some(
                    (st) =>
                      st.stopId === viaStopId &&
                      st.stopSequence > leg2Dep.stopSequence &&
                      st.stopSequence < arrival.stopSequence,
                  )),
            );
          if (!leg2Arr) continue;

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
            arriveMinutes:
              toMinutesGtfs(leg2Arr.arrivalTime) + leg2Day.offsetMinutes,
            waitMinutes: leg2DepMinutes - hubArrivalMinutes,
          });
        }
      }
    }

    return changes;
  };

  const changes = boardingServiceDays(input.date).flatMap((day) =>
    changesBoardedOn(day, arriveByMinutes),
  );

  // A journey that runs on past midnight has the next service day's journeys
  // for rivals as well. Those are not offered here, so only the ones that
  // could matter are looked for: they are there before the last of this
  // day's journeys is.
  const lastArrival = Math.max(
    ...changes.map((change) => change.arriveMinutes),
  );
  const nextDayRivals = followingServiceDays(input.date).flatMap((day) =>
    lastArrival >= day.offsetMinutes ? changesBoardedOn(day, lastArrival) : [],
  );

  // Two trains that share several stations offer a change at each of them,
  // and it is the same journey every time. Keep the change with the longest
  // wait: the arrival is the same, and it leaves the most slack if the first
  // train runs late.
  const byTrains = new Map<string, Change>();
  for (const change of changes) {
    const trains = JSON.stringify([
      change.leg1Day.gtfsDate,
      change.leg1Dep.tripId,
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
  // way of catching the same onward train, and with nights spent on a
  // detour that the morning's trains make pointless.
  const rivals = [...distinct, ...nextDayRivals];
  const worthTaking = distinct.filter(
    (change) =>
      !rivals.some(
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
      ...dateTimesOffDate(input.date, {
        departMinutes: change.departMinutes,
        arrivalMinutes: change.arriveMinutes,
      }),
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
          gtfs.stopsById.get(change.leg1Dep.stopId),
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
          gtfs.stopsById.get(change.leg2Arr.stopId),
          input.date,
          change.leg2Day,
        ),
      ],
    };
  });

  sortItineraries(itineraries, input.sortBy);
  const page = pageOfList(itineraries, input);

  return {
    status: "ok",
    date: input.date,
    from: understood.question.fromName,
    fromStations: fromStations.map((station) => station.stopName),
    to: understood.question.toName,
    toStations: toStations.map((station) => station.stopName),
    via: understood.question.viaStopName,
    sortBy: input.sortBy,
    found: page.found,
    nextOffset: page.nextOffset,
    itineraries: page.entries,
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
    case "latest_departure":
      itineraries.sort((a, b) =>
        b.departureTime.localeCompare(a.departureTime),
      );
      return;
  }
}

export function makeLeg(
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
    ...dateTimesOffDate(date, { departMinutes, arrivalMinutes }),
    durationMinutes: arrivalMinutes - departMinutes,
    intermediateStops: arr.stopSequence - dep.stopSequence - 1,
    wheelchairAccessible: trip.wheelchairAccessible,
    booking: buildBookingLink(agency, {
      from: fromName,
      to: toName,
      leaves: momentAt(date, departMinutes),
    }),
    badges: buildBadges({
      wheelchairAccessible: trip.wheelchairAccessible,
      trainNumber,
    }),
  };
}

export function agencyAllowed(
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
