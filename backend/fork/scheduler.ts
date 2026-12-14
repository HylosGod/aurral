// Starts the fork's background timer. Wired from backend/server.ts (one call at
// startup, one stop on shutdown). Every 10 minutes it checks whether the Beets
// nightly window is open; outside the window, or with the outside index off,
// it does nothing.

import { logger } from "../services/logger.ts";
import { getForkDb } from "./db/forkDb.ts";
import { runNightlyBeetsSync } from "./outsideIndex/nightly.ts";
import { ensureBeetsDiscovery } from "./service.ts";

const TICK_MS = 10 * 60_000;

export function startForkScheduler() {
  const timer = setInterval(() => {
    runNightlyBeetsSync(getForkDb(), new Date(), () => ensureBeetsDiscovery({ force: true }))
      .then((outcome) => {
        if (outcome.ran) logger.info("fork", "Beets library sync preview recorded", outcome);
      })
      .catch((error: unknown) =>
        logger.warn("fork", "Beets nightly sync failed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
  }, TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
