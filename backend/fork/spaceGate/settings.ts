// Space-gate settings: only the numbers (and the temp folder path) can change.
// The gate itself has no off switch: any "enabled", "disabled" or similar field
// in a payload is ignored, and there is no env var for it. Values outside the
// bounds are clamped, never rejected into "off".

export type SpaceGateSettings = {
  /** Absolute path of the temp download folder. Empty = Aurral's staging folder (<data dir>/_staging). */
  tempFolder: string;
  /** Max size of the temp download folder, GiB. */
  maxSizeGb: number;
  /** Free-space floor, fixed part, GiB. */
  freeFloorGb: number;
  /** Free-space floor, share of the volume, percent. The floor is max(fixed, share). */
  freeFloorPercent: number;
};

export const SPACE_GATE_BOUNDS = {
  maxSizeGb: { min: 1, max: 100_000 },
  freeFloorGb: { min: 1, max: 10_000 },
  freeFloorPercent: { min: 1, max: 50 },
} as const;

export const DEFAULT_SPACE_GATE_SETTINGS: SpaceGateSettings = {
  tempFolder: "",
  maxSizeGb: 50,
  freeFloorGb: 5,
  freeFloorPercent: 5,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function clamp(value: unknown, fallback: number, bounds: { min: number; max: number }) {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) return fallback;
  return Math.min(bounds.max, Math.max(bounds.min, number));
}

export function parseSpaceGateSettings(value: unknown): SpaceGateSettings {
  const raw = isRecord(value) ? value : {};
  const folder = typeof raw.tempFolder === "string" ? raw.tempFolder.trim() : "";
  return {
    tempFolder: folder.startsWith("/") ? folder : "",
    maxSizeGb: clamp(
      raw.maxSizeGb,
      DEFAULT_SPACE_GATE_SETTINGS.maxSizeGb,
      SPACE_GATE_BOUNDS.maxSizeGb,
    ),
    freeFloorGb: clamp(
      raw.freeFloorGb,
      DEFAULT_SPACE_GATE_SETTINGS.freeFloorGb,
      SPACE_GATE_BOUNDS.freeFloorGb,
    ),
    freeFloorPercent: clamp(
      raw.freeFloorPercent,
      DEFAULT_SPACE_GATE_SETTINGS.freeFloorPercent,
      SPACE_GATE_BOUNDS.freeFloorPercent,
    ),
  };
}
