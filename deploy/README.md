# Aurral fork - bundled deployment

One compose file that brings up the Aurral fork with everything it can
pre-wire, and leaves each person to plug in only their own accounts. The
Android app (`packaging/android/`) is a separate artifact that points back at
this server - install it, type the server's address, done.

## Quick start

```sh
cd deploy
cp .env.example .env          # adjust MUSIC_DIR and the ports
docker compose up -d         # or: podman compose up -d
```

Open http://localhost:3001, finish onboarding, then connect the phone app
(see below). Optional services start only when you ask for them:
`docker compose --profile deemix up -d`, `--profile tidal`, `--profile usenet`.

The image is built from this repository:

```sh
cd ..                        # repository root
podman build -t localhost/aurral-fork:latest .
```

## What is pre-wired for you

| Piece | State out of the box |
|---|---|
| Metadata providers | Deezer (keyless), Cover Art Archive, lyrics (LRCLIB), MusicBrainz. All lookups fan out across every enabled provider. |
| Beets | Runs as a live worker container; Aurral reads the same library.db. |
| Soulseek (slskd) | Supervised inside the Aurral container (`AURRAL_DESKTOP=1`) - no extra container. |
| Android app | Renders this server's UI; all server features appear automatically. |

## What each person must supply

Nothing below can be shipped in a public package - they are personal accounts
or secrets.

| Service | What you need | Where it goes |
|---|---|---|
| Discogs | Personal access token | Settings > Metadata Providers > Discogs |
| AcoustID | Application API key (free) | Settings > Metadata Providers > AcoustID |
| Spotify | Client ID + secret (optional) | Settings > Metadata Providers > Spotify |
| Last.fm | API key (optional) | Settings > Metadata Providers > Last.fm |
| qBittorrent | Web UI URL + username/password | Settings > Downloads |
| Deezer downloads | Deezer ARL (browser cookie) | deemix web UI on :6595 |
| Tidal downloads | Tidal token | tidarr web UI on :8484 |
| Usenet | Provider/server + indexer accounts | Settings > Downloads, NZBGet UI |
| Tailscale (optional) | Your own tailnet login | system Tailscale, or embedded tsnet when available |

Metadata lookups keep working without these extras: the keyless providers
answer, and the ones needing keys stay disabled until entered.

## The Android app

The app is a native shell for this server, built from
`packaging/android/` (see its `README.md` and `TECHNICAL.md`). It is an
**unofficial client** of the Aurral fork - install it, enter the server
address (tailnet, LAN or domain), sign in on the server's own page.
Account requests from the app are approved by an admin under
Settings > Users.

## Notes

- Host networking is used so local qBittorrent/Plex stay reachable. Behind a
  firewall or on a remote host, switch to `ports:` in the compose file.
- For a public address put a TLS reverse proxy in front; the app also speaks
  plain HTTP on a private/tailnet address so a fresh install works.
- The Android app project lives in this same repository so the code that is
  shipped is the code that is published.
