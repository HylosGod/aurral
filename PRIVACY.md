# Aurral for Android - privacy policy

Last updated: December 18, 2026

Aurral for Android is an unofficial client for a self-hosted music server.
It has no advertising, no analytics and no tracking, and the developer
collects no data about you.

## What the app stores on your device

- The server address you entered, and (until the tailnet join succeeds) the
  tailnet auth key you pasted. The key is deleted after a successful join.
- The web session of the server you signed in to, kept by the embedded
  browser like any website login.
- The tailnet node identity, in the app's private files, if you use the
  embedded tailnet.
- Your playback and quality preferences for the server UI.

Uninstalling the app removes all of it.

## What leaves your device

- Network traffic to the server **you** configured (pages, API calls, audio
  streams), and - if you enable the embedded tailnet - encrypted traffic over
  your own Tailscale network to that server.
- If you use "Identify music", a short audio clip from your microphone is
  sent to **your own server** to be recognized. It is not sent to the
  developer and is not kept by the app.
- Account sign-in credentials go to your server, never to the developer.

The developer operates no servers that receive your data. Servers run by
other people are governed by those operators' policies.

## Permissions and why

- Internet / network state - to reach your server.
- Microphone - only for the optional "Identify music" feature.
- Notifications - account-request and playback notices.

## Children

The app is not directed at children and collects no personal data.

## Contact

Source and issues: https://github.com/HylosGod/aurral-android
