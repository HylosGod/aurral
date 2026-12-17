// Duplicate artist/album cleanup: preview groups that cannot be two different
// MusicBrainz entities (at most one real MBID) and merge them on request.
// Files are re-pointed to the kept entry, never deleted.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "../components/DotLoader";
import { useToast } from "../contexts/ToastContext";
import { SettingsGroup, SettingsNote } from "../pages/Settings/SettingsLayout";
import { errorText } from "./forkUi.ts";
import { forkClient } from "./metadataProvidersClient.ts";

const duplicatesApi = forkClient.duplicates;
const DUPLICATES_KEY = ["fork", "duplicates"] as const;

type Report = InferResponseType<typeof duplicatesApi.$get, 200>["report"];
type Group = Report["artists"][number];

const countsLabel = (group: Group) => {
  if (group.kind === "artist") {
    const albums = group.entries.reduce((total, entry) => total + entry.albumCount, 0);
    return `${albums} album${albums === 1 ? "" : "s"}`;
  }
  const files = group.entries.reduce((total, entry) => total + entry.fileCount, 0);
  const tracks = group.entries.reduce((total, entry) => total + entry.trackCount, 0);
  return `${tracks} track${tracks === 1 ? "" : "s"}, ${files} file${files === 1 ? "" : "s"}`;
};

function GroupCard({ group }: { group: Group }) {
  const queryClient = useQueryClient();
  const { showError, showSuccess } = useToast();
  const merge = useMutation({
    mutationFn: (json: { kind: "artist" | "album"; keepId: number; mergeIds: number[] }) =>
      parseResponse(duplicatesApi.merge.$post({ json })),
    onSuccess: (result) => {
      showSuccess(
        `Merged ${result.result.merged} entr${result.result.merged === 1 ? "y" : "ies"}`,
      );
      void queryClient.invalidateQueries({ queryKey: DUPLICATES_KEY });
      void queryClient.invalidateQueries({ queryKey: ["library"] });
    },
    onError: (error) => showError(errorText(error, "Couldn't merge the duplicates")),
  });
  const keep = group.entries.find((entry) => entry.id === group.recommendedKeepId);
  return (
    <div className="fork-provider">
      <div className="fork-provider__body">
        <p>
          <strong>{keep?.name || group.entries[0]?.name}</strong>{" "}
          <span className="fork-badge">{group.kind}</span>{" "}
          <span className="fork-badge">{countsLabel(group)}</span>
        </p>
        <ul>
          {group.entries.map((entry) => (
            <li key={entry.id}>
              #{entry.id} · {entry.identityKey}
              {entry.id === group.recommendedKeepId ? " · kept" : ""}
              {entry.managed ? " · managed" : ""}
              {group.kind === "artist"
                ? ` · ${entry.albumCount} albums`
                : ` · ${entry.trackCount} tracks, ${entry.fileCount} files`}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={merge.isPending}
          onClick={() =>
            merge.mutate({
              kind: group.kind,
              keepId: group.recommendedKeepId,
              mergeIds: group.entries
                .filter((entry) => entry.id !== group.recommendedKeepId)
                .map((entry) => entry.id),
            })
          }
        >
          {merge.isPending
            ? "Merging…"
            : `Merge ${group.entries.length} entries into #${group.recommendedKeepId}`}
        </button>
      </div>
    </div>
  );
}

export function DuplicatesPanel() {
  const { data, isPending, isError, error } = useQuery({
    queryKey: DUPLICATES_KEY,
    queryFn: ({ signal }) => parseResponse(duplicatesApi.$get({}, { init: { signal } })),
    staleTime: 60_000,
  });
  const groups = [...(data?.report.artists ?? []), ...(data?.report.albums ?? [])];
  return (
    <SettingsGroup
      title="Duplicate cleanup"
      note="Entries that share a name and cannot be two different MusicBrainz entities. Merging keeps the entry with the MBID and most files; other files are re-pointed to it, never deleted."
    >
      {isPending ? <DotLoader size="sm" /> : null}
      {isError ? (
        <SettingsNote tone="error">{errorText(error, "Couldn't load duplicates")}</SettingsNote>
      ) : null}
      {!isPending && !isError && groups.length === 0 ? (
        <SettingsNote>No duplicate artists or albums found.</SettingsNote>
      ) : null}
      {groups.map((group) => (
        <GroupCard key={`${group.kind}:${group.key}`} group={group} />
      ))}
    </SettingsGroup>
  );
}
