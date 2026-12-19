# How this compares to Aurral Pocket

[Aurral Pocket](https://github.com/dylfrancis/aurral-pocket) (MIT, React
Native/Expo, iOS + Android) is the other mobile client for Aurral. They are
different tools - this page is honest about both.

## Status (December 2026)

- Pocket: TestFlight beta for iOS and a **closed testing** track on Google
  Play - it is not publicly listed in the Play Store yet - plus APK releases
  on GitHub. ~136 stars, actively developed.
- This app: APK from the `aurral-android` repository; Play Store release
  prepared (`PLAY-STORE.md`) but not submitted.

## Where Pocket is ahead

- **Truly native UI** (React Native) built screen by screen.
- **Offline saves** of albums, playlists and songs.
- **Queue sync between devices** and remote playback control.
- **iOS support** in the same codebase (TestFlight today).
- A larger feature surface tuned per screen, and a community around it.

## Where this app is different (and better for some people)

- **It shows your server's own UI**, so it never lags behind the server: a new
  server feature appears without an app update. Pocket pins to one server
  version (3.4.0 at the time of writing) and refuses older servers.
- **Lyrics come from the server** (the fork has a lyrics provider and the
  player renders them), so there is no separate lyrics pipeline to maintain.
- **Fork features are part of it**: tailnet access requests with automatic key
  minting, auto-approved accounts from the tailnet, inbox and native
  notifications for account requests, and provider-backed identify through
  the server (the open-source Shazam client, with AcoustID for full files).
- **One codebase, no native modules**: a WebView shell with a small Go tailnet
  wrapper - easier to audit and to keep working across server versions.
- **Embedded tailnet with no second app** (Pocket also does this) *plus* the
  server-side automation that makes joining one tap for the admin.

## Known gaps to close

- **Offline downloads**: not implemented. The plan is a native download
  manager in the shell (album/track files in app storage) with
  `WebViewClient.shouldInterceptRequest` serving the local copy when the
  stream URL is requested offline - no server changes needed.
- **iOS**: the UI is the same web app, so it runs in Safari today; a native
  iOS shell (ShazamKit available there) needs a macOS/Xcode build machine.
- **Community**: the real difference right now - Pocket has one, this app
  does not yet.

## Which one to use

- Want offline downloads and a native feel today: **Pocket**.
- Want the exact UI of your (fork) server and the fork integrations, with the
  simplest tailnet onboarding: **this app**.
- They can coexist on one phone; both just talk to your server.
