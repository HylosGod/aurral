import { SettingsInput } from "../components/SettingsField";
import { useServerSettings } from "../SettingsProviders";
import { DEFAULT_METADATA_BASE_URL } from "../utils";
import { SettingsGroup, SettingsPage, SettingsRow } from "../SettingsLayout";
// Fork wiring point (docs/FORK.md): provider list, Beets connection, outside indexes.
import { ForkMetadataProviders } from "../../../fork/MetadataProvidersGroups";

export function MetadataSection() {
  const { settings, updateSettings, health } = useServerSettings();
  const { metadata } = settings.integrations;

  return (
    <SettingsPage title="Metadata providers">
      <SettingsGroup title="Metadata server">
        <SettingsRow
          label="Base URL"
          htmlFor="metadata-base-url"
          help={health?.metadataConfigured ? "Connected." : null}
        >
          <SettingsInput
            id="metadata-base-url"
            type="url"
            placeholder={DEFAULT_METADATA_BASE_URL}
            autoComplete="off"
            value={metadata.baseUrl || ""}
            onChange={(event) =>
              updateSettings({
                ...settings,
                integrations: {
                  ...settings.integrations,
                  metadata: { baseUrl: event.target.value },
                },
              })
            }
          />
        </SettingsRow>
      </SettingsGroup>
      <ForkMetadataProviders />
    </SettingsPage>
  );
}
