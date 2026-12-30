// Offline checks for when a running server replaces its copy of the feed, and
// for what it reports about that copy. The download and the clock are handed
// in, so no network and no waiting are involved.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";

import type { LoadedFeed } from "../src/entities/loaded-feed.js";
import { buildFeedInfo } from "../src/use-cases/feed-status.js";
import { keepFeedFresh } from "../src/use-cases/keep-feed-fresh.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = new Date("2027-01-10T08:00:00Z");
const SOURCE = "https://catalog.example.test/feed";

function feedCopy(
  input: Readonly<{
    version: string;
    downloadedAt: Date;
    lastRefreshFailure: LoadedFeed["lastRefreshFailure"];
  }>,
): LoadedFeed {
  return {
    gtfs: {
      stopsById: new Map(),
      tripsById: new Map(),
      routesById: new Map(),
      agenciesById: new Map(),
      stopTimesByTrip: new Map(),
      stopTimesByStop: new Map(),
      servicesById: new Map(),
      lineSectionsByTrip: new Map(),
      feedVersion: input.version,
      feedStartDate: "20261213",
      feedEndDate: "20271211",
    },
    source: SOURCE,
    downloadedAt: input.downloadedAt,
    lastRefreshFailure: input.lastRefreshFailure,
  };
}

const ago = (ms: number) => new Date(START.getTime() - ms);
const newCopy = feedCopy({
  version: "NEW",
  downloadedAt: START,
  lastRefreshFailure: null,
});

// A server whose clock and downloads the test drives by hand.
function runningServer(started: LoadedFeed) {
  let now = START;
  const downloads: Array<{
    succeed: (feed: LoadedFeed) => void;
    fail: (reason: Error) => void;
  }> = [];
  const currentFeed = keepFeedFresh({
    started,
    download: () =>
      new Promise<LoadedFeed>((succeed, fail) => {
        downloads.push({ succeed, fail });
      }),
    now: () => now,
    maxAgeMs: DAY,
    retryAfterMs: HOUR,
  });
  return {
    currentFeed,
    downloads,
    wait: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

test("serves a copy younger than a day without fetching anything", () => {
  const started = feedCopy({
    version: "OLD",
    downloadedAt: ago(23 * HOUR),
    lastRefreshFailure: null,
  });
  const server = runningServer(started);

  assert.equal(server.currentFeed(), started);
  assert.equal(server.downloads.length, 0);
});

test("answers from the old copy and fetches a new one once it is over a day old", async () => {
  const started = feedCopy({
    version: "OLD",
    downloadedAt: ago(25 * HOUR),
    lastRefreshFailure: null,
  });
  const server = runningServer(started);

  assert.equal(server.currentFeed(), started);
  assert.equal(server.downloads.length, 1);

  server.downloads[0]!.succeed(newCopy);
  await settle();

  assert.equal(server.currentFeed(), newCopy);
});

test("does not start a second fetch while one is running", () => {
  const server = runningServer(
    feedCopy({
      version: "OLD",
      downloadedAt: ago(25 * HOUR),
      lastRefreshFailure: null,
    }),
  );

  server.currentFeed();
  server.currentFeed();
  server.currentFeed();

  assert.equal(server.downloads.length, 1);
});

test("keeps the old copy and records why when the fetch fails", async () => {
  const started = feedCopy({
    version: "OLD",
    downloadedAt: ago(25 * HOUR),
    lastRefreshFailure: null,
  });
  const server = runningServer(started);

  server.currentFeed();
  server.wait(5000);
  server.downloads[0]!.fail(new Error("GTFS catalog lookup failed: 503"));
  await settle();

  const feed = server.currentFeed();
  assert.equal(feed.gtfs, started.gtfs);
  assert.deepEqual(feed.lastRefreshFailure, {
    at: new Date(START.getTime() + 5000),
    message: "GTFS catalog lookup failed: 503",
  });
});

test("waits an hour after a failure before trying again", async () => {
  const server = runningServer(
    feedCopy({
      version: "OLD",
      downloadedAt: ago(25 * HOUR),
      lastRefreshFailure: null,
    }),
  );
  server.currentFeed();
  server.downloads[0]!.fail(new Error("no network"));
  await settle();

  server.wait(59 * 60 * 1000);
  server.currentFeed();
  assert.equal(server.downloads.length, 1);

  server.wait(2 * 60 * 1000);
  server.currentFeed();
  assert.equal(server.downloads.length, 2);

  server.downloads[1]!.succeed(newCopy);
  await settle();
  assert.equal(server.currentFeed(), newCopy);
});

test("a refresh that failed at startup also holds off the first fetch", () => {
  const server = runningServer(
    feedCopy({
      version: "OLD",
      downloadedAt: ago(3 * DAY),
      lastRefreshFailure: { at: START, message: "no network" },
    }),
  );

  server.wait(60 * 1000);
  server.currentFeed();
  assert.equal(server.downloads.length, 0);

  server.wait(60 * 60 * 1000);
  server.currentFeed();
  assert.equal(server.downloads.length, 1);
});

test("feed info says where the copy came from and when", () => {
  const info = buildFeedInfo(
    feedCopy({
      version: "OLD",
      downloadedAt: new Date("2027-01-09T07:30:00Z"),
      lastRefreshFailure: null,
    }),
  );

  assert.equal(info.feedVersion, "OLD");
  assert.equal(info.source, SOURCE);
  assert.equal(info.downloadedAt, "2027-01-09T07:30:00.000Z");
  assert.equal(info.lastRefreshFailure, null);
});

test("feed info reports the last refresh that failed", () => {
  const info = buildFeedInfo(
    feedCopy({
      version: "OLD",
      downloadedAt: ago(3 * DAY),
      lastRefreshFailure: { at: START, message: "no network" },
    }),
  );

  assert.deepEqual(info.lastRefreshFailure, {
    at: "2027-01-10T08:00:00.000Z",
    message: "no network",
  });
});
