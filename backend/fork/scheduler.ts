// Starts the fork's background timer. Wired from backend/server.ts (one call at
// startup, one stop on shutdown). Every 10 minutes it checks whether the Beets
// nightly window is open (outside the window, or with the outside index off,
// it does nothing) and runs one clean-version replacement pass: flagged clean
// tracks reconcile their running searches, hold back tracks whose explicit
// twin already exists, and start explicit-only searches for the rest.

import { logger } from "../services/logger.ts";
import { getForkDb } from "./db/forkDb.ts";
import { aurralDb, libraryRoot } from "./libraryGlue.ts";
import { runNightlyBeetsSync } from "./outsideIndex/nightly.ts";
import { processPendingCleanReplacements } from "./policies/cleanReplacementProcessor.ts";
import { ensureBeetsDiscovery } from "./service.ts";

const TICK_MS = 10 * 60_000;

function runCleanReplacements() {
  return processPendingCleanReplacements({
    forkDb: getForkDb(),
    aurralDb: aurralDb(),
    libraryRoot: libraryRoot(),
  })
    .then((pass) => {
      if (pass.outcomes.length > 0)
        logger.info("fork", "clean-version replacement pass finished", {
          processed: pass.outcomes.length,
        });
    })
    .catch((error: unknown) =>
      logger.warn("fork", "clean-version replacement pass failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    );
}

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
    void runCleanReplacements();
  }, TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
