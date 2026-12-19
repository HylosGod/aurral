# Aurral for Android - technical documentation

## What it is

A native Android shell for an Aurral server. It is not a separate music
service and it ships no content: it connects to one Aurral server (yours, a
friend's, or any instance you have an account on) and presents that server's
own web UI inside a chromeless native app.

**Terminology**: "the fork" in this codebase means the *server* build from
this repository (the Aurral fork). The APK is a separate client artifact: it
points back at the fork (`github.com/HylosGod/aurral`) but works with any
Aurral server. Every feature the server has -
library, discovery, playlists, downloads, settings, the fork's extra metadata
providers - appears in the app automatically, because the UI comes from the
server.

The Android project lives in `packaging/android/` of the Aurral repository.
It is an addition to the repo (a "fork" feature), not part of the upstream
web product.

## What it does

- **Connect once**: a single address field accepts a tailnet address
  (`100.x.y.z:3001`), a MagicDNS name (`host.tailnet.ts.net`), a LAN IP, a
  subdomain or a personal domain. The scheme (`http`/`https`) and the default
  port (`3001` for `http`) are inferred, then the server is verified through
  `GET /api/health/bootstrap` before the UI opens.
- **Native app feel**: the server UI renders edge-to-edge with no URL bar,
  tabs or browser chrome. External links open in the system browser, the
  hardware back button walks the in-app history first, and the app is always
  dark to match the Aurral UI.
- **Microphone, song recognition and voice search**: the WebView only grants
  audio capture to the connected server's origin, and only after Android's
  runtime permission is granted; `MODIFY_AUDIO_SETTINGS` is also required to
  select the capture device. The header microphone records a clip for the
  server's open-source Shazam client. The search-box microphone uses Android's
  speech recognizer through the `AurralVoice` bridge.
- **Native account-request notifications**: while connected, a periodic
  background check asks the server for pending account requests and posts a
  real Android notification ("User approval: <name>"). Tapping it opens the
  app directly on the approval page (Settings > Users).
- **Background playback with media controls**: a media foreground service
  (mediaPlayback type, wake lock) keeps the WebView playing with the app in
  the background or the screen off. The media session mirrors the web player
  (title/artist/album/position) into the notification shade and the lock
  screen, and play/pause/next/previous there drive the web player through the
  `window.__aurralNativePlayer` bridge. The service is a
  `MediaBrowserServiceCompat`, so Wear OS and Android Auto can discover the
  session and drive the same controls.
- **ShazamKit hook (disabled)**: the integration point exists but is off
  until an Apple developer token is available.
- **Embedded tailnet hook**: the connector interface is ready for Tailscale's
  `tsnet` (userspace, no second app) once it is built as an AAR.

## How it works

### Architecture

```
 MainActivity (Compose)
  └─ AurralApp              app state: server URL, notification scheduling
      ├─ ConnectScreen      first launch: address field + /api/health/bootstrap probe
      └─ AurralWebScreen    AndroidView(WebView) on the server UI
           ├─ WebViewClient    same-origin navigation stays in-app; others leave
           ├─ WebChromeClient  microphone permission requests (server origin only)
           └─ BackHandler      in-app history first
 ApprovalCheckWorker (WorkManager)  -> native notification -> deep link
```

The app holds no music or metadata of its own; the library and accounts live
on the server. The server URL and app settings live in
`SharedPreferences("aurral")`. Saved session tokens and - only while the
fingerprint toggle is on - the one saved username/password used by
fingerprint unlock are encrypted at rest with Android Keystore-backed
`EncryptedSharedPreferences` (`SecureStore`, file `aurral-secure`). Turning
fingerprint off deletes the saved login immediately, and every successful
sign-in replaces the saved login completely.

### Authentication

Sign-in happens on the server's own login page inside the WebView. The server
sets its session cookie, which the WebView stores and sends on every request -
the same session a desktop browser would have. The page's own stored session
is reused on launch, so normal launches go straight into the library with no
prompt and closing/reopening the app does not sign out. The background
notification check reuses that cookie (`CookieManager.getCookie(serverUrl)`),
so it only works while an admin is signed in on the device; a non-admin
session gets HTTP 403 and no notification.

Fingerprint unlock is optional and can be turned off in the app menu. When
the server shows its sign-in form, the app offers **Unlock with fingerprint**:
after Android's biometric prompt succeeds, the app fills the saved username
and password into the server's own form and submits it, so the biometric is
the login's initiator on every attempt (it does not reuse a live session).
The saved login is written only after a successful sign-in; a failed attempt
leaves the previous saved login untouched. Devices without biometrics simply
do not show the option.

### Forced password change (fork server)

An admin password reset sets `must_change_password` on the account; sign-in
responses and `/api/auth/me` then include `mustChangePassword: true`. The
fork's web app gates the whole UI behind its full-screen **Choose a new
password** page (`ChangePassword.tsx`), which posts the temporary password
and the chosen new one to `/api/users/me/password`. That route keeps the
current session when it clears a forced change and ends the account's other
sessions; a normal voluntary password change still ends all sessions.

The Android shell handles this without a native screen of its own. The poll
in `AurralWebScreen.kt` checks for the forced-change inputs
(`#temp-password`, `#new-password`, `#confirm-password`) and the page title.
While they are present it keeps, in memory only, the new password once both
fields are at least 8 characters and match; it never saves the temporary
password. Only when the page has moved on while a session token is still
present (the server accepted the change) does it call
`onPasswordChanged(newPassword)`. `AurralApp.kt` then replaces the password
in the existing saved fingerprint login, keeping the same username, so
fingerprint unlock never replays the temporary password. If the token
clears (sign-in did not finish), the pending value is dropped. This is inert
on stock servers, which never set the flag or show the page.

### Account requests (server + app)

The server exposes `POST /api/auth/register-request` (public): a visitor
submits a username, password, email address and optional note. On the fork
the email field is required (stored lowercase) and is used only to mail a
temporary password after an admin reset and for occasional server maintenance
notices; it is not shown publicly. The password is hashed on arrival; an
admin later approves or denies the request under Settings > Users, which
creates the account with default permissions (and copies the email onto the
user). On a fork server with tailnet auto-approve on, a request from a
tailnet address creates the account immediately. The app just renders those
pages; it adds no logic of its own. A stock server's form has no email field
and its automatic behavior is otherwise unchanged.

### Notifications

`ApprovalNotifier` schedules a unique periodic WorkManager job
(15 minutes - Android's minimum) constrained to network availability. The
worker polls `/api/users/registration-requests` with the WebView cookie,
compares the newest request ID with the last one it notified about
(`SharedPreferences("aurral-notify")`), and posts one notification per new
request on the `account-approvals` channel. The `PendingIntent` carries the
path `/settings/users`, which `MainActivity` forwards to the WebView.
No push provider (FCM) is involved; delivery is therefore delayed up to the
poll interval, and only while the device is online.

### ShazamKit (disabled)

`ShazamIdentifier` documents the intended flow: the server would mint Apple
developer tokens (the private key must never ship in the APK), the app would
generate signatures from PCM audio (16-bit mono, 48/44.1/32/16 kHz) and match
against the Shazam catalog or a custom catalog. `ENABLED = false` until a
token exists; the AcoustID identify feature of the server works without it.

### Embedded tailnet (interface only)

`TailnetConnector` abstracts network access. `SystemTailnetConnector` uses the
device's normal network (LAN, domain, or a system-wide Tailscale). To remove
the need for a separate Tailscale app, build Tailscale's `tsnet` (Go) with
gomobile, add the AAR to `app/libs`, and implement a connector that starts it -
only the app's own traffic would go over the tailnet, no system VPN.

## Tailnet access and account requests (app side)

- **Ask instead of typing a key**: the connect screen offers "Request tailnet
  access instead". The app posts to the server's public
  `/api/fork/access-requests` endpoint (optional email and note, device name)
  and polls the returned one-time token every 5 seconds.
- **On approval** the server hands back `{tailnetAddress, authKey}` exactly
  once. The app saves the address, starts the embedded tsnet with the key,
  deletes the key as soon as the join succeeds, and keeps `tailnet_enabled`
  so later launches reconnect from the saved node identity.
- **Manual path**: an auth key pasted into the connect screen works on any
  server, fork or stock.
- **Account requests**: the sign-in page's "Request one" form. With a fork
  server the admin can auto-approve requests coming from the tailnet; the
  account still uses the server's normal approval everywhere else.
- **Stock servers**: the app connects and plays like any Aurral client. The
  access-request flow is fork-only; a 404 is reported as "This server
  doesn't support access requests - ask the admin for a tailnet key, or use
  the Tailscale app", and everything else keeps working.

## What is in it

```
packaging/android/
├── settings.gradle.kts            repos: google(), mavenCentral(), app/libs (AARs)
├── build.gradle.kts              AGP 8.7.3, Kotlin 2.1.0, Compose plugin
├── gradle.properties
├── app/build.gradle.kts          minSdk 26, target/compile 35, deps below
└── app/src/main/
    ├── AndroidManifest.xml       INTERNET, ACCESS_NETWORK_STATE, RECORD_AUDIO,
    │                             POST_NOTIFICATIONS; singleTop MainActivity
    ├── java/org/aurral/app/
    │   ├── MainActivity.kt       Compose host, deep-link path from intents
    │   ├── ui/AurralApp.kt       theme, connect-or-web state, notification setup
    │   ├── connect/ServerAddress.kt   address normalization + health probe
    │   ├── connect/ConnectScreen.kt   first-launch form
    │   ├── web/AurralWebScreen.kt     chromeless WebView surface
    │   ├── identify/ShazamIdentifier.kt   disabled ShazamKit hook
    │   ├── tailnet/TailnetConnector.kt    tailnet interface + default
    │   ├── notify/ApprovalNotifier.kt     channel, worker, deep link
    │   └── settings/ServerSettings.kt     the single stored string
    └── res/                     colors, theme, network security config,
                                 notification icon (placeholder vector)
```

Dependencies: AndroidX Activity/Compose (Material 3), WebKit, WorkManager,
Kotlin coroutines. No analytics, no ads, no third-party SDKs.

Permissions and why:
- `INTERNET`, `ACCESS_NETWORK_STATE` - talk to the server.
- `RECORD_AUDIO` - the server's identify feature (mic), granted at runtime.
- `POST_NOTIFICATIONS` - the approval notification (Android 13+).

## What is needed on the other end

- **Any Aurum/Aurral server** reachable from the phone: in the same network,
  over a tailnet, or through a domain with a reverse proxy. The app validates
  it with `/api/health/bootstrap`.
- **The fork** (this repository's server build) for the extra features that
  live server-side: multi-provider metadata, account requests, short-clip
  Shazam recognition and full-file AcoustID matching. A stock server works too
  - the app simply shows its UI.
- **HTTPS** for anything exposed publicly. The app allows cleartext HTTP so a
  tailnet/LAN address on port 3001 works; put a TLS reverse proxy in front of
  a public domain.
- **An account on that server** - created by an admin, or requested from the
  sign-in page and approved by an admin.
- Optional: a valid AcoustID API key (Metadata Providers) for identify; an
  Apple developer token for ShazamKit; a `tsnet` AAR for embedded tailnet.

## Build

Toolchain used on this machine (all on the SSD, outside the home dir):

```
$TOOLCHAIN/jdk17          Temurin JDK 17
$TOOLCHAIN/gradle-8.10    Gradle 8.10
$ANDROID_SDK             cmdline-tools, platform-tools, android-35, build-tools 35
$GRADLE_HOME            Gradle cache
```

```sh
cd packaging/android
export JAVA_HOME=$TOOLCHAIN/jdk17
export ANDROID_HOME=$ANDROID_SDK
$TOOLCHAIN/gradle-8.10/bin/gradle :app:assembleDebug -g $GRADLE_HOME
```

The APK is written to `app/build/outputs/apk/debug/app-debug.apk`. Install it
with `adb install` or by copying it to the phone. A release build needs a
signing key (store it outside the repo).

## Known issues

- None open. Rotation used to sign the session out and restart playback
  because the activity was recreated; it is now kept alive
  (`configChanges` orientation/screenSize) with the JS viewport pinning
  handling the size change, and cookies are flushed before any WebView is
  destroyed. Verified on device Dec 18, 2026.

## Limitations

- The UI is the server's web UI, so its look follows the server version; a
  fully native UI would mean reimplementing the frontend.
- Notifications are periodic (15 min minimum), not instant push; FCM would be
  the next step.
- System-audio capture (identifying what other apps play) needs Android
  MediaProjection work; the microphone path is already supported.
- No iOS project here (ShazamKit is available there, but the shell would need
  a separate Swift/Kotlin-multiplatform effort).
