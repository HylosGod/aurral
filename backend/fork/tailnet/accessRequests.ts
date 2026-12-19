// Access requests for the Android app, before it can join the tailnet.
//
// A visitor asks through one narrow public endpoint, an admin approves, and
// the server mints a single-use, tagged, pre-authorized tailnet key with the
// Tailscale OAuth client (so no key is ever created or sent by hand). The app
// polls with a one-time token and claims the key exactly once.
//
// The OAuth secret is stored encrypted in fork.db, like every other provider
// credential.

import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { getForkDb } from "../db/forkDb.ts";
import { aurralCipher } from "../db/providerSettings.ts";

export type TailnetConfig = {
  oauthClientId: string;
  oauthClientSecret: string;
  /** Tailnet name for the API, e.g. "example.com" or "tail47fffa.ts.net". */
  tailnet: string;
  /** Address handed to the app after joining, e.g. "http://100.x.y.z:3001". */
  serverAddress: string;
  /** Tag for minted keys; the ACL should grant it only the server port. */
  tag: string;
  /**
   * Account requests from a tailnet address are created immediately: the
   * device was already approved to join, so a second approval is redundant.
   */
  autoApproveAccounts: boolean;
};

const CONFIG_KEY = "tailnetAccess";
const DEFAULT_TAG = "tag:aurral-client";
const KEY_TTL_SECONDS = 3600;
const REQUEST_TTL_MS = 24 * 3600 * 1000;

export const DEFAULT_TAILNET_CONFIG: TailnetConfig = {
  oauthClientId: "",
  oauthClientSecret: "",
  tailnet: "",
  serverAddress: "",
  tag: DEFAULT_TAG,
  autoApproveAccounts: false,
};

/** True for Tailscale addresses (IPv4 100.64.0.0/10, IPv6 fd7a:115c:a1e0::/48). */
export function isTailnetAddress(value: unknown): boolean {
  const address = String(value ?? "")
    .trim()
    .replace(/^::ffff:/i, "");
  if (!address) return false;
  if (address.toLowerCase().startsWith("fd7a:115c:a1e0:")) return true;
  const match = /^(\d{1,3})\.(\d{1,3})\./.exec(address);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  return first === 100 && second >= 64 && second <= 127;
}

export class AccessRequestError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "AccessRequestError";
    this.status = status;
  }
}

export function readTailnetConfig(db: Database.Database = getForkDb()): TailnetConfig {
  const row = db
    .prepare<[string], { value_json: string }>("SELECT value_json FROM fork_settings WHERE key = ?")
    .get(CONFIG_KEY);
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = row ? JSON.parse(row.value_json) : {};
    if (parsed && typeof parsed === "object") raw = parsed as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const secretStored = typeof raw.oauthClientSecret === "string" ? raw.oauthClientSecret : "";
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return {
    oauthClientId: text(raw.oauthClientId),
    oauthClientSecret: secretStored ? (aurralCipher.decrypt(secretStored) ?? "") : "",
    tailnet: text(raw.tailnet),
    serverAddress: text(raw.serverAddress),
    tag: text(raw.tag) || DEFAULT_TAG,
    autoApproveAccounts: raw.autoApproveAccounts === true,
  };
}

export function writeTailnetConfig(
  patch: Partial<TailnetConfig>,
  db: Database.Database = getForkDb(),
): TailnetConfig {
  const current = readTailnetConfig(db);
  const next: TailnetConfig = {
    ...current,
    ...Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ),
  };
  const stored = {
    oauthClientId: next.oauthClientId,
    oauthClientSecret: next.oauthClientSecret
      ? aurralCipher.encrypt(next.oauthClientSecret)
      : "",
    tailnet: next.tailnet,
    serverAddress: next.serverAddress,
    tag: next.tag || DEFAULT_TAG,
    autoApproveAccounts: next.autoApproveAccounts === true,
  };
  db.prepare(
    `INSERT INTO fork_settings (key, value_json, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(CONFIG_KEY, JSON.stringify(stored));
  return readTailnetConfig(db);
}

export type AccessRequestRow = {
  id: number;
  token: string;
  email: string | null;
  note: string | null;
  deviceName: string | null;
  status: "pending" | "approved" | "denied" | "claimed";
  createdAt: number;
};

const rowView = (row: {
  id: number;
  token: string;
  email: string | null;
  note: string | null;
  device_name: string | null;
  status: AccessRequestRow["status"];
  created_at: number;
}): AccessRequestRow => ({
  id: row.id,
  token: row.token,
  email: row.email,
  note: row.note,
  deviceName: row.device_name,
  status: row.status,
  createdAt: row.created_at,
});

export function createAccessRequest(
  db: Database.Database,
  input: { email?: string | null; note?: string | null; deviceName?: string | null },
) {
  // Old unclaimed requests expire so the list never piles up.
  db.prepare("DELETE FROM access_requests WHERE status != 'claimed' AND created_at < ?").run(
    Date.now() - REQUEST_TTL_MS,
  );
  const token = crypto.randomBytes(32).toString("hex");
  const result = db
    .prepare(
      `INSERT INTO access_requests (token, email, note, device_name, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      token,
      input.email?.trim() || null,
      input.note?.trim() || null,
      input.deviceName?.trim() || null,
      Date.now(),
    );
  return { id: Number(result.lastInsertRowid), token };
}

