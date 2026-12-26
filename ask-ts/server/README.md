# Native ask-web

Build an executable with Bun 1.5 using `./build.sh /path/to/ask-web`. The
script uses ahead-of-time compilation and runtime trimming. Set `BUN` to
choose the compiler executable.

The server uses the existing ask-web JSON configuration. Run it from the
repository root, or set these paths explicitly when deploying the binary.

| Environment variable | Purpose |
|---|---|
| `ASK_WEB_CONFIG` | Server JSON configuration |
| `ASK_WEB_ASK` | Default path to `ask` when omitted from the JSON configuration |
| `ASK_WEB_STATE` | Directory for the device signing key and pairing state |
| `ASK_WEB_STATIC` | Existing ask-web static directory |
| `ASK_WEB_WORKER` | Path to this component's `bridge/ask_warm_worker.py` |
| `ASK_WEB_PYTHON` | Python executable, defaults to `python3` |
| `SESSIONS_DB_URL` | Read-only SQLite file URL or libSQL service URL |
| `SESSIONS_DB_HOST` | Optional virtual host for the sessions service |
| `SESSIONS_DB_AUTH_TOKEN_FILE` | Bearer token file for the sessions service |

Start with `ask-web serve`. The `ask-web pair` and `ask-web token FILE`
commands use the same device and client credential formats as the Python
server. The configured `ask` entry points to the existing Python engine.
The web server allows eight active API requests and reuses up to four Python
workers. Recoll uses a separate warm subprocess per worker so a query timeout
can restart Recoll while leaving its CLI worker available.

To run the binary contract suite, build the test entry point as well. It uses
a local JWKS fixture and a short CLI deadline so those cases can run offline.

```sh
bun build --compile --aot --trim fixtures/contract-entry.ts --outfile /path/to/contract-server
python3 test_server.py /path/to/ask-web /path/to/contract-server
```
