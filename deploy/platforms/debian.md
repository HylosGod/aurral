# Debian / Ubuntu (docker or podman)

Docker with bridge networking is the default path here.

```sh
cd deploy
cp .env.example .env
docker compose up -d
```

- **Networking**: bridge + published port 3001 works out of the box. Add
  the host overlay (`-f docker-compose.host.yml`) only if the server must
  reach services on 127.0.0.1 of the host (local qBittorrent, Plex).
- **PUID/PGID**: set them to your user (`id -u`, `id -g`) when using Docker,
  so downloaded files stay yours.
- **Music path**: point `MUSIC_DIR` at your real library
  (e.g. `/mnt/media/Music`).
- Build the image once: `docker build -t localhost/aurral-fork:latest .`
  from the repository root.
- If you use Podman instead, follow the Fedora notes for SELinux only when
  your system enforces it.
