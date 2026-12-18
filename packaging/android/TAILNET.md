# Tailnet setup for the Aurral Android app

How the phone reaches your Aurral server without a second app, how to set it up,
and what changes when your server is the fork versus the stock build.

Every address, account and ID below is a placeholder: `100.64.0.10`,
`server.example.ts.net`, `music.example.com`, `tskey-auth-XXXXXXXX...`.
Replace them with your own.

---

## 0. What to replace, and where to find the real value

Every placeholder in this document, with the command or page that yields the
real value:

| Placeholder | Replace with | Where to find it |
|---|---|---|
| `100.64.0.10` | Your server's tailnet IPv4 | On the server host: `tailscale ip -4` (or the admin console > Machines) |
| `aurral-server` | The machine name you want | Admin console > Machines > rename, or `tailscale up --hostname=...` |
| `example.ts.net` / `aurral-server.example.ts.net` | Your MagicDNS name | Admin console > DNS page, or `tailscale status --json` (`DNSName`) |
| `music.example.com` | Your own domain (only if you use a reverse proxy) | Your domain registrar / reverse proxy config |
| `kXXXXXXXXXXXXXXX` | OAuth client ID | Admin console > Settings > OAuth clients, after creating one |
| `tskey-client-XXXXXXXX` | OAuth client secret | Shown once when the OAuth client is created (copy it then) |
| `tag:aurral-client` | The tag you defined | Admin console > Access Controls, your `tagOwners` |
| Tailnet name field | `-` is enough | `-` means "the OAuth client's own tailnet" |
| `http://100.64.0.10:3001` | Server URL handed to the app | `http://` + `tailscale ip -4` + your Aurral port (`AURRAL_PORT`, default 3001) |
| `tskey-auth-XXXXXXXX` | Auth key | Admin console > Settings > Keys (stock) or minted automatically (fork) |
| `192.168.1.50/24` | Your LAN address | `ip -4 addr` on the phone/computer - example only |

Where these live in the code:

- App address + auth key: the connect screen (`ConnectScreen.kt`), stored by
  `ServerSettings.kt`.
- OAuth client, tailnet name, app address, tag, auto-approve: Settings >
  Users > Tailnet access (server: `backend/fork/tailnet/accessRequests.ts`).
- Tag and grants: the ACL JSON editor in the admin console.

---

## 1. What talks to what

```
┌──────────────┐   loopback HTTP   ┌────────────────────┐
│  WebView     │ ────────────────▶ │ Go proxy (tsnet)   │
│  (server UI) │  127.0.0.1:<port> │ in the app process │
└──────────────┘                   └─────────┬──────────┘
                                             │ WireGuard (tailnet)
                                             ▼
                                   ┌────────────────────┐
                                   │ Tailscale on the   │
                                   │ Aurral server host │
                                   └─────────┬──────────┘
                                             │ localhost
                                             ▼
                                   ┌────────────────────┐
                                   │ Aurral  :3001      │
                                   └────────────────────┘
```

- A WebView cannot use a VPN by itself, so the app runs Tailscale's
  userspace library (`tsnet`) in its own process and a loopback TCP proxy.
  The WebView loads `http://127.0.0.1:<port>`; every connection is dialed
  through the tailnet to the server.
- Only this app's traffic goes over the tailnet. There is no system VPN and no
  separate Tailscale app.
- Your Aurral server is still a plain HTTP server. It sees a normal request
  from the phone's tailnet address - nothing about the music API changes.
- The **auth key is used once**. After the first join the node identity lives
  in the app's private files and the app deletes the key.

---

## 2. Two setups: fork server vs. stock server

### A. Fork server (one step)

The fork adds endpoints that turn "join my tailnet" into an approval:

1. The app asks the server: `POST /api/fork/access-requests`
   (`{ "email": "...", "note": "...", "deviceName": "..." }`).
2. The server queues it and notifies admins.
3. An admin approves (`POST /api/fork/access-requests/:id/approve` or
   Settings > Users > Tailnet access).
4. The server mints a single-use, tagged, one-hour key with your OAuth client.
5. The app polls `GET /api/fork/access-requests/:token`, receives
   `{ tailnetAddress, authKey }` exactly once, joins, and deletes the key.

