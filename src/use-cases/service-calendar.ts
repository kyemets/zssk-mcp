import type { GtfsIndex } from "../entities/gtfs-index.js";

// GTFS spec: calendar_dates exceptions fully override the weekly pattern.
export function serviceRunsOn(
  gtfs: GtfsIndex,
  serviceId: string,
  yyyymmdd: string,
): boolean {
  const svc = gtfs.servicesById.get(serviceId);
  if (!svc) return false;

  const exception = svc.dateExceptions.get(yyyymmdd);
  if (exception === 1) return true;
  if (exception === 2) return false;

  if (yyyymmdd < svc.startDate || yyyymmdd > svc.endDate) return false;
  const dow = mondayIndexedDayOfWeek(yyyymmdd);
  return svc.weekly[dow] ?? false;
}

// UTC deliberate: service day is a calendar label, not a clock timestamp —
// using local time would flip the weekday on hosts west of Europe/Bratislava.
function mondayIndexedDayOfWeek(yyyymmdd: string): number {
  const year = Number(yyyymmdd.slice(0, 4));
  const month = Number(yyyymmdd.slice(4, 6));
  const day = Number(yyyymmdd.slice(6, 8));
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return (jsDay + 6) % 7;
}

export function toGtfsDate(isoDate: string): string {
  return isoDate.replaceAll("-", "");
}

// Parse "HH:MM" or "HH:MM:SS" to whole minutes-past-midnight. GTFS permits
// hours >= 24 for post-midnight same-service-day trips, so this intentionally
// doesn't clamp.
export function toMinutesGtfs(timeStr: string): number {
  const parts = timeStr.split(":");
  const h = Number(parts[0] ?? 0);
  const m = Number(parts[1] ?? 0);
  return h * 60 + m;
}

const MINUTES_PER_DAY = 24 * 60;
const MS_PER_DAY = MINUTES_PER_DAY * 60 * 1000;

// Inverse of toMinutesGtfs for display. Clocks past midnight of the queried
// date keep hours >= 24, the way GTFS writes them. A negative value is a
// moment late on the evening before (a train that pulled in at 23:58 and
// leaves at 00:03), shown as that evening's clock.
export function toClock(minutes: number): string {
  const shown = minutes < 0 ? minutes + MINUTES_PER_DAY : minutes;
  const hh = String(Math.floor(shown / 60)).padStart(2, "0");
  const mm = String(shown % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function dateAfter(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

// A moment the way a calendar and a watch show it.
export type Moment = Readonly<{ isoDate: string; clock: string }>;

// The day and ordinary clock of a moment counted in minutes from the
// midnight that begins `isoDate`: 27:10 on the 12th is 03:10 on the 13th.
export function momentAt(isoDate: string, minutes: number): Moment {
  const daysOn = Math.floor(minutes / MINUTES_PER_DAY);
  return {
    isoDate: dateAfter(isoDate, daysOn),
    clock: toClock(minutes - daysOn * MINUTES_PER_DAY),
  };
}

// A clock of 24:00 or later, or one of the evening before, does not say on
// its own which day it belongs to. Such a moment is spelled out as
// "2027-01-13T03:10"; one on the date itself needs no such help.
export function dateTimeIfOffDate(
  isoDate: string,
  minutes: number,
): string | null {
  if (minutes >= 0 && minutes < MINUTES_PER_DAY) return null;
  const moment = momentAt(isoDate, minutes);
  return `${moment.isoDate}T${moment.clock}`;
}

// What an answer carries next to `departureTime` and `arrivalTime`: each
// field is there exactly when its clock is not one of the searched date.
export type DateTimesOffDate = Readonly<{
  departureDateTime?: string;
  arrivalDateTime?: string;
}>;

export function dateTimesOffDate(
  isoDate: string,
  moments: Readonly<{ departMinutes: number; arrivalMinutes: number }>,
): DateTimesOffDate {
  const departure = dateTimeIfOffDate(isoDate, moments.departMinutes);
  const arrival = dateTimeIfOffDate(isoDate, moments.arrivalMinutes);
  return {
    ...(departure === null ? {} : { departureDateTime: departure }),
    ...(arrival === null ? {} : { arrivalDateTime: arrival }),
  };
}

// One calendar date is covered by more than one GTFS service day: trips of
// the previous service day with times past 24:00 are still on the road, and
// a change that waits across midnight continues on the next one.
// `offsetMinutes` turns a GTFS time of that service day into minutes since
// midnight of the queried date, so callers compare every clock in one frame.
export type ServiceDay = Readonly<{
  isoDate: string;
  gtfsDate: string;
  offsetMinutes: number;
}>;

function serviceDaysAround(
  isoDate: string,
  dayOffsets: ReadonlyArray<number>,
): ReadonlyArray<ServiceDay> {
  return dayOffsets.map((dayOffset) => {
    const shifted = dateAfter(isoDate, dayOffset);
    return {
      isoDate: shifted,
      gtfsDate: toGtfsDate(shifted),
      offsetMinutes: dayOffset * MINUTES_PER_DAY,
    };
  });
}

// Service days whose trains can be boarded on the date: its own, plus the
// post-midnight tail of the day before.
export function boardingServiceDays(
  isoDate: string,
): ReadonlyArray<ServiceDay> {
  return serviceDaysAround(isoDate, [-1, 0]);
}

// Service days an onward train can belong to once the first leg is under
// way: a journey boarded on the date may change onto the day before's tail,
// the date's own trains, or the next day's after midnight.
export function onwardServiceDays(isoDate: string): ReadonlyArray<ServiceDay> {
  return serviceDaysAround(isoDate, [-1, 0, 1]);
}

// The service day after the date. None of its trains is boarded on the
// date, but a journey that runs on past midnight is measured against them:
// one may leave later and still be there sooner.
export function followingServiceDays(
  isoDate: string,
): ReadonlyArray<ServiceDay> {
  return serviceDaysAround(isoDate, [1]);
}

export type DateRangeBounds = Readonly<{
  feedStartDate: string;
  feedEndDate: string;
}>;

export type DateRangeCheck =
  | Readonly<{ ok: true }>
  | (Readonly<{ ok: false }> & DateRangeBounds);

// Separates "date is outside the feed's validity window" (→ honest
// date_out_of_range to the caller) from "date is inside but no trains run
// that day" (→ empty results list).
export function checkDateInRange(
  gtfs: DateRangeBounds,
  isoDate: string,
): DateRangeCheck {
  if (!gtfs.feedStartDate || !gtfs.feedEndDate) return { ok: true };
  const gtfsDate = toGtfsDate(isoDate);
  if (gtfsDate < gtfs.feedStartDate || gtfsDate > gtfs.feedEndDate) {
    return {
      ok: false,
      feedStartDate: gtfs.feedStartDate,
      feedEndDate: gtfs.feedEndDate,
    };
  }
  return { ok: true };
}
