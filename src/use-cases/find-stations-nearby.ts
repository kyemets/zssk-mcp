import type { GtfsIndex } from "../entities/gtfs-index.js";
import { haversineKm } from "./geo-distance.js";
import { pageOfList } from "./page-of-list.js";

export type FindStationsNearbyInput = Readonly<{
  lat: number;
  lon: number;
  radiusKm: number;
  // Where in the list, nearest first, the answer starts (see Page).
  offset: number;
}>;

export type NearbyStation = Readonly<{
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  distanceKm: number;
}>;

export type FindStationsNearbyResult =
  | Readonly<{
      status: "ok";
      center: Readonly<{ lat: number; lon: number }>;
      radiusKm: number;
      found: number;
      nextOffset: number | null;
      stations: ReadonlyArray<NearbyStation>;
    }>
  | Readonly<{ status: "invalid_coordinates"; reason: string }>;

const MAX_RESULTS = 50;

export function findStationsNearby(
  gtfs: GtfsIndex,
  input: FindStationsNearbyInput,
): FindStationsNearbyResult {
  if (!Number.isFinite(input.lat) || input.lat < -90 || input.lat > 90) {
    return {
      status: "invalid_coordinates",
      reason: `lat out of range: ${input.lat}`,
    };
  }
  if (!Number.isFinite(input.lon) || input.lon < -180 || input.lon > 180) {
    return {
      status: "invalid_coordinates",
      reason: `lon out of range: ${input.lon}`,
    };
  }
  if (!Number.isFinite(input.radiusKm) || input.radiusKm <= 0) {
    return {
      status: "invalid_coordinates",
      reason: `radiusKm must be > 0: ${input.radiusKm}`,
    };
  }

  const hits: NearbyStation[] = [];
  for (const station of gtfs.stopsById.values()) {
    // The loader defaults empty lat/lon to 0 — skip those rather than match
    // every query at the gulf of guinea.
    if (station.stopLat === 0 && station.stopLon === 0) continue;
    const distance = haversineKm(
      input.lat,
      input.lon,
      station.stopLat,
      station.stopLon,
    );
    if (distance > input.radiusKm) continue;
    hits.push({
      stopId: station.stopId,
      stopName: station.stopName,
      lat: station.stopLat,
      lon: station.stopLon,
      distanceKm: roundTo(distance, 3),
    });
  }

  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  const page = pageOfList(hits, { offset: input.offset, limit: MAX_RESULTS });
  return {
    status: "ok",
    center: { lat: input.lat, lon: input.lon },
    radiusKm: input.radiusKm,
    found: page.found,
    nextOffset: page.nextOffset,
    stations: page.entries,
  };
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
