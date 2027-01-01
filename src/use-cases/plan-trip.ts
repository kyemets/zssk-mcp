import type { GtfsIndex } from "../entities/gtfs-index.js";
import { findConnection, type SortBy } from "./find-connection.js";
import {
  findConnectionWithTransfer,
  type FindTransferInput,
  type FindTransferResult,
  type Itinerary,
  type Leg,
} from "./find-connection-with-transfer.js";
import {
  findConnectionWithTwoTransfers,
  type Transfer,
  type TwoTransferItinerary,
} from "./find-connection-with-two-transfers.js";
import { pageOfList, WHOLE_LIST } from "./page-of-list.js";
import {
  dateTimesOffDate,
  followingServiceDays,
  toClock,
  toMinutesGtfs,
  type DateTimesOffDate,
} from "./service-calendar.js";

// The question every search takes, and how many changes of trains the
// traveller will make at most; the planner asks it of each search that
// number allows.
export type PlanTripInput = FindTransferInput &
  Readonly<{ maxTransfers: 0 | 1 | 2 }>;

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
      }>)
  | (JourneyTimes &
      Readonly<{
        changes: 2;
        transfers: readonly [Transfer, Transfer];
        legs: readonly [Leg, Leg, Leg];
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

  let withOneChange: ReadonlyArray<Itinerary> = [];
  if (input.maxTransfers >= 1) {
    const found = findConnectionWithTransfer(gtfs, { ...input, ...WHOLE_LIST });
    if (found.status !== "ok") return found;
    withOneChange = found.itineraries;
  }
  let withTwoChanges: ReadonlyArray<TwoTransferItinerary> = [];
  if (input.maxTransfers === 2) {
    const found = findConnectionWithTwoTransfers(gtfs, input);
    if (found.status !== "ok") return found;
    withTwoChanges = found.itineraries;
  }

  // A journey that runs on past midnight is measured against the next
  // morning's journeys with fewer changes too. Those are not offered: they
  // belong to the next day's answer.
  const timesOf = (
    timed: Readonly<{ departureTime: string; arrivalTime: string }>,
    offsetMinutes: number,
  ): Times => ({
    departs: toMinutesGtfs(timed.departureTime) + offsetMinutes,
    arrives: toMinutesGtfs(timed.arrivalTime) + offsetMinutes,
  });
  const lastArrivalOf = (
    timed: ReadonlyArray<Readonly<{ arrivalTime: string }>>,
  ): number =>
    Math.max(...timed.map((journey) => toMinutesGtfs(journey.arrivalTime)));
  const nextDays = followingServiceDays(input.date);

  const lastArrival = lastArrivalOf([...withOneChange, ...withTwoChanges]);
  const nextDayDirectTimes = nextDays.flatMap((day) => {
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
    return nextDay.connections.map((connection) =>
      timesOf(connection, day.offsetMinutes),
    );
  });

  // A change is worth its trouble only when no journey with fewer changes
  // leaves no earlier and arrives no later. A tie goes to the journey with
  // fewer changes, and that one stays whatever a journey with more does.
  const beatenBy = (
    rivals: ReadonlyArray<Times>,
    journey: Readonly<{ departureTime: string; arrivalTime: string }>,
  ): boolean => {
    const { departs, arrives } = timesOf(journey, 0);
    return rivals.some(
      (rival) => rival.departs >= departs && rival.arrives <= arrives,
    );
  };
  const directTimes = [
    ...direct.connections.map((connection) => timesOf(connection, 0)),
    ...nextDayDirectTimes,
  ];
  for (const itinerary of withOneChange) {
    if (beatenBy(directTimes, itinerary)) continue;
    journeys.push({ changes: 1, ...itinerary });
  }
  const timesWithFewerThanTwo = [
    ...directTimes,
    ...withOneChange.map((itinerary) => timesOf(itinerary, 0)),
  ];
  const twoChangesStanding = withTwoChanges.filter(
    (itinerary) => !beatenBy(timesWithFewerThanTwo, itinerary),
  );

  // What is left with two changes and runs on past midnight is measured
  // against the next morning's journeys with one change as well. Only
  // those that are there no later than the last of them can matter.
  const lastArrivalWithTwoChanges = lastArrivalOf(twoChangesStanding);
  const nextDayOneChangeTimes = nextDays.flatMap((day) => {
    if (lastArrivalWithTwoChanges < day.offsetMinutes) return [];
    const nextDay = findConnectionWithTransfer(gtfs, {
      ...input,
      ...WHOLE_LIST,
      date: day.isoDate,
      departureAfter: "00:00",
      arriveBy: toClock(lastArrivalWithTwoChanges - day.offsetMinutes),
    });
    if (nextDay.status === "date_out_of_range") return [];
    if (nextDay.status !== "ok") {
      throw new Error(
        `${day.isoDate} could not be searched though ${input.date} could: ${nextDay.status}`,
      );
    }
    return nextDay.itineraries.map((itinerary) =>
      timesOf(itinerary, day.offsetMinutes),
    );
  });
  for (const itinerary of twoChangesStanding) {
    if (beatenBy(nextDayOneChangeTimes, itinerary)) continue;
    journeys.push({ changes: 2, ...itinerary });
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

// When a journey leaves and is there, in minutes from the midnight that
// begins the searched date.
type Times = Readonly<{ departs: number; arrives: number }>;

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
