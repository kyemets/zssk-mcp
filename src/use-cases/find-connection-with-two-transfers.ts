import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { StopTime } from "../entities/stop-time.js";
import type { Trip } from "../entities/trip.js";
import { detectBorderCrossing } from "./border-crossing.js";
import {
  agencyAllowed,
  makeLeg,
  understandQuestion,
  type Leg,
  type QuestionRefusal,
  type TransferQuestion,
} from "./find-connection-with-transfer.js";
import {
  boardingServiceDays,
  dateTimesOffDate,
  followingServiceDays,
  onwardServiceDays,
  serviceRunsOn,
  toClock,
  toMinutesGtfs,
  type DateTimesOffDate,
  type ServiceDay,
} from "./service-calendar.js";
import { matchesTrainTypes } from "./train-category.js";

// One change of trains: where, and how long from the arrival of one train
// to the departure of the next.
export type Transfer = Readonly<{ at: string; waitMinutes: number }>;

export type TwoTransferItinerary = Readonly<{
  departureTime: string;
  arrivalTime: string;
  transfers: readonly [Transfer, Transfer];
  totalDurationMinutes: number;
  international: boolean;
  borderCountries: ReadonlyArray<string>;
  legs: readonly [Leg, Leg, Leg];
}> &
  DateTimesOffDate;

export type FindTwoTransfersResult =
  | Readonly<{
      status: "ok";
      // In no order of their own: the single search puts them among the
      // journeys with fewer changes, sorts the lot and cuts the answer.
      itineraries: ReadonlyArray<TwoTransferItinerary>;
    }>
  | QuestionRefusal;

// A train of a service day, ridden from one of its calls to a later one.
type Ride = Readonly<{
  trip: Trip;
  day: ServiceDay;
  stops: ReadonlyArray<StopTime>;
  board: StopTime;
  alight: StopTime;
}>;

// A train boarded at a station on a service day, and the minute it leaves,
// counted from the midnight that begins the date asked about.
type Boarding = Readonly<{
  trip: Trip;
  day: ServiceDay;
  stops: ReadonlyArray<StopTime>;
  board: StopTime;
  departMinutes: number;
}>;

// A boarding of a train that can be the middle one, and where in its calls
// the first one it can be left at is.
type MiddleBoarding = Boarding & Readonly<{ next: number }>;

// A boarding of a train that goes on to the place travelled to, and its
// calls there in the place's order: it is left at the first that is in
// time, or the first in time that it reaches by way of the `via` station.
type LastBoarding = Boarding &
  Readonly<{
    ends: ReadonlyArray<
      Readonly<{ call: StopTime; arriveMinutes: number; throughVia: boolean }>
    >;
  }>;

// How a ride on the middle train ends: the call it is left at, the last
// train taken from there and the wait for it.
type Onward = Readonly<{
  hub: StopTime;
  last: Ride;
  waitMinutes: number;
  arriveMinutes: number;
}>;

// The ways on from a middle train: for each of its calls, the best way on
// from that call or a later one. `throughVia` holds only the ways whose
// last train goes through the `via` station.
type OnwardWays = Readonly<{
  any: ReadonlyArray<Onward | null>;
  throughVia: ReadonlyArray<Onward | null>;
}>;

// Three trains and two changes, before it is decided whether the journey
// is worth offering.
type TwoChanges = Readonly<{
  rides: readonly [Ride, Ride, Ride];
  waits: readonly [number, number];
  departMinutes: number;
  arriveMinutes: number;
}>;

