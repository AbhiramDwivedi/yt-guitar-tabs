"""Offline Astra jobs with synthetic media, detector candidates and OpenRouter receipts."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import guitarpro
import requests

import generate
import astra


HEADER = "start,string,fret,end\n"
FULL = "0.100,7,1,0.800"
RECHECK = "0.100,7,2,0.800\n0.500,2,5,1.000"


def reply(receipt, cost, rows):
    response = requests.Response()
    response.status_code = 200
    response._content = json.dumps({
        "id": receipt, "model": astra.MODEL, "status": "completed", "usage": {"cost": cost},
        "output": [{"type": "reasoning"}, {"type": "message", "content": [
            {"type": "output_text", "text": HEADER + rows}]}],
    }).encode()
    return response


class AstraTests(unittest.TestCase):
    def setUp(self):
        self.job = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.assets = self.job / "assets"
        self.enterContext(patch.dict(os.environ, {"OPENROUTER_API_KEY": "offline"}))
        network = self.enterContext(patch("requests.sessions.Session.request",
                                          side_effect=AssertionError("unexpected network")))
        self.addCleanup(network.assert_not_called)
        self.post = self.enterContext(patch("requests.post"))

    def prepare(self, mode="preview"):
        video = self.job / "synthetic.mp4"
        seconds = 16 if mode == "full" else 4
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                        f"testsrc2=size=64x64:rate=8:duration={seconds}", "-f", "lavfi", "-i",
                        f"sine=frequency=220:duration={seconds}", "-c:v", "libx264", "-c:a", "aac",
                        str(video)], check=True)
        self.enterContext(patch("media.library_source", return_value=(video, "Test", "Fixture")))
        self.enterContext(patch.object(generate, "library_song", return_value={"id":"practice001", "stringCount":7}))
        self.enterContext(patch.object(generate, "detect", return_value=[
            dict(start=.1, end=.8, pitch=35, velocity=90, strength=.8)]))
        self.basic = self.enterContext(patch.object(generate, "detect_raw", return_value=[
            dict(start=.5, end=1., pitch=64, strength=.26, onset=.53, kept=False)]))
        generate.save_json(self.job / "job.json", {
            "videoId": "practice001", "startSeconds": 0 if mode == "full" else 2,
            "mode": mode, "reviewEngine": "astra", "primaryReviewEnabled": True,
        })

    def asset(self, name):
        return json.loads((self.assets / name).read_text())

    def test_catalog_tuning_and_older_seven_string_recordings(self):
        record = {"videoId": "practice001", "reviewEngine": "astra"}
        with patch.object(generate, "library_song", return_value=None):
            self.assertEqual(generate.guitar(record)[0], generate.TUNING)
            self.assertEqual(generate.guitar({**record, "videoId": "qyOFmR5Om-4"})[0], [*generate.TUNING, 35])
        with patch.object(generate, "library_song", return_value={"stringCount": 7}):
            self.assertEqual(generate.guitar({"videoId":"practice001", "primaryReviewEnabled":False})[0],
                             [*generate.TUNING, 35])
            self.assertEqual(generate.guitar({"videoId":"practice001"})[0], generate.TUNING)

    def test_empty_gaps_uses_only_retained_basic_pitch_and_keeps_raw_evidence(self):
        self.prepare()
        generate.detect.return_value = []
        self.basic.return_value.append(dict(start=.2,end=.5,pitch=45,strength=.65,onset=.82,kept=True))
        self.post.side_effect = [reply("full", .031, FULL), reply("check", .042, RECHECK)]
        result = generate.generate(self.job, "offline")
        self.assertEqual(result["reviewCoverage"], {"reviewed":2, "total":2})
        self.assertEqual(json.loads((self.job/"work/gaps.json").read_text()), [])
        draft = self.asset("draft.json")["events"]
        self.assertEqual([n["pitch"] for e in draft for n in e["notes"]], [45])
        prompt = self.post.call_args_list[0].kwargs["json"]["input"][0]["content"][0]["text"]
        self.assertIn("45,,,0.200,0.500,0.65,0.82,1", prompt)
        self.assertIn("64,,,0.500,1.000,0.26,0.53,0", prompt)
        self.assertEqual(self.asset("generation-cost.json")["execution"]["detector"], "Basic Pitch")
        self.assertEqual(result["diagnostics"], {"phase":"complete", "reason":"ok", "detector":"Basic Pitch",
                                                  "attempts":2, "receipts":2, "knownUsd":.073, "unpriced":0})

    def test_no_usable_candidates_stops_before_review(self):
        self.prepare()
        generate.detect.return_value = []
        with patch.object(generate.sys, "argv", ["generate", str(self.job)]), \
                patch.object(generate.resource, "setrlimit"), patch.object(generate, "watch_service"):
            generate.main()
        result = json.loads((self.job/"result.json").read_text())
        self.assertEqual(result["status"], "failed")
        self.assertIn("Video review did not start", result["error"])
        self.assertEqual(result["diagnostics"], {"phase":"detection", "reason":"no_notes", "detector":"Basic Pitch",
                                                  "attempts":0, "receipts":0, "knownUsd":0, "unpriced":0})
        self.post.assert_not_called()

    def test_failed_recheck_reports_only_known_ledger_cost_and_sanitized_reason(self):
        self.prepare()
        rejected = requests.Response()
        rejected.status_code = 402
        rejected._content = b'{"error":{"message":"requires more credits, sk-secret https://private.example"}}'
        self.post.side_effect = [reply("private-id", .031, FULL), rejected]
        result = generate.generate(self.job, "offline")
        self.assertTrue(result["retryable"])
        self.assertEqual(result["diagnostics"], {"phase":"review", "reason":"request_estimate", "detector":"GAPS",
                                                  "attempts":2, "receipts":1, "knownUsd":.031, "unpriced":1})

    def test_empty_review_cannot_erase_a_basic_pitch_draft(self):
        self.prepare()
        generate.detect.return_value = []
        self.basic.return_value[0]["kept"] = True
        self.post.return_value = reply("empty", .01, "")
        result = generate.generate(self.job, "offline")
        self.assertEqual(result["reviewCoverage"], {"reviewed":0, "total":2})
        self.assertEqual(self.asset("score.json")["events"][0]["notes"][0]["pitch"], 64)
        self.assertEqual(self.post.call_count, 1)

    def test_basic_pitch_fallback_in_audio_only_mode_needs_no_provider(self):
        self.prepare()
        generate.save_json(self.job / "job.json", {
            "videoId":"practice001", "startSeconds":2, "mode":"preview", "primaryReviewEnabled":False})
        generate.detect.return_value = []
        self.basic.return_value[0]["kept"] = True
        result = generate.generate(self.job, None)
        self.assertEqual(result["status"], "ready")
        self.assertEqual(self.asset("score.json")["events"][0]["notes"][0]["pitch"], 64)
        self.assertEqual(self.asset("generation-cost.json")["usd"], 0)
        self.post.assert_not_called()

    def test_seven_string_recheck_changes_score_and_downloads(self):
        self.prepare()
        self.post.side_effect = [reply("full", .031, FULL), reply("check", .042, RECHECK)]
        result = generate.generate(self.job, "offline")
        self.assertEqual(result["reviewCoverage"], {"reviewed": 2, "total": 2})
        self.assertFalse(result["retryable"])
        self.assertEqual(self.post.call_count, 2)
        for call in self.post.call_args_list:
            self.assertEqual(call.args[0], "https://openrouter.ai/api/v1/responses")
            self.assertEqual(call.kwargs["headers"]["HTTP-Referer"], "https://youtubetoguitartabs.com")
            self.assertEqual(call.kwargs["headers"]["X-OpenRouter-Title"], "YouTube to Guitar Tabs")
            payload = call.kwargs["json"]
            self.assertEqual(payload["model"], "openai/gpt-6.3-astra")
            self.assertEqual(payload["reasoning"]["effort"], "high")
            content = payload["input"][0]["content"]
            self.assertIn("35,0.100,0.800", content[0]["text"])
            self.assertIn("64,,,0.500,1.000,0.26,0.53,0", content[0]["text"])
            self.assertEqual(content[1]["input_audio"]["format"], "wav")
            self.assertTrue(content[2]["image_url"].startswith("data:image/jpeg;base64,"))
        recheck = self.post.call_args.kwargs["json"]["input"][0]["content"][0]["text"]
        self.assertIn(HEADER + FULL, recheck)
        self.assertEqual(self.asset("draft.json")["events"][0]["notes"][0]["pitch"], 35)
        score = self.asset("score.json")
        self.assertEqual(score["sourceStartSeconds"], 2)
        self.assertEqual(score["stringLabels"], list("EBGDAEB"))
        self.assertEqual([(n["string"], n["fret"], n["pitch"]) for e in score["events"] for n in e["notes"]],
                         [(7, 2, 37), (2, 5, 64)])
        track = guitarpro.parse(self.assets / "tab.gp5").tracks[0]
        self.assertEqual([s.value for s in track.strings], [64, 59, 55, 50, 45, 40, 35])
        played = [(n.string, n.value) for m in track.measures for b in m.voices[0].beats
                  for n in b.notes if n.type == guitarpro.models.NoteType.normal]
        self.assertEqual(played, [(7, 2), (2, 5)])
        self.assertIn("B1  |2", (self.assets / "tab.txt").read_text())
        decisions = self.asset("decisions.json")
        self.assertTrue(decisions["complete"])
        self.assertEqual([(p["review"], p["providerRequestId"], p["costUsd"]) for p in decisions["passes"]],
                         [("full", "full", .031), ("recheck", "check", .042)])
        cost = self.asset("generation-cost.json")
        self.assertEqual((cost["usd"], cost["publishedUsd"], cost["receiptCount"]), (.073, .073, 2))
        self.assertEqual([(r["inputType"], r["knownUsd"]) for r in cost["providerBreakdown"]],
                         [("astra-full", .031), ("astra-recheck", .042)])

    def test_paid_invalid_recheck_keeps_full_pass_then_resumes_only_recheck(self):
        self.prepare()
        self.post.side_effect = [reply("full", .031, FULL), reply("invalid", .006, "0.100,8,0,0.500"),
                                 reply("retry", .042, RECHECK)]
        partial = generate.generate(self.job, "offline")
        self.assertTrue(partial["retryable"])
        self.assertEqual(partial["reviewCoverage"], {"reviewed": 1, "total": 2})
        self.assertIn("unusable", self.asset("decisions.json")["notice"])
        self.assertEqual(partial["diagnostics"]["reason"], "invalid_astra_tab")
        self.assertEqual(generate.publish_checkpoint(self.job),
                         {**partial, "diagnostics":{**partial["diagnostics"], "reason":"runner_restart"}})
        self.assertEqual(self.post.call_count, 2)
        self.assertEqual(self.asset("score.json")["events"][0]["notes"][0]["fret"], 1)
        cost = self.asset("generation-cost.json")
        self.assertEqual((cost["usd"], cost["knownSubtotalUsd"], cost["publishedUsd"]), (None, .037, .031))
        resumed = generate.generate(self.job, "reconnected")
        self.assertFalse(resumed["retryable"])
        self.assertEqual(self.post.call_count, 3)
        self.assertIn(HEADER + FULL, self.post.call_args.kwargs["json"]["input"][0]["content"][0]["text"])
        self.assertEqual(self.asset("score.json")["events"][0]["notes"][0]["fret"], 2)
        cost = self.asset("generation-cost.json")
        self.assertEqual((cost["usd"], cost["publishedUsd"], cost["providerAccounting"]["attempts"]),
                         (.079, .073, 3))

    def test_basic_pitch_failure_leaves_playable_gaps_without_payment(self):
        self.prepare()
        self.basic.side_effect = RuntimeError("missing detector")
        result = generate.generate(self.job, "offline")
        self.post.assert_not_called()
        self.assertTrue(result["retryable"])
        self.assertEqual(result["reviewCoverage"], {"reviewed": 0, "total": 2})
        self.assertEqual(self.asset("score.json")["events"], self.asset("draft.json")["events"])
        self.assertEqual(self.asset("generation-cost.json")["providerAccounting"]["attempts"], 0)

    def test_separation_failure_before_review_is_reported_as_separation(self):
        self.prepare()
        record = json.loads((self.job / "job.json").read_text())
        generate.save_json(self.job / "job.json", {**record, "audioSource": "mix"})
        stem = self.job / "guitar-stem.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=330:duration=4",
                        "-ac", "1", str(stem)], check=True)
        report = {"separator": "Demucs", "model": "htdemucs_6s", "guitarShare": .31}
        self.enterContext(patch.object(generate, "isolate_guitar",
                                       side_effect=[(stem, report), RuntimeError("separator crashed")]))
        result = generate.generate(self.job, "offline")
        self.post.assert_not_called()
        self.basic.assert_not_called()
        self.assertTrue(result["retryable"])
        self.assertIn("could not be separated", self.asset("decisions.json")["notice"])

    def test_full_song_detectors_and_review_hear_the_separated_guitar(self):
        self.prepare()
        record = json.loads((self.job / "job.json").read_text())
        generate.save_json(self.job / "job.json", {**record, "audioSource": "mix"})
        stem = self.job / "guitar-stem.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=330:duration=4",
                        "-ac", "1", str(stem)], check=True)
        report = {"separator": "Demucs", "model": "htdemucs_6s", "guitarShare": .31}
        isolate = self.enterContext(patch.object(generate, "isolate_guitar", return_value=(stem, report)))
        self.post.side_effect = [reply("full", .031, FULL), reply("check", .042, RECHECK)]
        result = generate.generate(self.job, "offline")
        self.assertEqual(result["reviewCoverage"], {"reviewed": 2, "total": 2})
        self.assertEqual(isolate.call_args.args[0], self.assets / "performance.mp4")
        self.assertEqual(generate.detect.call_args.args[0], stem)
        self.assertEqual(self.basic.call_args.args[0], stem)
        prompt = self.post.call_args_list[0].kwargs["json"]["input"][0]["content"][0]["text"]
        self.assertTrue(prompt.startswith("Transcribe the guitar part of a full band recording."))
        self.assertIn("Demucs", self.asset("score.json")["note"])

    def test_full_song_without_guitar_fails_before_any_review(self):
        self.prepare()
        record = json.loads((self.job / "job.json").read_text())
        generate.save_json(self.job / "job.json", {**record, "audioSource": "mix"})
        self.enterContext(patch.object(generate, "isolate_guitar",
                                       side_effect=generate.NoGuitar("No guitar part was found in this song.")))
        with self.assertRaises(generate.JobError) as failure:
            generate.generate(self.job, "offline")
        self.assertEqual(str(failure.exception), "No guitar part was found in this song.")
        generate.detect.assert_not_called()
        self.post.assert_not_called()

    def test_window_boundary_preserves_repeated_attack_and_clips_sustain(self):
        self.prepare("full")
        self.post.side_effect = [reply(str(i), .01, note) for i, note in enumerate(
            ["14.990,7,0,15.800"] * 2 + ["0.000,7,2,1.500"] * 2)]
        result = generate.generate(self.job, "offline")
        self.assertEqual(result["reviewCoverage"], {"reviewed": 4, "total": 4})
        score = self.asset("score.json")
        self.assertEqual([e["time"] for e in score["events"]], [14.99, 15.0])
        self.assertEqual([e["notes"][0]["end"] for e in score["events"]], [15., score["duration"]])
        passes = self.asset("decisions.json")["passes"]
        self.assertEqual([p["start"] for p in passes], [0, 0, 15, 15])

    def test_evidence_pairs_closest_attack_once_and_keeps_context_out_of_disputes(self):
        gaps = [dict(pitch=50, start=t, end=t + .2) for t in (14.75, 15., 15.06, 16.)]
        basic = [dict(pitch=50, start=15.05, end=15.26, strength=.65, onset=.7, kept=True)]
        table, disputed = astra.evidence(gaps, basic, 15, 16)
        self.assertIn("50,0.060,0.260,0.050,0.260,0.65,0.70,1", table)
        self.assertIn("50,-0.250,-0.050", table)
        self.assertIn("50,1.000,1.200", table)
        self.assertEqual(disputed, [0.])

    def test_rejects_invalid_csv_and_out_of_window_notes(self):
        for text in ("bad header", HEADER + "0,1,0", HEADER + "-0.1,1,0,1", HEADER + "1,1,0,2",
                     HEADER + "0,7,0,1", HEADER + "0,1,23,1", HEADER + "0,1,0,nan",
                     HEADER + "0.500,1,0,0.500001", HEADER + "0.99999,1,0,1.1",
                     HEADER + "0.1,1,0,0.1", HEADER + "0,1,0,1\n0,1,1,1"):
            with self.subTest(text=text), self.assertRaises(astra.InvalidTab):
                astra.parse(text, 15, 16, 16, generate.TUNING)
