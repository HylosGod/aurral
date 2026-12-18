# Fedora (SELinux, podman)

Fedora default is rootless Podman, and that is what this package is tuned for.

```sh
cd deploy
cp .env.example .env
podman compose -f docker-compose.yml -f docker-compose.host.yml up -d
```

- **SELinux**: the compose file sets `security_opt: label=disable` on bind
  mounts, the same as Plex/Lidarr do, so the music tree is never relabeled.
  Alternative: add `:z` to each volume instead.
- **Rootless networking**: if containers lose outbound access on a bridge
  network, use pasta networking (`podman run --network pasta`) or the host
  overlay above. Host networking is the simplest fix on Fedora.
- **PUID/PGID**: rootless podman maps container root to your user. Keep the
  defaults (0/0) - setting 1000 maps to a subuid and breaks library writes.
- The image is built with `podman build -t localhost/aurral-fork:latest .`
  from the repository root.
