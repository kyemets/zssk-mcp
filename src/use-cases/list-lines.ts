import type { GtfsIndex } from "../entities/gtfs-index.js";
import { normalizeStationQuery, resolveStation } from "./resolve-station.js";

export type ListLinesInput = Readonly<{
  station: string | null;
  network: string | null;
}>;

export type LineSummary = Readonly<{
  line: string;
  // The two ends of the line's longest run, in alphabetical order: trains
  // run both ways, so neither end is the start.
  terminals: readonly [string, string];
  stations: number;
  trains: number;
}>;

export type ListLinesResult =
  | Readonly<{
      status: "ok";
      station: string | null;
      networks: ReadonlyArray<
        Readonly<{ network: string; lines: ReadonlyArray<LineSummary> }>
      >;
    }>
  | Readonly<{
      status: "ambiguous";
      candidates: ReadonlyArray<Readonly<{ stopId: string; stopName: string }>>;
    }>
  | Readonly<{ status: "no_match" }>
  | Readonly<{
      status: "no_match_network";
      network: string;
      available: ReadonlyArray<string>;
    }>;

type LineRuns = {
  network: string;
  line: string;
  stopIds: Set<string>;
  tripIds: Set<string>;
  longestRun: ReadonlyArray<string>;
};

// The lines of the regional transport systems, grouped by system. A line is
// identified by network and name together: two systems may both have an "S1".
export function listLines(
  gtfs: GtfsIndex,
  input: ListLinesInput,
): ListLinesResult {
  let stationId: string | null = null;
  let stationName: string | null = null;
  if (input.station !== null) {
    const match = resolveStation(input.station, gtfs.stopsById);
    if (match.kind === "none") return { status: "no_match" };
    if (match.kind === "ambiguous") {
      return {
        status: "ambiguous",
        candidates: match.candidates.map((s) => ({
          stopId: s.stopId,
          stopName: s.stopName,
        })),
      };
    }
    stationId = match.station.stopId;
    stationName = match.station.stopName;
  }

  // Collect, for every line, the stops and trains of all its runs.
  const linesByKey = new Map<string, LineRuns>();
  for (const [tripId, sections] of gtfs.lineSectionsByTrip) {
    const stopTimes = gtfs.stopTimesByTrip.get(tripId) ?? [];
    for (const section of sections) {
      const run = stopTimes
        .filter(
          (st) =>
            st.stopSequence >= section.fromSequence &&
            st.stopSequence <= section.toSequence,
        )
        .map((st) => st.stopId);

      const key = `${section.network}\n${section.line}`;
      const line = linesByKey.get(key) ?? {
        network: section.network,
        line: section.line,
        stopIds: new Set<string>(),
        tripIds: new Set<string>(),
        longestRun: [],
      };
      for (const stopId of run) line.stopIds.add(stopId);
      line.tripIds.add(tripId);
      if (run.length > line.longestRun.length) line.longestRun = run;
      linesByKey.set(key, line);
    }
  }

  const byName = (a: string, b: string) =>
    a.localeCompare(b, "sk", { numeric: true });
  const allNetworks = Array.from(
    new Set(Array.from(linesByKey.values(), (line) => line.network)),
  ).sort(byName);

  // "východ" is enough to mean "IDS VÝCHOD".
  const wantedNetwork =
    input.network === null ? null : normalizeStationQuery(input.network);
  const networks = allNetworks.filter(
    (network) =>
      wantedNetwork === null ||
      normalizeStationQuery(network).includes(wantedNetwork),
  );
  if (networks.length === 0) {
    return {
      status: "no_match_network",
      network: input.network ?? "",
      available: allNetworks,
    };
  }

  const stopName = (stopId: string) =>
    gtfs.stopsById.get(stopId)?.stopName ?? stopId;

  return {
    status: "ok",
    station: stationName,
    networks: networks
      .map((network) => ({
        network,
        lines: Array.from(linesByKey.values())
          .filter(
            (line) =>
              line.network === network &&
              (stationId === null || line.stopIds.has(stationId)),
          )
          .sort((a, b) => byName(a.line, b.line))
          .map((line): LineSummary => {
            const ends = [line.longestRun[0] ?? "", line.longestRun.at(-1) ?? ""]
              .map(stopName)
              .sort(byName);
            return {
              line: line.line,
              terminals: [ends[0] ?? "", ends[1] ?? ""],
              stations: line.stopIds.size,
              trains: line.tripIds.size,
            };
          }),
      }))
      // A network none of whose lines call at the station has nothing to show.
      .filter((entry) => entry.lines.length > 0),
  };
}
