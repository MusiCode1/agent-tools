# Native ask-web

Build the HTTP server with Bun 1.5 and the Recoll worker with the development
headers that match the deployment's version of Recoll.

```sh
mkdir -p .build
ask-ts/server/build.sh "$PWD/.build/ask-web"
make -C ask-ts/recoll-worker OUTPUT="$PWD/.build/ask-recoll-worker"
```

Set `BUN` to choose the compiler. The build uses ahead-of-time compilation
and runtime trimming. Deploy both executables and the existing
`ask-web/static` directory. The runtime needs librecoll, Git for indexed
documents, and wacli for live WhatsApp reads.

| Environment variable | Purpose |
|---|---|
| `ASK_WEB_CONFIG` | Server JSON configuration |
| `ASK_WEB_STATE` | Directory for the device signing key and pairing state |
| `ASK_WEB_STATIC` | Existing ask-web static directory |
| `ASK_RECOLL_WORKER` | Recoll worker executable, defaults to a file beside the server executable |
| `SESSIONS_DB_URL` | Read-only SQLite file URL or libSQL service URL |
| `SESSIONS_DB_HOST` | Optional virtual host for the sessions service |
| `SESSIONS_DB_AUTH_TOKEN_FILE` | Bearer token file for the sessions service |

Start with `ask-web serve`. The `ask-web pair` and `ask-web token FILE`
commands use the existing device and client credential formats. The native
server executes CLI requests in TypeScript with the authenticated client's
source scope. Existing configurations may retain the legacy `ask` entry.

The server allows eight active API requests and uses two persistent native
Recoll workers. A worker holds the generation's shared reader lock across
the entire search. A stuck worker is terminated after eight seconds and
replaced on the next request. The engine can return the original hits if a
later expansion or enrichment step times out.

Run the compiled HTTP contract suite from the repository root. The fixture
entry point supplies a local JWKS and deterministic API responses for
policy and projection tests. The production binary covers native sessions
and real Recoll generation changes.

```sh
bun build --compile --aot --trim ask-ts/server/fixtures/contract-entry.ts --outfile .build/contract-server
ASK_RECOLL_WORKER="$PWD/.build/ask-recoll-worker" \
  python3 ask-ts/server/test_server.py .build/ask-web .build/contract-server
```
