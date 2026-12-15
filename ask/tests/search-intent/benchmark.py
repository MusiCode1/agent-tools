#!/usr/bin/env python3
"""Run pinned quality cases on an isolated synthetic index. Requires /usr/bin/python3 + Recoll."""
import argparse
import collections
import json
from pathlib import Path
import statistics
import subprocess
import tempfile
import time
from fixture import create

HERE = Path(__file__).resolve().parent
DEFAULT_ASK = HERE.parents[1] / 'ask'


def percentile(values, p):
    ordered = sorted(values)
    return ordered[max(0, __import__('math').ceil(len(ordered)*p)-1)]


def run(ask, env, case, explicit):
    args = ['/usr/bin/python3', str(ask), case['query'], '--json', '-n', '8']
    if explicit:
        args.append('--' + case['intent'])
    start = time.perf_counter()
    proc = subprocess.run(args, env=env, capture_output=True)
    elapsed = (time.perf_counter()-start)*1000
    try:
        obj = json.loads(proc.stdout)
        hits = [h.get('path', h.get('session', '')) for group in obj.get('results', []) for h in group.get('hits', [])]
        errors = [g.get('error_code') for g in obj.get('results', []) if g.get('error_code')]
    except (ValueError, AttributeError, TypeError):
        hits, errors = [], ['invalid_or_missing_json']
    rank = next((i for i,h in enumerate(hits, 1) if h.endswith(case['expected'])), None)
    forbidden = [p for p in case['forbidden'] if any(h.endswith(p) for h in hits)]
    return dict(exit=proc.returncode, ms=elapsed, bytes=len(proc.stdout), chars=len(proc.stdout.decode('utf-8', errors='replace')), rank=rank, forbidden=forbidden, errors=errors, stderr=proc.stderr.decode('utf-8',errors='replace')[:300])


def main():
    p = argparse.ArgumentParser(); p.add_argument('--ask', type=Path, default=DEFAULT_ASK); p.add_argument('--repeat', type=int, default=2); p.add_argument('--output', type=Path)
    args = p.parse_args()
    if args.repeat < 2: p.error('--repeat must be >= 2')
    cases = json.loads((HERE/'expectations.json').read_text(encoding='utf-8'))
    with tempfile.TemporaryDirectory(prefix='ask-intent-') as tmp:
        env = create(tmp)
        records = []
        for explicit in (False, True):
            for case in cases:
                for iteration in range(args.repeat):
                    records.append(dict(intent=case['intent'], query=case['query'], expected=case['expected'], mode='intent' if explicit else 'default', iteration=iteration, **run(args.ask.resolve(),env,case,explicit)))
    summaries = {}
    for mode in ('default','intent'):
        summaries[mode] = {}
        for intent in sorted({c['intent'] for c in cases}):
            rows = [r for r in records if r['mode']==mode and r['intent']==intent]
            first = [r for r in rows if r['iteration']==0]; warm = [r for r in rows if r['iteration']>0]
            summaries[mode][intent] = {'queries':len(first), 'top1':sum(r['rank'] is not None and r['rank']<=1 for r in first), 'top3':sum(r['rank'] is not None and r['rank']<=3 for r in first), 'top5':sum(r['rank'] is not None and r['rank']<=5 for r in first), 'failed':sum(r['exit']!=0 or bool(r['errors']) for r in first), 'forbidden':sum(bool(r['forbidden']) for r in first), 'first_ms_median':statistics.median(r['ms'] for r in first), 'first_ms_p95':percentile([r['ms'] for r in first],.95), 'warm_ms_median':statistics.median(r['ms'] for r in warm), 'warm_ms_p95':percentile([r['ms'] for r in warm],.95), 'median_bytes':statistics.median(r['bytes'] for r in first), 'median_chars':statistics.median(r['chars'] for r in first)}
    result = {'note':'First = first execution per case, not an OS cold-cache measurement. Forbidden means present anywhere in returned hits.', 'summary':summaries,'records':records}
    output = json.dumps(result,ensure_ascii=False,indent=2)
    if args.output: args.output.write_text(output+'\n',encoding='utf-8')
    else: print(output)

if __name__ == '__main__': main()
