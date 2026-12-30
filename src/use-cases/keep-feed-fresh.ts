import type { LoadedFeed } from "../entities/loaded-feed.js";

// Hands out the feed a running server answers from and replaces it once it
// is too old. The request that notices is still answered from the copy at
// hand: the new one is fetched in the background and serves the requests
// that come after. A server nobody talks to fetches nothing.
export function keepFeedFresh(
  input: Readonly<{
    started: LoadedFeed;
    download: () => Promise<LoadedFeed>;
    now: () => Date;
    maxAgeMs: number;
    retryAfterMs: number;
  }>,
): () => LoadedFeed {
  let feed = input.started;
  let downloading = false;

  return () => {
    if (downloading) return feed;

    const nowMs = input.now().getTime();
    if (nowMs - feed.downloadedAt.getTime() <= input.maxAgeMs) return feed;

    // A source that just failed is given time before it is asked again;
    // otherwise every request would retry while it is down.
    const failure = feed.lastRefreshFailure;
    if (failure && nowMs - failure.at.getTime() < input.retryAfterMs)
      return feed;

    downloading = true;
    input.download().then(
      (fresh) => {
        feed = fresh;
        downloading = false;
      },
      (reason: unknown) => {
        const message =
          reason instanceof Error ? reason.message : String(reason);
        feed = { ...feed, lastRefreshFailure: { at: input.now(), message } };
        downloading = false;
      },
    );
    return feed;
  };
}
