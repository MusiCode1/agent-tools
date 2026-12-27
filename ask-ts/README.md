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
ARCH="x64" # or arm64
curl -fsSLO "https://github.com/MusiCode1/agent-tools/releases/latest/download/ask-client-linux-${ARCH}-musl.tar.gz"
curl -fsSLO "https://github.com/MusiCode1/agent-tools/releases/latest/download/SHA256SUMS.txt"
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

## Development checks

Use Node 22.14 or newer in the 22.x line, Bun 1.5.0 and Python 3 for the synthetic
worker. Run the following in `ask-ts` in a trusted checkout.

```sh
npm ci --ignore-scripts
npm run hooks:install
npm run check
```

The installer sets the repository-local Git hooks path for all linked worktrees.
It refuses another hooks directory or active hooks. Each worktree needs matching
dependencies before committing or pushing ASK changes. To remove this installation
only, check that `git config --local core.hooksPath` is `ask-ts/quality/hooks` and
run `git config --local --unset core.hooksPath`. The checks also track the Python
reference CLI and its shared test fixtures, which the parity suites use.

- TypeScript and ESLint use the checked-in editor configurations. Run
  `npm run typecheck` and `npm run lint` for direct diagnostics.
- The commit hook checks the staged snapshot. It lints changed sources, checks
  runtime edges and runs core contracts for engine or policy edits.
- The push hook checks the outgoing revision of each affected branch or release tag.
  `npm run check` repeats the full lint, type, scope, graph and focused test checks.
  The text helpers can import only the declared entity table. Runtime code cannot import test or tool code.
- CI runs `npm run quality:ci` from a clean checkout before native verification.
  It also checks targeted mutations and uploads the evidence for 14 days.

Knip compares full and production graphs separately against [the initial inventory](quality/baseline.json).
The original exports are used locally, including the server entry invoked by
a contract fixture. The two default config exports are consumed by the tools.
New and removed entries are listed by path, kind and symbol. These are review
signals. Missing scope, failed tools, boundary violations and failed tests block
the check. Investigate external consumers and dynamic imports before removing a
symbol. Review changes to roots, fixtures, baselines, build files and checks
alongside the code. No command updates the baseline automatically.
The synthetic selection tests import RecollDoc, so its export remains in the
production inventory only. These tests run without an index and check which
documents reach detail collection, including history, metadata failures and
runbook priority. They also check partial results from the engine through
the technical search endpoint and the source of each freshness warning.

### On-demand semantic review

From a clean checkout run `npm run review`. Optionally set `ASK_BASE` to a full
comparison commit SHA. Give the reviewer `.quality-output/review.json`
and source at the recorded revision. The packet includes the Git inventory,
runtime imports, both Knip reports, changed controls and Istanbul branch counts
from the focused synthetic engine tests. Unloaded files have zero observed hits.
Native, client and HTTP integration coverage is separate. The packet contains no
user search results. The command uses local tools and does not contact a model.

Trace each decision from CLI or server entry to observable output. Check for
duplicate policy, discarded results, unnecessary forwarding, unreachable branches,
stale parallel implementations, missed files after moves and tests that still pass
with a broken decision. Separate confirmed behavior from suspected gaps. For each
finding give file and line, call path, counterexample, expected and actual effects,
a control case and a regression test. Keep reviewer judgments advisory.
