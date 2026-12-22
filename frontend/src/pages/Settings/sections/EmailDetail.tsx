import { useState, type FormEvent } from "react";
import { parseResponse } from "hono/client";
import PillToggle from "../../../components/PillToggle";
import { DotLoader } from "../../../components/DotLoader";
import { settingsClient } from "../../../utils/api/clients/settings.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { useServerSettings } from "../SettingsProviders";
import { SettingsInput, SettingsTextarea } from "../components/SettingsField";
import { SettingsActions, SettingsGroup, SettingsPage, SettingsRow } from "../SettingsLayout";
import { useSettingsUsers } from "../hooks/useSettingsUsers";

/**
 * Settings → Notifications → Email.
 *
 * The mail server is used for password resets (a temporary password mailed to
 * the address captured at sign-up) and for maintenance notices an admin sends
 * to everyone who has an address on file.
 */
export function EmailDetail() {
  const { settings, updateSettings, handleSaveSettings, showSuccess, showError } =
    useServerSettings();
  const users = useSettingsUsers();
  const smtp = settings.smtp;

  const [host, setHost] = useState(smtp.host);
  const [port, setPort] = useState(String(smtp.port ?? 587));
  const [secure, setSecure] = useState(smtp.secure);
  const [username, setUsername] = useState(smtp.username);
  const [password, setPassword] = useState("");
  const [fromAddress, setFromAddress] = useState(smtp.fromAddress);
  const [fromName, setFromName] = useState(smtp.fromName);
  const [saving, setSaving] = useState(false);

  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ tone: "success" | "error"; message: string } | null>(
    null,
  );

  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [noticeResult, setNoticeResult] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);

  const peopleWithEmail = (users.data ?? []).filter(
    (user) => user.status === "active" && Boolean(user.email),
  ).length;

  const buildSmtp = (overrides: Record<string, unknown> = {}) => ({
    ...settings.smtp,
    enabled: smtp.enabled,
    host: host.trim(),
    port: Number(port),
    secure,
    username: username.trim(),
    fromAddress: fromAddress.trim(),
    fromName: fromName.trim(),
    ...(password ? { password } : {}),
    ...overrides,
  });

  const save = async (overrides: Record<string, unknown> = {}) => {
    setSaving(true);
    try {
      const saved = await handleSaveSettings(null, {
        ...settings,
        smtp: buildSmtp(overrides) as typeof settings.smtp,
      });
      if (saved !== false) {
        setPassword("");
        showSuccess("Email settings saved");
      }
      return saved !== false;
    } finally {
      setSaving(false);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await save();
  };

  const toggleEnabled = (checked: boolean) => {
    updateSettings({
      ...settings,
      smtp: { ...buildSmtp(), enabled: checked } as typeof settings.smtp,
    });
  };

  const sendTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      // Save first so the test uses exactly what is on screen.
      if (!(await save())) return;
      await parseResponse(settingsClient.mail.test.$post({ json: { to: testTo.trim() } }));
      setTestResult({ tone: "success", message: `Test email sent to ${testTo.trim()}.` });
      showSuccess("Test email sent");
    } catch (error) {
      const failure = readApiError(error);
      const message = failure.error || failure.message || "Couldn't send the test email";
      setTestResult({ tone: "error", message });
      showError(message);
    } finally {
      setTesting(false);
    }
  };

  const sendMaintenance = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSending(true);
    setNoticeResult(null);
    try {
      const result = await parseResponse(
        settingsClient["maintenance-email"].$post({ json: { subject, body: message } }),
      );
      const text =
        result.failed > 0
          ? `Sent to ${result.sent} ${result.sent === 1 ? "person" : "people"}; ${result.failed} failed.`
          : `Sent to ${result.sent} ${result.sent === 1 ? "person" : "people"}.`;
      setNoticeResult({ tone: result.failed > 0 ? "error" : "success", message: text });
      showSuccess(text);
      if (result.failed === 0) {
        setSubject("");
        setMessage("");
      }
    } catch (error) {
      const failure = readApiError(error);
      const text = failure.error || failure.message || "Couldn't send the maintenance notice";
      setNoticeResult({ tone: "error", message: text });
      showError(text);
    } finally {
      setSending(false);
    }
  };

  return (
    <SettingsPage title="Email" back="Notifications">
      <form onSubmit={submit}>
        <SettingsGroup
          title="Mail server"
          note="Used to email a temporary password when a password is reset, and to send maintenance notices to users who have an email address on file."
          actions={
            <PillToggle
              checked={smtp.enabled}
              onChange={(event) => toggleEnabled(event.target.checked)}
              aria-label="Use email"
            />
          }
        >
          <SettingsRow label="Server address" htmlFor="smtp-host" help="For example smtp.gmail.com">
            <SettingsInput
              id="smtp-host"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="smtp.example.com"
              value={host}
              onChange={(event) => setHost(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow label="Port" htmlFor="smtp-port" help="587 is the usual choice; 465 is for implicit TLS.">
            <SettingsInput
              id="smtp-port"
              type="number"
              inputMode="numeric"
              min={1}
              max={65535}
              value={port}
              onChange={(event) => setPort(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow
            label="Implicit TLS"
            help="On for port 465. Leave off for port 587, which upgrades with STARTTLS when offered."
          >
            <PillToggle
              checked={secure}
              onChange={(event) => setSecure(event.target.checked)}
              aria-label="Implicit TLS"
            />
          </SettingsRow>
          <SettingsRow label="Username" htmlFor="smtp-username" help="Leave blank if the mail server needs no sign-in.">
            <SettingsInput
              id="smtp-username"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow
            label="Password"
            htmlFor="smtp-password"
            help={smtp.hasPassword ? "A password is saved. Type a new one to replace it." : undefined}
          >
            <SettingsInput
              id="smtp-password"
              type="password"
              autoComplete="new-password"
              placeholder={smtp.hasPassword ? "•••••••• (saved)" : ""}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow label="From address" htmlFor="smtp-from" help="The address emails appear to come from.">
            <SettingsInput
              id="smtp-from"
              type="email"
              autoComplete="off"
              placeholder="aurral@example.com"
              value={fromAddress}
              onChange={(event) => setFromAddress(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow label="From name" htmlFor="smtp-from-name" help="Optional.">
            <SettingsInput
              id="smtp-from-name"
              type="text"
              autoComplete="off"
              placeholder="Aurral"
              value={fromName}
              onChange={(event) => setFromName(event.target.value)}
            />
          </SettingsRow>
          <SettingsActions>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? <DotLoader size="xs" label={null} /> : null}
              Save
            </button>
          </SettingsActions>
        </SettingsGroup>
      </form>

      <SettingsGroup title="Test">
        <SettingsRow label="Send a test email" htmlFor="smtp-test-to">
          <div className="settings-inline-actions">
            <SettingsInput
              id="smtp-test-to"
              type="email"
              autoComplete="off"
              placeholder="you@example.com"
              value={testTo}
              onChange={(event) => setTestTo(event.target.value)}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={testing || !testTo.trim()}
              onClick={() => void sendTest()}
            >
              {testing ? <DotLoader size="xs" label={null} /> : null}
              Send test
            </button>
          </div>
        </SettingsRow>
        {testResult ? (
          <p className={testResult.tone === "error" ? "login-error" : "settings-group__note"}>
            {testResult.message}
          </p>
        ) : null}
      </SettingsGroup>

      <form onSubmit={sendMaintenance}>
        <SettingsGroup
          title="Maintenance notice"
          note={
            peopleWithEmail > 0
              ? `Emails everyone with an address on file (${peopleWithEmail} ${peopleWithEmail === 1 ? "person" : "people"}). They gave their address for password resets and server notices.`
              : "No active users have an email address on file yet. Approve account requests or add an address under Users."
          }
        >
          <SettingsRow label="Subject" htmlFor="maintenance-subject">
            <SettingsInput
              id="maintenance-subject"
              type="text"
              maxLength={200}
              placeholder="Planned maintenance on Sunday"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow label="Message" htmlFor="maintenance-body">
            <SettingsTextarea
              id="maintenance-body"
              rows={6}
              maxLength={8000}
              placeholder="What is happening, when, and what people need to do."
              value={message}
              onChange={(event) => setMessage(event.target.value)}
            />
          </SettingsRow>
          <SettingsActions>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={sending || !subject.trim() || !message.trim() || peopleWithEmail === 0}
            >
              {sending ? <DotLoader size="xs" label={null} /> : null}
              Send maintenance notice
            </button>
          </SettingsActions>
          {noticeResult ? (
            <p className={noticeResult.tone === "error" ? "login-error" : "settings-group__note"}>
              {noticeResult.message}
            </p>
          ) : null}
        </SettingsGroup>
      </form>
    </SettingsPage>
  );
}
