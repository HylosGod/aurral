// Typed client for the fork's settings API (backend/fork/routes/metadataProviders.ts).
import { hc } from "hono/client";
import type forkMetadataProviders from "../../../backend/fork/routes/metadataProviders.ts";
import { API_BASE_URL, apiFetchWithin } from "../utils/api/core.ts";

// Preview/apply read the whole Beets library, so allow longer than the default timeout.
export const forkClient = hc<typeof forkMetadataProviders>(API_BASE_URL, {
  fetch: apiFetchWithin(310_000),
}).fork;
