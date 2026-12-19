// Disk measurements for the space gate: the size of the temp download folder
// and statfs free/total space of the volume it lives on. Read-only.

import fs from "node:fs";
import path from "node:path";

export type VolumeSpace = { freeBytes: number; totalBytes: number };

/** Apparent size of every regular file below `folder` (symlinks are not followed). */
export function folderSizeBytes(folder: string): number {
  let total = 0;
  const stack = [folder];
  while (stack.length) {
    const current = stack.pop() ?? folder;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Removed while measuring.
        }
      }
    }
  }
  return total;
}

/** Nearest existing ancestor of `target` (the folder may not exist yet). */
export function existingAncestor(target: string) {
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export function volumeSpace(target: string): VolumeSpace | null {
  try {
    const stats = fs.statfsSync(existingAncestor(target));
    const blockSize = Number(stats.bsize || stats.frsize || 0);
    if (!Number.isFinite(blockSize) || blockSize <= 0) return null;
    return {
      freeBytes: Number(stats.bavail) * blockSize,
      totalBytes: Number(stats.blocks) * blockSize,
    };
  } catch {
    return null;
  }
}

/** Device id of the volume holding `target` (nearest existing ancestor). */
export function volumeId(target: string): number | null {
  try {
    return Number(fs.statSync(existingAncestor(target)).dev);
  } catch {
    return null;
  }
}
