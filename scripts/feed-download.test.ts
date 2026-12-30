// Offline checks for how the feed archive is fetched and cached. The catalog
// and the file host are faked: the live smoke test covers the real ones, but
// it can't show what happens when they answer badly or not at all.
import test, { after, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";

// The loader reads its cache location and its patience with a slow source
// when it is first imported, so both have to be in place before that.
const CACHE_DIR = mkdtempSync(join(tmpdir(), "zssk-feed-test-"));
const CACHED_ZIP = join(CACHE_DIR, "zssk-gtfs.zip");
process.env.ZSSK_CACHE_DIR = CACHE_DIR;
process.env.ZSSK_GTFS_TIMEOUT_MS = "200";
// CI runs the smoke command, and these checks with it, under a forced
// refresh. Each check here says for itself whether the refresh is forced.
delete process.env.ZSSK_GTFS_REFRESH;
const { loadGtfs, downloadFeed } = await import(
  "../src/adapters/gtfs-loader.js"
);
after(() => rmSync(CACHE_DIR, { recursive: true, force: true }));

function zipOf(
  files: Readonly<Record<string, string>>,
): Uint8Array<ArrayBuffer> {
  const zip = new AdmZip();
  for (const [name, body] of Object.entries(files))
    zip.addFile(name, Buffer.from(body));
  return new Uint8Array(zip.toBuffer());
}

function feedFiles(version: string): Readonly<Record<string, string>> {
  return {
    "agency.txt":
      "agency_id,agency_name,agency_url,agency_timezone\n" +
      "A,Test Rail,https://rail.example.test,Europe/Bratislava\n",
    "stops.txt":
      "stop_id,stop_name,stop_lat,stop_lon\n" +
      "S1,Alfa,48.1,17.1\n" +
      "S2,Beta,48.2,17.2\n",
    "routes.txt":
      "route_id,agency_id,route_short_name,route_long_name,route_type\n" +
      "R1,A,Os,Alfa - Beta,2\n",
    "trips.txt":
      "route_id,service_id,trip_id,trip_headsign,trip_short_name\n" +
      "R1,SV,T1,Beta,Os 1\n",
    "stop_times.txt":
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" +
      "T1,08:00:00,08:00:00,S1,1\n" +
      "T1,08:30:00,08:30:00,S2,2\n",
    "calendar.txt":
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n" +
      "SV,1,1,1,1,1,1,1,20260101,20261231\n",
    "calendar_dates.txt": "service_id,date,exception_type\n",
    "feed_info.txt":
      "feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\n" +
      `Test,https://rail.example.test,sk,20260101,20261231,${version}\n`,
    // The second row is how the real feed lists a train that only touches a
    // network at one station.
    "trip_lines.txt":
      "trip_id,line_name,network_name,from_stop_id,to_stop_id,from_stop_sequence,to_stop_sequence\n" +
      "T1,S9,IDS TEST,S1,S2,1,2\n" +
      "T1,R9,IDS TEST,S2,S2,2,2\n",
  };
}

const feedZip = (version: string) => zipOf(feedFiles(version));

// The loader asks the catalog with a POST and fetches the archive with a GET.
type Answer = Response | Promise<Response>;
type Network = Readonly<{
  catalog: (signal: AbortSignal | undefined) => Answer;
  download: (url: string, signal: AbortSignal | undefined) => Answer;
}>;
let network: Network;
let requests = 0;
globalThis.fetch = async (input, init) => {
  requests += 1;
  const signal = init?.signal ?? undefined;
  return init?.method === "POST"
    ? network.catalog(signal)
    : network.download(String(input), signal);
};

const ZIP_URL = "https://files.example.test/feed-2026-12-18.zip";
const DAY = 24 * 60 * 60 * 1000;
const catalogListing = (downloadUrl: string) => () =>
  Response.json({ items: [{ distributions: [{ downloadUrl }] }] });
const serving = (version: string): Network => ({
  catalog: catalogListing(ZIP_URL),
  download: () => new Response(feedZip(version)),
});
const catalogDown: Network = {
  catalog: () => new Response("maintenance", { status: 503 }),
  download: () => new Response("no such file", { status: 404 }),
};
const webPage = () =>
  new Response("<html><title>GTFS info</title></html>", {
    headers: { "content-type": "text/html" },
  });

// Makes the cached archive look as if it was downloaded that long ago.
function ageCache(ms: number): Date {
  const then = new Date(Date.now() - ms);
  utimesSync(CACHED_ZIP, then, then);
  return then;
}

function forceRefresh(t: TestContext): void {
  process.env.ZSSK_GTFS_REFRESH = "1";
  t.after(() => {
    delete process.env.ZSSK_GTFS_REFRESH;
  });
}

beforeEach(() => {
  rmSync(CACHE_DIR, { recursive: true, force: true });
  requests = 0;
});

test("downloads the archive the catalog currently points to", async () => {
  network = {
    catalog: catalogListing(ZIP_URL),
    download: (url) =>
      url === ZIP_URL
        ? new Response(feedZip("TEST-1"))
        : new Response("no such file", { status: 404 }),
  };

  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
  assert.deepEqual([...feed.gtfs.stopsById.keys()], ["S1", "S2"]);
});

test("reports where the copy came from and when", async () => {
  network = serving("TEST-1");
  const before = Date.now();

  const feed = await loadGtfs();

  assert.match(feed.source, /^https:\/\/data\.slovensko\.sk\/datasety\//);
  assert.ok(Math.abs(feed.downloadedAt.getTime() - before) < 5000);
  assert.equal(feed.lastRefreshFailure, null);
});

test("uses a cached copy younger than a day without asking the network", async () => {
  network = serving("TEST-1");
  await loadGtfs();
  ageCache(23 * 60 * 60 * 1000);
  requests = 0;

  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
  assert.equal(requests, 0);
});

test("replaces a cached copy older than a day", async () => {
  network = serving("TEST-1");
  await loadGtfs();
  ageCache(2 * DAY);

  network = serving("TEST-2");
  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-2");
});

test("starts from the cached copy when a refresh fails", async () => {
  network = serving("TEST-1");
  await loadGtfs();
  const downloadedAt = ageCache(2 * DAY);

  network = catalogDown;
  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
  assert.ok(Math.abs(feed.downloadedAt.getTime() - downloadedAt.getTime()) < 5000);
  assert.match(feed.lastRefreshFailure?.message ?? "", /catalog lookup failed: 503/);
});

test("a forced refresh that fails is an error and leaves the cached archive alone", async (t) => {
  network = serving("TEST-1");
  await loadGtfs();
  const goodCopy = readFileSync(CACHED_ZIP);

  forceRefresh(t);
  network = { catalog: catalogListing(ZIP_URL), download: webPage };

  await assert.rejects(loadGtfs(), /not a zip archive/);
  assert.deepEqual(readFileSync(CACHED_ZIP), goodCopy);
});

test("replaces a cached file that is not an archive", async () => {
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(CACHED_ZIP, "<html><title>GTFS info</title></html>");

  network = serving("TEST-1");
  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
});

test("reads the stretches on which a train has a line number", async () => {
  network = serving("TEST-1");

  const feed = await loadGtfs();

  // The stretch of zero length is left out: nobody can ride it.
  assert.deepEqual(feed.gtfs.lineSectionsByTrip.get("T1"), [
    {
      line: "S9",
      network: "IDS TEST",
      fromStopId: "S1",
      toStopId: "S2",
      fromSequence: 1,
      toSequence: 2,
    },
  ]);
});

test("a feed without line numbers is still a timetable", async () => {
  const { "trip_lines.txt": _, ...standardFiles } = feedFiles("TEST-1");
  network = {
    catalog: catalogListing(ZIP_URL),
    download: () => new Response(zipOf(standardFiles)),
  };

  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
  assert.equal(feed.gtfs.lineSectionsByTrip.size, 0);
});

// The catalog may one day list some other file first; a spreadsheet, for
// one, is a zip too.
const servingOtherZip: Network = {
  catalog: catalogListing(ZIP_URL),
  download: () => new Response(zipOf({ "readme.txt": "not a timetable" })),
};

test("keeps the cached copy when the new archive is not a timetable", async () => {
  network = serving("TEST-1");
  await loadGtfs();
  const downloadedAt = ageCache(2 * DAY);

  network = servingOtherZip;
  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
  assert.match(feed.lastRefreshFailure?.message ?? "", /not a readable timetable/);
  assert.ok(Math.abs(feed.downloadedAt.getTime() - downloadedAt.getTime()) < 5000);

  // The copy on disk survived as well, not only the one in memory.
  network = catalogDown;
  assert.equal((await loadGtfs()).gtfs.feedVersion, "TEST-1");
});

test("does not cache an archive that is not a timetable", async () => {
  network = servingOtherZip;
  await assert.rejects(loadGtfs(), /not a readable timetable/);

  network = serving("TEST-1");
  const feed = await loadGtfs();

  assert.equal(feed.gtfs.feedVersion, "TEST-1");
});

test("names the host and the reason when the source cannot be reached", async () => {
  network = {
    catalog: () => {
      // What Node's fetch throws when the connection is refused.
      throw new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED 127.0.0.1:443"),
      });
    },
    download: () => new Response(feedZip("TEST-1")),
  };

  await assert.rejects(
    loadGtfs(),
    /cannot reach data\.slovensko\.sk: connect ECONNREFUSED/,
  );
});

