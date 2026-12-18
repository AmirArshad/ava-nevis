import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scripts.benchmarks import score_transcriptions as scorer

SCRIPT = scorer.__file__


class ScorerTests(unittest.TestCase):
    def test_normalization_persian_and_unicode(self):
        self.assertEqual(scorer.normalize("  كِتاب\u200cها، يَك ١۲!  Café  "),
                         "کتابها یک 12 café")
        self.assertEqual(scorer.normalize("CAFE\u0301 ـ"), "café")

    def test_micro_aggregation_and_empty_hypothesis(self):
        rows = [dict(reference="one two", hypothesis="one three"),
                dict(reference="a", hypothesis="")]
        result = scorer.score(json.dumps(row) for row in rows)
        self.assertEqual(result["utterances"], 2)
        self.assertEqual(result["empty_hypotheses"], 1)
        self.assertEqual((result["word_errors"], result["reference_words"]), (2, 3))
        self.assertAlmostEqual(result["wer"], 2 / 3)
        self.assertEqual((result["character_errors"], result["reference_characters"]), (5, 7))
        self.assertAlmostEqual(result["cer"], 5 / 7)

    def test_empty_reference_and_insertions(self):
        result = scorer.score(['{"reference":"", "hypothesis":"abc"}'])
        self.assertIsNone(result["wer"])
        self.assertIsNone(result["cer"])
        self.assertEqual((result["word_errors"], result["character_errors"]), (1, 3))

    def test_invalid_records_identify_line_without_text(self):
        for bad in ('not json secret', '{"reference": 1, "hypothesis": "secret"}', ''):
            with self.subTest(bad=bad), self.assertRaises(ValueError) as error:
                scorer.score(['{"reference":"x","hypothesis":"y"}', bad])
            self.assertIn("line 2", str(error.exception))
            self.assertNotIn("secret", str(error.exception))

    def test_cli_utf8_and_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "pairs.jsonl"
            path.write_text('{"reference":"سلام", "hypothesis":"سلام"}\n', encoding="utf-8-sig")
            run = subprocess.run([sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(json.loads(run.stdout)["wer"], 0)
            path.write_bytes(b'\xff')
            run = subprocess.run([sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True)
            self.assertNotEqual(run.returncode, 0)
            self.assertEqual(run.stdout, "")


if __name__ == "__main__":
    unittest.main()
