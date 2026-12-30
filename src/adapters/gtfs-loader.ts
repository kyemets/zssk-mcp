import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { parse as parseCsv } from "csv-parse/sync";
import { z } from "zod";

import type { LoadedFeed, RefreshFailure } from "../entities/loaded-feed.js";
import type { Station } from "../entities/station.js";
import type { Trip } from "../entities/trip.js";
import type { StopTime } from "../entities/stop-time.js";
import type { Service } from "../entities/service.js";
import type { Route } from "../entities/route.js";
import type { Agency } from "../entities/agency.js";
import type { LineSection } from "../entities/line-section.js";

// The ŽSR national feed covers every passenger-rail operator in Slovakia
// (ZSSK, RegioJet, Leo Express, …), not just ZSSK.
// ŽSR publishes it through the national open-data catalog; its own
// zsr.sk/…/gtfs.zip address now redirects to a page that points there. The
// catalog entry is the address ŽSR gives out and the file link is part of its
// metadata, so the link is looked up on every download instead of being
// written down here.
const CATALOG_SEARCH_URL = "https://data.slovensko.sk/datasets/search";
const CATALOG_DATASET_ID = "ebeeedf1-aca2-451a-bdc0-35d536714888";
const CATALOG_DATASET_URL = `https://data.slovensko.sk/datasety/${CATALOG_DATASET_ID}`;

// How long the catalog and the file host get to answer. Without a limit a
// host that accepts the connection and then says nothing would hang startup.
const DOWNLOAD_TIMEOUT_MS = z.coerce
  .number()
  .positive()
  .parse(process.env.ZSSK_GTFS_TIMEOUT_MS ?? 30_000);

const CatalogSearchResult = z.object({
  items: z.array(
    z.object({
      distributions: z.array(
        z.object({ downloadUrl: z.url({ protocol: /^https$/ }) }),
      ),
    }),
  ),
});

// Anchor to the script location, not process.cwd: MCP hosts spawn this
// binary with cwd="/", so a relative ".cache" path fails on mkdir.
const CACHE_DIR = resolve(
  process.env.ZSSK_CACHE_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".cache"),
);
const ZIP_PATH = join(CACHE_DIR, "zssk-gtfs.zip");
const EXTRACT_DIR = join(CACHE_DIR, "zssk-gtfs");
const EXTRACT_MARKER = join(EXTRACT_DIR, ".extracted-from-mtime");

// A copy older than this is replaced: at startup, and by a running server.
export const FEED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Every zip archive starts with "PK\x03\x04".
function isZip(bytes: Uint8Array): boolean {
  return (
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
  );
}

type CsvRow = Record<string, string>;

// fetch reports a refused or timed-out connection as a bare "fetch failed"
// with the reason tucked away in `cause`. The reason and the host are what
// the log and get_feed_info need to show.
async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (reason) {
    const cause =
      reason instanceof Error && reason.cause instanceof Error
        ? reason.cause
        : reason;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`cannot reach ${new URL(url).host}: ${detail}`, {
      cause: reason,
    });
  }
}

// Fetches the current archive, puts it in the cache and reads it. On any
// failure it throws and the cache stays as it was.
export async function downloadFeed(): Promise<LoadedFeed> {
  // Ask the catalog where the archive currently is.
  console.error(`[gtfs] looking up the feed at ${CATALOG_SEARCH_URL}`);
  const catalogRes = await request(CATALOG_SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filters: { id: [CATALOG_DATASET_ID] } }),
  });
  if (!catalogRes.ok)
    throw new Error(
      `GTFS catalog lookup failed: ${catalogRes.status} ${catalogRes.statusText}`,
    );
  const catalog = CatalogSearchResult.parse(await catalogRes.json());
  const feedUrl = catalog.items[0]?.distributions[0]?.downloadUrl;
  if (!feedUrl)
    throw new Error(
      `GTFS catalog entry ${CATALOG_DATASET_ID} lists no download`,
    );

  console.error(`[gtfs] downloading ${feedUrl}`);
  const res = await request(feedUrl, {});
  if (!res.ok)
    throw new Error(`GTFS download failed: ${res.status} ${res.statusText}`);
  const buf = new Uint8Array(await res.arrayBuffer());

  // A source that has moved answers 200 with a web page. Saved as the archive,
  // that page would replace a working copy, so only a zip is kept.
  if (!isZip(buf))
    throw new Error(`GTFS download from ${feedUrl} is not a zip archive`);

  // The archive it replaces stays at hand until the new one has been read.
  const previous = existsSync(ZIP_PATH)
    ? { bytes: readFileSync(ZIP_PATH), downloadedAt: statSync(ZIP_PATH).mtime }
    : null;

  // Without its marker the cache is unpacked again, even if the new archive's
  // timestamp happens to equal the old one's.
  mkdirSync(CACHE_DIR, { recursive: true });
  rmSync(EXTRACT_MARKER, { force: true });
  writeFileSync(ZIP_PATH, buf);

  try {
    return readCachedFeed(null);
  } catch (reason) {
    // Not every zip is a timetable: the catalog could start listing another
    // file first. Such an archive must not cost us the copy that works, nor
    // sit in the cache looking like a fresh one.
    rmSync(EXTRACT_MARKER, { force: true });
    rmSync(ZIP_PATH);
    if (previous) {
      writeFileSync(ZIP_PATH, previous.bytes);
      utimesSync(ZIP_PATH, previous.downloadedAt, previous.downloadedAt);
    }
    const message = reason instanceof Error ? reason.message : String(reason);
    throw new Error(
      `GTFS archive from ${feedUrl} is not a readable timetable: ${message}`,
      { cause: reason },
    );
  }
}

