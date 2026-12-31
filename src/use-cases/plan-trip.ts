import type { GtfsIndex } from "../entities/gtfs-index.js";
import { findConnection, type SortBy } from "./find-connection.js";
import {
  findConnectionWithTransfer,
  type FindTransferInput,
  type FindTransferResult,
  type Leg,
} from "./find-connection-with-transfer.js";
import { pageOfList, WHOLE_LIST } from "./page-of-list.js";
import {
  dateTimesOffDate,
  followingServiceDays,
  toMinutesGtfs,
  type DateTimesOffDate,
} from "./service-calendar.js";

// The question both searches take; the planner asks it of each.
export type PlanTripInput = FindTransferInput;

type JourneyTimes = Readonly<{
  departureTime: string;
  arrivalTime: string;
  totalDurationMinutes: number;
  international: boolean;
  borderCountries: ReadonlyArray<string>;
}> &
  DateTimesOffDate;

export type Journey =
  | (JourneyTimes & Readonly<{ changes: 0; legs: readonly [Leg] }>)
  | (JourneyTimes &
      Readonly<{
        changes: 1;
        transferAt: string;
        transferWaitMinutes: number;
        legs: readonly [Leg, Leg];
      }>);

export type PlanTripResult =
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
      journeys: ReadonlyArray<Journey>;
    }>
  | Exclude<FindTransferResult, { status: "ok" }>;

export function planTrip(
  gtfs: GtfsIndex,
  input: PlanTripInput,
): PlanTripResult {
  // A change is judged against every direct train of the day, so both
  // searches are asked for all they have and the answer is cut once, at
  // the end.
  const direct = findConnection(gtfs, {
    ...input,
    ...WHOLE_LIST,
    line: null,
  });
  if (direct.status === "no_match_line") {
    throw new Error("an unknown line was reported though none was asked for");
  }
  if (direct.status !== "ok") return direct;

  const withChange = findConnectionWithTransfer(gtfs, {
    ...input,
    ...WHOLE_LIST,
  });
  if (withChange.status !== "ok") return withChange;

  // Every direct train is offered, even a slow one that a change overtakes:
  // staying in one seat is a choice of its own.
  const journeys: Journey[] = direct.connections.map((connection) => {
    const { international, borderCountries, ...leg } = connection;
    return {
      changes: 0,
      departureTime: connection.departureTime,
      arrivalTime: connection.arrivalTime,
      ...dateTimesOffDate(input.date, {
        departMinutes: toMinutesGtfs(connection.departureTime),
        arrivalMinutes: toMinutesGtfs(connection.arrivalTime),
      }),
      totalDurationMinutes: connection.durationMinutes,
      international,
      borderCountries,
      legs: [leg],
    };
  });

  // A journey that runs on past midnight is measured against the next
  // morning's direct trains too. Those are not offered: they belong to the
  // next day's answer.
  const lastArrival = Math.max(
    ...withChange.itineraries.map((itinerary) =>
      toMinutesGtfs(itinerary.arrivalTime),
    ),
  );
  const nextDayDirectTimes = followingServiceDays(input.date).flatMap((day) => {
    if (lastArrival < day.offsetMinutes) return [];
    const nextDay = findConnection(gtfs, {
      ...input,
      ...WHOLE_LIST,
      date: day.isoDate,
      departureAfter: "00:00",
      line: null,
    });
    // The day after the timetable ends has no trains to measure against.
    if (nextDay.status === "date_out_of_range") return [];
    if (nextDay.status !== "ok") {
      throw new Error(
        `${day.isoDate} could not be searched though ${input.date} could: ${nextDay.status}`,
      );
    }
    return nextDay.connections.map((connection) => ({
      departs: toMinutesGtfs(connection.departureTime) + day.offsetMinutes,
      arrives: toMinutesGtfs(connection.arrivalTime) + day.offsetMinutes,
    }));
  });

  // A change is worth its trouble only when no direct train leaves no
  // earlier and arrives no later. A tie goes to the direct train.
  const directTimes = [
    ...direct.connections.map((connection) => ({
      departs: toMinutesGtfs(connection.departureTime),
      arrives: toMinutesGtfs(connection.arrivalTime),
    })),
    ...nextDayDirectTimes,
  ];
  for (const itinerary of withChange.itineraries) {
    const departs = toMinutesGtfs(itinerary.departureTime);
    const arrives = toMinutesGtfs(itinerary.arrivalTime);
    const beaten = directTimes.some(
      (train) => train.departs >= departs && train.arrives <= arrives,
    );
    if (!beaten) journeys.push({ changes: 1, ...itinerary });
  }

  journeys.sort(
    (a, b) => inOrder(a, b, input.sortBy) || a.changes - b.changes,
  );
  const page = pageOfList(journeys, input);

  return {
    status: "ok",
    date: direct.date,
    from: direct.from,
    fromStations: direct.fromStations,
    to: direct.to,
    toStations: direct.toStations,
    via: direct.via,
    sortBy: input.sortBy,
    found: page.found,
    nextOffset: page.nextOffset,
    journeys: page.entries,
  };
}

function inOrder(a: Journey, b: Journey, sortBy: SortBy): number {
  switch (sortBy) {
    case "earliest_departure":
      return (
        a.departureTime.localeCompare(b.departureTime) ||
        a.totalDurationMinutes - b.totalDurationMinutes
      );
    case "earliest_arrival":
      return (
        a.arrivalTime.localeCompare(b.arrivalTime) ||
        a.totalDurationMinutes - b.totalDurationMinutes
      );
    case "shortest_trip":
      return (
        a.totalDurationMinutes - b.totalDurationMinutes ||
        a.departureTime.localeCompare(b.departureTime)
      );
    case "latest_departure":
      return (
        b.departureTime.localeCompare(a.departureTime) ||
        a.totalDurationMinutes - b.totalDurationMinutes
      );
  }
}
