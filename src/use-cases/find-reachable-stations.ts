import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { Station } from "../entities/station.js";
import { pageOfList } from "./page-of-list.js";
import { resolveStation } from "./resolve-station.js";
import {
  serviceRunsOn,
  checkDateInRange,
  toMinutesGtfs,
  toClock,
  dateTimeIfOffDate,
  boardingServiceDays,
  onwardServiceDays,
  type ServiceDay,
} from "./service-calendar.js";

export type FindReachableInput = Readonly<{
  from: string;
  date: string;
  departureAfter: string;
  withinMinutes: number;
  maxTransfers: 0 | 1 | 2;
  // The least time a change of trains takes, in minutes. The longest wait
  // needs no limit of its own: it comes out of the travel budget.
  minTransferMinutes: number;
  // Which part of the list the answer holds (see Page).
  offset: number;
  limit: number;
}>;

// Where the trains are changed on the way to a station: nowhere or at one
// station (`viaTransfer`), or at two, in the order they come
// (`viaTransfers`).
type Changes =
  | Readonly<{ viaTransfer: string | null }>
  | Readonly<{ viaTransfers: readonly [string, string] }>;

export type ReachableStation = Readonly<{
  stopId: string;
  stopName: string;
  durationMinutes: number;
  arrivalTime: string;
  // The day and hour of an arrival after midnight; absent while the clock
  // is one of the searched date.
  arrivalDateTime?: string;
}> &
  Changes;

// The fastest way found to a station so far.
type Best = Readonly<{ durationMinutes: number; arrivalTime: string }> &
  Changes;

// A call of a trip, with its arrival in minutes of the trip's service day.
type Call = Readonly<{ stopId: string; arrivalMinutes: number }>;

// A train leaving a station on a service day: the minute it does, counted
// from the midnight that begins the date asked about, and where it goes on
// to from there.
type Leaving = Readonly<{
  departMinutes: number;
  day: ServiceDay;
  // What tells the train of this day from every other.
  train: string;
  calls: ReadonlyArray<Call>;
  // Which of the calls is the first after this station.
  next: number;
}>;

type StationCandidate = Readonly<{ stopId: string; stopName: string }>;

export type FindReachableResult =
  | Readonly<{
      status: "ok";
      from: string;
      date: string;
      withinMinutes: number;
      maxTransfers: 0 | 1 | 2;
      found: number;
      nextOffset: number | null;
      stations: ReadonlyArray<ReachableStation>;
    }>
  | Readonly<{ status: "ambiguous"; which: "from"; candidates: ReadonlyArray<StationCandidate> }>
  | Readonly<{ status: "no_match"; which: "from" }>
  | Readonly<{ status: "date_out_of_range"; date: string; feedStartDate: string; feedEndDate: string }>;