function ensureExtracted(): void {
  const zipMtime = String(statSync(ZIP_PATH).mtimeMs);
  if (
    existsSync(EXTRACT_MARKER) &&
    readFileSync(EXTRACT_MARKER, "utf8") === zipMtime
  )
    return;
  // Files of an earlier archive are removed first: one that the new archive
  // no longer has would otherwise be read as part of it.
  console.error(`[gtfs] extracting to ${EXTRACT_DIR}`);
  rmSync(EXTRACT_DIR, { recursive: true, force: true });
  new AdmZip(ZIP_PATH).extractAllTo(EXTRACT_DIR, true);
  writeFileSync(EXTRACT_MARKER, zipMtime);
}

function readCsv(filename: string): CsvRow[] {
  const raw = readFileSync(join(EXTRACT_DIR, filename), "utf8");
  return parseCsv(raw, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
  });
}

function required(row: CsvRow, field: string, file: string): string {
  const v = row[field];
  if (!v)
    throw new Error(
      `Malformed ${file}: missing "${field}" in ${JSON.stringify(row)}`,
    );
  return v;
}

function parseStops(): Map<string, Station> {
  const rows = readCsv("stops.txt");
  const map = new Map<string, Station>();
  for (const r of rows) {
    const stopId = required(r, "stop_id", "stops.txt");
    map.set(stopId, {
      stopId,
      stopName: required(r, "stop_name", "stops.txt"),
      stopLat: r.stop_lat ? Number(r.stop_lat) : 0,
      stopLon: r.stop_lon ? Number(r.stop_lon) : 0,
      platformCode: r.platform_code ? r.platform_code : null,
      locationType: r.location_type ? Number(r.location_type) : 0,
    });
  }
  return map;
}

function parseTrips(): Map<string, Trip> {
  const rows = readCsv("trips.txt");
  const map = new Map<string, Trip>();
  for (const r of rows) {
    const tripId = required(r, "trip_id", "trips.txt");
    const wheelchairRaw = r.wheelchair_accessible
      ? Number(r.wheelchair_accessible)
      : 0;
    // GTFS values outside {0,1,2} are garbage — normalize to 0 ("no info")
    // rather than trusting arbitrary integers downstream.
    const wheelchair =
      wheelchairRaw === 1 || wheelchairRaw === 2 ? wheelchairRaw : 0;
    map.set(tripId, {
      tripId,
      routeId: required(r, "route_id", "trips.txt"),
      serviceId: required(r, "service_id", "trips.txt"),
      headsign: r.trip_headsign ?? "",
      shortName: r.trip_short_name ?? "",
      directionId: r.direction_id ?? "",
      wheelchairAccessible: wheelchair,
    });
  }
  return map;
}

function parseAgencies(): Map<string, Agency> {
  const rows = readCsv("agency.txt");
  const map = new Map<string, Agency>();
  for (const r of rows) {
    const agencyId = required(r, "agency_id", "agency.txt");
    map.set(agencyId, {
      agencyId,
      agencyName: required(r, "agency_name", "agency.txt"),
      agencyUrl: r.agency_url ?? "",
      agencyTimezone: r.agency_timezone ?? "",
    });
  }
  return map;
}

