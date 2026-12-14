"""Offline checks for the scoring and mixing in evaluate.py."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import evaluate


class EvaluateTests(unittest.TestCase):
    def test_reads_every_string_of_a_guitarset_label_file(self):
        labels = {"annotations": [
            {"namespace": "note_midi", "data": [{"time": 1.0, "duration": .5, "value": 52.2, "confidence": None}]},
            {"namespace": "pitch_contour", "data": [{"time": 0.0, "duration": 0, "value": {}, "confidence": None}]},
            {"namespace": "note_midi", "data": [{"time": 0.5, "duration": .5, "value": 64.9, "confidence": None}]}]}
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "x.jams"
            path.write_text(json.dumps(labels))
            self.assertEqual(evaluate.jams_notes(path), [(0.5, 65), (1.0, 52)])

    def test_scores_pitch_and_onset(self):
        notes = [(0.0, 60), (1.0, 62)]
        self.assertEqual(evaluate.note_f1([{"start": .02, "pitch": 60}, {"start": 1.0, "pitch": 62}], notes), 1)
        self.assertEqual(evaluate.note_f1([{"start": .2, "pitch": 60}], notes), 0)
        self.assertAlmostEqual(evaluate.note_f1([{"start": 0, "pitch": 60}], notes), 2 / 3)

    def test_mixes_the_guitar_at_the_requested_level(self):
        rng = np.random.default_rng(1)
        guitar, band = rng.normal(size=20_000), rng.normal(size=(2, 20_000)) * .1
        for level in evaluate.LEVELS_DB:
            mix = evaluate.at_level(guitar, band, level)
            self.assertLessEqual(np.abs(mix).max(), 1)
            scale = np.dot(mix[0], guitar) / np.dot(guitar, guitar)
            ratio = evaluate.power(scale * guitar) / evaluate.power(mix[0] - scale * guitar)
            self.assertAlmostEqual(10 * np.log10(ratio), level, delta=.3)

    def test_candidates_include_the_raw_mix(self):
        names = ["drums", "bass", "other", "vocals", "guitar", "piano"]
        sources = np.arange(6 * 2 * 4, dtype=np.float32).reshape(6, 2, 4)
        mix = sources.sum(0)
        candidates = evaluate.strategies(sources, names, mix)
        np.testing.assert_allclose(candidates["mix"], mix.mean(0))
        np.testing.assert_allclose(candidates["guitar stem"], sources[4].mean(0))
        np.testing.assert_allclose(candidates["mix without drums, bass and vocals"],
                                   sources[[2, 4, 5]].sum(0).mean(0))


if __name__ == "__main__":
    unittest.main()
