import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ConfirmModal } from "../../../components/ConfirmModal";
import PillToggle from "../../../components/PillToggle";
import { queryKeys } from "../../../queryClient.ts";
import { connectClient } from "../../../utils/api/clients/connect.ts";
import { DotLoader } from "../../../components/DotLoader";
import { useAuth } from "../../../contexts/AuthContext";
import { SettingsInput } from "../components/SettingsField";
import {
  decideRegistrationRequest,
  useRegistrationRequests,
  useSettingsUsers,
} from "../hooks/useSettingsUsers";
import { useMutation } from "@tanstack/react-query";
import { useToast } from "../../../contexts/ToastContext";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { forkClient } from "../../../fork/metadataProvidersClient.ts";
import { useServerSettings } from "../SettingsProviders";
import { SettingsLink } from "../../../navigation/settingsRoute";
import type { SettingsState } from "../utils";
import { providerStatus } from "../utils/serviceStatus";
import {
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsServiceRow,
  useSettingsItem,
} from "../SettingsLayout";
import { GRANULAR_PERMISSIONS } from "../constants";
import { EditUserPage, NewUserPage, PermissionsGroup, describeUser } from "./users/UserPages";
import { serverUrl } from "../../../utils/server.ts";

type GoogleSettings = NonNullable<SettingsState["integrations"]["google"]>;
type AutoLoginStatus = NonNullable<
  ReturnType<typeof useServerSettings>["health"]
>["localNetworkBypass"];

const AUTO_LOGIN_UNAVAILABLE: Partial<Record<string, string>> = {
  not_single_user: "Unavailable while more than one user exists.",
  sole_user_not_admin: "Unavailable because the only user isn't an admin.",
  not_trusted_network: "Unavailable because the local IPv4 network couldn't be determined.",
  not_onboarded: "Unavailable until onboarding is finished.",
};

function autoLoginState(status: AutoLoginStatus) {
  if (!status) return { help: "Couldn't check auto-login status.", canToggle: false };
  if (status.active) {
    return { help: "This device signs in automatically as the only admin.", canToggle: true };
  }
  if (status.enabled) {
    return {
      help: "The only admin signs in automatically on the trusted local network.",
      canToggle: true,
    };
  }
  if (status.reason === "disabled") {
    return {
      help: "Signs in the only admin on the trusted local network. Adding another user turns it off.",
      canToggle: true,
    };
  }
  return {
    help: AUTO_LOGIN_UNAVAILABLE[status.reason ?? ""] ?? "Unavailable.",
    canToggle: false,
  };
}

function useSaveSecurity() {
  const { settings, updateSettings, handleSaveSettings } = useServerSettings();
  return async (patch: Partial<SettingsState["security"]>) => {
    const saved = await handleSaveSettings(null, {
      ...settings,
      security: { ...settings.security, ...patch },
    });
    if (!saved) updateSettings(settings);
  };
}

const googleCallbackUrl = () => serverUrl("/sso/google/callback");