function parseRoutes(): Map<string, Route> {
  const rows = readCsv("routes.txt");
  const map = new Map<string, Route>();
  for (const r of rows) {
    const routeId = required(r, "route_id", "routes.txt");
    map.set(routeId, {
      routeId,
      agencyId: r.agency_id ?? "",
      shortName: r.route_short_name ?? "",
      longName: r.route_long_name ?? "",
      type: r.route_type ?? "",
      color: r.route_color ? normalizeHex(r.route_color) : null,
      textColor: r.route_text_color ? normalizeHex(r.route_text_color) : null,
    });
  }
  return map;
}

// GTFS allows bare six-hex, but some feeds wrap with `#` or pad with spaces.
// Normalize to uppercase six-char hex without the hash. Return null on garbage.
function normalizeHex(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#/, "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(cleaned) ? cleaned : null;
}

// Invariant: each byTrip bucket is sorted by stop_sequence — downstream code
// relies on array order without re-sorting.
function parseStopTimes(): {
  byTrip: Map<string, StopTime[]>;
  byStop: Map<string, StopTime[]>;
} {
  const rows = readCsv("stop_times.txt");
  const byTrip = new Map<string, StopTime[]>();
  const byStop = new Map<string, StopTime[]>();
  for (const r of rows) {
    const tripId = required(r, "trip_id", "stop_times.txt");
    const stopId = required(r, "stop_id", "stop_times.txt");
    const st: StopTime = {
      tripId,
      stopId,
      stopSequence: Number(required(r, "stop_sequence", "stop_times.txt")),
      arrivalTime: r.arrival_time ?? "",
      departureTime: r.departure_time ?? "",
    };
    let tripBucket = byTrip.get(tripId);
    if (!tripBucket) {
      tripBucket = [];
      byTrip.set(tripId, tripBucket);
    }
    tripBucket.push(st);
    let stopBucket = byStop.get(stopId);
    if (!stopBucket) {
      stopBucket = [];
      byStop.set(stopId, stopBucket);
    }
    stopBucket.push(st);
  }
  for (const arr of byTrip.values())
    arr.sort((a, b) => a.stopSequence - b.stopSequence);
  return { byTrip, byStop };
}

function parseServices(): Map<string, Service> {
  const exceptionRows = readCsv("calendar_dates.txt");
  const exceptionsByService = new Map<string, Map<string, 1 | 2>>();
  for (const r of exceptionRows) {
    const serviceId = required(r, "service_id", "calendar_dates.txt");
    const date = required(r, "date", "calendar_dates.txt");
    const type = Number(required(r, "exception_type", "calendar_dates.txt"));
    if (type !== 1 && type !== 2) {
      throw new Error(
        `calendar_dates.txt: invalid exception_type=${type} for ${serviceId} on ${date}`,
      );
    }
    let inner = exceptionsByService.get(serviceId);
    if (!inner) {
      inner = new Map();
      exceptionsByService.set(serviceId, inner);
    }
    inner.set(date, type);
  }

  const calendarRows = readCsv("calendar.txt");
  const services = new Map<string, Service>();
  for (const r of calendarRows) {
    const serviceId = required(r, "service_id", "calendar.txt");
    services.set(serviceId, {
      serviceId,
      weekly: [
        r.monday === "1",
        r.tuesday === "1",
        r.wednesday === "1",
        r.thursday === "1",
        r.friday === "1",
        r.saturday === "1",
        r.sunday === "1",
      ],
      startDate: required(r, "start_date", "calendar.txt"),
      endDate: required(r, "end_date", "calendar.txt"),
      dateExceptions: exceptionsByService.get(serviceId) ?? new Map(),
    });
  }

  // GTFS spec: a service_id may exist only in calendar_dates.txt with no
  // weekly base. Synthesize a zero-week service so such trips still resolve.
  for (const [serviceId, exc] of exceptionsByService) {
    if (services.has(serviceId)) continue;
    services.set(serviceId, {
      serviceId,
      weekly: [false, false, false, false, false, false, false],
      startDate: "00000000",
      endDate: "99999999",
      dateExceptions: exc,
    });
  }
  return services;
}

type FeedInfo = Readonly<{
  version: string;
  startDate: string;
  endDate: string;
}>;

