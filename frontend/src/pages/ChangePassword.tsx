import "./AuthPages.css";
import { useState, type FormEvent } from "react";
import { useAuth } from "../contexts/AuthContext";
import { DotLoader } from "../components/DotLoader";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { apiFetch, asApiError } from "../utils/api/core.ts";

/**
 * Shown after signing in with a temporary password (set by an admin's
 * password reset). The account cannot be used until the person picks a
 * password of their own.
 */
export default function ChangePassword() {
  const { user, logout, refreshAuth } = useAuth();
  useDocumentTitle("Choose a new password");

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError("");
    if (newPassword.length < 8) {
      setError("Your new password needs at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("The two new passwords don't match.");
      return;
    }
    if (newPassword === currentPassword) {
      setError("Pick a password that is different from the temporary one.");
      return;
    }
    setBusy(true);
    try {
      const response = await apiFetch("/api/users/me/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as {
          error?: unknown;
          message?: unknown;
        } | null;
        const text = String(data?.error || data?.message || "Couldn't change your password");
        if (response.status === 401) {
          setError("The temporary password is wrong, or it expired. Ask the admin for a new reset.");
        } else {
          setError(text);
        }
        return;
      }
      // The session stays valid after this change; reload so the app loads
      // with the new password already in place.
      await refreshAuth().catch(() => false);
      window.location.reload();
    } catch (failure) {
      setError(asApiError(failure)?.message || "Couldn't change your password");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login-page">
      <div className="login-card">
        <div className="login-header">
          <h1 className="login-title">Choose a new password</h1>
        </div>
        <p className="login-note">
          {user?.username ? `Hi ${user.username} - an` : "An"} administrator reset your password, so
          you signed in with a temporary one. Pick your own password to finish signing in.
        </p>
        <form className="login-form" onSubmit={submit}>
          <div className="login-fields">
            <div className="login-field">
              <label htmlFor="temp-password" className="sr-only">
                Temporary password
              </label>
              <input
                id="temp-password"
                type="password"
                className="login-input"
                placeholder="Temporary password (from the admin)"
                autoComplete="current-password"
                required
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
            </div>
            <div className="login-field">
              <label htmlFor="new-password" className="sr-only">
                New password
              </label>
              <input
                id="new-password"
                type="password"
                className="login-input"
                placeholder="New password (at least 8 characters)"
                autoComplete="new-password"
                required
                minLength={8}
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
              />
            </div>
            <div className="login-field">
              <label htmlFor="confirm-password" className="sr-only">
                Confirm new password
              </label>
              <input
                id="confirm-password"
                type="password"
                className="login-input"
                placeholder="Repeat the new password"
                autoComplete="new-password"
                required
                minLength={8}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </div>
          </div>
          {error ? (
            <p className="login-error" role="alert">
              {error}
            </p>
          ) : null}
          <button type="submit" className="btn btn-primary btn--full" disabled={busy}>
            {busy ? <DotLoader size="sm" label={null} /> : null}
            {busy ? "Saving…" : "Save new password"}
          </button>
        </form>
        <button
          type="button"
          className="login-local-toggle"
          disabled={busy}
          onClick={() => void logout()}
        >
          Sign out instead
        </button>
      </div>
    </main>
  );
}
