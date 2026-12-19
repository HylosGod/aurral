import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { DotLoader } from "../components/DotLoader";
import { SettingsInput } from "../pages/Settings/components/SettingsField";
import { SettingsGroup, SettingsRow } from "../pages/Settings/SettingsLayout";
import { errorText } from "./forkUi.ts";
import { forkClient } from "./metadataProvidersClient.ts";

const previewApi = forkClient["artist-credit"].preview;

const RECOMMENDATION_LABEL = {
  group: "One group artist",
  collaboration: "Collaboration",
  review: "Needs review",
} as const;

const ALBUM_HANDLING_LABEL = {
  singleArtist: "File under the group artist",
  bothArtists: "File under the lead, show in every artist's catalog",
  needsReview: "Keep as-is until reviewed",
} as const;

export function ArtistCreditPreview() {
  const [credit, setCredit] = useState("");
  const preview = useMutation({
    mutationFn: (value: string) => parseResponse(previewApi.$post({ json: { credit: value } })),
  });
  const result = preview.data;
  const check = () => {
    if (credit.trim()) preview.mutate(credit.trim());
  };

  return (
    <SettingsGroup
      title="Artist credit preview"
      note="Checks a combined credit against every enabled metadata provider. A full-credit match on several providers is a group; when only the parts exist it is a collaboration owned by the lead artist."
    >
      <SettingsRow
        label="Credit"
        htmlFor="fork-credit-preview"
        help="For example Kanye West & Jay-Z, Earth, Wind & Fire, or Masego & Devin Morrison."
      >
        <div className="fork-credit-preview__row">
          <SettingsInput
            id="fork-credit-preview"
            value={credit}
            placeholder="Kanye West & Jay-Z"
            autoComplete="off"
            onChange={(event) => setCredit(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") check();
            }}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!credit.trim() || preview.isPending}
            onClick={check}
          >
            Check
          </button>
        </div>
      </SettingsRow>
      {preview.isPending ? (
        <SettingsRow label="Result">
          <DotLoader size="sm" label={null} />
        </SettingsRow>
      ) : null}
      {preview.isError ? (
        <SettingsRow
          label="Result"
          tone="warning"
          help={errorText(preview.error, "Couldn't check that credit")}
        />
      ) : null}
      {result ? (
        <>
          <SettingsRow label="Recommendation">
            <span className={`fork-credit-preview__badge is-${result.recommendation}`}>
              {RECOMMENDATION_LABEL[result.recommendation]}
            </span>
          </SettingsRow>
          <SettingsRow label="Owner" help={result.owner ?? "No owner until someone reviews it."} />
          <SettingsRow
            label="Catalogs"
            help={result.catalogs.length ? result.catalogs.join(", ") : "None"}
          />
          <SettingsRow label="Album handling" help={ALBUM_HANDLING_LABEL[result.albumHandling]} />
          <SettingsRow label="Parts" help={result.parts.join(", ") || "None"} />
          {result.notes.map((note) => (
            <SettingsRow key={note} label="Note" help={note} />
          ))}
          {result.providers.map((provider) => {
            const parts = Object.entries(provider.partMatches)
              .map(([part, names]) => `${part}: ${names.join(", ")}`)
              .join("; ");
            return (
              <SettingsRow
                key={provider.providerId}
                label={provider.providerId}
                help={`Full: ${provider.fullMatches.join(", ") || "none"}. Parts: ${parts || "none"}.${provider.error ? ` Error: ${provider.error}` : ""}`}
              />
            );
          })}
        </>
      ) : null}
    </SettingsGroup>
  );
}