function parseFeedInfo(): FeedInfo {
  const path = join(EXTRACT_DIR, "feed_info.txt");
  if (!existsSync(path))
    return { version: "unknown", startDate: "", endDate: "" };
  const rows = parseCsv(readFileSync(path, "utf8"), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as CsvRow[];
  const row = rows[0] ?? {};
  return {
    version: row.feed_version ?? "unknown",
    startDate: row.feed_start_date ?? "",
    endDate: row.feed_end_date ?? "",
  };
}

// trip_lines.txt is ŽSR's own addition to GTFS. A feed without it is still a
// complete timetable, just one without line numbers.
function parseLineSections(): Map<string, LineSection[]> {
  const out = new Map<string, LineSection[]>();
  if (!existsSync(join(EXTRACT_DIR, "trip_lines.txt"))) return out;

  for (const row of readCsv("trip_lines.txt")) {
    const section: LineSection = {
      line: required(row, "line_name", "trip_lines.txt"),
      network: required(row, "network_name", "trip_lines.txt"),
      fromStopId: required(row, "from_stop_id", "trip_lines.txt"),
      toStopId: required(row, "to_stop_id", "trip_lines.txt"),
      fromSequence: Number(required(row, "from_stop_sequence", "trip_lines.txt")),
      toSequence: Number(required(row, "to_stop_sequence", "trip_lines.txt")),
    };
    // A train that only touches a network at one station is listed with a
    // stretch of zero length. Nobody can ride it, so it names no line.
    if (section.fromSequence >= section.toSequence) continue;

    const tripId = required(row, "trip_id", "trip_lines.txt");
    const sections = out.get(tripId) ?? [];
    sections.push(section);
    out.set(tripId, sections);
  }

  for (const sections of out.values())
    sections.sort((a, b) => a.fromSequence - b.fromSequence);
  return out;
}

// The feed for a server that is starting: the cached copy while it is less
// than a day old, otherwise a new download.
export async function loadGtfs(): Promise<LoadedFeed> {
  const forceRefresh = process.env.ZSSK_GTFS_REFRESH === "1";

  // A cached file that is not an archive counts as no copy at all: earlier
  // versions could leave a web page there, and it must not block startup.
  const hasCopy = existsSync(ZIP_PATH) && isZip(readFileSync(ZIP_PATH));
  const isFresh =
    hasCopy && Date.now() - statSync(ZIP_PATH).mtimeMs <= FEED_MAX_AGE_MS;
  if (isFresh && !forceRefresh) return readCachedFeed(null);

  try {
    return await downloadFeed();
  } catch (reason) {
    // ZSSK_GTFS_REFRESH=1 asks for new data, so failing to get it is an
    // error. So is having no copy to fall back on.
    if (forceRefresh || !hasCopy) throw reason;
    const message = reason instanceof Error ? reason.message : String(reason);
    console.error(
      `[gtfs] refresh failed (${message}); starting from the cached copy`,
    );
    return readCachedFeed({ at: new Date(), message });
  }
}

function readCachedFeed(lastRefreshFailure: RefreshFailure | null): LoadedFeed {
  ensureExtracted();

  const stopsById = parseStops();
  const tripsById = parseTrips();
  const routesById = parseRoutes();
  const agenciesById = parseAgencies();
  const { byTrip, byStop } = parseStopTimes();
  const servicesById = parseServices();
  const lineSectionsByTrip = parseLineSections();
  const feedInfo = parseFeedInfo();

  const stopTimeCount = Array.from(byTrip.values()).reduce(
    (n, a) => n + a.length,
    0,
  );
  console.error(
    `[gtfs] loaded: stops=${stopsById.size} trips=${tripsById.size} ` +
      `routes=${routesById.size} agencies=${agenciesById.size} ` +
      `stopTimes=${stopTimeCount} services=${servicesById.size} ` +
      `tripsWithLines=${lineSectionsByTrip.size} ` +
      `feedVersion=${feedInfo.version} validity=${feedInfo.startDate}→${feedInfo.endDate}`,
  );

  return {
    gtfs: {
      stopsById,
      tripsById,
      routesById,
      agenciesById,
      stopTimesByTrip: byTrip,
      stopTimesByStop: byStop,
      servicesById,
      lineSectionsByTrip,
      feedVersion: feedInfo.version,
      feedStartDate: feedInfo.startDate,
      feedEndDate: feedInfo.endDate,
    },
    source: CATALOG_DATASET_URL,
    downloadedAt: statSync(ZIP_PATH).mtime,
    lastRefreshFailure,
  };
}
