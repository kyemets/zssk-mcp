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
} from "./service-calendar.js";

export type FindReachableInput = Readonly<{
  from: string;
  date: string;
  departureAfter: string;
  withinMinutes: number;
  maxTransfers: 0 | 1;
  // Which part of the list the answer holds (see Page).
  offset: number;
  limit: number;
}>;

export type ReachableStation = Readonly<{
  stopId: string;
  stopName: string;
  durationMinutes: number;
  arrivalTime: string;
  // The day and hour of an arrival after midnight; absent while the clock
  // is one of the searched date.
  arrivalDateTime?: string;
  viaTransfer: string | null;
}>;

type StationCandidate = Readonly<{ stopId: string; stopName: string }>;

export type FindReachableResult =
  | Readonly<{
      status: "ok";
      from: string;
      date: string;
      withinMinutes: number;
      maxTransfers: 0 | 1;
      found: number;
      nextOffset: number | null;
      stations: ReadonlyArray<ReachableStation>;
    }>
  | Readonly<{ status: "ambiguous"; which: "from"; candidates: ReadonlyArray<StationCandidate> }>
  | Readonly<{ status: "no_match"; which: "from" }>
  | Readonly<{ status: "date_out_of_range"; date: string; feedStartDate: string; feedEndDate: string }>;

// Transfer window for a 1-change reach: same policy as
// find_connection_with_transfer so the two tools agree on what counts as a
// feasible change.
const MIN_TRANSFER_MINUTES = 5;

// Answer "from A, within N minutes of travel starting after time T on date D,
// where can I get to?". Direct-only by default; set maxTransfers=1 to also
// consider one interchange. Total duration is measured from T's departure
// out of A to final arrival at the destination.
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
  type Best = Readonly<{ durationMinutes: number; arrivalTime: string; viaTransfer: string | null }>;
  const best = new Map<string, Best>();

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

      // Leg 2: for each intermediate on this trip, try an onward connection.
      if (input.maxTransfers === 1) {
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
                leg2DepMinutes - atIntermediateMinutes >= MIN_TRANSFER_MINUTES &&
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
            }
          }
        }
      }
    }
  }

  const stations: ReachableStation[] = [];
  for (const [stopId, entry] of best) {
    const station = gtfs.stopsById.get(stopId);
    if (!station) continue;
    const arrivalDateTime = dateTimeIfOffDate(
      input.date,
      toMinutesGtfs(entry.arrivalTime),
    );
    stations.push({
      stopId,
      stopName: station.stopName,
      durationMinutes: entry.durationMinutes,
      arrivalTime: entry.arrivalTime,
      ...(arrivalDateTime === null ? {} : { arrivalDateTime }),
      viaTransfer: entry.viaTransfer,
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
  best: Map<string, { durationMinutes: number; arrivalTime: string; viaTransfer: string | null }>,
  stopId: string,
  candidate: { durationMinutes: number; arrivalTime: string; viaTransfer: string | null },
): void {
  const prev = best.get(stopId);
  if (!prev || candidate.durationMinutes < prev.durationMinutes) {
    best.set(stopId, candidate);
  }
}

function toCandidate(s: Station): StationCandidate {
  return { stopId: s.stopId, stopName: s.stopName };
}
