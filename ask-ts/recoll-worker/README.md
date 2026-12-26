# Recoll worker

Build the read-only subprocess with a C++17 compiler, the Recoll development
headers matching the installed runtime, Xapian headers, and nlohmann/json.
On Debian these are provided by `g++`, `librecoll39-dev`, `libxapian-dev`, and
`nlohmann-json3-dev`. Use `make` or set `OUTPUT` to an absolute output path.

Each UTF-8 input line is a JSON object with `op` and `confdir`. Each reply
is one flushed JSON line with `ok` and either the operation result or
an `error` string. The worker keeps one read-only index open. With
`resolve_generation: true`, it holds the shared reader lock while resolving
the active generation and serving the request. The configuration directory
must be trusted by the process running the worker.

| Operation | Inputs beyond `confdir` | Reply fields |
|---|---|---|
| `open` | | Resolved `confdir` |
| `query` | `expr`, `stemming` (0 or 1), `limit`, `scan_cap`, `fields`, `with_snippets`, `ctxwords`, `maxoccs` | `total`, `docs`, optional parallel `snippets` |
| `xquery` | `expr`, `stemming` | `xquery` |
| `snippets` | `expr`, `stemming`, zero-based `rank`, `ctxwords`, `maxoccs` | `snippets` |
| `term_match` | `pattern`, `maxlen` (defaults to 32) | `terms` |

Document projections use Recoll field names and represent missing values
with null. Snippet entries preserve the Python binding's numeric position,
matched term and HTML-escaped text.

With `python3-recoll` and `recollindex` installed, run the contract tests with
`/usr/bin/python3 test_recoll_worker.py ./ask-recoll-worker`.
