import crypto from "node:crypto";
import nodemailer from "nodemailer";
import * as v from "valibot";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { getSettingsEncryptionKey } from "../db/helpers/settings.ts";
import { decryptWithKey, encryptWithKey } from "../config/encryption.ts";
import { logger } from "./logger.ts";

/**
 * Outgoing email: used for password resets (a temporary password mailed to
 * the address captured at sign-up) and for maintenance notices an admin
 * sends to everyone with an address.
 *
 * The mail server lives under the `smtp` settings key. Its password is
 * encrypted with the same key as every other stored secret and is never
 * returned to the browser.
 */

export interface SmtpSettings {
  enabled: boolean;
  host: string;
  port: number;
  /** true = implicit TLS (port 465); false = plain connection upgraded with STARTTLS when offered */
  secure: boolean;
  username: string;
  password: string;
  fromAddress: string;
  fromName: string;
}

export type PublicSmtpSettings = Omit<SmtpSettings, "password"> & { hasPassword: boolean };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trim and lowercase an address; empty means "no address". */
export function cleanEmail(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > 254 || !EMAIL_PATTERN.test(trimmed)) {
    return { ok: false, error: "Enter a valid email address, like name@example.com" };
  }
  return { ok: true, value: trimmed.toLowerCase() };
}

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailError";
  }
}

const DEFAULT_SMTP: SmtpSettings = {
  enabled: false,
  host: "",
  port: 587,
  secure: false,
  username: "",
  password: "",
  fromAddress: "",
  fromName: "",
};

interface StoredSmtp {
  enabled?: boolean;
  host?: string;
  port?: unknown;
  secure?: boolean;
  username?: string;
  password?: string;
  fromAddress?: string;
  fromName?: string;
}

const smtpSchema = v.looseObject({
  enabled: v.optional(v.boolean(), false),
  host: v.optional(v.string(), ""),
  port: v.optional(v.unknown(), 587),
  secure: v.optional(v.boolean(), false),
  username: v.optional(v.string(), ""),
  password: v.optional(v.string(), ""),
  fromAddress: v.optional(v.string(), ""),
  fromName: v.optional(v.string(), ""),
});

function readStoredSmtp(): SmtpSettings {
  const stored: StoredSmtp = dbOps.getJSONSetting("smtp", smtpSchema) ?? {};
  const rawPort = Number(stored.port);
  const port = Number.isFinite(rawPort) && rawPort >= 1 && rawPort <= 65535 ? Math.floor(rawPort) : 587;
  const storedPassword = typeof stored.password === "string" ? stored.password : "";
  return {
    enabled: stored.enabled === true,
    host: String(stored.host || "").trim(),
    port,
    secure: stored.secure === true,
    username: String(stored.username || "").trim(),
    password: storedPassword ? (decryptWithKey(storedPassword, getSettingsEncryptionKey()) ?? "") : "",
    fromAddress: String(stored.fromAddress || "").trim(),
    fromName: String(stored.fromName || "").trim(),
  };
}

/** The SMTP settings with the real password (server-side use only). */
export function readSmtpSettings(): SmtpSettings {
  return readStoredSmtp();
}

/** What the browser may see: no password, just whether one is saved. */
export function publicSmtpSettings(settings: SmtpSettings = readStoredSmtp()): PublicSmtpSettings {
  const { password, ...rest } = settings;
  return { ...rest, hasPassword: password.length > 0 };
}

/**
 * Merge a settings patch. An omitted password keeps the stored one; an empty
 * string clears it (for relays that need no sign-in).
 */
export function saveSmtpSettings(
  patch: Record<string, unknown>,
): { error: string } | { settings: PublicSmtpSettings } {
  const current = readStoredSmtp();
  const next: SmtpSettings = { ...current };

  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  if (patch.secure !== undefined) next.secure = patch.secure === true;
  if (patch.host !== undefined) next.host = String(patch.host ?? "").trim();
  if (patch.username !== undefined) next.username = String(patch.username ?? "").trim();
  if (patch.fromName !== undefined) next.fromName = String(patch.fromName ?? "").trim();
  if (patch.port !== undefined) {
    const port = Number(patch.port);
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      return { error: "The mail server port must be a number between 1 and 65535" };
    }
    next.port = Math.floor(port);
  }
  if (patch.fromAddress !== undefined) {
    const cleaned = cleanEmail(patch.fromAddress);
    if (!cleaned.ok) return { error: `Sender address: ${cleaned.error}` };
    if (!cleaned.value) return { error: "A sender address is required" };
    next.fromAddress = cleaned.value;
  }
  if ("password" in patch && patch.password !== undefined) {
    next.password = String(patch.password ?? "");
  }

  if (next.enabled) {
    if (!next.host) return { error: "Enter the mail server address (for example smtp.gmail.com)" };
    if (!next.fromAddress) return { error: "Enter the sender address emails should come from" };
    if (next.username && !next.password) {
      return { error: "Enter the password for the mail server account" };
    }
  }

  const toStore = {
    ...next,
    password: next.password ? encryptWithKey(next.password, getSettingsEncryptionKey()) : "",
  };
  dbOps.setJSONSetting("smtp", toStore);
  return { settings: publicSmtpSettings(next) };
}

