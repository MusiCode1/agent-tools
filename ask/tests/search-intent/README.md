# Synthetic search-intent checks

These tools create a temporary Recoll index and SQLite FTS5 database containing only synthetic data. They do not read live indexes, sessions or personal sources. Expectations remain in this directory, outside the indexed temporary `corpus/`. The isolated runtime and XDG configuration prevent Recoll from using the user's runtime state. HTML fixtures use native Recoll metadata; they do not exercise the production Markdown extractor or its configuration. Run the separate extractor integration tests for that contract.

Requirements: `/usr/bin/python3` with the Recoll Python bindings and SQLite FTS5, plus `recollindex` and `recollq`. Missing dependencies are errors, never skips. Run from the repository root:

```bash
/usr/bin/python3 -B ask/tests/search-intent/test_regressions.py
/usr/bin/python3 -B ask/tests/search-intent/benchmark.py --ask "$PWD/ask/ask" --repeat 2 --output /tmp/ask-intent-results.json
```

Run the benchmark on the designated runner via `heavy-run`, from the checkout being measured. Preserve outputs for the same fixture and identical repetition count across revisions. The first execution is not an OS cold-cache measurement; do not label it as such. Warm figures represent subsequent executions in the same fixture; neither proves cold-start latency. The benchmark reports ranks, errors, forbidden results, output bytes and Unicode characters separately, and per-intent top-1/3/5 and latency summaries. Rank is evaluated against exact synthetic path suffixes or session IDs. Failed commands and backend errors are tracked separately from rank misses; a process that fails cannot be treated as a valid quality miss. Forbidden targets are counted if returned anywhere in the eight results, a deliberately strict diagnostic to review against each intent's actual scope.

`test_regressions.py` encodes intended behavior: the old CLI is expected to fail the distinct README and `--howto` assertions. The FTS check should pass on the old CLI. The benchmark runs both default mode and explicit intent mode. On old versions unsupported flags produce errors and do not supply a meaningful old intent-mode quality score; compare old and new default mode, and separately evaluate intent-mode acceptance. The fixed 24 cases are three per intent; do not silently change their expected identities between baselines.
