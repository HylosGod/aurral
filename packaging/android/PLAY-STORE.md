# Publishing Aurral for Android on Google Play

Everything prepared here, plus the steps only you can do (they need your
identity and payment).

## What only you can do

- Create a **Google Play developer account** (play.google.com/console,
  one-time $25). Google verifies your identity (ID, address).
- **New personal accounts** must first run a **closed test**: at least 12
  testers opted in for 14 days, then you can apply for production.
- Accept the app's content rating and declarations (you are the publisher).

## 1. Build the release bundle

1. Create your upload key **once** and keep it (never commit it):
   ```sh
   keytool -genkeypair -v -keystore aurral-upload.jks -alias aurral \
     -keyalg RSA -keysize 4096 -validity 10000
   ```
   Store the file somewhere safe (it is in `.gitignore` if kept here) and
   back it up: losing it means re-registering with Play.
2. Create `packaging/android/keystore.properties` (gitignored):
   ```properties
   storeFile=/absolute/path/aurral-upload.jks
   storePassword=...
   keyAlias=aurral
   keyPassword=...
   ```
3. Bump `versionCode` (must increase on every upload) and `versionName` in
   `app/build.gradle.kts`, then:
   ```sh
   cd packaging/android
   ./gradlew :app:bundleRelease
   ```
   Output: `app/build/outputs/bundle/release/app-release.aab` - upload that
   (Play App Signing re-signs it; the upload key only proves it is you).

## 2. Store listing (copy-ready)

- **App name** (30 chars max): `Aurral - music client`
- **Short description** (80 max): `Your own music server in your pocket - an unofficial client for self-hosted Aurral.`
- **Category**: Music & Audio. **Tags**: music, self-hosted, streaming.
- **Full description**:
  ```
  Aurral for Android connects to your own Aurral music server - the one you
  run at home - and gives you your library anywhere.

  It is a native shell around your server's own interface: sign in, browse
  your library, stream with the quality you choose for Wi-Fi or cellular,
  and control playback from the notification or lock screen.

  Built-in tailnet support lets the app reach your server without a second
  VPN app: paste a tailnet auth key once (or request access from the server's
  admin) and the app joins your private network by itself.

  This is an unofficial client. It ships no music and works with any Aurral
  server - stock or modified. You need your own server (or an account on
  someone else's) to use it.

  Open source: https://github.com/HylosGod/aurral-android
  ```
- **Graphics** (you must supply the real ones): 512x512 icon, 1024x500
  feature graphic, 2-8 phone screenshots (the running app).
- **Privacy policy URL**: host `PRIVACY.md` publicly (e.g. GitHub Pages) and
  paste the link.

## 3. Data safety answers

- Does your app collect or share user data? **No** data collected by the
  developer - the app talks only to the server the user configures and has
  no analytics.
- Data handled on device: server address, session, preferences (not shared).
- Microphone: used only when the user taps "Identify music"; the clip goes
  to the user's own server - declare "Audio" with purpose **App
  functionality**, optional, not stored by the developer.
- Account sign-in details go to the user's server; the developer receives
  nothing.

## 4. Permissions declarations

Play asks for the **microphone** use: answer that it is used only for
on-demand song identification (user taps a button), not in the background.
Background audio uses a media foreground service, which is allowed for a
music app.

## 5. Testing track, then production

1. Console -> Create app -> upload the `.aab` to an **Internal testing**
   track first (instant, for yourself).
2. Add a **closed testing** track, invite >= 12 testers (email addresses),
   keep it 14 days.
3. Apply for **production**, complete the content rating questionnaire
   (music app, no user-generated content of its own), then roll out.

## Notes

- The app is a client: Play reviewers will look for the "no music of its own"
  fact - it is in the description and the privacy policy.
- Keep the `aurral-android` repo public; Play links the open source.
- Rejections are usually about declarations (mic, data safety) - the answers
  above are the honest ones for this app.