export function listAccessRequests(db: Database.Database): AccessRequestRow[] {
  return db
    .prepare<
      [],
      {
        id: number;
        token: string;
        email: string | null;
        note: string | null;
        device_name: string | null;
        status: AccessRequestRow["status"];
        created_at: number;
      }
    >(
      `SELECT id, token, email, note, device_name, status, created_at
       FROM access_requests WHERE status = 'pending' ORDER BY id`,
    )
    .all()
    .map(rowView);
}

/**
 * What the app polls for. The key is handed out exactly once; afterwards the
 * request reports "claimed" and no key.
 */
export function pollAccessRequest(db: Database.Database, token: string) {
  const row = db
    .prepare<
      [string],
      {
        id: number;
        status: AccessRequestRow["status"];
        tailnet_key: string | null;
        tailnet_address: string | null;
      }
    >(
      `SELECT id, status, tailnet_key, tailnet_address FROM access_requests
       WHERE token = ?`,
    )
    .get(String(token || "").trim());
  if (!row) return { status: "unknown" as const };
  if (row.status === "approved" && row.tailnet_key) {
    db.prepare(
      `UPDATE access_requests SET status='claimed', claimed_at=?, tailnet_key=NULL WHERE id=?`,
    ).run(Date.now(), row.id);
    return {
      status: "approved" as const,
      tailnetAddress: row.tailnet_address || "",
      authKey: row.tailnet_key,
    };
  }
  return { status: row.status };
}

export function denyAccessRequest(db: Database.Database, id: number, adminId: number | null) {
  const result = db
    .prepare(
      `UPDATE access_requests SET status='denied', decided_at=?, decided_by=?
       WHERE id=? AND status='pending'`,
    )
    .run(Date.now(), adminId, id);
  if (Number(result.changes) === 0) throw new AccessRequestError("Request not found", 404);
  return { denied: true };
}

async function mintTailnetKey(config: TailnetConfig): Promise<string> {
  if (!config.oauthClientId || !config.oauthClientSecret) {
    throw new AccessRequestError(
      "Tailscale OAuth client credentials are not configured on this server",
      503,
    );
  }
  if (!config.tailnet) {
    throw new AccessRequestError("The tailnet name is not configured on this server", 503);
  }
  const tokenResponse = await fetch("https://api.tailscale.com/api/v2/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.oauthClientId,
      client_secret: config.oauthClientSecret,
      grant_type: "client_credentials",
    }).toString(),
  });
  const tokenData = (await tokenResponse.json().catch(() => null)) as {
    access_token?: string;
  } | null;
  if (!tokenResponse.ok || !tokenData?.access_token) {
    throw new AccessRequestError("Tailscale refused the OAuth credentials", 502);
  }
  const keyResponse = await fetch(
    `https://api.tailscale.com/api/v2/tailnet/${encodeURIComponent(config.tailnet)}/keys`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        capabilities: {
          devices: {
            create: {
              reusable: false,
              ephemeral: false,
              preauthorized: true,
              tags: [config.tag],
            },
          },
        },
        expirySeconds: KEY_TTL_SECONDS,
      }),
    },
  );
  const keyData = (await keyResponse.json().catch(() => null)) as { key?: string } | null;
  if (!keyResponse.ok || !keyData?.key) {
    throw new AccessRequestError("Tailscale did not create a key for this request", 502);
  }
  return keyData.key;
}

/** Approve: mint a one-hour tagged key and hold it for the app to claim. */
export async function approveAccessRequest(
  db: Database.Database,
  id: number,
  adminId: number | null,
) {
  const request = db
    .prepare<[number], { id: number; status: string }>(
      "SELECT id, status FROM access_requests WHERE id = ?",
    )
    .get(id);
  if (!request) throw new AccessRequestError("Request not found", 404);
  if (request.status !== "pending") throw new AccessRequestError("Request already decided", 409);
  // Settings live in fork.db, requests in the main database.
  const config = readTailnetConfig();
  const key = await mintTailnetKey(config);
  db.prepare(
    `UPDATE access_requests SET status='approved', tailnet_key=?, tailnet_address=?,
       decided_at=?, decided_by=? WHERE id=?`,
  ).run(key, config.serverAddress || null, Date.now(), adminId, id);
  return { approved: true, hasAddress: Boolean(config.serverAddress) };
}
