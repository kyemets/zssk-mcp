// Offline checks for how a typed station name is matched against the feed's
// spelling: other separators, and words the feed cuts short written out in
// full. The stations are hand-picked so that each rule has a name to bite on.
import test from "node:test";
import assert from "node:assert/strict";

import type { GtfsIndex } from "../src/entities/gtfs-index.js";
import type { Station } from "../src/entities/station.js";
import type { StopTime } from "../src/entities/stop-time.js";
import { resolvePlace } from "../src/use-cases/resolve-place.js";
import { resolveStation } from "../src/use-cases/resolve-station.js";
import { searchStations } from "../src/use-cases/search-stations.js";

// Name, position, and how many trains call there. Stations of one town sit
// a few kilometres apart; namesakes are hundreds of kilometres away.
const STATIONS: ReadonlyArray<
  readonly [name: string, lat: number, lon: number, calls: number]
> = [
  ["Bratislava hl.st.", 48.158, 17.106, 100],
  ["Bratislava-Petržalka", 48.12, 17.1, 40],
  ["Bratislava-N.Mesto", 48.17, 17.14, 30],
  ["Devínska N.Ves", 48.21, 16.97, 20],
  ["Nové Mesto n.Váhom", 48.75, 17.83, 30],
  ["Kysucké Nové Mesto", 49.3, 18.78, 10],
  ["Žiar n.Hronom", 48.6, 18.85, 20],
  ["Žiar n.Hronom zast.", 48.61, 18.86, 5],
  ["Bánovce n.Bebravou", 48.72, 18.26, 10],
  ["Bánovce n.Ondavou", 48.68, 21.82, 10],
  ["Tatranská Lomnica", 49.165, 20.28, 10],
  ["Tatranská Lomnica z.", 49.16, 20.28, 5],
  ["Poprad-Tatry", 49.06, 20.29, 50],
  ["Ústí n.L.hl.n.", 50.66, 14.04, 5],
  ["St. Anton am Arlberg", 47.13, 10.27, 3],
  ["Strážky zast.", 49.17, 20.45, 4],
  ["Český Těšín (Czeski Cieszyn)", 49.74, 18.62, 5],
  ["Košice", 48.72, 21.27, 80],
  ["Košice predmestie", 48.73, 21.25, 3],
  ["Dub n.Vodou", 48.2, 18.0, 5],
  ["Dubnica", 48.9, 18.2, 5],
];

// Only what name matching reads: the stations, and how busy each one is.
function buildFeed(): GtfsIndex {
  const stopsById = new Map<string, Station>();
  const stopTimesByStop = new Map<string, StopTime[]>();
  for (const [stopName, stopLat, stopLon, calls] of STATIONS) {
    const stopId = stopName.toLowerCase();
    stopsById.set(stopId, {
      stopId,
      stopName,
      stopLat,
      stopLon,
      platformCode: null,
      locationType: 0,
    });
    stopTimesByStop.set(
      stopId,
      Array.from({ length: calls }, (_, index) => ({
        tripId: `${stopId} ${index}`,
        stopId,
        stopSequence: 1,
        arrivalTime: "08:00:00",
        departureTime: "08:00:00",
      })),
    );
  }
  return {
    stopsById,
    tripsById: new Map(),
    routesById: new Map(),
    agenciesById: new Map(),
    stopTimesByTrip: new Map(),
    stopTimesByStop,
    servicesById: new Map(),
    lineSectionsByTrip: new Map(),
    feedVersion: "20260101",
    feedStartDate: "20260101",
    feedEndDate: "20261231",
  };
}

const FEED = buildFeed();

// The one station a typed name resolves to, or how the match fell short.
function stationFor(typed: string): string {
  const match = resolveStation(typed, FEED.stopsById);
  if (match.kind === "unique") return match.station.stopName;
  if (match.kind === "none") return "not found";
  return `one of: ${match.candidates.map((s) => s.stopName).join(", ")}`;
}

// ── Other separators ──────────────────────────────────────────────────────

test("a space typed for a hyphen names the same station", () => {
  assert.equal(stationFor("Bratislava Petržalka"), "Bratislava-Petržalka");
});

test("a space typed after a dot names the same station", () => {
  assert.equal(stationFor("Bratislava hl. st."), "Bratislava hl.st.");
});

test("a name typed without its dots names the same station", () => {
  assert.equal(stationFor("Bratislava hl st"), "Bratislava hl.st.");
});

test("a second name the feed gives in brackets does not get in the way", () => {
  assert.equal(stationFor("Český Těšín"), "Český Těšín (Czeski Cieszyn)");
});

// ── Words the feed cuts short ─────────────────────────────────────────────

test("a word the feed cuts short can be typed in full", () => {
  assert.equal(stationFor("Nové Mesto nad Váhom"), "Nové Mesto n.Váhom");
});

test("every cut word of a name can be typed in full", () => {
  assert.equal(
    stationFor("Ústí nad Labem hlavní nádraží"),
    "Ústí n.L.hl.n.",
  );
});

