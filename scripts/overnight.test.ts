// Offline checks for trains that run across midnight. Uses a hand-built feed
// instead of the live one: the live timetable can't be relied on to keep a
// suitable night train, and these rules must hold on any day.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import type { Trip } from "../src/entities/trip.js";
import type { Service } from "../src/entities/service.js";
import { findConnection } from "../src/use-cases/find-connection.js";
import { findConnectionWithTransfer } from "../src/use-cases/find-connection-with-transfer.js";
import { findReachableStations } from "../src/use-cases/find-reachable-stations.js";
import { getTimetable } from "../src/use-cases/get-timetable.js";
import { renderTimetableChart } from "../src/use-cases/render-timetable-chart.js";

const MON = "2026-03-09";
const TUE = "2026-03-10";
const WED = "2026-03-11";

type Call = readonly [stopName: string, arrival: string, departure: string];
type FixtureTrip = Readonly<{
  tripId: string;
  runsOn: string;
  calls: ReadonlyArray<Call>;
}>;

// Each trip runs on exactly one service day, so a result can only come from
// the service day its test names.
const FIXTURE_TRIPS: ReadonlyArray<FixtureTrip> = [
  {
    tripId: "night-mon",
    runsOn: MON,
    calls: [
      ["Beta", "24:03", "24:03"],
      ["Gama", "24:50", "24:50"],
    ],
  },
  {
    tripId: "night-tue",
    runsOn: TUE,
    calls: [
      ["Alfa", "23:40", "23:40"],
      ["Beta", "23:58", "24:03"],
      ["Gama", "24:50", "24:50"],
    ],
  },
  {
    tripId: "late-tue",
    runsOn: TUE,
    calls: [
      ["Gama", "25:20", "25:20"],
      ["Delta", "25:50", "25:50"],
    ],
  },
  {
    tripId: "early-wed",
    runsOn: WED,
    calls: [
      ["Gama", "01:15", "01:15"],
      ["Delta", "01:45", "01:45"],
    ],
  },
  {
    tripId: "day-wed",
    runsOn: WED,
    calls: [
      ["Beta", "08:00", "08:00"],
      ["Gama", "09:00", "09:00"],
    ],
  },
];

function buildFeed(fixtureTrips: ReadonlyArray<FixtureTrip>): GtfsIndex {
  const stopsById = new Map<string, Station>();
  const tripsById = new Map<string, Trip>();
  const servicesById = new Map<string, Service>();
  const stopTimesByTrip = new Map<string, StopTime[]>();
  const stopTimesByStop = new Map<string, StopTime[]>();

  for (const fixtureTrip of fixtureTrips) {
    const gtfsDate = fixtureTrip.runsOn.replaceAll("-", "");
    servicesById.set(fixtureTrip.runsOn, {
      serviceId: fixtureTrip.runsOn,
      weekly: [false, false, false, false, false, false, false],
      startDate: "00000000",
      endDate: "99999999",
      dateExceptions: new Map([[gtfsDate, 1]]),
    });
    tripsById.set(fixtureTrip.tripId, {
      tripId: fixtureTrip.tripId,
      routeId: "route",
      serviceId: fixtureTrip.runsOn,
      headsign: "",
      shortName: fixtureTrip.tripId,
      directionId: "",
      wheelchairAccessible: 0,
    });

    const tripStopTimes = fixtureTrip.calls.map(
      ([stopName, arrival, departure], index): StopTime => ({
        tripId: fixtureTrip.tripId,
        stopId: stopName.toLowerCase(),
        stopSequence: index + 1,
        arrivalTime: `${arrival}:00`,
        departureTime: `${departure}:00`,
      }),
    );
    stopTimesByTrip.set(fixtureTrip.tripId, tripStopTimes);

    for (const stopTime of tripStopTimes) {
      const stopName = fixtureTrip.calls[stopTime.stopSequence - 1]?.[0] ?? "";
      stopsById.set(stopTime.stopId, {
        stopId: stopTime.stopId,
        stopName,
        stopLat: 48,
        stopLon: 17,
        platformCode: null,
        locationType: 0,
      });
      const atStop = stopTimesByStop.get(stopTime.stopId) ?? [];
      atStop.push(stopTime);
      stopTimesByStop.set(stopTime.stopId, atStop);
    }
  }

  return {
    stopsById,
    tripsById,
    routesById: new Map([
      [
        "route",
        {
          routeId: "route",
          agencyId: "0",
          shortName: "",
          longName: "",
          type: "2",
          color: null,
          textColor: null,
        },
      ],
    ]),
    agenciesById: new Map([
      [
        "0",
        {
          agencyId: "0",
          agencyName: "Fixture Rail",
          agencyUrl: "",
          agencyTimezone: "Europe/Bratislava",
        },
      ],
    ]),
    stopTimesByTrip,
    stopTimesByStop,
    servicesById,
    lineSectionsByTrip: new Map(),
    feedVersion: "fixture",
    feedStartDate: "20260101",
    feedEndDate: "20261231",
  };
}