function GooglePage() {
  const { settings, updateSettings } = useServerSettings();
  const google: GoogleSettings = settings.integrations.google ?? {};
  const update = (
    patch: Partial<Pick<GoogleSettings, "enabled" | "clientId" | "clientSecret" | "redirectUri">>,
  ) =>
    updateSettings({
      ...settings,
      integrations: { ...settings.integrations, google: { ...google, ...patch } },
    });

  return (
    <SettingsPage title="Google" back="Users">
      <SettingsGroup
        note={
          <>
            Users sign in after linking Google in their{" "}
            <SettingsLink to="profile" className="settings-link">
              Profile
            </SettingsLink>
            . Google can&apos;t create accounts or change roles.
          </>
        }
      >
        <SettingsRow label="Enabled" htmlFor="users-google-enabled">
          <PillToggle
            id="users-google-enabled"
            checked={google.enabled === true}
            aria-label="Enabled"
            onChange={(event) => update({ enabled: event.target.checked })}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        title="OAuth client"
        note={
          <>
            Create one in{" "}
            <a
              href="https://console.cloud.google.com/apis/credentials"
              target="_blank"
              rel="noopener noreferrer"
              className="settings-link"
            >
              Google Cloud Console
            </a>{" "}
            and add the redirect URI below as an authorized redirect URI.
          </>
        }
      >
        <SettingsRow label="Client ID" htmlFor="users-google-client-id">
          <SettingsInput
            id="users-google-client-id"
            type="text"
            placeholder="123456789-abcdefg.apps.googleusercontent.com"
            autoComplete="off"
            value={google.clientId || ""}
            onChange={(event) => update({ clientId: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow label="Client secret" htmlFor="users-google-client-secret">
          <SettingsInput
            id="users-google-client-secret"
            type="password"
            autoComplete="off"
            value={google.clientSecret || ""}
            onChange={(event) => update({ clientSecret: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow
          label="Redirect URI"
          htmlFor="users-google-redirect-uri"
          help={
            <>
              Usually <span className="settings-code">{googleCallbackUrl()}</span>
            </>
          }
        >
          <SettingsInput
            id="users-google-redirect-uri"
            type="url"
            placeholder="https://aurral.example.com/sso/google/callback"
            autoComplete="off"
            value={google.redirectUri || ""}
            onChange={(event) => update({ redirectUri: event.target.value })}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

function DefaultPermissionsPage() {
  const { settings } = useServerSettings();
  const saveSecurity = useSaveSecurity();

  return (
    <SettingsPage title="Default permissions" back="Users">
      <PermissionsGroup
        title="New users"
        note="New accounts start with these, including SSO and proxy sign-ins. Existing users keep theirs."
        permissions={{ ...GRANULAR_PERMISSIONS, ...settings.security.defaultPermissions }}
        onChange={(defaultPermissions) => void saveSecurity({ defaultPermissions })}
      />
    </SettingsPage>
  );
}

// Tailnet access for the Android app: the OAuth client used to mint client
// keys, the address handed to the app, and the pending access requests.
function TailnetAccessGroup() {
  const queryClient = useQueryClient();
  const { showError, showSuccess } = useToast();
  const config = useQuery({
    queryKey: ["fork", "tailnet-access"],
    queryFn: ({ signal }) =>
      parseResponse(forkClient["tailnet-access"].$get({}, { init: { signal } })),
    staleTime: 60_000,
  });
  const requests = useQuery({
    queryKey: ["fork", "access-requests"],
    queryFn: ({ signal }) =>
      parseResponse(forkClient["access-requests"].$get({}, { init: { signal } })),
    staleTime: 15_000,
  });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [autoApprove, setAutoApprove] = useState<boolean | null>(null);
  const saved = config.data?.config;
  const value = (key: string) => draft[key] ?? String(saved?.[key as keyof typeof saved] ?? "");
  const autoApproveValue = autoApprove ?? Boolean(saved?.autoApproveAccounts);

  const save = useMutation({
    mutationFn: () =>
      parseResponse(
        forkClient["tailnet-access"].$put({
          json: {
            oauthClientId: value("oauthClientId"),
            ...(value("oauthClientSecret") && value("oauthClientSecret") !== "set"
              ? { oauthClientSecret: value("oauthClientSecret") }
              : {}),
            tailnet: value("tailnet"),
            serverAddress: value("serverAddress"),
            tag: value("tag"),
            autoApproveAccounts: autoApproveValue,
          },
        }),
      ),
    onSuccess: () => {
      setDraft({});
      setAutoApprove(null);
      void queryClient.invalidateQueries({ queryKey: ["fork", "tailnet-access"] });
      showSuccess("Tailnet access saved");
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't save tailnet access")),
  });
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: number; approve: boolean }) =>
      approve
        ? parseResponse(forkClient["access-requests"][":id"].approve.$post({ param: { id: String(id) } }))
        : parseResponse(forkClient["access-requests"][":id"].deny.$post({ param: { id: String(id) } })),
    onSuccess: (_result, variables) => {
      showSuccess(variables.approve ? "Approved - the key was minted" : "Request denied");
      void queryClient.invalidateQueries({ queryKey: ["fork", "access-requests"] });
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't decide the request")),
  });

  const field = (key: string, label: string, help: string, secret = false) => (
    <SettingsRow key={key} label={label} htmlFor={`tailnet-${key}`} help={help}>
      <SettingsInput
        id={`tailnet-${key}`}
        type={secret ? "password" : "text"}
        autoComplete="off"
        placeholder={secret && saved?.oauthClientSecret === "set" ? "Saved" : ""}
        value={value(key)}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
      />
    </SettingsRow>
  );

  return (
    <SettingsGroup
      title="Tailnet access (Android app)"
      note="Lets the app join your tailnet without a hand-made key: an admin approves the request and this server mints a short-lived tagged key with your Tailscale OAuth client."
    >
      {field("tailnet", "Tailnet name", "For the Tailscale API, e.g. example.com or tailXXXX.ts.net")}
      {field("serverAddress", "Address handed to the app", "What the app opens after joining, e.g. http://100.x.y.z:3001")}
      {field("oauthClientId", "OAuth client ID", "Tailscale admin console > Settings > OAuth clients (devices:core write)")}
      {field("oauthClientSecret", "OAuth client secret", "Stored encrypted; shown only as Saved", true)}
      {field("tag", "Client tag", "Keys get this tag; the ACL should grant it only your server port")}
      <SettingsRow
        label="Auto-approve accounts from the tailnet"
        htmlFor="tailnet-auto-approve"
        help="A device already approved onto the tailnet skips the second approval. Requests from LAN or public addresses still wait for you."
      >
        <PillToggle
          id="tailnet-auto-approve"
          aria-label="Auto-approve accounts from the tailnet"
          checked={autoApproveValue}
          onChange={(event) => setAutoApprove(event.target.checked)}
        />
      </SettingsRow>
      <div className="settings-inline-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Saving…" : "Save tailnet access"}
        </button>
      </div>
      {(requests.data?.requests ?? []).map((request) => (
        <SettingsRow
          key={request.id}
          label={`${request.deviceName || "Device"} wants tailnet access`}
          help={[request.note, request.email, new Date(request.createdAt).toLocaleString()]
            .filter(Boolean)
            .join(" · ")}
        >
          <div className="settings-inline-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ id: request.id, approve: true })}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ id: request.id, approve: false })}
            >
              Deny
            </button>
          </div>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

// Account requests sent from the app's sign-in page. Approving creates the
// account with the default permissions; the admin never sees the password.
function AccountRequestsGroup() {
  const requests = useRegistrationRequests();
  const { showError, showSuccess } = useToast();
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: number; approve: boolean }) =>
      decideRegistrationRequest(id, approve),
    onSuccess: (_result, variables) =>
      showSuccess(variables.approve ? "Account approved" : "Request denied"),
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't decide the request")),
  });
  const list = requests.data?.requests ?? [];
  if (!list.length) return null;
  return (
    <SettingsGroup
      title="Account requests"
      note="People who asked for an account from the app. Approving creates their account with the default permissions."
    >
      {list.map((request) => (
        <SettingsRow
          key={request.id}
          label={request.username}
          help={
            [
              request.email ? `Email: ${request.email}` : "No email address",
              request.note,
              request.userAgent,
              request.ipAddress,
              new Date(request.createdAt).toLocaleString(),
            ]
              .filter(Boolean)
              .join(" · ") || undefined
          }
        >
          <div className="settings-inline-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ id: request.id, approve: true })}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ id: request.id, approve: false })}
            >
              Deny
            </button>
          </div>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

function UsersGroup({ users }: { users: ReturnType<typeof useSettingsUsers> }) {
  const { user: me } = useAuth();

  return (
    <SettingsGroup
      title="Users"
      actions={
        <SettingsLink to="users/new" className="btn btn-secondary btn-sm">
          Add user
        </SettingsLink>
      }
    >
      <UsersListBody users={users} meId={me?.id} />
      <SettingsServiceRow to="users/defaults" name="Default permissions" />
    </SettingsGroup>
  );
}

import { isGoogleOAuthConfigured } from "../settingsIndicators";
export { isGoogleOAuthConfigured } from "../settingsIndicators";

function UsersListBody({
  users,
  meId,
}: {
  users: ReturnType<typeof useSettingsUsers>;
  meId: number | undefined;
}) {
  if (users.isPending) {
    return (
      <p className="settings-loading">
        <DotLoader size="sm" label={null} /> Loading users…
      </p>
    );
  }
  if (users.isError) {
    return (
      <SettingsNote tone="warning">
        Couldn&apos;t load users.{" "}
        <button type="button" className="settings-link" onClick={() => users.refetch()}>
          Try again
        </button>
      </SettingsNote>
    );
  }
  if (users.data.length === 0) {
    return <p className="settings-group__note">No users yet.</p>;
  }
  return (
    <>
      {users.data.map((user) => (
        <SettingsServiceRow
          key={user.id}
          to={user.id === meId ? "profile" : `users/${user.id}`}
          name={user.username}
          status={{ label: describeUser(user) }}
        />
      ))}
    </>
  );
}

function buildDisableAccountsConfirmBody(
  connectHost: string | null,
  connectLoaded: boolean,
  otherHubOnlyCount: number,
) {
  const parts: string[] = [];
  if (connectHost || !connectLoaded) {
    parts.push(`Aurral Connect goes offline, so ${connectHost ?? "its address"} stops working.`);
  }
  parts.push(
    "Friends stop working, nobody can publish new playlists, and aurral.org sign-in turns off.",
  );
  if (otherHubOnlyCount > 0) {
    const label = otherHubOnlyCount === 1 ? "1 user has" : `${otherHubOnlyCount} users have`;
    parts.push(
      `${label} no local password and won't be able to sign in until you set one for them.`,
    );
  } else {
    parts.push("People with local passwords can still sign in at home.");
  }
  return parts.join(" ");
}

function resolveConnectHost(data: { enabled?: boolean; connectUrl?: string | null } | undefined) {
  if (!data?.enabled || !data.connectUrl) return null;
  return new URL(data.connectUrl).host;
}

function countHubOnlyUsers(
  userList: ReturnType<typeof useSettingsUsers>["data"],
  currentUserId: number | undefined,
) {
  const entries = userList ?? [];
  const selfNeedsHub = Boolean(entries.find((entry) => entry.id === currentUserId)?.hubSignInOnly);
  const otherHubOnlyCount = entries.filter(
    (entry) => entry.id !== currentUserId && entry.hubSignInOnly,
  ).length;
  return { selfNeedsHub, otherHubOnlyCount };
}

function SignInAndAccessGroup({ users }: { users: ReturnType<typeof useSettingsUsers> }) {
  const { user } = useAuth();
  const { settings, health } = useServerSettings();
  const saveSecurity = useSaveSecurity();
  const queryClient = useQueryClient();
  const [confirmOff, setConfirmOff] = useState(false);
  const [saving, setSaving] = useState(false);
  const google: GoogleSettings = settings.integrations.google ?? {};
  const showGoogle = isGoogleOAuthConfigured(google);
  const { help: autoLoginHelp, canToggle: canToggleAutoLogin } = autoLoginState(
    health?.localNetworkBypass,
  );
  const connect = useQuery({
    queryKey: queryKeys.connectStatus,
    queryFn: ({ signal }) => parseResponse(connectClient.$get({}, { init: { signal } })),
  });
  const connectHost = resolveConnectHost(connect.data);
  const { selfNeedsHub, otherHubOnlyCount } = countHubOnlyUsers(users.data, user?.id);
  const accountsOn = settings.security.aurralAccounts !== false;
  const lockAccountsOn = accountsOn && selfNeedsHub;

  const saveAccounts = async (aurralAccounts: boolean) => {
    setSaving(true);
    await saveSecurity({ aurralAccounts });
    setSaving(false);
    setConfirmOff(false);
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectStatus });
    void queryClient.invalidateQueries({ queryKey: queryKeys.mySessions(user?.id) });
  };

  const confirmBody = buildDisableAccountsConfirmBody(
    connectHost,
    connect.isSuccess,
    otherHubOnlyCount,
  );
  const needsConfirmOff = [Boolean(connectHost), !connect.isSuccess, otherHubOnlyCount > 0].some(
    Boolean,
  );
  const googleConfigured = Boolean(google.clientId && google.clientSecret && google.redirectUri);

  return (
    <SettingsGroup title="Sign-in & access">
      <SettingsRow label="Local network auto-login" htmlFor="users-auto-login" help={autoLoginHelp}>
        <PillToggle
          id="users-auto-login"
          checked={settings.security.localNetworkBypass.enabled === true}
          disabled={!canToggleAutoLogin}
          aria-label="Local network auto-login"
          onChange={(event) =>
            void saveSecurity({ localNetworkBypass: { enabled: event.target.checked } })
          }
        />
      </SettingsRow>
      <SettingsRow
        label="Allow aurral.org accounts"
        htmlFor="users-aurral-accounts"
        help={
          lockAccountsOn
            ? "Set a local password in Profile before turning this off."
            : "People here can link a free aurral.org account for sign-in, friends, public playlists, and Connect. Turning this off also takes Connect offline."
        }
      >
        <PillToggle
          id="users-aurral-accounts"
          checked={accountsOn}
          disabled={saving || lockAccountsOn}
          aria-label="Allow aurral.org accounts"
          onChange={(event) => {
            if (!event.target.checked && needsConfirmOff) {
              setConfirmOff(true);
            } else {
              void saveAccounts(event.target.checked);
            }
          }}
        />
      </SettingsRow>
      {showGoogle ? (
        <SettingsServiceRow
          to="users/google"
          name="Google"
          status={providerStatus(google.enabled === true, googleConfigured)}
        />
      ) : null}
      <ConfirmModal
        open={confirmOff}
        title="Turn off aurral.org accounts?"
        body={confirmBody}
        confirmLabel="Turn off"
        busyLabel="Turning off…"
        tone="danger"
        busy={saving}
        onCancel={() => setConfirmOff(false)}
        onConfirm={() => void saveAccounts(false)}
      />
    </SettingsGroup>
  );
}

export function UsersSection() {
  const item = useSettingsItem();
  const { user: me } = useAuth();
  const { settings } = useServerSettings();
  const users = useSettingsUsers();

  if (item === "new") return <NewUserPage />;
  if (item === "google" && isGoogleOAuthConfigured(settings.integrations.google)) {
    return <GooglePage />;
  }
  if (item === "defaults") return <DefaultPermissionsPage />;
  if (item && /^\d+$/.test(item)) {
    const user = users.data?.find((entry) => String(entry.id) === item && entry.id !== me?.id);
    if (user) return <EditUserPage key={user.id} user={user} />;
    if (users.isPending) {
      return (
        <SettingsPage title="User" back="Users">
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading…
          </p>
        </SettingsPage>
      );
    }
  }

  return (
    <SettingsPage title="Users">
      <AccountRequestsGroup />
      <TailnetAccessGroup />
      <UsersGroup users={users} />
      <SignInAndAccessGroup users={users} />
    </SettingsPage>
  );
}