test("a cut word stands for whichever form the full word takes", () => {
  assert.equal(stationFor("Devínska Nová Ves"), "Devínska N.Ves");
  assert.equal(stationFor("Bratislava Nové Mesto"), "Bratislava-N.Mesto");
});

test("a name typed in full and without diacritics is still found", () => {
  assert.equal(stationFor("nove mesto nad vahom"), "Nové Mesto n.Váhom");
});

test("the words after a cut one tell namesakes apart", () => {
  assert.equal(stationFor("Bánovce nad Bebravou"), "Bánovce n.Bebravou");
});

test("a full form whose other words differ is not found", () => {
  assert.equal(stationFor("Nové Mesto na Morave"), "not found");
});

test("a word still being typed after a full form finds the station", () => {
  assert.equal(stationFor("Nové Mesto nad Váh"), "Nové Mesto n.Váhom");
});

test("a cut word on its own does not make a match", () => {
  // "St." is the start of "Strážky" letter for letter, but nothing else of
  // "St. Anton am Arlberg" was typed.
  assert.equal(stationFor("Strážky"), "Strážky zast.");
  // The same with a second word still being typed.
  assert.equal(stationFor("Stanica Ant"), "not found");
});

test("a cut word is not read as a shorter one", () => {
  // "z." in the feed, "zast." typed: longer than the feed's, so it fits.
  assert.equal(
    stationFor("Tatranská Lomnica zast."),
    "Tatranská Lomnica z.",
  );
  // "hl." in the feed, "h" typed: a word still being typed, not a full form.
  assert.equal(stationFor("Bratislava h"), "Bratislava hl.st.");
});

// ── What stays as it was ──────────────────────────────────────────────────

test("the whole name beats a longer name that begins with it", () => {
  assert.equal(stationFor("Košice"), "Košice");
  assert.equal(stationFor("Tatranská Lomnica"), "Tatranská Lomnica");
});

test("a whole word beats a longer word that starts the same", () => {
  assert.equal(stationFor("Dub"), "Dub n.Vodou");
});

test("words from the middle of a name still find it", () => {
  assert.equal(stationFor("Petržalka"), "Bratislava-Petržalka");
  assert.equal(stationFor("hl.st."), "Bratislava hl.st.");
});

test("a name several stations begin with is still a choice between them", () => {
  assert.equal(
    stationFor("Bánovce"),
    "one of: Bánovce n.Bebravou, Bánovce n.Ondavou",
  );
});

// ── Towns ─────────────────────────────────────────────────────────────────

function placeFor(typed: string) {
  const match = resolvePlace(FEED, typed);
  if (match.kind !== "found") throw new Error(`"${typed}": ${match.kind}`);
  return {
    name: match.place.name,
    stations: match.place.stations.map((station) => station.stopName),
  };
}

test("a town's name typed in full covers its stations", () => {
  assert.deepEqual(placeFor("Žiar nad Hronom"), {
    name: "Žiar n.Hronom",
    stations: ["Žiar n.Hronom", "Žiar n.Hronom zast."],
  });
});

test("a station typed with a space for its hyphen is that one station", () => {
  assert.deepEqual(placeFor("Poprad Tatry"), {
    name: "Poprad-Tatry",
    stations: ["Poprad-Tatry"],
  });
});

test("the part of the name the stations share is given as the feed writes it", () => {
  assert.equal(placeFor("ziar nad").name, "Žiar n.");
});

test("far towns typed in full up to the word they share stay ambiguous", () => {
  const match = resolvePlace(FEED, "Bánovce nad");

  assert.equal(match.kind, "ambiguous");
  if (match.kind !== "ambiguous") throw new Error("unreachable");
  assert.deepEqual(match.candidates.map((s) => s.stopName).sort(), [
    "Bánovce n.Bebravou",
    "Bánovce n.Ondavou",
  ]);
});

// ── Browsing stations ─────────────────────────────────────────────────────

const FIRST_FIVE = { offset: 0, limit: 5 } as const;

test("the station search finds a name typed in full", () => {
  const result = searchStations(
    "Nové Mesto nad Váhom",
    FEED.stopsById,
    FIRST_FIVE,
  );

  assert.deepEqual(
    result.matches.map((match) => match.stopName),
    ["Nové Mesto n.Váhom"],
  );
});

test("the station search ranks a whole word above a longer word", () => {
  const result = searchStations("Dub", FEED.stopsById, FIRST_FIVE);

  const [first, second] = result.matches;
  assert.equal(first?.stopName, "Dub n.Vodou");
  assert.equal(second?.stopName, "Dubnica");
  assert.ok(first && second && first.score > second.score);
});

test("the station search ranks a name the words begin above one they sit inside", () => {
  const result = searchStations("Nové Mesto", FEED.stopsById, FIRST_FIVE);

  assert.deepEqual(
    result.matches.map((match) => match.stopName),
    ["Nové Mesto n.Váhom", "Kysucké Nové Mesto"],
  );
});
