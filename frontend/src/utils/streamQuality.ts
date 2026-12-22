// Playback quality for streams.
//
// Wi-Fi gets full quality by default; on cellular you pick a tier or let Auto
// follow the signal (drops when it gets weak, climbs back when it improves).
// The server transcodes on demand with ffmpeg (`format` + `maxBitRate` query on
// the stream endpoint), so nothing is stored twice and Lossless really is the
// original file.

export type StreamQualityTier = "lossless" | "balanced" | "dataSaver";
export type MobileQualityChoice = StreamQualityTier | "auto";

export type StreamQualitySettings = {
  wifi: StreamQualityTier;
  mobile: MobileQualityChoice;
};

const STORAGE_KEY = "aurral_stream_quality";

export const DEFAULT_STREAM_QUALITY: StreamQualitySettings = {
  wifi: "lossless",
  mobile: "auto",
};

export const STREAM_QUALITY_TIERS: {
  value: StreamQualityTier;
  label: string;
  detail: string;
}[] = [
  {
    value: "lossless",
    label: "Lossless",
    detail: "The full file - FLAC stays FLAC.",
  },
  {
    value: "balanced",
    label: "Balanced",
    detail: "Opus 192 kbps - much smaller, hard to tell apart.",
  },
  {
    value: "dataSaver",
    label: "Data saver",
    detail: "Opus 96 kbps - the least data for the best sound it can keep.",
  },
];

export const MOBILE_QUALITY_CHOICES: {
  value: MobileQualityChoice;
  label: string;
  detail: string;
}[] = [
  {
    value: "auto",
    label: "Auto",
    detail: "Follows the signal: drops when it gets weak, climbs back when it improves.",
  },
  ...STREAM_QUALITY_TIERS,
];

const isTier = (value: unknown): value is StreamQualityTier =>
  value === "lossless" || value === "balanced" || value === "dataSaver";

export function readStreamQuality(): StreamQualitySettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StreamQualitySettings>;
      return {
        wifi: isTier(parsed.wifi) ? parsed.wifi : DEFAULT_STREAM_QUALITY.wifi,
        mobile:
          parsed.mobile === "auto" || isTier(parsed.mobile)
            ? parsed.mobile
            : DEFAULT_STREAM_QUALITY.mobile,
      };
    }
  } catch {
    // Fall through to defaults.
  }
  return DEFAULT_STREAM_QUALITY;
}

export function writeStreamQuality(settings: StreamQualitySettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage can be unavailable in private modes; the session still works.
  }
}

type NetworkInformation = {
  type?: string;
  effectiveType?: string;
  downlink?: number;
  saveData?: boolean;
};

const connection = (): NetworkInformation | null =>
  (navigator as unknown as { connection?: NetworkInformation }).connection ?? null;

/** Wi-Fi vs metered. Without the Network Information API, assume Wi-Fi. */
export function currentNetworkKind(): "wifi" | "mobile" {
  const type = String(connection()?.type ?? "").toLowerCase();
  if (type === "wifi" || type === "ethernet") return "wifi";
  if (type) return "mobile";
  return "wifi";
}

function autoTierForSignal(): StreamQualityTier {
  const info = connection();
  if (info?.saveData) return "dataSaver";
  const effective = String(info?.effectiveType ?? "").toLowerCase();
  const downlink = Number(info?.downlink ?? 0);
  if (effective.includes("2g") || effective.includes("3g")) return "dataSaver";
  if (downlink && downlink < 1.5) return "dataSaver";
  if (downlink && downlink < 5) return "balanced";
  if (effective === "4g" && !(downlink >= 5)) return "balanced";
  return "lossless";
}

export function effectiveStreamQuality(): StreamQualityTier {
  const settings = readStreamQuality();
  if (currentNetworkKind() === "wifi") return settings.wifi;
  return settings.mobile === "auto" ? autoTierForSignal() : settings.mobile;
}

/** Query parameters for the stream endpoint; empty means the raw file. */
export function streamQualityParams(): Record<string, string> {
  switch (effectiveStreamQuality()) {
    case "balanced":
      return { format: "opus", maxBitRate: "192" };
    case "dataSaver":
      return { format: "opus", maxBitRate: "96" };
    default:
      return {};
  }
}
