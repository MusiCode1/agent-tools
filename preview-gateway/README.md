# Preview gateway

One dedicated Caddy process serves HTTPS previews for several projects. Each
hostname is mapped to a loopback application port. The tunnel terminates HTTPS
and forwards requests to the Caddy listener with the original public hostname.
Caddy exchanges the token from the link for a host-scoped cookie and authorizes
application HTTP traffic, event streams, and WebSocket upgrades.

## Run a gateway

Use Bun and Caddy 2.11.2 or newer. Start this as a separate process, with a
separate listener and Unix admin socket. The socket must be in a private
directory accessible to the user who runs the registration command.

```bash
preview_dir="$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/preview-caddy.XXXXXX")"
export PREVIEW_CADDY_ADMIN="$preview_dir/admin.sock"
preview() { bun /path/to/agent-tools/preview-gateway/preview.ts "$@"; }

preview config --listen-port 4311 > "$preview_dir/caddy.json"
caddy validate --config "$preview_dir/caddy.json"
caddy run --config "$preview_dir/caddy.json"
```

Run the long-lived process with the project's usual supervisor. Point the HTTPS
tunnel at port 4311, and keep the application itself reachable only locally.
Give every simultaneous preview a different public hostname. The admin socket
has mode `0600`. Registration is local, and automatic config persistence is
disabled because active configurations contain credentials.

## Register and remove a preview

The project starts its own application build and picks a different loopback
port for it. In the shell running the commands below, set
`PREVIEW_CADDY_ADMIN` to the same socket used when starting Caddy.

```bash
preview add --host preview.example --port 4310 --ttl 45m --link-file "$preview_dir/access.url"
preview remove --id "$preview_id"
```

`add` outputs JSON with `id` and `expiresAt`. It creates a new `0600` file
containing the complete access link. Read that file only to deliver the link
privately. The path must not already exist. If saving the link fails, the CLI
attempts to remove the new route. The supported TTL is 1 second to 24 hours.

`remove` accepts the ID returned by `add`. Removing the same ID again is safe,
including after a new preview reuses the hostname. Caddy rejects new requests
at the deadline, independently of cleanup. The project supervisor should
schedule removal and stop the owned application at that deadline. Stopping
the application closes its existing WebSocket connections and event streams.
Each proxy route uses a 25-hour `stream_close_delay` to preserve existing
connections when an unrelated route changes.

## Verify

Run `bun test preview-gateway/gateway.test.ts` from the repository root. The
integration suite starts a real Caddy process and disposable applications on
loopback. Set `CADDY_BIN` to select a particular local Caddy executable.