export function mailConfigured(settings: SmtpSettings = readStoredSmtp()) {
  return settings.enabled && !!settings.host && !!settings.fromAddress;
}

function transportFor(settings: SmtpSettings) {
  return nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    ...(settings.username
      ? { auth: { user: settings.username, pass: settings.password } }
      : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 25_000,
  });
}

function describeMailError(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error || "Unknown error");
  // Never return credentials even if a transport echoes its config.
  return raw
    .replace(/pass(word)?["':=\s]+[^\s"',}]+/gi, "password [hidden]")
    .slice(0, 300);
}

async function deliver(to: string, subject: string, text: string) {
  const settings = readStoredSmtp();
  if (!mailConfigured(settings)) {
    throw new MailError(
      "Email is not set up yet. Add the mail server under Settings → Notifications → Email.",
    );
  }
  const from = settings.fromName
    ? `"${settings.fromName.replace(/"/g, "")}" <${settings.fromAddress}>`
    : settings.fromAddress;
  try {
    await transportFor(settings).sendMail({ from, to, subject, text });
  } catch (error) {
    logger.warn(
      "mail",
      `Could not send "${subject}" to ${to}: ${describeMailError(error)}`,
    );
    throw new MailError(describeMailError(error));
  }
}

export async function sendTestEmail(to: string) {
  const cleaned = cleanEmail(to);
  if (!cleaned.ok || !cleaned.value) throw new MailError(cleaned.ok ? "Enter an address to send the test to" : cleaned.error);
  await deliver(
    cleaned.value,
    "Aurral test email",
    [
      "This is a test email from your Aurral server.",
      "",
      "If you can read this, password resets and maintenance notices will reach your users.",
      "",
      `Sent ${new Date().toISOString()}`,
    ].join("\n"),
  );
}

export async function sendPasswordResetEmail(
  to: string,
  username: string,
  temporaryPassword: string,
) {
  await deliver(
    to,
    "Your Aurral password was reset",
    [
      `Hello ${username},`,
      "",
      "An administrator reset the password for your Aurral account.",
      "",
      "Temporary password:",
      `    ${temporaryPassword}`,
      "",
      "Sign in with it now - you will be asked to choose your own new password before you can continue.",
      "",
      "If you did not ask for this, tell the person who runs this server.",
    ].join("\n"),
  );
}

export interface MaintenanceMailResult {
  sent: number;
  failed: number;
  skipped: number;
}

/** Email every active user who has an address on file. */
export async function sendMaintenanceEmail(subject: string, body: string): Promise<MaintenanceMailResult> {
  const cleanSubject = subject.trim();
  const cleanBody = body.trim();
  if (!cleanSubject) throw new MailError("Write a subject for the maintenance notice");
  if (!cleanBody) throw new MailError("Write the maintenance notice");
  if (!mailConfigured()) {
    throw new MailError(
      "Email is not set up yet. Add the mail server under Settings → Notifications → Email.",
    );
  }
  const recipients = userOps
    .getAllUsers()
    .filter((user) => user.status === "active")
    .map((user) => ({ username: user.username, email: user.email }))
    .filter((entry): entry is { username: string; email: string } => !!entry.email);
  if (!recipients.length) {
    throw new MailError("No active users have an email address on file yet.");
  }
  let sent = 0;
  let failed = 0;
  for (const recipient of recipients) {
    try {
      await deliver(recipient.email, cleanSubject, cleanBody);
      sent += 1;
    } catch {
      failed += 1;
    }
  }
  return { sent, failed, skipped: 0 };
}

const TEMP_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A random, easy-to-read temporary password (no 0/O or 1/l/I). */
export function generateTemporaryPassword(length = 14) {
  const size = Math.max(12, Math.min(32, length));
  return Array.from(crypto.randomBytes(size), (byte) => TEMP_ALPHABET[byte % TEMP_ALPHABET.length]).join(
    "",
  );
}