// Journeys on three trains. The first and the middle train are tried the
// way the search with one change tries its two; what makes three affordable
// is that the way on from a middle train does not depend on how it was
// reached, so it is worked out once for each middle train and kept.
//
// A journey is made of trains of the day before the date, the date and the
// day after. A wait of half a day at both changes can reach further than
// that; such a journey is not found.
export function findConnectionWithTwoTransfers(
  gtfs: GtfsIndex,
  input: TransferQuestion,
): FindTwoTransfersResult {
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
  const onwardDays = onwardServiceDays(input.date);

  // A train of a service day that the question lets the traveller ride.
  const ridable = new Map<string, Trip | null>();
  const trainToRide = (tripId: string, day: ServiceDay): Trip | null => {
    const key = `${tripId}|${day.gtfsDate}`;
    const known = ridable.get(key);
    if (known !== undefined) return known;
    const trip = gtfs.tripsById.get(tripId);
    const fits =
      trip !== undefined &&
      serviceRunsOn(gtfs, trip.serviceId, day.gtfsDate) &&
      (!input.wheelchairOnly || trip.wheelchairAccessible === 1) &&
      (!allowedAgencyIds || agencyAllowed(gtfs, trip, allowedAgencyIds)) &&
      matchesTrainTypes(gtfs.routesById.get(trip.routeId), allowedTypes);
    ridable.set(key, fits ? trip : null);
    return fits ? trip : null;
  };

  const goesThroughVia = (
    stops: ReadonlyArray<StopTime>,
    board: StopTime,
    alight: StopTime,
  ): boolean =>
    viaStopId !== null &&
    stops.some(
      (call) =>
        call.stopId === viaStopId &&
        call.stopSequence > board.stopSequence &&
        call.stopSequence < alight.stopSequence,
    );
  const reachesDestinationAfter = (
    stops: ReadonlyArray<StopTime>,
    stopSequence: number,
  ): boolean =>
    stops.some(
      (call) => toIds.has(call.stopId) && call.stopSequence > stopSequence,
    );

  // Boardings are kept in the order they leave, so the ones inside a wait
  // are found without looking at the rest of the day: this is where in
  // such a list the first that leaves at `minutes` or later is.
  const firstLeavingFrom = (
    boardings: ReadonlyArray<Boarding>,
    minutes: number,
  ): number => {
    let low = 0;
    let high = boardings.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((boardings[middle]?.departMinutes ?? Infinity) < minutes) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  };
  const inOrderOfLeaving = (a: Boarding, b: Boarding): number =>
    a.departMinutes - b.departMinutes;

  // The trains that can be the middle one, by the station they are boarded
  // at. A train that goes on to the place travelled to is not among them:
  // it is ridden there, which is a journey with one change.
  const middleBoardingsAt = new Map<string, ReadonlyArray<MiddleBoarding>>();
  const middleTrainsFrom = (stopId: string): ReadonlyArray<MiddleBoarding> => {
    const known = middleBoardingsAt.get(stopId);
    if (known) return known;
    const boardings: MiddleBoarding[] = [];
    for (const board of gtfs.stopTimesByStop.get(stopId) ?? []) {
      const stops = gtfs.stopTimesByTrip.get(board.tripId);
      if (!stops) continue;
      if (reachesDestinationAfter(stops, board.stopSequence)) continue;
      const next =
        stops.findIndex((call) => call.stopSequence === board.stopSequence) +
        1;
      const departs = toMinutesGtfs(board.departureTime);
      for (const day of onwardDays) {
        const trip = trainToRide(board.tripId, day);
        if (!trip) continue;
        boardings.push({
          trip,
          day,
          stops,
          board,
          next,
          departMinutes: departs + day.offsetMinutes,
        });
      }
    }
    boardings.sort(inOrderOfLeaving);
    middleBoardingsAt.set(stopId, boardings);
    return boardings;
  };

  // The last trains, by the station they are boarded at. A change in the
  // place being left is no change at all, so no station of it is one. A
  // station of the place travelled to needs no such rule: a train that
  // gets there is no middle train.
  const lastBoardingsAt = new Map<string, LastBoarding[]>();
  const tripsToDestination = new Set(
    toStations.flatMap((station) =>
      (gtfs.stopTimesByStop.get(station.stopId) ?? []).map(
        (call) => call.tripId,
      ),
    ),
  );
  for (const tripId of tripsToDestination) {
    const stops = gtfs.stopTimesByTrip.get(tripId);
    if (!stops) continue;
    const callsAtDestination = toStations.flatMap((station) =>
      stops
        .filter((call) => call.stopId === station.stopId)
        .map((call) => ({ call, arrives: toMinutesGtfs(call.arrivalTime) })),
    );
    for (const day of onwardDays) {
      const trip = trainToRide(tripId, day);
      if (!trip) continue;
      for (const board of stops) {
        if (fromIds.has(board.stopId)) continue;
        const ends = callsAtDestination
          .filter(({ call }) => call.stopSequence > board.stopSequence)
          .map(({ call, arrives }) => ({
            call,
            arriveMinutes: arrives + day.offsetMinutes,
            throughVia: goesThroughVia(stops, board, call),
          }));
        if (ends.length === 0) continue;
        const fromHere = lastBoardingsAt.get(board.stopId) ?? [];
        fromHere.push({
          trip,
          day,
          stops,
          board,
          departMinutes: toMinutesGtfs(board.departureTime) + day.offsetMinutes,
          ends,
        });
        lastBoardingsAt.set(board.stopId, fromHere);
      }
    }
  }
  for (const boardings of lastBoardingsAt.values()) {
    boardings.sort(inOrderOfLeaving);
  }

  // Of two ways on, the one that is there sooner; at the same minute the
  // one that waits longer, which leaves more slack if a train runs late.
  const better = (a: Onward | null, b: Onward | null): Onward | null => {
    if (!a || !b) return a ?? b;
    if (a.arriveMinutes !== b.arriveMinutes) {
      return a.arriveMinutes < b.arriveMinutes ? a : b;
    }
    return a.waitMinutes >= b.waitMinutes ? a : b;
  };

  // The ways on from a middle train for a journey that is to be there by
  // `latestArrival`. They do not depend on how the middle train was
  // reached, so they are worked out once and kept.
  const onwardWays = new Map<string, OnwardWays>();
  const waysOnFrom = (
    middle: MiddleBoarding,
    latestArrival: number | null,
  ): OnwardWays => {
    const key = `${middle.trip.tripId}|${middle.day.gtfsDate}|${latestArrival}`;
    const known = onwardWays.get(key);
    if (known) return known;

    const any: Array<Onward | null> = [];
    const throughVia: Array<Onward | null> = [];
    for (let index = middle.stops.length - 1; index >= 0; index--) {
      const hub = middle.stops[index];
      if (!hub) throw new Error("a train without one of its calls");
      const hubArrival =
        toMinutesGtfs(hub.arrivalTime) + middle.day.offsetMinutes;
      const lastTrains = lastBoardingsAt.get(hub.stopId) ?? [];
      let here: Onward | null = null;
      let hereThroughVia: Onward | null = null;
      for (
        let at = firstLeavingFrom(
          lastTrains,
          hubArrival + input.minTransferMinutes,
        );
        at < lastTrains.length;
        at++
      ) {
        const train = lastTrains[at];
        if (!train) throw new Error("a list without one of its boardings");
        const waitMinutes = train.departMinutes - hubArrival;
        if (waitMinutes > input.maxTransferMinutes) break;
        if (train.trip.tripId === middle.trip.tripId) continue;
        const inTime = train.ends.filter(
          (end) => latestArrival === null || end.arriveMinutes <= latestArrival,
        );
        const leftAt = (
          end: LastBoarding["ends"][number] | undefined,
        ): Onward | null =>
          end
            ? {
                hub,
                last: { ...train, alight: end.call },
                waitMinutes,
                arriveMinutes: end.arriveMinutes,
              }
            : null;
        here = better(here, leftAt(inTime[0]));
        hereThroughVia = better(
          hereThroughVia,
          leftAt(inTime.find((end) => end.throughVia)),
        );
      }
      any[index] = better(here, any[index + 1] ?? null);
      throughVia[index] = better(hereThroughVia, throughVia[index + 1] ?? null);
    }

    const ways = { any, throughVia };
    onwardWays.set(key, ways);
    return ways;
  };

  // Every journey on three trains that fits the question, boards its first
  // train on the given service day and is there by `latestArrival`; for
  // each first and middle train only the way on that is there soonest.
  const journeysBoardedOn = (
    firstDay: ServiceDay,
    latestArrival: number | null,
  ): TwoChanges[] => {
    const journeys: TwoChanges[] = [];

    // Where each train can still be boarded in the place being left. A
    // train's calls keep the place's order, so the first one found before
    // a change station is the one to board at.
    const boardings = new Map<string, StopTime[]>();
    for (const fromStation of fromStations) {
      for (const call of gtfs.stopTimesByStop.get(fromStation.stopId) ?? []) {
        const departs =
          toMinutesGtfs(call.departureTime) + firstDay.offsetMinutes;
        if (departs < afterMinutes) continue;
        if (latestArrival !== null && departs > latestArrival) continue;
        boardings.set(call.tripId, [
          ...(boardings.get(call.tripId) ?? []),
          call,
        ]);
      }
    }

    for (const [firstTripId, firstBoardings] of boardings) {
      const firstTrip = trainToRide(firstTripId, firstDay);
      if (!firstTrip) continue;
      const firstStops = gtfs.stopTimesByTrip.get(firstTripId);
      if (!firstStops) continue;

      // A train that goes on to the destination itself is ridden there,
      // not left on the way: that is a direct journey.
      const earliestBoarding = Math.min(
        ...firstBoardings.map((call) => call.stopSequence),
      );
      if (reachesDestinationAfter(firstStops, earliestBoarding)) continue;

      for (const firstHub of firstStops) {
        if (fromIds.has(firstHub.stopId)) continue;
        const firstBoard = firstBoardings.find(
          (call) => call.stopSequence < firstHub.stopSequence,
        );
        if (!firstBoard) continue;
        const firstRide: Ride = {
          trip: firstTrip,
          day: firstDay,
          stops: firstStops,
          board: firstBoard,
          alight: firstHub,
        };
        const firstHubArrival =
          toMinutesGtfs(firstHub.arrivalTime) + firstDay.offsetMinutes;
        const viaBehind =
          viaStopId === null ||
          firstHub.stopId === viaStopId ||
          goesThroughVia(firstStops, firstBoard, firstHub);

        const middleTrains = middleTrainsFrom(firstHub.stopId);
        for (
          let at = firstLeavingFrom(
            middleTrains,
            firstHubArrival + input.minTransferMinutes,
          );
          at < middleTrains.length;
          at++
        ) {
          const middle = middleTrains[at];
          if (!middle) throw new Error("a list without one of its boardings");
          const firstWait = middle.departMinutes - firstHubArrival;
          if (firstWait > input.maxTransferMinutes) break;
          if (middle.trip.tripId === firstTripId) continue;

          // The middle train is left at one of its calls after the one it
          // is boarded at. A `via` still to come has to be one of those
          // calls up to the one it is left at, or a stop of the last train.
          const ways = waysOnFrom(middle, latestArrival);
          let onward = ways.any[middle.next] ?? null;
          if (!viaBehind) {
            const viaOnMiddle = middle.stops.findIndex(
              (call, index) =>
                index >= middle.next && call.stopId === viaStopId,
            );
            onward = better(
              viaOnMiddle < 0 ? null : (ways.any[viaOnMiddle] ?? null),
              ways.throughVia[middle.next] ?? null,
            );
          }
          if (!onward) continue;

          journeys.push({
            rides: [
              firstRide,
              { ...middle, alight: onward.hub },
              onward.last,
            ],
            waits: [firstWait, onward.waitMinutes],
            departMinutes:
              toMinutesGtfs(firstBoard.departureTime) + firstDay.offsetMinutes,
            arriveMinutes: onward.arriveMinutes,
          });
        }
      }
    }

    return journeys;
  };

  const journeys = boardingServiceDays(input.date).flatMap((day) =>
    journeysBoardedOn(day, arriveByMinutes),
  );

  // A journey that runs on past midnight has the next service day's journeys
  // for rivals as well. Those are not offered here, so only the ones that
  // could matter are looked for: they are there before the last of this
  // day's journeys is.
  const lastArrival = Math.max(
    ...journeys.map((journey) => journey.arriveMinutes),
  );
  const nextDayRivals = followingServiceDays(input.date).flatMap((day) =>
    lastArrival >= day.offsetMinutes ? journeysBoardedOn(day, lastArrival) : [],
  );

  // Between the same first and last train there is often more than one
  // middle train, and trains that share several stations can be changed at
  // each of them: to the traveller these are one journey, leaving and
  // arriving at the same minutes. Keep the one whose shorter change is the
  // longest, which leaves the most slack if a train runs late.
  const byTimes = new Map<string, TwoChanges>();
  for (const journey of journeys) {
    const times = `${journey.departMinutes}|${journey.arriveMinutes}`;
    const kept = byTimes.get(times);
    if (!kept || Math.min(...journey.waits) > Math.min(...kept.waits)) {
      byTimes.set(times, journey);
    }
  }
  const distinct = Array.from(byTimes.values());

  // A journey is worth offering only if no other leaves no earlier and
  // arrives no later.
  const rivals = [...distinct, ...nextDayRivals];
  const worthTaking = distinct.filter(
    (journey) =>
      !rivals.some(
        (other) =>
          other.departMinutes >= journey.departMinutes &&
          other.arriveMinutes <= journey.arriveMinutes &&
          (other.departMinutes > journey.departMinutes ||
            other.arriveMinutes < journey.arriveMinutes),
      ),
  );

  const stopName = (call: StopTime): string =>
    gtfs.stopsById.get(call.stopId)?.stopName ?? call.stopId;
  const legOf = (ride: Ride): Leg =>
    makeLeg(
      gtfs,
      ride.trip,
      ride.board,
      ride.alight,
      gtfs.stopsById.get(ride.board.stopId),
      gtfs.stopsById.get(ride.alight.stopId),
      input.date,
      ride.day,
    );

  return {
    status: "ok",
    itineraries: worthTaking.map((journey): TwoTransferItinerary => {
      const [first, middle, last] = journey.rides;
      const countries = Array.from(
        new Set(
          journey.rides.flatMap(
            (ride) =>
              detectBorderCrossing(ride.stops, ride.trip.headsign, gtfs)
                .countries,
          ),
        ),
      ).sort();
      return {
        departureTime: toClock(journey.departMinutes),
        arrivalTime: toClock(journey.arriveMinutes),
        ...dateTimesOffDate(input.date, {
          departMinutes: journey.departMinutes,
          arrivalMinutes: journey.arriveMinutes,
        }),
        transfers: [
          { at: stopName(first.alight), waitMinutes: journey.waits[0] },
          { at: stopName(middle.alight), waitMinutes: journey.waits[1] },
        ],
        totalDurationMinutes: journey.arriveMinutes - journey.departMinutes,
        international: countries.length > 0,
        borderCountries: countries,
        legs: [legOf(first), legOf(middle), legOf(last)],
      };
    }),
  };
}