// Answer "from A, within N minutes of travel starting after time T on date D,
// where can I get to?". maxTransfers says how many changes of trains a way
// there may have: none, one or two. Total duration is measured from T's
// departure out of A to final arrival at the destination.
export function findReachableStations(
  gtfs: GtfsIndex,
  input: FindReachableInput,
): FindReachableResult {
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

  const afterMinutes = toMinutesGtfs(input.departureAfter);
  const leg2Days = onwardServiceDays(input.date);
  const fromId = fromMatch.station.stopId;

  // Keep the best (shortest duration) option per destination; later finds
  // replace earlier ones only if they're strictly faster end-to-end.
  const best = new Map<string, Best>();
  // The ways with two changes are kept apart until every way with fewer is
  // known: one of them is named only where it is faster than all of those.
  const bestWithTwoChanges = new Map<string, Best>();

  // The trains leaving a station on the days a later train can be of, in
  // the order they leave, each with the calls it goes on to make. A third
  // train is looked up in these by the minute: going through a whole day
  // of every station two trains get to, and reading the clock of every
  // call again each time, would take many times longer.
  const callsByTrip = new Map<string, ReadonlyArray<Call>>();
  const leavingByStop = new Map<string, ReadonlyArray<Leaving>>();
  const trainsLeaving = (stopId: string): ReadonlyArray<Leaving> => {
    const known = leavingByStop.get(stopId);
    if (known) return known;
    const leaving: Leaving[] = [];
    for (const stopTime of gtfs.stopTimesByStop.get(stopId) ?? []) {
      const trip = gtfs.tripsById.get(stopTime.tripId);
      const stops = gtfs.stopTimesByTrip.get(stopTime.tripId);
      if (!trip || !stops) continue;
      // A train that ends here takes nobody anywhere.
      const next = stops.findIndex(
        (call) => call.stopSequence > stopTime.stopSequence,
      );
      if (next === -1) continue;

      let calls = callsByTrip.get(stopTime.tripId);
      if (!calls) {
        calls = stops.map((call) => ({
          stopId: call.stopId,
          arrivalMinutes: toMinutesGtfs(call.arrivalTime),
        }));
        callsByTrip.set(stopTime.tripId, calls);
      }
      for (const day of leg2Days) {
        if (!serviceRunsOn(gtfs, trip.serviceId, day.gtfsDate)) continue;
        leaving.push({
          departMinutes:
            toMinutesGtfs(stopTime.departureTime) + day.offsetMinutes,
          day,
          train: `${stopTime.tripId}|${day.gtfsDate}`,
          calls,
          next,
        });
      }
    }
    leaving.sort((a, b) => a.departMinutes - b.departMinutes);
    leavingByStop.set(stopId, leaving);
    return leaving;
  };

  // Leg 1: every trip that can be boarded at `from` on the target date.
  for (const day of boardingServiceDays(input.date)) {
    for (const dep of gtfs.stopTimesByStop.get(fromId) ?? []) {
      const depMinutes = toMinutesGtfs(dep.departureTime) + day.offsetMinutes;
      if (depMinutes < afterMinutes) continue;

      const trip = gtfs.tripsById.get(dep.tripId);
      if (!trip) continue;
      if (!serviceRunsOn(gtfs, trip.serviceId, day.gtfsDate)) continue;

      const tripStops = gtfs.stopTimesByTrip.get(dep.tripId);
      if (!tripStops) continue;

      for (const onward of tripStops) {
        if (onward.stopSequence <= dep.stopSequence) continue;
        if (onward.stopId === fromId) continue;
        const arrivalMinutes = toMinutesGtfs(onward.arrivalTime) + day.offsetMinutes;
        const duration = arrivalMinutes - depMinutes;
        if (duration <= 0) continue;
        if (duration > input.withinMinutes) break;
        updateBest(best, onward.stopId, {
          durationMinutes: duration,
          arrivalTime: toClock(arrivalMinutes),
          viaTransfer: null,
        });
      }

      // The earliest this train and one more are at each station they get
      // to, and where the second is boarded: what a third train is looked
      // for from.
      const afterOneChange = new Map<
        string,
        Readonly<{ arrivalMinutes: number; changedAt: string }>
      >();

      // Leg 2: for each intermediate on this trip, try an onward connection.
      if (input.maxTransfers >= 1) {
        for (const intermediate of tripStops) {
          if (intermediate.stopSequence <= dep.stopSequence) continue;
          if (intermediate.stopId === fromId) continue;
          const atIntermediateMinutes = toMinutesGtfs(intermediate.arrivalTime) + day.offsetMinutes;
          const elapsedToHub = atIntermediateMinutes - depMinutes;
          if (elapsedToHub >= input.withinMinutes) break;

          for (const leg2Dep of gtfs.stopTimesByStop.get(intermediate.stopId) ?? []) {
            if (leg2Dep.tripId === dep.tripId) continue;

            // The window between the earliest feasible change and the end
            // of the budget is far shorter than a day, so at most one
            // service day can put this departure inside it.
            const leg2DepGtfsMinutes = toMinutesGtfs(leg2Dep.departureTime);
            const leg2Day = leg2Days.find((candidate) => {
              const leg2DepMinutes = leg2DepGtfsMinutes + candidate.offsetMinutes;
              return (
                leg2DepMinutes - atIntermediateMinutes >= input.minTransferMinutes &&
                leg2DepMinutes - depMinutes < input.withinMinutes
              );
            });
            if (!leg2Day) continue;

            const leg2Trip = gtfs.tripsById.get(leg2Dep.tripId);
            if (!leg2Trip) continue;
            if (!serviceRunsOn(gtfs, leg2Trip.serviceId, leg2Day.gtfsDate)) continue;
            const leg2Stops = gtfs.stopTimesByTrip.get(leg2Dep.tripId);
            if (!leg2Stops) continue;

            for (const onward of leg2Stops) {
              if (onward.stopSequence <= leg2Dep.stopSequence) continue;
              if (onward.stopId === fromId) continue;
              const arrivalMinutes = toMinutesGtfs(onward.arrivalTime) + leg2Day.offsetMinutes;
              const totalDuration = arrivalMinutes - depMinutes;
              if (totalDuration <= 0) continue;
              if (totalDuration > input.withinMinutes) break;
              const interchangeName = gtfs.stopsById.get(intermediate.stopId)?.stopName ?? intermediate.stopId;
              updateBest(best, onward.stopId, {
                durationMinutes: totalDuration,
                arrivalTime: toClock(arrivalMinutes),
                viaTransfer: interchangeName,
              });

              if (input.maxTransfers < 2) continue;
              const known = afterOneChange.get(onward.stopId);
              if (known && known.arrivalMinutes <= arrivalMinutes) continue;
              afterOneChange.set(onward.stopId, {
                arrivalMinutes,
                changedAt: interchangeName,
              });
            }
          }
        }
      }

      // Leg 3: from each of those stations, every train that leaves once
      // the change is made and before the time allowed runs out. It is not
      // asked whether that train is one of the first two over again:
      // staying on a train gets everywhere it goes just as soon, and a tie
      // goes to the fewer changes.
      //
      // Boarded further along, a train gets nowhere sooner, so each is
      // ridden once for this first train: from the earliest call it can be
      // boarded at, and after that only as far as it was ridden from.
      const riddenFrom = new Map<string, number>();
      for (const [hubId, hub] of afterOneChange) {
        const hubName = gtfs.stopsById.get(hubId)?.stopName ?? hubId;
        const leaving = trainsLeaving(hubId);
        const inTime = leaving.slice(
          firstLeavingFrom(
            leaving,
            hub.arrivalMinutes + input.minTransferMinutes,
          ),
          firstLeavingFrom(leaving, depMinutes + input.withinMinutes),
        );

        for (const leg3 of inTime) {
          const ridden = riddenFrom.get(leg3.train) ?? leg3.calls.length;
          if (leg3.next >= ridden) continue;
          riddenFrom.set(leg3.train, leg3.next);

          for (const onward of leg3.calls.slice(leg3.next, ridden)) {
            if (onward.stopId === fromId) continue;
            const arrivalMinutes =
              onward.arrivalMinutes + leg3.day.offsetMinutes;
            const totalDuration = arrivalMinutes - depMinutes;
            if (totalDuration <= 0) continue;
            if (totalDuration > input.withinMinutes) break;
            // Looked up before the way is written down: nearly all a third
            // train reaches is known to be reached as soon without it.
            const known = bestWithTwoChanges.get(onward.stopId);
            if (known && known.durationMinutes <= totalDuration) continue;
            bestWithTwoChanges.set(onward.stopId, {
              durationMinutes: totalDuration,
              arrivalTime: toClock(arrivalMinutes),
              viaTransfers: [hub.changedAt, hubName],
            });
          }
        }
      }
    }
  }

  for (const [stopId, way] of bestWithTwoChanges) {
    updateBest(best, stopId, way);
  }

  const stations: ReachableStation[] = [];
  for (const [stopId, entry] of best) {
    const station = gtfs.stopsById.get(stopId);
    if (!station) continue;
    const arrivalDateTime = dateTimeIfOffDate(
      input.date,
      toMinutesGtfs(entry.arrivalTime),
    );
    const { durationMinutes, arrivalTime, ...changes } = entry;
    stations.push({
      stopId,
      stopName: station.stopName,
      durationMinutes,
      arrivalTime,
      ...(arrivalDateTime === null ? {} : { arrivalDateTime }),
      ...changes,
    });
  }

  stations.sort((a, b) =>
    a.durationMinutes - b.durationMinutes
    || a.stopName.localeCompare(b.stopName),
  );
  const page = pageOfList(stations, input);

  return {
    status: "ok",
    from: fromMatch.station.stopName,
    date: input.date,
    withinMinutes: input.withinMinutes,
    maxTransfers: input.maxTransfers,
    found: page.found,
    nextOffset: page.nextOffset,
    stations: page.entries,
  };
}

function updateBest(
  best: Map<string, Best>,
  stopId: string,
  candidate: Best,
): void {
  const prev = best.get(stopId);
  if (!prev || candidate.durationMinutes < prev.durationMinutes) {
    best.set(stopId, candidate);
  }
}

// Where in a list kept in the order of leaving the first train is that
// leaves at `minutes` or later.
function firstLeavingFrom(
  leaving: ReadonlyArray<Leaving>,
  minutes: number,
): number {
  let low = 0;
  let high = leaving.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((leaving[middle]?.departMinutes ?? Infinity) < minutes) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function toCandidate(s: Station): StationCandidate {
  return { stopId: s.stopId, stopName: s.stopName };
}
