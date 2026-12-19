// Provider list: drag (or keyboard) to reorder priority, toggle, credentials.
// Order is saved with PUT /api/fork/metadata-providers-order (priority = index * 10).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical } from "../components/icons";
import PillToggle from "../components/PillToggle";
import { SortableList } from "../components/SortableList";
import TooltipButton from "../components/TooltipButton";
import { useToast } from "../contexts/ToastContext";
import { SettingsCommitInput } from "../pages/Settings/components/SettingsField";
import { SettingsRow } from "../pages/Settings/SettingsLayout";
import { errorText } from "./forkUi.ts";
import { forkClient } from "./metadataProvidersClient.ts";

export const providersApi = forkClient["metadata-providers"];
export const PROVIDERS_KEY = ["fork", "metadata-providers"] as const;
export const PROVIDER_STATUS_KEY = ["fork", "metadata-providers-status"] as const;

type ProviderStatus = InferResponseType<typeof providersApi.status.$get, 200>;
type ProviderOutage = ProviderStatus["outages"][number];

function useProviderStatus() {
  const { data } = useQuery({
    queryKey: PROVIDER_STATUS_KEY,
    queryFn: ({ signal }) => parseResponse(providersApi.status.$get({}, { init: { signal } })),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return data;
}

export type ProviderList = InferResponseType<typeof providersApi.$get, 200>;
type Provider = ProviderList["providers"][number];
type ProviderPatch = { enabled?: boolean; credentials?: Record<string, string | null> };

function useSaveProvider(id: string) {
  const queryClient = useQueryClient();
  const { showError } = useToast();
  return useMutation({
    mutationFn: (json: ProviderPatch) =>
      parseResponse(providersApi[":id"].$put({ param: { id }, json })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: PROVIDERS_KEY }),
    onError: (error) => showError(errorText(error, "Couldn't save the provider")),
  });
}

function providerHelp(provider: Provider) {
  const parts = [provider.description];
  if (provider.beetsStatus === "installed")
    parts.push(
      "Installed in your Beets but not enabled there; Aurral can enable it for its own runs.",
    );
  if (provider.origin === "beets") {
    const adds = provider.contributes.length
      ? provider.contributes.join(", ")
      : "runs inside Beets";
    parts.push(`From your Beets (${provider.beetsPlugins.join(", ")}): ${adds}.`);
  } else if (provider.capabilities.length) {
    parts.push(`Provides: ${provider.capabilities.join(", ")}.`);
  }
  if (provider.enabled && provider.missingCredentials.length)
    parts.push(`Needs: ${provider.missingCredentials.join(", ")}.`);
  return parts.join(" ");
}

function CredentialFields({ provider }: { provider: Provider }) {
  const save = useSaveProvider(provider.id);
  return provider.requiredCredentials.map((field) => {
    const id = `fork-provider-${provider.id}-${field.key}`;
    const saved = provider.credentialsSet.includes(field.key);
    return (
      <SettingsRow
        key={field.key}
        label={`${provider.displayName}: ${field.label}${field.optional ? " (optional)" : ""}`}
        htmlFor={id}
      >
        <SettingsCommitInput
          id={id}
          type={field.secret ? "password" : "text"}
          autoComplete="off"
          placeholder={saved ? "Saved" : ""}
          value=""
          onCommit={(value) => save.mutate({ credentials: { [field.key]: value || null } })}
        />
      </SettingsRow>
    );
  });
}

const badgeOf = (provider: Provider) => {
  if (provider.beetsStatus === "installed") return "Beets · installed";
  if (provider.origin === "beets") return "Beets";
  return null;
};

function ProviderRow({
  provider,
  position,
  outage,
}: {
  provider: Provider;
  position: number;
  outage?: ProviderOutage;
}) {
  const save = useSaveProvider(provider.id);
  const sortable = useSortable({ id: provider.id });
  const toggleId = `fork-provider-${provider.id}`;
  const badge = badgeOf(provider);
  const help = outage
    ? `${providerHelp(provider)} Last error (${new Date(outage.at).toLocaleString()}): ${outage.error}`
    : providerHelp(provider);
  return (
    <div
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={`fork-provider${sortable.isDragging ? " is-dragging" : ""}`}
    >
      <TooltipButton
        ref={sortable.setActivatorNodeRef}
        label="Drag to reorder"
        aria-label={`Reorder ${provider.displayName}`}
        className="btn btn-ghost btn-icon btn-sm fork-provider__grip"
        {...sortable.attributes}
        {...sortable.listeners}
      >
        <GripVertical aria-hidden="true" />
      </TooltipButton>
      <div className="fork-provider__body">
        <SettingsRow
          label={
            <>
              {`${String(position)}. ${provider.displayName}`}
              {badge ? <span className="fork-badge">{badge}</span> : null}
            </>
          }
          htmlFor={toggleId}
          help={help}
          tone={
            outage || (provider.enabled && provider.missingCredentials.length)
              ? "warning"
              : "default"
          }
        >
          <PillToggle
            id={toggleId}
            aria-label={`Use ${provider.displayName}`}
            checked={provider.enabled}
            onChange={(event) => save.mutate({ enabled: event.target.checked })}
          />
        </SettingsRow>
        {provider.enabled ? <CredentialFields provider={provider} /> : null}
      </div>
    </div>
  );
}

export function ProviderOrderList({ providers }: { providers: Provider[] }) {
  const queryClient = useQueryClient();
  const { showError } = useToast();
  const status = useProviderStatus();
  const outageByProvider = new Map(
    (status?.outages ?? []).map((outage) => [outage.providerId, outage]),
  );
  const saveOrder = useMutation({
    mutationFn: (order: string[]) =>
      parseResponse(forkClient["metadata-providers-order"].$put({ json: { order } })),
    onMutate: (order) =>
      queryClient.setQueryData<ProviderList>(PROVIDERS_KEY, (list) =>
        list
          ? {
              ...list,
              providers: order.flatMap((id, index) => {
                const found = list.providers.find((provider) => provider.id === id);
                return found ? [{ ...found, priority: index * 10 }] : [];
              }),
            }
          : list,
      ),
    onError: (error) => showError(errorText(error, "Couldn't save the order")),
    onSettled: () => queryClient.invalidateQueries({ queryKey: PROVIDERS_KEY }),
  });
  const ordered = [...providers].sort(
    (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
  );
  return (
    <SortableList
      ids={ordered.map((provider) => provider.id)}
      titleOf={(id) => ordered.find((provider) => provider.id === id)?.displayName ?? "Provider"}
      onReorder={(ids) => saveOrder.mutate(ids)}
    >
      {ordered.map((provider, index) => (
        <ProviderRow
          key={provider.id}
          provider={provider}
          position={index + 1}
          outage={outageByProvider.get(provider.id)}
        />
      ))}
    </SortableList>
  );
}