The person needing access never creates or sees a key.

### B. Stock server (multi step - no fork endpoints)

A stock server has no access-request endpoints, so the app's "Request tailnet
access" cannot work there (it shows a clear message). You still have these
options, all supported by the same APK:

1. **Manual auth key (recommended for stock):** an admin creates a key in the
   Tailscale admin console (Settings > Keys > Generate auth key) and sends it
   to the person, who pastes it into the app's "Tailnet auth key" field once.
   The app joins the tailnet and everything else works normally.
2. **System Tailscale app:** install Tailscale on the phone and sign it into
   the tailnet; the app then reaches the tailnet address like any other.
3. **A regular domain:** if the server is reachable at
   `https://music.example.com` (reverse proxy or Funnel), no tailnet is
   needed at all - just enter the address.
4. **Aurral Connect (paid, official):** the server can get its own public
   address (`https://your-name.aurral.dev`) from Settings > Connect - a
   14-day trial, then $5/month or $50/year. Enter that address in the app;
   no tailnet, no key. It is a service of the original Aurral developers and
   none of that money goes to this app's author.

On a stock server the account itself is also created by an admin (there is
no self-registration request form). The app itself only needs a reachable
address and a sign-in.

> Nobody has to guess which is which: the app tries the fork endpoints and
> tells you plainly when the server does not have them.

---

## 3. Tailscale setup (once per server owner)

### 3.1 Server host

```sh
# Install Tailscale on the machine that runs Aurral, then:
sudo tailscale up --hostname=aurral-server
tailscale ip -4          # e.g. 100.64.0.10
```

Optional but handy: give the machine a memorable name and use
`https://aurral-server.example.ts.net` instead of the IP (HTTPS must be
enabled in the admin console for a `ts.net` certificate).

### 3.2 Tag for client devices

Client keys are minted with a tag so they can be restricted. In the admin
console > Access Controls (JSON editor) add:

```jsonc
{
  "tagOwners": {
    "tag:aurral-client": ["autogroup:admin"]
  },
  "grants": [
    // Keep your existing default rule if you have one, or scope access:
    { "src": ["tag:aurral-client"], "dst": ["100.64.0.10"], "ip": ["tcp:3001"] }
  ]
}
```

With the grant above, app devices can reach **only** the Aurral server on
port 3001 - nothing else on your tailnet.

### 3.3 OAuth client (fork only)

Admin console > Settings > **OAuth clients** (trust credentials):

- Description: `aurral-app`
- Scopes: **Devices > Core > Write** *and* **Keys > Auth Keys > Write**
  (the second one is what lets the server create auth keys)
- Tags: select `tag:aurral-client`

You get a **client ID** (`kXXXXXXXXXXXXXXX`) and **client secret**
(`tskey-client-...`, shown once).

---

## 4. Server setup (fork)

Settings > Users > **Tailnet access (Android app)**:

| Field | Example | Meaning |
|---|---|---|
| Tailnet name | `example.com` | For the Tailscale API; `-` also means "the credential's own tailnet" |
| Address handed to the app | `http://100.64.0.10:3001` | What the app opens after joining |
| OAuth client ID | `kXXXXXXXXXXXXXXX` | From the OAuth client |
| OAuth client secret | `tskey-client-...` | Stored encrypted, shown as "Saved" afterwards |
| Client tag | `tag:aurral-client` | Applied to minted keys |
| Auto-approve accounts from the tailnet | off | When on, account requests from `100.64.0.0/10`/`fd7a:115c:a1e0::/48` skip the second approval |

Enabling auto-approve is optional: a device already approved onto the tailnet
can skip the separate account approval. Requests from LAN or public addresses
still wait for an admin.

---

## 5. App setup

1. Install the APK and open it.
2. **Server address** - one of:
   - `100.64.0.10:3001` (tailnet; needs the tailnet or an auth key)
   - `aurral-server.example.ts.net` (tailnet HTTPS name)
   - `music.example.com` (a public domain - no tailnet involved)
