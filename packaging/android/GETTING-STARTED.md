# Getting started - the whole thing, explained simply

This walks you from "I have a computer and a phone" to "my music is on my
phone, anywhere". No previous experience with servers, containers or VPNs is
assumed. If you already know this stuff, `TAILNET.md` is the short version.

Every address and name below is an example - use your own.

---

## Part 0 - The words, before we start

- **Server**: the computer that holds your music and runs Aurral. It can be
  the desktop you already own. It stays home, always on.
- **App**: the Aurral Android app on your phone. It has no music of its own -
  it shows what the server has and plays it. Delete the app and nothing is
  lost; your music lives on the server.
- **Library**: your music folder on the server, scanned into Aurral.
- **Tailnet**: a private network between your own devices, like a secret
  tunnel. Only devices you add can use it. It lets your phone reach your
  server from anywhere (coffee shop, work, mom's house) as if it were on the
  same Wi-Fi. Tailscale is the service that runs it.
- **Auth key**: a one-time password that lets one device join the tailnet.
  It is used once, then thrown away.
- **OAuth client**: an "app ID" for your server, so it can create those
  one-time keys by itself.
- **Tag**: a name badge on devices that joined with your app, so your network
  rules can limit them to just the music server.
- **Fork**: this modified version of Aurral (the server) with extra features.
  A "stock" server is the original, unmodified version - the app works with
  both.

You do not need to understand all of this now - each part below uses one idea
at a time.

---

## Part 1 - Put the server on a computer

**What you need:** a computer (Linux is easiest; Windows/macOS work with
Docker Desktop), the music you already have, and an internet connection.

1. Install Docker (or Podman on Linux) - go to docker.com and follow the
   installer for your system. Accept the defaults.
2. Download this project (the "server package" is the `deploy/` folder):
   `git clone https://github.com/HylosGod/aurral` - or unzip it if you got a
   zip.
3. Open a terminal in the folder and start it:
   ```sh
   cd aurral/deploy
   cp .env.example .env
   ```
   Open `.env` in a text editor and set `MUSIC_DIR` to the folder with your
   music (for example `/home/you/Music`). Then:
   ```sh
   docker compose up -d
   ```
4. Open **http://localhost:3001** in a browser on that computer. Create your
   admin account when asked. Point the music folder at your music and let it
   scan.

**Done means:** you can see your music in the browser at `localhost:3001`.

> Computer is broken? Reinstall everything on a new one and your music +
> settings folder (`deploy/config`) are all you need back.

---

## Part 2 - Useful settings on the server (all optional)

Open Settings > Metadata Providers. Aurral works out of the box with the
free providers. The optional ones each add something:

- **Discogs** (free token from discogs.com > Settings > Developers): more
  albums, especially mixtapes and vinyl.
- **AcoustID** (free key from acoustid.org): lets the app recognize a song
  by listening.
- **Spotify / Last.fm**: more genres and previews, if you have accounts.

Leave anything you don't have switched off - nothing breaks.

---

## Part 3 - Tailscale, the private tunnel

1. Create a free account at **tailscale.com**.
2. On the server computer, install Tailscale and sign it in (download from
   tailscale.com/download). Give it a name you'll recognize, e.g.
   `aurral-server`.
3. Find its address - on the server, run:
   ```sh
   tailscale ip -4
   ```
   You'll get something like `100.64.0.10`. That address is how your other
   devices will find this server.

**Done means:** your server appears in the Tailscale admin console
(login.tailscale.com) under Machines.

---

## Part 4 - Let the server create keys by itself (fork only)

Skip this if your server is the stock version - you'll paste a key by hand
instead (Part 5b).

1. In the admin console go to **Access Controls**. Add:
   ```jsonc
   "tagOwners": { "tag:aurral-client": ["autogroup:admin"] }
   ```
   (Keep everything else that's already there.)
2. Go to **Settings > OAuth clients** and create one:
   - Name: `aurral-app`
   - Scopes: tick **Devices > Core > Write** and **Keys > Auth Keys > Write**
   - Tags: `tag:aurral-client`
3. Copy the **client ID** and **secret** it shows you (the secret appears
   once).
4. In Aurral: Settings > Users > **Tailnet access**. Fill in:
   - Tailnet name: your tailnet name, or just `-`
   - Address handed to the app: `http://100.64.0.10:3001` (your real IP)
   - Client ID and secret from step 3
   - Tag: `tag:aurral-client`
   - Save.

**Done means:** the panel says it saved, with the secret shown as "Saved".

---

## Part 5 - Put the app on the phone

Install `aurral-0.1.0-debug.apk` (download it, tap it, allow "install unknown
apps" when Android asks). Then open it and fill in the first screen:

**Server address** - one of:
- `100.64.0.10:3001` (the tailnet address from Part 3)
- `aurral-server.example.ts.net` (the name Tailscale gives it)
- `192.168.1.50:3001` (when the phone is on the same Wi-Fi)

**Tailnet auth key** - optional:
- **5a. Fork server:** leave it empty, tap **Request tailnet access
  instead**, and wait. An admin (you, on any device) approves it under
  Settings > Users > Tailnet access, and the app joins by itself.
- **5b. Stock server:** create a key in the admin console
  (Settings > Keys > Generate auth key), paste it here once. Or install the
  Tailscale app on the phone and sign in, and leave this empty.

Tap **Connect**.

**Done means:** the sign-in page of your server appears.

---

## Part 6 - Make an account and sign in

- On the sign-in page tap **Need an account? Request one**, choose a
  username and password, and send it.
- Approve it from Settings > Users on the server (or it may be created
  instantly if auto-approve is on and you came in through the tailnet).
- Sign in with that username and password.

**Done means:** you see Discover with your library.

---

## Part 7 - What you can do now

| Feature | What it does | Needs the fork? |
|---|---|---|
| Connect by address | Points the app at any Aurral server | No |
| Embedded tailnet | Reaches your server from anywhere without the Tailscale app (needs an auth key once) | No (app-side) |
| Request tailnet access | Asks an admin to let the phone in; the key is made automatically | **Yes** |
| Account requests | "Request one" on the sign-in page | **Yes** |
| Auto-approve from tailnet | Skips the second approval for devices already on the tailnet | **Yes** |
| Identify music | Listens through the microphone and names the song (AcoustID key needed) | **Yes** |
| Background playback | Keeps playing with the app closed / screen off | No |
| Media controls | Play/pause/next on the lock screen and in the notification | No |
| Account-request notification | A notification when someone wants an account | **Yes** (the inbox item) |
| All the UI | Whatever your server shows - the app is a window into it | Server decides |

Using a stock server? Everything marked "No" above still works - the app
simply won't offer the fork-only extras, and tells you when something isn't
supported.

---

## If something goes wrong

- **Black screen:** force-close and reopen the app. If it persists, update
  the app.
- **"Cannot reach server" while Tailscale is off:** that address only works
  through the tailnet. Use the auth key, or a Wi-Fi/domain address.
- **Address doesn't work on Wi-Fi:** check the IP - `ip -4 addr` on the
  server shows it; make sure the port is 3001 (or whatever you set).
- **The key was "already claimed":** keys are handed out once - request
  again and a new one is made.
- **"This server doesn't support access requests":** it's the stock server.
  Use the manual key (Part 5b).
- **Forgot the admin password:** on the server run
  `pnpm --filter aurral-backend run auth:reset-admin-password`.
- **Changed your mind about a server address:** press Back at the app's main
  screen > Server settings.

---

## Glossary

- **APK** - the installable Android app file.
- **Container** - a packaged program that runs on your computer (Aurral runs in one).
- **Docker / Podman** - the tools that run containers.
- **Fork** - a modified copy of a project (here: the server with extra features).
- **MagicDNS** - the automatic name Tailscale gives each device.
- **OAuth client** - credentials that let your server create tailnet keys.
- **Port** - a numbered door on a server; Aurral uses 3001.
- **Tailnet** - your private network of devices.
- **Tag** - a label on devices, used by network rules.
- **WebView** - the browser engine inside the app that shows the server's pages.
