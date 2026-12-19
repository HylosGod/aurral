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

**What you need:** a computer (Linux or macOS; Windows works with Docker
Desktop), the music you already have, and an internet connection.

You will type a few commands in a terminal. Copy them one block at a time.

### 1a. Install the basics

**Debian / Ubuntu (and most Linux Mint/Pop!_OS style systems):**
```sh
sudo apt update
sudo apt install -y git docker.io docker-compose-v2
sudo systemctl enable --now docker
# optional: let your user run docker without sudo (log out/in afterwards)
sudo usermod -aG docker "$USER"
```
If `docker-compose-v2` isn't found, try `docker-compose-plugin`, or use
Podman instead: `sudo apt install -y podman podman-compose`.

**Fedora / RHEL / Rocky / Alma:**
```sh
sudo dnf install -y git
# Fedora ships Podman already; this is the container + compose pair:
sudo dnf install -y podman podman-compose
# or Docker instead:
sudo dnf install -y docker docker-compose
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
```
(Log out and back in after adding yourself to a group.)

**macOS:**
```sh
# Homebrew first, if you don't have it (it asks for your password):
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
brew install git
brew install --cask docker       # Docker Desktop; open it once afterwards
# or, without Docker Desktop:
brew install podman && podman machine init && podman machine start
```

Check it worked: `docker --version && docker compose version` (or
`podman --version && podman-compose --version`).

### 1b. Get the project

```sh
git clone https://github.com/HylosGod/aurral
cd aurral
```
No git? Download the ZIP from the GitHub page and unzip it instead - the
commands after this are the same.

### 1c. Decide where your files live (important if you use another drive)

Two folders matter:

- **Your music** (`MUSIC_DIR`) - can stay where it already is.
- **Aurral's settings and database** (`CONFIG_DIR`) - by default
  `deploy/config` next to the project. It grows to a few hundred MB.

First find the drive or folder you want and confirm it has space
(at least ~5 GB free for the server, more for music):
```sh
df -h              # lists every drive and its free space
ls /mnt            # Linux: drives usually appear here, e.g. /mnt/bigdrive
ls /Volumes        # macOS: drives appear here, e.g. /Volumes/MyDrive
```

Then point the settings at them - either edit `deploy/.env` later, or create
`deploy/.env` with your own paths:
```sh
CONFIG_DIR=/mnt/bigdrive/aurral-config     # Linux example (macOS: /Volumes/MyDrive/aurral-config)
MUSIC_DIR=/mnt/bigdrive/Music              # wherever your music already is
```

If the drive isn't mounted yet, plug it in / mount it first (on most desktops
it appears under `/mnt` or `/run/media/<you>/...`; macOS mounts it under
`/Volumes`). The folder must exist and be writable:
`mkdir -p /mnt/bigdrive/aurral-config`.

### 1d. Start it

```sh
cd deploy
cp .env.example .env     # then edit .env with a text editor: set MUSIC_DIR, CONFIG_DIR
docker compose up -d     # Podman instead: podman-compose up -d
```

Watch it come up: `docker compose logs -f` (press Ctrl+C to stop watching -
that does not stop the server).

Open **http://localhost:3001** in a browser on that computer, create your
admin account, point the music folder at your music and let it scan.

**Done means:** you can see your music in the browser at `localhost:3001`.

**Computer keeps the server?** Yes - leave it on. It can be a normal desktop;
Aurral is a normal program that happens to run in the background.

> Computer is broken? Reinstall everything on a new one and your music +
> settings folder (`deploy/config`) are all you need back.

---

## Part 2 - Useful settings on the server (all optional)

Open Settings > Metadata Providers. Aurral works out of the box with the
free providers. The optional ones each add something:

- **Discogs** (free token from discogs.com > Settings > Developers): more
  albums, especially mixtapes and vinyl.
- **AcoustID** (free key from acoustid.org): improves matching of full music
  files. It cannot identify short microphone clips; the header microphone
  uses the server's open-source Shazam client, and voice search in the search
  box uses Android's speech services.
- **Spotify / Last.fm**: more genres and previews, if you have accounts.

Leave anything you don't have switched off - nothing breaks.

---

## Part 3 - Tailscale, the private tunnel

1. Create a free account at **tailscale.com**.
2. On the **server computer**, install Tailscale:

   **Debian / Ubuntu / Fedora / other Linux** (the official script detects
   your system):
   ```sh
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --hostname=aurral-server
   ```
   `tailscale up` prints a link - open it, sign in, and the machine joins
   your tailnet.

   **macOS:**
   ```sh
   brew install tailscale     # or download the app from tailscale.com/download
   sudo tailscaled install-system-daemon
   tailscale up --hostname=aurral-server
   ```

   (On Windows: install the Tailscale app from tailscale.com/download and
   sign in.)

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

