# ask-ts

Native TypeScript + C++ implementation of [`ask`](../ask/) and [`ask-web`](../ask-web/) with zero Python processes at query time:

- **`client/`** — remote CLI client compiled to a static `musl` binary with `scriptc 0.6.0` (works on any Linux distribution).
- **`server/` + `engine/`** — HTTP server and search engine (`knowledge`, `diary`, `sessions`, `comms`) compiled with `Bun 1.5.0 --compile --aot --trim`.
- **`recoll-worker/`** — persistent C++ NDJSON worker linked against `librecoll` / `libxapian`.

## Quick install from Releases (Linux)

### Server (recommended: Zero-Python Docker image, `linux/amd64` + `linux/arm64`)

The container image bundles `ask-web-bun`, `ask-recoll-worker`, `librecoll39`, `git`, `wacli`, and `ask-web/static` with no `python3` installed, so it works identically on any Linux distribution:

```bash
docker pull ghcr.io/musicode1/ask-web:latest
```

Mount your configuration (`ASK_WEB_CONFIG`), device state directory (`ASK_WEB_STATE`), and read-only indexes, then run the default entrypoint (`/usr/local/bin/ask-web-bun serve`). See [`server/README.md`](server/README.md) for all environment variables.

### Remote CLI client (`ask-client`, static `musl` — any Linux distro)

Download the tarball matching your architecture (`x64` or `arm64`) from [GitHub Releases](https://github.com/MusiCode1/agent-tools/releases), verify against `SHA256SUMS.txt`, and install into `PATH`:

```bash
TAG="ask-ts-v0.1.0"
ARCH="x64" # or arm64
curl -fsSLO "https://github.com/MusiCode1/agent-tools/releases/download/${TAG}/ask-client-linux-${ARCH}-musl.tar.gz"
curl -fsSLO "https://github.com/MusiCode1/agent-tools/releases/download/${TAG}/SHA256SUMS.txt"
grep "ask-client-linux-${ARCH}-musl.tar.gz" SHA256SUMS.txt | sha256sum -c -
tar -xzf "ask-client-linux-${ARCH}-musl.tar.gz" -C ~/.local/bin ask-client
```

Set `ASK_REMOTE` (server URL) and `ASK_REMOTE_TOKEN_FILE` (readable token file, `0600`) and run `ask-client` with the same arguments as `ask`.

### Bare-metal server tarballs

GitHub Releases also include `ask-web-bun-linux-{x64,arm64}.tar.gz` (`GLIBC_2.17+`) and `ask-recoll-worker-linux-{x64,arm64}-debian13.tar.gz` (linked against Debian 13 `librecoll.so.39`). On distributions with a different `librecoll` SONAME, either use the GHCR Docker image or compile the worker locally:

```bash
make -C ask-ts/recoll-worker
```

## Build from source

Build the Zero-Python Docker image locally from the repository root:

```bash
docker build -f ask-ts/Dockerfile -t ask-web:local .
```

Per-component source build instructions and test suites:
- [`client/README.md`](client/README.md)
- [`recoll-worker/README.md`](recoll-worker/README.md)
- [`server/README.md`](server/README.md)