3. **Tailnet auth key** (optional) - paste `tskey-auth-...` once to use the
   embedded tailnet, or leave it empty when the tailnet is already reachable
   (system Tailscale app, LAN or a domain).
4. Connect, then sign in on the server's own page.
5. To change any of this later: press **Back** at the app's root and choose
   **Server settings**.

On the fork server you can instead tap **Request tailnet access instead**,
send the request and wait: an admin approves it and the app joins by itself.

---

## 6. Sanitized reference code

### 6.1 Android - the tsnet wrapper (Go, `tailnet/`)

```go
server := &tsnet.Server{Hostname: "aurral-android", AuthKey: authKey, Dir: stateDir}
if _, err := server.Up(ctx); err != nil { return nil, err }
listener, _ := net.Listen("tcp", "127.0.0.1:0")   // WebView loads this
// For each accepted conn: server.Dial(ctx, "tcp", "100.64.0.10:3001") and io.Copy both ways.
```

Two Android-specific details are required (both handled in the code):

- Android blocks Go's netlink access, so `netmon.RegisterInterfaceGetter` is
  given the addresses from `ConnectivityManager` (`192.168.1.50/24` etc.).
- Tailscale's log policy needs a writable directory: set
  `STATE_DIRECTORY` and `TMPDIR` to the app's private state dir.

### 6.2 Server - ask for access (curl)

```sh
curl -X POST https://aurral-server.example.ts.net/api/fork/access-requests \
  -H 'Content-Type: application/json' \
  -d '{"email":"friend@example.com","note":"family phone","deviceName":"Pixel 9"}'
# -> {"id":42,"token":"<64 hex chars>"}

curl https://aurral-server.example.ts.net/api/fork/access-requests/<token>
# -> {"status":"pending"} ... then {"status":"approved","tailnetAddress":"http://100.64.0.10:3001","authKey":"tskey-auth-..."} once
```

### 6.3 Server - Tailscale API calls (what the server does on approval)

```sh
# 1. OAuth token
curl -X POST https://api.tailscale.com/api/v2/oauth/token \
  -d client_id=kXXXXXXXXXXXXXXX \
  -d client_secret=tskey-client-XXXXXXXX \
  -d grant_type=client_credentials

# 2. Mint a tagged, single-use, pre-authorized key (1 hour)
curl -X POST https://api.tailscale.com/api/v2/tailnet/-/keys \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"capabilities":{"devices":{"create":{"reusable":false,"ephemeral":false,"preauthorized":true,"tags":["tag:aurral-client"]}}},"expirySeconds":3600}'
```

### 6.4 Android manifest essentials

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
<uses-permission android:name="android.permission.WAKE_LOCK" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
```

---

## 7. Security notes

- Minted keys are single-use, tagged, pre-authorized and expire after one hour.
- The OAuth secret is stored encrypted (AES-256-GCM) on the server.
- The poll token is 32 random bytes and the key is handed out exactly once.
- The app deletes the auth key as soon as the join succeeds.
- Disable key expiry for your own device in the admin console (Machines >
  device > Disable key expiry) if you do not want to re-authorize.
- Anything exposed publicly (Funnel/domain) can be found: certificate
  transparency logs publish hostnames. Use a strong admin password and keep
  account approval on. The app warns before connecting to a public address.

---

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Black screen / endless loading | WebView layout collapsed (viewport units 0) | Fixed in the app (viewport pinning); update the APK |
| "Cannot reach server" with Tailscale app off | No tailnet route without a key | Paste an auth key, or use a LAN/domain address |
| `netlinkrib: permission denied` in logs | Android blocks netlink for apps | Handled: ConnectivityManager addresses are registered |
| `panic: no safe place found to store log state` | No HOME, `/tmp` not writable | Handled: STATE_DIRECTORY/TMPDIR point at the app dir |
| Approve fails "Tailscale did not create a key" | OAuth client lacks **Keys > Auth Keys > Write** | Add that scope to the OAuth client |
| Approve fails "Tailscale refused the OAuth credentials" | Wrong ID/secret | Re-enter them in Tailnet access |
| Key claimed already | The key is handed out once | Ask again - a new request mints a new key |