const feed = buildFeed(FIXTURE_TRIPS);

const ANY_TRAIN = {
  departureAfter: "00:00",
  arriveBy: null,
  operator: null,
  trainTypes: null,
  via: null,
  wheelchairOnly: false,
  sortBy: "earliest_departure",
  minTransferMinutes: 5,
  maxTransferMinutes: 180,
  line: null,
  offset: 0,
  limit: 20,
} as const;

function directConnections(
  query: Partial<Parameters<typeof findConnection>[1]> &
    Readonly<{ from: string; to: string; date: string }>,
) {
  const result = findConnection(feed, { ...ANY_TRAIN, ...query });
  assert(result.status === "ok");
  return result.connections.map((c) => [
    c.tripId,
    c.serviceDate,
    c.departureTime,
    c.arrivalTime,
    c.durationMinutes,
  ]);
}

function transferItineraries(
  timetable: GtfsIndex,
  query: Partial<Parameters<typeof findConnectionWithTransfer>[1]> &
    Readonly<{ from: string; to: string; date: string }>,
) {
  const result = findConnectionWithTransfer(timetable, {
    ...ANY_TRAIN,
    ...query,
  });
  assert(result.status === "ok");
  return result.itineraries.map((it) => ({
    departs: it.departureTime,
    arrives: it.arrivalTime,
    transferAt: it.transferAt,
    waitMinutes: it.transferWaitMinutes,
    totalMinutes: it.totalDurationMinutes,
    legs: it.legs.map((leg) => [
      leg.tripId,
      leg.serviceDate,
      leg.departureTime,
      leg.arrivalTime,
    ]),
  }));
}

test("direct search offers the previous service day's train that departs after midnight", () => {
  assert.deepEqual(directConnections({ from: "Beta", to: "Gama", date: WED }), [
    ["night-tue", TUE, "00:03", "00:50", 47],
    ["day-wed", WED, "08:00", "09:00", 60],
  ]);
});

test("a train that left the origin before midnight is not offered on the next date", () => {
  assert.deepEqual(
    directConnections({ from: "Alfa", to: "Gama", date: WED }),
    [],
  );
});

test("departure_after filters an overnight train by its calendar clock", () => {
  assert.deepEqual(
    directConnections({
      from: "Beta",
      to: "Gama",
      date: WED,
      departureAfter: "00:30",
    }),
    [["day-wed", WED, "08:00", "09:00", 60]],
  );
});

test("arrive_by filters an overnight train by its calendar clock", () => {
  assert.deepEqual(
    directConnections({
      from: "Beta",
      to: "Gama",
      date: WED,
      arriveBy: "01:00",
    }),
    [["night-tue", TUE, "00:03", "00:50", 47]],
  );
});

test("a train of the queried service day keeps its past-24:00 clock", () => {
  assert.deepEqual(directConnections({ from: "Alfa", to: "Gama", date: TUE }), [
    ["night-tue", TUE, "23:40", "24:50", 70],
  ]);
});

test("station timetable lists the previous service day's post-midnight departure first", () => {
  const result = getTimetable(feed, {
    station: "Beta",
    date: WED,
    offset: 0,
    limit: 20,
    operator: null,
    trainTypes: null,
    wheelchairOnly: false,
    line: null,
  });
  assert(result.status === "ok");
  assert.deepEqual(
    result.departures.map((d) => [
      d.tripId,
      d.serviceDate,
      d.arrivalTime,
      d.departureTime,
    ]),
    [
      ["night-tue", TUE, "23:58", "00:03"],
      ["day-wed", WED, "08:00", "08:00"],
    ],
  );
});

test("departure histogram counts the previous service day's post-midnight departure in hour 00", () => {
  const result = renderTimetableChart(feed, { station: "Beta", date: WED });
  assert(result.status === "ok");
  assert.equal(result.totalDepartures, 2);
  assert.equal(result.byHour[0], 1);
  assert.equal(result.byHour[8], 1);
});

// Two trains leave Gama for Delta after the night train arrives: Wednesday's
// first one at 01:15 and Tuesday's last one at 01:20. Only the sooner is
// worth offering, so each is also checked on a night when the other does
// not run.
const withoutTrain = (tripId: string) =>
  buildFeed(FIXTURE_TRIPS.filter((trip) => trip.tripId !== tripId));

