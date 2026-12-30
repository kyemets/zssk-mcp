// Offline checks for how the feed archive is fetched. The catalog and the
// file host are faked: the live smoke test covers the real ones, but it can't
// show what happens when they answer badly.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";

// The loader fixes its cache location when it is first imported, so the
// settings have to be in place before that.
const CACHE_DIR = mkdtempSync(join(tmpdir(), "zssk-feed-test-"));
process.env.ZSSK_CACHE_DIR = CACHE_DIR;
process.env.ZSSK_GTFS_REFRESH = "1";
const { loadGtfs } = await import("../src/adapters/gtfs-loader.js");
after(() => rmSync(CACHE_DIR, { recursive: true, force: true }));

const FEED_FILES: Readonly<Record<string, string>> = {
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
    "Test,https://rail.example.test,sk,20260101,20261231,TEST-1\n",
};

function feedZip(): Uint8Array<ArrayBuffer> {
  const zip = new AdmZip();
  for (const [name, body] of Object.entries(FEED_FILES))
    zip.addFile(name, Buffer.from(body));
  return new Uint8Array(zip.toBuffer());
}

// The loader asks the catalog with a POST and fetches the archive with a GET.
type Network = Readonly<{
  catalog: () => Response;
  download: (url: string) => Response;
}>;
let network: Network;
globalThis.fetch = async (input, init) =>
  init?.method === "POST" ? network.catalog() : network.download(String(input));

const ZIP_URL = "https://files.example.test/feed-2026-12-18.zip";
const catalogListing = (downloadUrl: string) => () =>
  Response.json({ items: [{ distributions: [{ downloadUrl }] }] });
const zipFromAnywhere = () => new Response(feedZip());
const cachedZip = () => readFileSync(join(CACHE_DIR, "zssk-gtfs.zip"));

test("downloads the archive the catalog currently points to", async () => {
  network = {
    catalog: catalogListing(ZIP_URL),
    download: (url) =>
      url === ZIP_URL
        ? new Response(feedZip())
        : new Response("no such file", { status: 404 }),
  };

  const gtfs = await loadGtfs();

  assert.equal(gtfs.feedVersion, "TEST-1");
  assert.deepEqual([...gtfs.stopsById.keys()], ["S1", "S2"]);
});

test("keeps the cached archive when the download is not a zip", async () => {
  network = { catalog: catalogListing(ZIP_URL), download: zipFromAnywhere };
  await loadGtfs();
  const goodCopy = cachedZip();

  network = {
    catalog: catalogListing(ZIP_URL),
    download: () =>
      new Response("<html><title>GTFS info</title></html>", {
        headers: { "content-type": "text/html" },
      }),
  };

  await assert.rejects(loadGtfs(), /not a zip archive/);
  assert.deepEqual(cachedZip(), goodCopy);
});

test("says so when the catalog no longer lists the feed", async () => {
  network = {
    catalog: () => Response.json({ items: [] }),
    download: zipFromAnywhere,
  };

  await assert.rejects(loadGtfs(), /lists no download/);
});

test("says so when the catalog cannot be asked", async () => {
  network = {
    catalog: () => new Response("maintenance", { status: 503 }),
    download: zipFromAnywhere,
  };

  await assert.rejects(loadGtfs(), /catalog lookup failed: 503/);
});

test("refuses a download link that is not https", async () => {
  network = {
    catalog: catalogListing("http://files.example.test/feed.zip"),
    download: zipFromAnywhere,
  };

  await assert.rejects(loadGtfs(), /downloadUrl/);
});
