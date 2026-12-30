import type { GtfsIndex } from "./gtfs-index.js";

export type RefreshFailure = Readonly<{ at: Date; message: string }>;

// One copy of the feed as the server holds it: the timetable itself, where
// and when it was fetched, and why the latest attempt to replace it failed,
// if it did.
export type LoadedFeed = Readonly<{
  gtfs: GtfsIndex;
  source: string;
  downloadedAt: Date;
  lastRefreshFailure: RefreshFailure | null;
}>;
