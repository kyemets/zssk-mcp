import type { GtfsIndex } from "../entities/gtfs-index.js";

// How a result names a line: the line, the regional transport system it
// belongs to, and the stations between which the train runs under it. The
// network is part of the name: "S1" in one system and "S1" in another are
// different lines.
export type TrainLine = Readonly<{
  line: string;
  network: string;
  from: string;
  to: string;
}>;

// The lines a train carries somewhere between two of its stops, in the order
// it runs through them. A stretch that only touches a line's end doesn't count:
// nothing is ridden under that line.
export function linesBetween(
  gtfs: GtfsIndex,
  input: Readonly<{
    tripId: string;
    fromSequence: number;
    toSequence: number;
  }>,
): ReadonlyArray<TrainLine> {
  const stopName = (stopId: string) =>
    gtfs.stopsById.get(stopId)?.stopName ?? stopId;

  return (gtfs.lineSectionsByTrip.get(input.tripId) ?? [])
    .filter(
      (section) =>
        section.fromSequence < input.toSequence &&
        section.toSequence > input.fromSequence,
    )
    .map((section) => ({
      line: section.line,
      network: section.network,
      from: stopName(section.fromStopId),
      to: stopName(section.toStopId),
    }));
}

// Every line name in the feed, R2 before R10.
export function knownLines(gtfs: GtfsIndex): ReadonlyArray<string> {
  const names = new Set<string>();
  for (const sections of gtfs.lineSectionsByTrip.values())
    for (const section of sections) names.add(section.line);
  return Array.from(names).sort((a, b) =>
    a.localeCompare(b, "sk", { numeric: true }),
  );
}

// The feed's spelling of the line a user asked for: "s 50" is "S50".
// null means no line was asked for.
export function resolveLine(
  gtfs: GtfsIndex,
  query: string | null,
): string | null | "no_match" {
  if (query === null) return null;
  const wanted = query.replace(/\s+/g, "").toUpperCase();
  return (
    knownLines(gtfs).find((name) => name.toUpperCase() === wanted) ?? "no_match"
  );
}
