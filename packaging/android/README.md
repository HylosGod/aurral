# Aurral for Android

> **Unofficial client.** This is not the official Aurral app and is not
> affiliated with or endorsed by the upstream Aurral project. It is published
> with its full source so anyone can read what it does before installing it.
> "The fork" in this code means the server build at
> **https://github.com/HylosGod/aurral** - the APK points back there, and the
> server source is public in the same place.

A native Android shell for your Aurral server. It renders the server's own UI
with no browser chrome, so every feature the server has appears here
automatically - both the stock and the forked server.

New to any of this? Start with **[GETTING-STARTED.md](GETTING-STARTED.md)** -
a plain-language walkthrough from zero (server, tailnet, app, account), what
each feature does and what to do when something goes wrong. The technical
detail is in [TECHNICAL.md](TECHNICAL.md) and the tailnet setup in
[TAILNET.md](TAILNET.md).

## What the app does

- **One address field** on first launch: a tailnet address (`100.x.y.z:3001`),
  a MagicDNS name (`host.tailnet.ts.net`), a LAN IP or a domain. The scheme and
  port are inferred and the server is verified through `/api/health/bootstrap`.
- **No browser UI**: the WebView is the whole surface - no URL bar, no tabs.
  Links to other sites open in the system browser; the hardware back button
  walks the in-app history first.
- **Login** happens on the server's own sign-in page; the session persists
  across normal launches, and an optional fingerprint unlock (toggle in the
  app menu) fills the saved login and submits it every time. The saved login
  lives encrypted with the Android Keystore, is dropped when the toggle is
  turned off, and is replaced by each successful sign-in.
- **Password recovery** on a fork server: admin resets show a temporary
  password, force a new one at next sign-in, and the app's forced-change
  detection updates the saved fingerprint login to the chosen password.
- **Offline use** (menu > Offline use): **Server only** keeps nothing on the
  phone; **Keep the app** keeps the screens working without the server;
  **Full offline** also caches music you choose plus your own files, with a
  separate saved-music limit. App screens are evicted automatically.
- **Native account-request notifications**: while connected, a periodic
  background check (WorkManager, 15 min minimum, authenticated with the
  WebView session cookie) raises a real Android notification - "User
  approval: <name>" - when someone asks for an account. Tapping it opens the
  app directly on the approval page (Settings > Users). No push service and
  no third-party account is involved; instant push would need an FCM sender
  in the server.

## Embedded tailnet and optional ShazamKit

- **Embedded tailnet** (included in the APK): the app joins the tailnet from
  inside itself with Tailscale's userspace `tsnet` - no Tailscale app and no
  system VPN. The Go module is in `tailnet/`; the built
  `app/libs/tsnet.aar` is gitignored, so build it once before compiling from
  source:
  ```sh
  cd tailnet
  go mod tidy
  gomobile bind -target=android -androidapi 26 -o ../app/libs/tsnet.aar ./...
  ```
  It starts tsnet with an auth key (or after an admin approves a tailnet
  access request on a fork server) and serves a loopback TCP proxy to the
  server, because a WebView cannot use a VPN directly: the app loads
  `http://127.0.0.1:<port>` and every connection is dialed through the
  tailnet. Only this app's traffic rides the tailnet.

  Full setup guide (Tailscale side, both server modes, template code,
  troubleshooting): [`TAILNET.md`](TAILNET.md).
- **ShazamKit (disabled)** (`app/src/main/java/org/aurral/app/identify/ShazamIdentifier.kt`):
  the integration point is ready; `ENABLED = false`. When you have an Apple
  developer token: drop `shazamkit-android-release.aar` into `app/libs`,
  uncomment the dependencies in `app/build.gradle.kts`, and implement
  `identify()`.

## Build

Requires Android Studio (or an Android SDK + JDK 17). The Gradle wrapper is
included, so from `packaging/android`:

```sh
# debug APK
./gradlew :app:assembleDebug
# release APK (signing config needed)
./gradlew :app:assembleRelease
```

The output lands in `app/build/outputs/apk/`.

## Server side

Nothing new is required for the shell: it loads the web UI the server already
serves. Optional endpoints for later features:

- `POST /api/identify` - short-clip song recognition through the server's
  open-source Shazam client (ShazamIO); the result is matched against the
  library. The header microphone uses it, checking every few seconds and
  stopping on the first match.
- Planned for ShazamKit: a server endpoint that mints the developer token from
  stored Apple credentials, so the private key never ships in the APK. The
  Android hook is disabled until that exists; the ShazamIO client is the
  temporary workaround.