test("says so when the catalog no longer lists the feed", async () => {
  network = {
    catalog: () => Response.json({ items: [] }),
    download: () => new Response(feedZip("TEST-1")),
  };

  await assert.rejects(loadGtfs(), /lists no download/);
});

test("says so when the catalog cannot be asked", async () => {
  network = catalogDown;

  await assert.rejects(loadGtfs(), /catalog lookup failed: 503/);
});

test("refuses a download link that is not https", async () => {
  network = {
    catalog: catalogListing("http://files.example.test/feed.zip"),
    download: () => new Response(feedZip("TEST-1")),
  };

  await assert.rejects(loadGtfs(), /downloadUrl/);
});

test("gives up on a source that does not answer", { timeout: 3000 }, async (t) => {
  // A real connection that stays open keeps the process busy; the fake one
  // needs something to stand in for that while the loader waits.
  const openConnection = setInterval(() => {}, 1000);
  t.after(() => clearInterval(openConnection));

  network = {
    catalog: (signal) =>
      new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
    download: () => new Response(feedZip("TEST-1")),
  };

  await assert.rejects(loadGtfs(), /timeout/i);
});

test("a download on request replaces a cached copy that is still fresh", async () => {
  network = serving("TEST-1");
  await loadGtfs();

  network = serving("TEST-2");
  const downloaded = await downloadFeed();

  assert.equal(downloaded.gtfs.feedVersion, "TEST-2");
  assert.equal((await loadGtfs()).gtfs.feedVersion, "TEST-2");
});
