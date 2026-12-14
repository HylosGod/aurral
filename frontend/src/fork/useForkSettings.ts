// fork.db settings (version type, clean-version, Beets steps): one query, one
// save per key. Values are read defensively by each panel.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useToast } from "../contexts/ToastContext";
import { errorText, recordOf } from "./forkUi.ts";
import { forkClient } from "./metadataProvidersClient.ts";

export const FORK_SETTINGS_KEY = ["fork", "settings"] as const;
type SettingKey = "versionType" | "cleanVersion" | "beetsJobs" | "spaceGate";

export function useForkSettings() {
  return useQuery({
    queryKey: FORK_SETTINGS_KEY,
    queryFn: ({ signal }) => parseResponse(forkClient.settings.$get({}, { init: { signal } })),
  });
}

export function useSaveForkSetting(key: SettingKey) {
  const queryClient = useQueryClient();
  const { showError } = useToast();
  return useMutation({
    mutationFn: (json: Record<string, unknown>) =>
      parseResponse(forkClient.settings[":key"].$put({ param: { key }, json })),
    onSuccess: (data) => queryClient.setQueryData(FORK_SETTINGS_KEY, data),
    onError: (error) => showError(errorText(error, "Couldn't save the setting")),
  });
}

export const settingOf = (data: unknown, key: SettingKey) => recordOf(recordOf(data)[key]);
