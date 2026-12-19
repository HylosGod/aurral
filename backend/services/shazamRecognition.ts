// Short-clip song recognition via ShazamIO (MIT), the open-source Shazam
// client. Runs in the Python venv the Docker image installs; AcoustID remains
// the full-file fingerprint provider.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord } from "../../lib/isRecord.ts";

const execFileAsync = promisify(execFile);

export type ShazamMatch = {
  title: string;
  artistName: string;
  albumTitle: string | null;
  releaseYear: string | null;
  artworkUrl: string | null;
  shazamUrl: string | null;
  isrc: string | null;
  score: number | null;
};

const SHAZAM_SCRIPT = `
import asyncio, json, sys
from shazamio import Shazam

def metadata(track):
    values = {}
    for section in track.get("sections") or []:
        for item in section.get("metadata") or []:
            title = (item.get("title") or "").strip()
            text = (item.get("text") or "").strip()
            if title and text and title not in values:
                values[title] = text
    return values

async def main(path):
    try:
        result = await asyncio.wait_for(Shazam().recognize(path), timeout=20)
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)[:300]}))
        return
    track = result.get("track") or {}
    meta = metadata(track)
    images = track.get("images") or {}
    scores = [
        item.get("score")
        for item in result.get("matches") or []
        if isinstance(item.get("score"), (int, float))
    ]
    matches = []
    if track.get("title"):
        matches.append({
            "title": track.get("title") or "",
            "artistName": track.get("subtitle") or "",
            "albumTitle": meta.get("Album"),
            "releaseYear": meta.get("Released"),
            "artworkUrl": images.get("coverart") or images.get("coverarthq"),
            "shazamUrl": track.get("url"),
            "isrc": track.get("isrc"),
            "score": max(scores) if scores else None,
        })
    print(json.dumps({"ok": True, "matches": matches}))

asyncio.run(main(sys.argv[1]))
`;

const asText = (value: unknown, max = 500) =>
  typeof value === "string" ? value.trim().slice(0, max) || null : null;

const toMatch = (value: unknown): ShazamMatch[] => {
  if (!isRecord(value)) return [];
  const title = asText(value.title);
  if (!title) return [];
  return [
    {
      title,
      artistName: asText(value.artistName) ?? "",
      albumTitle: asText(value.albumTitle),
      releaseYear: asText(value.releaseYear, 20),
      artworkUrl: asText(value.artworkUrl, 2000),
      shazamUrl: asText(value.shazamUrl, 2000),
      isrc: asText(value.isrc, 40),
      score: typeof value.score === "number" && Number.isFinite(value.score) ? value.score : null,
    },
  ];
};

export async function recognizeWithShazam(
  filePath: string,
): Promise<{ matches: ShazamMatch[] } | { error: string }> {
  const python = process.env.SHAZAM_PYTHON?.trim() || "/opt/shazam/bin/python";
  try {
    const { stdout } = await execFileAsync(python, ["-c", SHAZAM_SCRIPT, filePath], {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const line = stdout
      .split("\n")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .pop();
    const parsed: unknown = line ? JSON.parse(line) : null;
    if (!isRecord(parsed)) return { error: "The recognition service returned no answer" };
    if (parsed.ok !== true) {
      return { error: asText(parsed.error) ?? "The recognition service failed" };
    }
    const matches = Array.isArray(parsed.matches) ? parsed.matches.flatMap(toMatch) : [];
    return { matches };
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return { error: "The Shazam recognizer is not installed on this server" };
    }
    return {
      error: error instanceof Error ? error.message.slice(0, 300) : "The recognition service failed",
    };
  }
}
