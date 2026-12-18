# macOS (Docker Desktop / OrbStack)

Containers run in a Linux VM here, so a few things differ.

```sh
cd deploy
cp .env.example .env
docker compose up -d
```

- **No host networking**: do not use `docker-compose.host.yml`. Keep the
  published port 3001 and reach the server at http://localhost:3001.
- **Paths**: Docker Desktop only shares some folders. Put the music library
  under your home directory (e.g. `/Users/you/Music`) or add it under
  Settings > Resources > File sharing, then set `MUSIC_DIR`.
- **PUID/PGID**: ownership is handled by the VM; leave the defaults.
- **Performance**: keep `CONFIG_DIR`, `DATA_DIR` and the music inside shared
  folders; osxfs/virtiofs is slow on huge trees, OrbStack is faster.
- **Apple Silicon**: the image builds for arm64 normally; the deemix and
  tidarr images may only be amd64 - Docker Desktop will emulate them.
- SELinux options are ignored on macOS; that is expected.

The Android app connects to the same server; nothing changes there.
