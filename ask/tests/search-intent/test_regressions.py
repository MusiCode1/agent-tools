#!/usr/bin/env python3
"""Intended contracts: failures on the old CLI are useful baseline evidence."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from fixture import create
from benchmark import DEFAULT_ASK, run

class SearchIntentContracts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix='ask-intent-contract-')
        cls.env = create(cls.tmp.name)
        cls.cases = json.loads((Path(__file__).parent/'expectations.json').read_text(encoding='utf-8'))
    @classmethod
    def tearDownClass(cls): cls.tmp.cleanup()
    def test_exact_filename_keeps_distinct_documents(self):
        p = subprocess.run(['/usr/bin/python3',str(DEFAULT_ASK),'saffron','--knowledge','--json','-n','20'],env=self.env,capture_output=True,text=True)
        self.assertEqual(p.returncode,0,p.stderr)
        hits = json.loads(p.stdout)['results'][0]['hits']
        paths = [h['path'] for h in hits]
        self.assertTrue(any(x.endswith('repo-a/README.md') for x in paths), paths)
        self.assertTrue(any(x.endswith('repo-b/README.md') for x in paths), paths)
    def test_howto_finds_current_procedure(self):
        case = self.cases[0]; result = run(DEFAULT_ASK,self.env,case,True)
        self.assertEqual(result['exit'],0,result['stderr'])
        self.assertIsNotNone(result['rank'],result)
        self.assertLessEqual(result['rank'],3)
        self.assertFalse(result['forbidden'],result)
    def test_sessions_searches_real_fts(self):
        case = next(c for c in self.cases if c['intent']=='sessions')
        result = run(DEFAULT_ASK,self.env,case,True)
        self.assertEqual(result['exit'],0,result)
        self.assertEqual(result['rank'],1,result)

if __name__ == '__main__': unittest.main()