test("transfer search boards an overnight first leg and changes onto the searched day's train", () => {
  assert.deepEqual(
    transferItineraries(feed, { from: "Beta", to: "Delta", date: WED }),
    [
      {
        departs: "00:03",
        arrives: "01:45",
        transferAt: "Gama",
        waitMinutes: 25,
        totalMinutes: 102,
        legs: [
          ["night-tue", TUE, "00:03", "00:50"],
          ["early-wed", WED, "01:15", "01:45"],
        ],
      },
    ],
  );
});

test("transfer search boards an overnight first leg and changes onto a train of the day before", () => {
  assert.deepEqual(
    transferItineraries(withoutTrain("early-wed"), {
      from: "Beta",
      to: "Delta",
      date: WED,
    }),
    [
      {
        departs: "00:03",
        arrives: "01:50",
        transferAt: "Gama",
        waitMinutes: 30,
        totalMinutes: 107,
        legs: [
          ["night-tue", TUE, "00:03", "00:50"],
          ["late-tue", TUE, "01:20", "01:50"],
        ],
      },
    ],
  );
});

test("transfer search continues past midnight onto the next service day's train", () => {
  assert.deepEqual(
    transferItineraries(feed, {
      from: "Alfa",
      to: "Delta",
      date: TUE,
      departureAfter: "23:00",
    }),
    [
      {
        departs: "23:40",
        arrives: "25:45",
        transferAt: "Gama",
        waitMinutes: 25,
        totalMinutes: 125,
        legs: [
          ["night-tue", TUE, "23:40", "24:50"],
          ["early-wed", WED, "25:15", "25:45"],
        ],
      },
    ],
  );
});

test("transfer search continues past midnight onto a late train of the same service day", () => {
  assert.deepEqual(
    transferItineraries(withoutTrain("early-wed"), {
      from: "Alfa",
      to: "Delta",
      date: TUE,
      departureAfter: "23:00",
    }),
    [
      {
        departs: "23:40",
        arrives: "25:50",
        transferAt: "Gama",
        waitMinutes: 30,
        totalMinutes: 130,
        legs: [
          ["night-tue", TUE, "23:40", "24:50"],
          ["late-tue", TUE, "25:20", "25:50"],
        ],
      },
    ],
  );
});

test("reachability counts an overnight train and a change after midnight", () => {
  const result = findReachableStations(feed, {
    from: "Beta",
    date: WED,
    departureAfter: "00:00",
    withinMinutes: 120,
    maxTransfers: 1,
    minTransferMinutes: 5,
    offset: 0,
    limit: 200,
  });
  assert(result.status === "ok");
  assert.deepEqual(
    result.stations.map((s) => [
      s.stopName,
      s.durationMinutes,
      s.arrivalTime,
      "viaTransfer" in s ? s.viaTransfer : s.viaTransfers,
    ]),
    [
      ["Gama", 47, "00:50", null],
      ["Delta", 102, "01:45", "Gama"],
    ],
  );
});

// Not an overnight case, but the same loop: stop times at a station come in
// feed-file order, not clock order, so the search must not stop at the first
// departure that is too late.
test("reachability finds a change when a later departure is listed first at the interchange", () => {
  const lateListedFirst = buildFeed([
    {
      tripId: "first-leg",
      runsOn: WED,
      calls: [
        ["Alfa", "08:00", "08:00"],
        ["Beta", "08:30", "08:30"],
      ],
    },
    {
      tripId: "evening",
      runsOn: WED,
      calls: [
        ["Beta", "22:00", "22:00"],
        ["Delta", "22:30", "22:30"],
      ],
    },
    {
      tripId: "onward",
      runsOn: WED,
      calls: [
        ["Beta", "08:40", "08:40"],
        ["Gama", "09:00", "09:00"],
      ],
    },
  ]);
  const result = findReachableStations(lateListedFirst, {
    from: "Alfa",
    date: WED,
    departureAfter: "00:00",
    withinMinutes: 120,
    maxTransfers: 1,
    minTransferMinutes: 5,
    offset: 0,
    limit: 200,
  });
  assert(result.status === "ok");
  assert.deepEqual(
    result.stations.map((s) => [
      s.stopName,
      s.durationMinutes,
      "viaTransfer" in s ? s.viaTransfer : s.viaTransfers,
    ]),
    [
      ["Beta", 30, null],
      ["Gama", 60, "Beta"],
    ],
  );
});