Easiest: copy `aurral-0.3.0-debug.apk` to the phone (USB, cloud drive,
email), tap it, and allow "install unknown apps" when Android asks.

Prefer your computer and a USB cable? Install `adb` first and run one command:

```sh
# Debian/Ubuntu:  sudo apt install -y android-tools-adb
# Fedora:         sudo dnf install -y android-tools
# macOS:          brew install --cask android-platform-tools
adb install -r aurral-0.3.0-debug.apk    # phone connected, USB debugging allowed
```

Then open the app and fill in the first screen:

**Server address** - one of:
- `100.64.0.10:3001` (the tailnet address from Part 3)
- `aurral-server.example.ts.net` (the name Tailscale gives it)
- `192.168.1.50:3001` (when the phone is on the same Wi-Fi)
- `https://your-name.aurral.dev` (Aurral Connect - see below)

> **Aurral Connect (paid, optional)**: your server can get its own public
> address without any tailnet or router setup - Settings > Connect on the
> server offers a 14-day free trial, then $5/month or $50/year. Enter that
> address in the app and it just works. It is run by the original Aurral
> developers; this app's author receives none of that money. Use it if you
> want the simplest possible setup, or use the tailnet above if you prefer
> not to pay.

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
  username and password, type your **email**, and send it. The email is only
  used to email a temporary password if you forget yours, and for occasional
  server maintenance notices.
- Approve it from Settings > Users on the server (or it may be created
  instantly if auto-approve is on and you came in through the tailnet).
- Sign in with that username and password.

**Done means:** you see Discover with your library.

### Forgot your password?

1. Ask an admin to open Settings > Users on the server, press your name,
   then **Reset password** under **Forgot password?**. (The admin may need to
   sign in again to confirm it is them.)
2. The card shows a **temporary password** and whether it was emailed to
   your address. If email is set up on the server and your address is on
   file, check your inbox. Otherwise the admin reads or sends you the
   temporary password from that card.
3. On the sign-in page (or in the app), sign in with the temporary password.
   **Done means:** **Choose a new password** appears instead of your music.
4. Type the temporary password, then your own new password twice (at least
   8 characters), and press **Save new password**. **Done means:** Discover
   opens already signed in. The temporary password stops working.
5. If you use fingerprint unlock in the app, it now signs in with your new
   password automatically - nothing else to do.

The server's own owner (admin) needs email set up once before reset emails
can go out: Settings > Notifications > Email in the web interface. Fill in
the mail server details and use **Send test email**; see
https://github.com/HylosGod/aurral/blob/fork/core-providers/docs/FORK.md
("Password recovery and maintenance email") for every field explained.

---

## Part 7 - What you can do now

| Feature | What it does | Needs the fork? |
|---|---|---|
| Connect by address | Points the app at any Aurral server | No |
| Embedded tailnet | Reaches your server from anywhere without the Tailscale app (needs an auth key once) | No (app-side) |
| Request tailnet access | Asks an admin to let the phone in; the key is made automatically | **Yes** |
| Account requests | "Request one" on the sign-in page | **Yes** |
| Password recovery | Admin resets a password; a temporary one is emailed and a new password is required at next sign-in | **Yes** (email sending needs SMTP set up) |
| Maintenance notices | Emails everyone who has an address on file | **Yes** (needs SMTP set up) |
| Forced password change | "Choose a new password" screen; fingerprint unlock updates to the new password | **Yes** |
| Auto-approve from tailnet | Skips the second approval for devices already on the tailnet | **Yes** |
| Song recognition | Listens through the header microphone and names the song (open-source Shazam client on the server) | **Yes** (server) |
| Voice search | Say a song or album into the search box microphone; it finds and plays it (Android speech services) | **Yes** (server UI) |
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
- **Forgot a user's password:** the admin signs in and uses Settings > Users
  > (person) > **Forgot password?** > **Reset password**. The temporary
  password is shown on the card and emailed when email is set up; the person
  must pick a new password when they sign in.
- **Reset email does not arrive:** on the server open Settings >
  Notifications > Email, check the server address, port, TLS setting,
  username/password and From address, then use **Send test email**. The error
  under the button is the mail server's reply. Even when email fails, the
  temporary password on the reset card still works.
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
