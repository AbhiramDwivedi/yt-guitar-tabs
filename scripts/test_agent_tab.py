"""Exercise the local CLI with real media and exports, substituting only detector results."""
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import guitarpro
import pretty_midi

spec = importlib.util.spec_from_file_location("agent_tab", Path(__file__).with_name("agent-tab.py"))
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
HEADER = "start,string,fret,end\n"


class AgentTabTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.job = root / "job"
        self.enterContext(patch.dict(os.environ, {"OPENROUTER_API_KEY": "unused"}))
        network = self.enterContext(patch("requests.sessions.Session.request",
                                         side_effect=AssertionError("unexpected provider request")))
        self.addCleanup(network.assert_not_called)
        self.detect = self.enterContext(patch.object(cli.generate, "detect", return_value=[
            dict(start=.1, end=.5, pitch=52, velocity=85, strength=.67)]))
        self.basic = self.enterContext(patch.object(cli.generate, "detect_raw", return_value=[
            dict(start=.2, end=.6, pitch=64, strength=.3, onset=.5, kept=False)]))

    def invoke(self, *args):
        with redirect_stdout(io.StringIO()) as out:
            cli.main(list(map(str, args)))
        return json.loads(out.getvalue())

    def reject(self, message, *args):
        with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
            self.invoke(*args)
        self.assertIn(message, err.getvalue())

    def test_draft_never_runs_basic_pitch_or_reuses_another_job(self):
        args = ("prepare", "practice001", "--output", self.job, "--start", "2")
        result = self.invoke(*args)
        self.assertNotIn("OPENROUTER_API_KEY", os.environ)
        self.assertEqual(result["status"], "complete")
        final = Path(result["final"])
        self.assertEqual(cli.read(final / "notes.json")["sourceStartSeconds"], 2)
        self.assertIn("start of this passage", (final / "tab.txt").read_text())
        self.assertEqual(self.invoke(*args), result)
        self.reject("same prepare", *args, "--review")
        self.reject("nonnegative", *args[:-1], "-1")
        self.reject("No pending", "accept", self.job, "answer.csv")
        self.detect.assert_called_once()
        self.basic.assert_not_called()

    def test_invalid_answers_and_missing_detector_keep_draft_and_progress(self):
        args = ("prepare", "practice001", "--output", self.job, "--review")
        self.basic.side_effect = OSError("unavailable")
        self.reject("GAPS exports", *args)
        draft = self.job / "work/tab.txt"
        original = draft.read_text()
        self.basic.side_effect = None
        packet = self.invoke(*args)
        self.detect.assert_called_once()
        self.reject("incomplete", "finish", self.job)
        answer = Path(packet["csv"])
        for rows, error in (("", "empty score"), ("0,7,0,1", "Invalid note"),
                            ("0,1,1,1\n0.5,1,0,1", "Overlapping")):
            answer.write_text(HEADER + rows)
            self.reject(error, "accept", self.job, answer)
        self.assertEqual(self.invoke("next", self.job), packet)
        answer.write_text(HEADER + "0,1,0,1")
        recheck = self.invoke("accept", self.job, answer)
        self.reject("Expected", "accept", self.job, answer)
        self.assertEqual(self.invoke("next", self.job), recheck)
        self.assertEqual(original, draft.read_text())
        self.assertFalse((self.job / "final").exists())

    def test_full_review_carries_positions_and_merges_window_boundary(self):
        video = self.job.parent / "test.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=8:d=16",
                        "-f", "lavfi", "-i", "sine=frequency=220:duration=16", "-c:v", "libx264",
                        "-c:a", "aac", str(video)], check=True)
        with patch("media.library_source", return_value=(video, "Test", "Fixture")), \
             patch.object(cli.generate, "library_song", return_value={"stringCount": 7}):
            result = self.invoke("prepare", "practice001", "--output", self.job, "--full", "--review")
        for i, row in enumerate(("14.990,7,1,15.800", "14.990,7,2,15.800", "0,7,3,1", "0,7,4,1")):
            self.assertEqual(result["status"], "review")
            prompt = Path(result["prompt"]).read_text()
            self.assertTrue(Path(result["audio"]).read_bytes().startswith(b"RIFF"))
            self.assertTrue(Path(result["frames"][0]).read_bytes().startswith(b"\xff\xd8"))
            if i == 0:
                self.assertIn("64,,,0.200,0.600,0.30,0.50,0", prompt)
            if i == 1:
                self.assertIn(HEADER + "14.990,7,1,15.800", prompt)
            if i == 2:
                self.assertIn("[(7, 2)]", prompt)
            answer = Path(result["csv"])
            answer.write_text(HEADER + row)
            result = self.invoke("accept", self.job, answer)
        self.assertEqual(result["status"], "complete")
        self.assertEqual(self.invoke("finish", self.job), result)
        final = Path(result["final"])
        score = cli.read(final / "notes.json")
        self.assertEqual(score["agentReviewPasses"], 4)
        self.assertEqual([e["time"] for e in score["events"]], [14.99, 15])
        self.assertEqual(score["events"][0]["notes"][0]["end"], 15)
        self.assertIn("B1  |2", (final / "tab.txt").read_text())
        tracks = guitarpro.parse(final / "tab.gp5").tracks
        self.assertEqual([s.value for s in tracks[0].strings], [64, 59, 55, 50, 45, 40, 35])
        midi = pretty_midi.PrettyMIDI(str(final / "performance.mid"))
        self.assertEqual([note.pitch for note in midi.instruments[0].notes], [37, 39])
        self.basic.assert_called_once()


if __name__ == "__main__":
    unittest.main()
