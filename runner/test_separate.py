"""Offline checks for guitar separation with a stand-in six-source model."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).with_name("engine")))
import separate

SOURCES = ["drums", "bass", "other", "vocals", "guitar", "piano"]


class StandIn(torch.nn.Module):
    """Returns the mix scaled per source, so the guitar stem is predictable."""
    samplerate = separate.SAMPLE_RATE
    audio_channels = 2
    segment = 2.0
    sources = SOURCES

    def __init__(self, guitar=.5):
        super().__init__()
        self.gains = torch.tensor([.1, .1, .1, .2, guitar, 0.])

    def forward(self, mix):
        return self.gains[None, :, None, None] * mix[:, None]


class SeparationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.video = self.root / "performance.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=8:duration=5",
                        "-f", "lavfi", "-i", "sine=frequency=220:duration=5", "-c:v", "libx264", "-c:a", "aac",
                        "-shortest", str(self.video)], check=True)
        self.loads = 0

    def loader(self, guitar=.5):
        def load():
            self.loads += 1
            return StandIn(guitar)
        return load

    def test_writes_the_guitar_stem_on_the_mix_clock_and_reuses_it(self):
        stem, report = separate.isolate_guitar(self.video, self.root, self.loader())
        mix = separate.read_mix(self.video)
        import soundfile as sf
        audio, rate = sf.read(stem, always_2d=True)
        self.assertEqual(rate, separate.SAMPLE_RATE)
        self.assertEqual(audio.shape, (mix.shape[1], 1))
        # The stand-in returns half the normalized mix. Undoing the normalization keeps the clock.
        self.assertGreater(np.corrcoef(audio[:, 0], mix.mean(0))[0, 1], .999)
        self.assertAlmostEqual(report["guitarShare"], .5, places=2)
        self.assertEqual(report["model"], "htdemucs_6s")
        self.assertEqual(set(report["stemShares"]), set(SOURCES))
        self.assertEqual(separate.isolate_guitar(self.video, self.root, self.loader())[0], stem)
        self.assertEqual(self.loads, 1)

    def test_a_song_without_guitar_stops_before_detection(self):
        for _ in range(2):
            with self.assertRaises(separate.NoGuitar):
                separate.isolate_guitar(self.video, self.root, self.loader(guitar=0.))
        self.assertEqual(self.loads, 1)
        self.assertEqual(list(self.root.glob("guitar-*.wav")), [])
        report = json.loads(next(self.root.glob("guitar-*.json")).read_text())
        self.assertEqual(report["guitarShare"], 0)

    def test_long_songs_are_separated_in_overlapping_chunks_without_seams(self):
        mix = separate.read_mix(self.video)
        whole = np.concatenate(list(separate.split(StandIn(), mix)), axis=-1)
        chunked = list(separate.split(StandIn(), mix, chunk_seconds=1.5, overlap_seconds=.25))
        self.assertEqual(len(chunked), 4)
        joined = np.concatenate(chunked, axis=-1)
        self.assertEqual(joined.shape, (len(SOURCES), 2, mix.shape[1]))
        np.testing.assert_allclose(joined, whole, atol=1e-5)
        self.assertEqual(separate.chunk_starts(10, 4, 3), [0, 3, 6])
        self.assertEqual(separate.chunk_starts(4, 4, 3), [0])

    def test_checkpoint_full_hash_is_checked(self):
        path = self.root / separate.CHECKPOINT
        path.write_bytes(b"not a checkpoint")
        with self.assertRaises(ValueError):
            separate.verify(path)
        self.assertTrue(separate.CHECKPOINT_SHA256.startswith(separate.CHECKPOINT.rsplit("-", 1)[1].split(".")[0]))
        self.assertEqual(len(separate.CHECKPOINT_SHA256), 64)


if __name__ == "__main__":
    unittest.main()
