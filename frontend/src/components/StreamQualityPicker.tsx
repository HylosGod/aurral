import { useState } from "react";
import {
  currentNetworkKind,
  effectiveStreamQuality,
  MOBILE_QUALITY_CHOICES,
  readStreamQuality,
  STREAM_QUALITY_TIERS,
  writeStreamQuality,
  type MobileQualityChoice,
  type StreamQualitySettings,
  type StreamQualityTier,
} from "../utils/streamQuality.ts";

/**
 * Quality choices for the player menu. Wi-Fi and cellular have their own
 * setting; cellular also has Auto, which follows the signal.
 */
export function StreamQualityPicker({ onClose }: { onClose: () => void }) {
  const [settings, setSettings] = useState<StreamQualitySettings>(readStreamQuality);
  const update = (next: StreamQualitySettings) => {
    setSettings(next);
    writeStreamQuality(next);
  };
  const effective = effectiveStreamQuality();
  const network = currentNetworkKind();
  const tierLabel =
    [...STREAM_QUALITY_TIERS].find((tier) => tier.value === effective)?.label ?? "Lossless";

  return (
    <div className="player-quality">
      <p className="player-quality__now">
        Right now: <strong>{tierLabel}</strong> ({network === "wifi" ? "Wi-Fi" : "cellular"})
      </p>
      <fieldset className="player-quality__group">
        <legend>On Wi-Fi</legend>
        {STREAM_QUALITY_TIERS.map((tier) => (
          <label key={tier.value} className="player-quality__option">
            <input
              type="radio"
              name="stream-quality-wifi"
              checked={settings.wifi === tier.value}
              onChange={() => update({ ...settings, wifi: tier.value as StreamQualityTier })}
            />
            <span>
              <strong>{tier.label}</strong>
              <small>{tier.detail}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className="player-quality__group">
        <legend>On cellular</legend>
        {MOBILE_QUALITY_CHOICES.map((tier) => (
          <label key={tier.value} className="player-quality__option">
            <input
              type="radio"
              name="stream-quality-mobile"
              checked={settings.mobile === tier.value}
              onChange={() =>
                update({ ...settings, mobile: tier.value as MobileQualityChoice })
              }
            />
            <span>
              <strong>{tier.label}</strong>
              <small>{tier.detail}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
        Done
      </button>
    </div>
  );
}
