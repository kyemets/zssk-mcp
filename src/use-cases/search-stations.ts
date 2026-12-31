import type { Station } from "../entities/station.js";
import { pageOfList, type Page } from "./page-of-list.js";
import {
  fitOfName,
  NAME_FIT,
  wordsOfName,
  wordsOfStation,
} from "./resolve-station.js";

export type StationMatch = Readonly<{
  stopId: string;
  stopName: string;
  score: number;
}>;

export type SearchStationsResult = Readonly<{
  status: "ok";
  query: string;
  found: number;
  nextOffset: number | null;
  matches: ReadonlyArray<StationMatch>;
}>;

// Like resolveStation but returns every station the query fits, however
// well, so the caller can browse candidates instead of being told
// "ambiguous". The score is the fit (see NAME_FIT). Sorted by score desc,
// then stopName alphabetically for deterministic output.
export function searchStations(
  query: string,
  stops: ReadonlyMap<string, Station>,
  page: Page,
): SearchStationsResult {
  const typed = wordsOfName(query);

  const hits: StationMatch[] = [];
  for (const station of stops.values()) {
    const score = fitOfName(wordsOfStation(station), typed);
    if (score === NAME_FIT.none) continue;
    hits.push({ stopId: station.stopId, stopName: station.stopName, score });
  }

  hits.sort(
    (a, b) => b.score - a.score || a.stopName.localeCompare(b.stopName),
  );
  const { found, nextOffset, entries } = pageOfList(hits, page);
  return { status: "ok", query, found, nextOffset, matches: entries };
}
