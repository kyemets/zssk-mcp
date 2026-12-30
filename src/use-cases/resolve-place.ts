import type { GtfsIndex } from "../entities/gtfs-index.js";
import type { Station } from "../entities/station.js";
import { haversineKm } from "./geo-distance.js";
import {
  fitOfName,
  NAME_FIT,
  NAME_WORD,
  resolveStation,
  wordsOfName,
  wordsOfStation,
} from "./resolve-station.js";

// What a typed name stands for in a route search: one station, or all the
// stations of a town when the name is the town's ("Bratislava").
export type Place = Readonly<{
  // A station's own name, or the part of it that the stations share.
  name: string;
  // In the order a train's calls are tried: stations carrying exactly the
  // name, then the rest, the busiest first.
  stations: ReadonlyArray<Station>;
}>;

export type PlaceMatch =
  | Readonly<{ kind: "found"; place: Place }>
  | Readonly<{ kind: "ambiguous"; candidates: ReadonlyArray<Station> }>
  | Readonly<{ kind: "none" }>;

// How far from its main station the other stations of a place may lie. On
// the 2026/27 feed the stations of one town are within this of each other,
// while towns that merely share a name are several times farther apart.
const PLACE_RADIUS_KM = 15;

export function resolvePlace(gtfs: GtfsIndex, typed: string): PlaceMatch {
  const typedWords = wordsOfName(typed);
  if (typedWords.length === 0) return { kind: "none" };

  const fitOf = (station: Station) =>
    fitOfName(wordsOfStation(station), typedWords);
  const callsAt = (station: Station) =>
    gtfs.stopTimesByStop.get(station.stopId)?.length ?? 0;
  const sharing = Array.from(gtfs.stopsById.values())
    .filter((station) => fitOf(station) >= NAME_FIT.wholeWords)
    .sort(
      (a, b) =>
        callsAt(b) - callsAt(a) || a.stopName.localeCompare(b.stopName),
    );

  // No name begins with what was typed as whole words: it is part of a
  // word, and that can only name a single station.
  if (sharing.length === 0) {
    const match = resolveStation(typed, gtfs.stopsById);
    if (match.kind !== "unique") return match;
    return {
      kind: "found",
      place: { name: match.station.stopName, stations: [match.station] },
    };
  }

  // A station carrying exactly the name says where the place is; namesakes
  // elsewhere are then another place. Without one, every station sharing
  // the name has to be near the busiest, or the name does not say which
  // town is meant.
  const named = sharing.filter(
    (station) => fitOf(station) === NAME_FIT.wholeName,
  );
  const core = named.length > 0 ? named : sharing;
  const centre = core[0];
  if (!centre) throw new Error("a place without a station");
  const isNear = (station: Station) =>
    haversineKm(
      centre.stopLat,
      centre.stopLon,
      station.stopLat,
      station.stopLon,
    ) <= PLACE_RADIUS_KM;
  if (!core.every(isNear)) return { kind: "ambiguous", candidates: core };

  // The stations share as many words as were typed; the place is called by
  // those words the way the feed writes them.
  const wordEnds = Array.from(
    centre.stopName.matchAll(NAME_WORD),
    (word) => word.index + word[0].length,
  );

  return {
    kind: "found",
    place: {
      name:
        named.length > 0
          ? centre.stopName
          : centre.stopName.slice(0, wordEnds[typedWords.length - 1]),
      stations: [
        ...core,
        ...sharing.filter((station) => !core.includes(station) && isNear(station)),
      ],
    },
  };
}
