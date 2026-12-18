# Aurral fork - bundled server package

**Terminology**: in all of this code, "the fork" means the *server* build in
this repository (the Aurral fork). The Android app is a separate client
artifact that points back at the fork - it can connect to any Aurral server,
including the fork.

Two artifacts ship from this repository:

| Artifact | Where | What |
|---|---|---|
| Server package | `deploy/` (+ the root `Dockerfile`) | The Aurral fork with everything that can be pre-wired: Beets, Soulseek (managed slskd), optional Deezer/Tidal/Usenet clients. |
| Android app | `packaging/android/` | Native shell for the server UI; the APK points back at the fork (`github.com/HylosGod/aurral`). |

## Quick start

```sh
cd deploy
cp .env.example .env          # adjust MUSIC_DIR and the ports
docker compose up -d         # or: podman compose up -d
```

Open http://localhost:3001, finish onboarding, then connect the phone app.
Optional services start only when you ask for them:
`docker compose --profile deemix up -d`, `--profile tidal`, `--profile usenet`.

Platform guides: [`platforms/fedora.md`](platforms/fedora.md),
[`platforms/debian.md`](platforms/debian.md),
[`platforms/macos.md`](platforms/macos.md).

The image is built from this repository:

```sh
cd ..                        # repository root
podman build -t localhost/aurral-fork:latest .
```

## What the package contains

```
deploy/
├── docker-compose.yml          core (aurral + beets) and optional profiles
├── docker-compose.host.yml     Linux overlay for host networking
├── .env.example                every path/port/identity setting
├── beetsd/beetsd.sh            the live Beets worker (import, gap-fill, upkeep)
├── beets-config/config.yaml.example   beets settings without any secrets
└── platforms/                  Fedora, Debian/Ubuntu, macOS notes
```

## What is pre-wired for you

| Piece | State out of the box |
|---|---|
| Metadata providers | Deezer (keyless), Cover Art Archive, lyrics (LRCLIB), MusicBrainz. Lookups fan out across every enabled provider. |
| Beets | Runs as a live worker container; Aurral reads the same library.db. |
| Soulseek (slskd) | Supervised inside the Aurral container (`AURRAL_DESKTOP=1`). |
| Android app | Renders the server UI; every server feature appears automatically. |

## What each person must supply

These are personal accounts or secrets - they can never be shipped.

| Service | What you need | Where it goes |
|---|---|---|
| Discogs | Personal access token | Settings > Metadata Providers |
| AcoustID | Application API key (free) | Settings > Metadata Providers |
| Spotify | Client ID + secret (optional) | Settings > Metadata Providers |
| Last.fm | API key (optional) | Settings > Metadata Providers |
| qBittorrent | Web UI URL + username/password | Settings > Downloads |
| Deezer downloads | Deezer ARL (browser cookie) | deemix web UI (:6595) |
| Tidal downloads | Tidal token | tidarr web UI (:8484) |
| Usenet | Provider + indexer accounts | Settings > Downloads, NZBGet UI |
| Tailscale (optional) | Your own tailnet login | system Tailscale, or embedded tsnet later |

Without them the server still runs: the keyless providers answer and the
features needing keys stay disabled until entered in the app.

## Sharing beyond the tailnet (Funnel or a domain)

Tailscale **Serve** already gives the server a private HTTPS name
(`https://<machine>.<tailnet>.ts.net`, tailnet members only). To let people
without Tailscale reach it, either enable **Funnel** for that name or put a
domain in front (a Cloudflare Tunnel works well).

> **Warning before exposing the server publicly**: anyone who finds the
> address can reach the sign-in page, attempt passwords or submit account
> requests. Use a strong unique admin password, keep account approval on,
> prefer an extra auth layer (Cloudflare Access, basic auth) when possible,
> and turn the exposure off when you no longer need it. The address is not
> secret - certificate transparency logs publish it.

The Android app asks for confirmation before connecting to a public address.
