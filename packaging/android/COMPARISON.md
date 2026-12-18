# How this compares to Aurral Pocket

[Aurral Pocket](https://github.com/dylfrancis/aurral-pocket) (MIT, React
Native/Expo, iOS + Android) is the other mobile client for Aurral. They are
different tools - this page is honest about both.

## Where Pocket is ahead

- **Truly native UI** (React Native) built screen by screen.
- **Offline saves** of albums, playlists and songs.
- **Synced lyrics**, queue sync between devices, remote playback control.
- **Published on the Play Store / TestFlight** (closed testing today).
- **iOS support** in the same codebase.
- A larger feature surface tuned per screen, and 136+ stars of community use.

## Where this app is different (and better for some people)

- **It shows your server's own UI**, so it never lags behind the server: a new
  server feature appears in the app without an app update. Pocket pins to one
  server version (3.4.0 at the time of writing) and refuses older servers.
- **Aurral fork features are part of it**: tailnet access requests with
  automatic key minting, auto-approved accounts from the tailnet, inbox and
  native notifications for account requests, and provider-backed identify
  through the server (AcoustID) rather than a device-side Shazam.
- **One codebase, no native modules**: a WebView shell with a small Go tailnet
  wrapper - easier to audit and to keep working across server versions.
- **Embedded tailnet with no second app** (Pocket also does this) *plus* the
  server side automation that makes joining one tap for the admin.

## Which one to use

- Want offline downloads, lyrics and a native feel: **Pocket**.
- Want the exact UI of your (fork) server, the fork integrations and the
  simplest tailnet onboarding: **this app**.
- They can coexist on one phone; both just talk to your server.
