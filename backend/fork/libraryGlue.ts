// Production glue for fork changes to aurral.db: the live db handle, the data
// dir for fork files, and refreshing Aurral's search index / query cache after
// the fork changed library rows. Tests call the underlying functions with
// fixture databases instead.

import path from "node:path";
import { db } from "../config/db-sqlite.ts";
import { resolveDownloadRoot } from "../services/downloadPaths.ts";
import { invalidateLibraryQueryCache } from "../services/libraryQueryService.ts";
import {
  syncLibrarySearchAlbum,
  syncLibrarySearchArtist,
  syncLibrarySearchTrack,
} from "../services/librarySearchIndex.ts";
import { resolveForkDbPath } from "./db/forkDb.ts";

export const aurralDb = () => db;

/** Fork files (overlays, logs) live in <data dir>/fork/. */
export const forkDataDir = () => path.join(path.dirname(resolveForkDbPath()), "fork");

export function libraryRoot() {
  try {
    return path.resolve(resolveDownloadRoot());
  } catch {
    return null;
  }
}

export function refreshLibraryViews(
  touched: { tracks?: number[]; albums?: number[]; artists?: number[] } = {},
) {
  for (const id of touched.tracks ?? []) syncLibrarySearchTrack(id);
  for (const id of touched.albums ?? []) syncLibrarySearchAlbum(id);
  for (const id of touched.artists ?? []) syncLibrarySearchArtist(id);
  invalidateLibraryQueryCache();
}
