import {
  FEED_MAX_AGE_MS,
  downloadFeed,
  loadGtfs,
} from "./adapters/gtfs-loader.js";
import { createMcpServer, startStdio } from "./adapters/mcp-server.js";
import { keepFeedFresh } from "./use-cases/keep-feed-fresh.js";

// How long a source that failed is left alone before a running server asks
// it again.
const REFRESH_RETRY_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  const t0 = Date.now();
  const started = await loadGtfs();
  const currentFeed = keepFeedFresh({
    started,
    // A refresh in the background has no request to report its failure to,
    // so the reason goes to the log; get_feed_info shows it as well.
    download: () =>
      downloadFeed().catch((reason: unknown) => {
        const message =
          reason instanceof Error ? reason.message : String(reason);
        console.error(
          `[zssk-mcp] feed refresh failed (${message}); keeping the current copy`,
        );
        throw reason;
      }),
    now: () => new Date(),
    maxAgeMs: FEED_MAX_AGE_MS,
    retryAfterMs: REFRESH_RETRY_MS,
  });
  const server = createMcpServer(currentFeed);
  console.error(
    `[zssk-mcp] ready in ${Date.now() - t0}ms (feed=${started.gtfs.feedVersion})`,
  );
  await startStdio(server);
}

main().catch((err) => {
  console.error("[zssk-mcp] fatal:", err);
  process.exit(1);
});
