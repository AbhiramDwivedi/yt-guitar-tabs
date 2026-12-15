"""Run with the transcription environment to exercise the provider fallback without a network call."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from media import SourceDeliveryFailed, SourceUnavailable

try:
    import generate
    import requests
except ImportError:
    generate = None


@unittest.skipIf(generate is None, "requires the yt-guitar-tabs Python environment")
class ReviewsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.job = Path(self.temp.name)
        self.work = self.job / "work"
        self.assets = self.job / "assets"
        self.work.mkdir()
        self.assets.mkdir()
        self.events = [{"time":index, "notes":[{"string":1, "fret":0, "pitch":64}]} for index in range(3)]
        self.record = {"videoId":"1234567890a"}
        self.source = {"title":"Test", "artist":"A"}
        for name in ("performance.mp4", "poster.jpg"):
            (self.assets / name).write_bytes(b"fixture")
        for name in ("tab.txt", "tab.gp5", "performance.mid"):
            (self.work / name).write_bytes(b"fixture")
        notes = {"settings":{"id":"1234567890a","capo":0,"tuning_low_to_high":generate.NAMES},
                 "source":"https://www.youtube.com/watch?v=1234567890a","events":self.events}
        generate.save_json(self.work / "notes.json", notes)
        self.error = requests.HTTPError()
        self.error.response = requests.Response()
        self.error.response.status_code = 402
        self.error.response._content = b'{"error":{"message":"This request requires more credits. Secret sk-test at https://invalid.example"}}'

    def test_keyless_audio_only_runs_and_recovers_without_review(self):
        import subprocess
        job = self.job / "free"
        job.mkdir()
        generate.save_json(job / "job.json", {**self.record, "mode":"preview", "startSeconds":0,
                                               "primaryReviewEnabled":False, "secondaryBudgetUsd":0})
        video = self.job / "moving.mp4"
        sound = "aevalsrc=exp(-3*mod(t\\,1))*(0.45*sin(2*PI*220*t)+0.16*sin(2*PI*440*t)):d=3"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=5:duration=3",
                        "-f", "lavfi", "-i", sound, "-c:v", "libx264", "-c:a", "aac", str(video)], check=True)
        with patch("media.library_source", return_value=(video,"Moving fixture","Test")), \
                patch.object(generate, "still_picture") as still, patch.object(generate,"review_attacks") as primary, \
                patch.object(generate.second_opinion,"saved_opinions") as secondary, \
                patch("requests.sessions.Session.request", side_effect=AssertionError("unexpected network")) as provider:
            result = generate.generate(job, None)
            self.assertEqual(generate.publish_checkpoint(job), result)
            for method in (still,primary,secondary,provider):
                method.assert_not_called()
        assets = job / "assets"
        score = json.loads((assets / "score.json").read_text())
        cost = json.loads((assets / "generation-cost.json").read_text())
        votes = json.loads((assets / "decisions.json").read_text())
        self.assertTrue(score["events"])
        self.assertEqual(result["status"], "ready")
        self.assertFalse(result["retryable"])
        self.assertFalse(votes["primaryReviewEnabled"])
        self.assertEqual(votes["results"], [])
        self.assertIn("turned off", votes["notice"])
        self.assertEqual((cost["usd"],cost["publishedUsd"],cost["providerAccounting"]["attempts"]), (0,0,0))
        self.assertEqual((cost["timing"]["coverage"],cost["timing"]["stageSeconds"]["visualReview"]), ("complete",0))
        for name in ("tab.txt","tab.gp5","performance.mid","poster.jpg","performance.mp4"):
            self.assertGreater((assets / name).stat().st_size, 0)

    def test_primary_with_secondary_disabled_skips_secondary_including_recovery(self):
        generate.save_json(self.job / "job.json", {**self.record,"mode":"preview","secondaryBudgetUsd":0})
        generate.save_json(self.work / "metadata.json", self.source)
        legacy = {"detector": "Basic Pitch", "basicPitchVersion": "0.4.0", "onnxRuntimeVersion": "1.32.0"}
        generate.save_json(self.assets / "generation-cost.json", {"execution": legacy})
        with patch.object(generate,"prepare_job",return_value=(self.source,self.events)), \
                patch.object(generate,"still_picture",return_value=False), \
                patch.object(generate,"review_attacks",return_value={"kind":"payment_required"}) as primary, \
                patch.object(generate.second_opinion,"recover_tracked_receipts") as recover, \
                patch.object(generate.second_opinion,"saved_opinions") as secondary, \
                patch.object(generate,"recover_charged_opinion") as charged, \
                patch("subprocess.check_output",return_value=b"4"):
            initial = generate.generate(self.job, "fixture")
            checkpoint = generate.publish_checkpoint(self.job)
            primary.assert_called_once()
            for method in (recover,secondary,charged):
                method.assert_not_called()
        self.assertTrue(initial["retryable"])
        self.assertTrue(checkpoint["retryable"])
        self.assertTrue(json.loads((self.assets / "decisions.json").read_text())["secondReview"]["skipped"])

    def test_still_picture_returns_audio_tab_with_zero_paid_requests(self):
        import subprocess
        job = self.job / "fresh"
        job.mkdir()
        generate.save_json(job / "job.json", {**self.record, "mode": "preview", "startSeconds": 0})
        video = self.job / "still.mp4"
        # A struck A3 with harmonics, recorded under a static image.
        sound = "aevalsrc=exp(-3*mod(t\\,1))*(0.45*sin(2*PI*220*t)+0.16*sin(2*PI*440*t)):d=3"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=navy:s=64x64:r=5:d=3",
                        "-f", "lavfi", "-i", sound, "-c:v", "libx264", "-c:a", "aac", str(video)], check=True)
        with patch("media.library_source", return_value=(video, "Static fixture", "Test")), \
                patch("requests.sessions.Session.request", side_effect=AssertionError("unexpected request")) as provider:
            result = generate.generate(job, "unused-test-key")
        provider.assert_not_called()
        assets = job / "assets"
        report = json.loads((assets / "generation-cost.json").read_text())
        score = json.loads((assets / "score.json").read_text())
        draft = json.loads((assets / "draft.json").read_text())
        self.assertTrue(draft["playbackAvailable"])
        self.assertEqual(draft["events"], score["events"])
        self.assertEqual(draft["sourceStartSeconds"], score["sourceStartSeconds"])
        self.assertTrue(score["events"])
        self.assertEqual(result["reviewCoverage"], {"reviewed": 0, "total": len(score["events"])})
        self.assertFalse(result["retryable"])
        self.assertEqual(report["execution"]["detector"], "GAPS")
        self.assertEqual(report["execution"]["modelCheckpointSha256"], generate.detector_info()["modelCheckpointSha256"])
        self.assertEqual(report["providerAccounting"]["coverage"], "complete")
        self.assertEqual((report["usd"], report["providerAccounting"]["attempts"]), (0, 0))
        self.assertIn("still image", json.loads((assets / "decisions.json").read_text())["notice"])
        for name in ("tab.txt", "tab.gp5", "performance.mid"):
            self.assertGreater((assets / name).stat().st_size, 0)

    def test_late_motion_after_static_intro_keeps_visual_review(self):
        import subprocess
        video = self.assets / "performance.mp4"
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=4:d=3",
                        "-vf", "drawbox=w=4:h=4:color=white:t=fill:enable='gt(t,2.6)'",
                        "-c:v", "libx264", str(video)], check=True)
        self.assertFalse(generate.still_picture(video))
        self.assertFalse(generate.still_picture(self.job / "missing.mp4"))

    def test_source_failure_retryability_is_reported_before_any_provider_call(self):
        import subprocess
        video_id = "practice005"
        failures = (
            ("source_delivery_failed", True, SourceDeliveryFailed(), subprocess.TimeoutExpired("yt-dlp", 90)),
            ("source_unavailable", False, SourceUnavailable(), subprocess.CalledProcessError(
                1, "yt-dlp", stderr=f"ERROR: [youtube] {video_id}: Private video. https://private.invalid")),
        )
        for reason, retryable, error, extraction in failures:
            with self.subTest(reason=reason):
                job = self.job / reason
                job.mkdir()
                generate.save_json(job / "job.json", {"videoId":video_id,"mode":"preview","startSeconds":0})
                with patch.object(generate.sys, "argv", ["generate", str(job)]), \
                        patch.dict(generate.os.environ, {"OPENROUTER_API_KEY":"test-grant"}), \
                        patch.object(generate.resource, "setrlimit"), patch.object(generate.threading, "Thread"), \
                        patch("media.subprocess.check_output", side_effect=extraction), \
                        patch("media.urlopen", side_effect=TimeoutError), \
                        patch("requests.sessions.Session.request") as provider:
                    generate.main()
                    provider.assert_not_called()
                result = json.loads((job / "result.json").read_text())
                self.assertEqual(result, {"status":"failed","retryable":retryable,"error":str(error),
                                          "diagnostics":{"phase":"media","reason":reason,"attempts":0,"receipts":0,
                                                         "unpriced":0,"knownUsd":0.0}})

    def test_legacy_unusable_receipt_recovered_only_for_proven_slot(self):
        plan=[{"time":n} for n in range(6)]
        work=self.job/"work"
        cache=work/"second-opinions"
        cache.mkdir(parents=True,exist_ok=True)
        old={"secondReview":{"stopReason":"review_interrupted","allowanceUsd":1}}
        (self.assets/"generation-cost.json").write_text(json.dumps(old))
        for i in (0,1,3):
            generate.save_json(generate.second_opinion.cache_path(work,plan[i]),{"request_id":str(i),"time":i})
        ledger=unittest.mock.Mock()
        ledger.has_tracked_review_items.return_value=False
        ledger.previous_visual_attempts.return_value=1,[(str(i),200,"0.005") for i in range(4)]
        with patch.object(generate.second_opinion,"review_plan",return_value=(plan,6)):
            self.assertTrue(generate.recover_charged_opinion(self.job,ledger,[],{},"full","full"))
            path=generate.second_opinion.cache_path(work,plan[2])
            row=json.loads(path.read_text())
            self.assertEqual((row["invalidOutput"],row["request_id"]),(True,"2"))
            self.assertTrue(generate.recover_charged_opinion(self.job,ledger,[],{},"full","full"))
            path.unlink()
            # An old serial preview can recover this proven gap. A modern job
            # with hashes must recover the exact item before reaching this fallback.
            self.assertTrue(generate.recover_charged_opinion(self.job,ledger,[],{},"full","preview"))
            path.unlink()
            ledger.has_tracked_review_items.return_value = True
            self.assertFalse(generate.recover_charged_opinion(self.job,ledger,[],{},"full","preview"))
            self.assertFalse(path.exists())
            ledger.has_tracked_review_items.return_value = False
            ledger.previous_visual_attempts.return_value=1,[(str(i),200,"0.005") for i in range(3)]
            self.assertFalse(generate.recover_charged_opinion(self.job,ledger,[],{},"full","full"))
            self.assertFalse(path.exists())

    def test_forbidden_key_limit_distinguished_from_generic_refusal(self):
        response = requests.Response()
        response.status_code = 403
        response._content = b'{"error":{"message":"Forbidden","metadata":{"limit_source":"openrouter_key_limit"}}}'
        exc = requests.HTTPError(response=response)
        self.assertEqual(generate.diagnostic(exc), {"httpStatus":403,"kind":"key_limit","limitSource":"openrouter_key_limit"})
        response._content = b'{"error":{"message":"Forbidden","metadata":{"limit_source":"another_policy"}}}'
        self.assertEqual(generate.diagnostic(exc), {"httpStatus":403,"kind":"provider_http"})
        response.status_code = 402
        for source, kind in generate.OPENROUTER_LIMITS.items():
            with self.subTest(source=source):
                response._content = json.dumps({
                    "error":{"message":"This request requires more credits","metadata":{"limit_source":source}},
                }).encode()
                self.assertEqual(generate.diagnostic(exc), {"httpStatus":402,"kind":kind,"limitSource":source})

    def test_payment_fallback_then_partial(self):
        def partial(e, video, seconds, tuning, cache, checkpoint):
            self.assertEqual(len(e), 3)
            row = {"request_id":"actual-reply-id","time":1,"model":"example","cost_usd":.001,
                   "confidence":.9,"candidates":{"A":"string 1 fret 0","unclear":"Unclear"},
                   "probabilities":{"A":.9, "unclear":.1},"choice":"A","inputType":"three-frames"}
            generate.save_json(cache / "row.json", row)
            raise self.error
        with patch.object(generate, "review_events", side_effect=self.error) as video, \
                patch.object(generate.stills, "review", side_effect=partial), patch.object(generate, "duration", return_value=3):
            reason = generate.review_attacks(self.job,self.record,self.source,self.events)
            self.assertEqual(len(video.call_args.args[0]), 1)
        self.assertEqual(reason, {"httpStatus":402, "kind":"request_estimate"})
        self.assertNotIn("sk-test", (self.job / "review-diagnostics.json").read_text())
        with patch("subprocess.check_output", return_value=b"3.0"):
            result = generate.publish(self.job, self.source, self.events, generate.saved_reviews(self.work,self.events).values(), reason)
        self.assertEqual(result["reviewCoverage"], {"reviewed":1,"total":3})
        self.assertTrue(result["retryable"])
        votes = json.loads((self.assets / "decisions.json").read_text())
        self.assertFalse(votes["complete"])
        self.assertEqual([(r["id"],r["inputType"]) for r in votes["results"]], [(1,"three-frames")])
        cost = json.loads((self.assets / "generation-cost.json").read_text())
        self.assertEqual((cost["usd"],cost["knownSubtotalUsd"]), (None,.001))
        with patch.object(generate, "review_events") as video, patch.object(generate.stills, "review") as frames, \
                patch.object(generate, "duration", return_value=3):
            generate.review_attacks(self.job,self.record,self.source,self.events)
            video.assert_not_called()
            self.assertEqual([e["time"] for e in frames.call_args.args[0]], [0,2])

    def test_corroborated_change_updates_downloads_and_preserves_original_mapping(self):
        import guitarpro
        events = [{"time":.3,"notes":[{"pitch":64,"string":1,"fret":0,"start":.3,"end":.6,
                                       "velocity":90,"strength":.8}]}]
        notes = json.loads((self.work/"notes.json").read_text())
        notes["events"] = events
        generate.save_json(self.work/"notes.json", notes)
        vote = {"time":.3,"baseline":"A","choice":"B","candidates":{"A":"string 1 fret 0","B":"string 2 fret 5",
                "unclear":"Unclear"},"probabilities":{"A":.15,"B":.75,"unclear":.10},"confidence":.75,
                "request_id":"primary","cost_usd":.001,"model":generate.MODEL}
        second = {"time":.3,"choice":"B","evidenceUsable":True,"model":generate.second_opinion.MODEL,
                  "request_id":"secondary","cost_usd":.005,"inputType":"fretboard-crops"}
        with patch("subprocess.check_output",return_value=b"2.0"):
            result = generate.publish(self.job,dict(self.source,source=notes["source"]),events,[vote],
                disputes={"eligible":1,"disputed":1,"unavailable":0,"results":[second]},allowance=.1)
        self.assertFalse(result["retryable"])
        self.assertEqual(json.loads((self.work/"notes.json").read_text())["events"],events)
        score = json.loads((self.assets/"score.json").read_text())["events"]
        self.assertEqual((score[0]["notes"][0]["string"],score[0]["notes"][0]["fret"]),(2,5))
        row = json.loads((self.assets/"decisions.json").read_text())["results"][0]
        self.assertEqual((row["tabChoice"],row["baselineChoice"],row["secondOpinion"]["applied"]),("B","A",True))
        exported = guitarpro.parse(self.assets/"tab.gp5")
        played = [(n.string,n.value) for m in exported.tracks[0].measures for b in m.voices[0].beats
                  for n in b.notes if n.type == guitarpro.models.NoteType.normal]
        self.assertEqual(played,[(2,5)])
        self.assertIn("B3  |5", (self.assets/"tab.txt").read_text())
        report = json.loads((self.assets/"generation-cost.json").read_text())
        self.assertEqual((report["knownSubtotalUsd"],report["secondReview"]["updated"]),(.006,1))
        # Ringing notes retain their string even if both models suggest it for a later attack.
        previous = {"time":0,"notes":[dict(events[0]["notes"][0],pitch=59,fret=0,string=2,start=0,end=.55)]}
        _,adopted = generate.apply_supported_positions([previous,*events],{.3:vote},[second])
        self.assertFalse(adopted)

    def test_preview_probes_then_pairs_and_returns_to_serial_as_charges_settle(self):
        from concurrent.futures import ThreadPoolExecutor
        plan = [{"time": i} for i in range(6)]
        generate.save_json(self.job / "job.json", {**self.record, "mode": "preview", "secondaryBudgetUsd": .21})
        ledger = generate.Ledger(self.job)
        calls = []
        def reply(item, *_):
            i = item["time"]
            calls.append(i)
            row = {"time":i, "model":generate.second_opinion.MODEL, "inputType":"fretboard-crops",
                   "request_id":f"test-{i}", "cost_usd":.02}
            ledger.record_saved([row])
            return row
        with patch.object(generate, "prepare_job", return_value=(self.source,self.events)), \
             patch.object(generate, "draft_score", side_effect=OSError("fixture draft failed")), \
             patch.object(generate, "review_attacks", return_value=None), \
             patch.object(generate, "saved_reviews", return_value={0:{}}), \
             patch.object(generate, "duration", return_value=15), patch.object(generate, "publish") as publish, \
             patch.object(generate.second_opinion, "review_plan", return_value=(plan,len(plan))), \
             patch.object(generate.second_opinion, "ask", side_effect=reply), \
             patch.object(generate.second_opinion, "ThreadPoolExecutor", wraps=ThreadPoolExecutor) as pool:
            generate.generate(self.job, "test")
        self.assertEqual(calls[0],0)
        self.assertCountEqual(calls[1:3],[1,2])
        self.assertEqual(calls[3:],[3,4,5])
        pool.assert_called_once_with(max_workers=2)
        self.assertEqual(len(publish.call_args.args[6]["results"]),len(plan))

    def test_serial_allowance_pauses_and_accounts_for_unknown_charges(self):
        from unittest.mock import Mock
        from accounting import CHAT
        ledger = generate.Ledger(self.job)
        def post(reply,status=200):
            response = Mock(status_code=status)
            response.json.return_value = reply
            ledger.post(lambda *a,**k:response, "fretboard-crops", CHAT, json={"model":generate.second_opinion.MODEL})
        generate.check_review_allowance(ledger,.02)
        thresholds = (.10, .16, .20, .24, 1)
        self.assertEqual([generate.review_slots(ledger,x,"full") for x in thresholds], [1,2,2,3,3])
        self.assertEqual([generate.review_slots(ledger,x,"preview") for x in thresholds], [1,2,2,2,2])
        post({"id":"one","usage":{"cost":.006}})
        with self.assertRaisesRegex(generate.SupplementPaused,"allowance"):
            generate.check_review_allowance(ledger,.02)
        post({"error":"denied"},402)
        generate.check_review_allowance(ledger,.04)
        post({"id":"unpriced"})
        with self.assertRaisesRegex(generate.SupplementPaused,"missing_price"):
            generate.check_review_allowance(ledger,.04)
        ledger.set_prices({"unpriced":.001})
        self.assertAlmostEqual(float(ledger.second_review_spend()), .007)

    def test_orphaned_checkpoint_republishes_charges_without_a_provider_key(self):
        generate.save_json(self.job/"job.json", {**self.record,"mode":"full","secondaryBudgetUsd":1})
        generate.save_json(self.work/"metadata.json",self.source)
        generate.save_json(self.assets/"generation-cost.json",{"knownSubtotalUsd":0.01})
        ledger=generate.Ledger(self.job)
        ledger.record_saved([{"request_id":"checkpoint-paid","model":"local-fixture","inputType":"fretboard-crops","cost_usd":.05}])
        with ledger.db() as db:
            db.execute("INSERT INTO attempts(input,model) VALUES ('fretboard-crops','local-fixture')")
        unresolved={"eligible":1,"disputed":1,"unavailable":1,"invalid":[],"results":[]}
        with patch("subprocess.check_output",return_value=b"3.0"), patch.object(generate.second_opinion,"saved_opinions",return_value=unresolved), \
                patch.object(generate,"generation_cost",side_effect=AssertionError("unexpected network call")), \
                patch.dict(generate.os.environ,{"OPENROUTER_API_KEY":"fixture"}):
            result=generate.publish_checkpoint(self.job)
            self.assertNotIn("OPENROUTER_API_KEY",generate.os.environ)
        report=json.loads((self.assets/"generation-cost.json").read_text())
        self.assertTrue(result["needsReceiptReconciliation"])
        self.assertEqual(report["knownSubtotalUsd"],.05)
        self.assertEqual(report["secondReview"]["stopReason"],"missing_price")
        self.assertEqual(report["providerAccounting"]["recordedUnreceiptedAttempts"],1)
        self.assertEqual(result,json.loads((self.job/"result.json").read_text()))

    def test_empty_partial_has_no_votes_or_cost(self):
        with patch("subprocess.check_output", return_value=b"3.0"):
            generate.publish(self.job, self.source, self.events, [], {"httpStatus":401})
        votes = json.loads((self.assets / "decisions.json").read_text())
        cost = json.loads((self.assets / "generation-cost.json").read_text())
        self.assertEqual(votes["results"], [])
        self.assertIn("Reconnect", votes["notice"])
        self.assertEqual((cost["usd"], cost["knownSubtotalUsd"],cost["requests"]), (None,None,0))

    def test_serial_frame_probe_stops_on_failure(self):
        with patch.object(generate.stills, "review_one", side_effect=self.error) as request:
            with self.assertRaises(requests.HTTPError):
                generate.stills.review(self.events, None, 3, generate.TUNING, self.work, lambda count: None)
            self.assertEqual(request.call_count, 1)


@unittest.skipIf(generate is None, "requires the yt-guitar-tabs Python environment")
class GenerationAccountingTests(unittest.TestCase):
    def test_normal_entry_measures_fallback_and_reuses_reported_costs(self):
        # All media and provider responses come from this test; exercise the real export
        # and installed skill's request path without network, an API key or a public song.
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp)
            generate.save_json(job / "job.json", {"videoId":"1234567890a","startSeconds":0,"mode":"preview"})
            def prepare(assets, *_):
                for name in ("performance.mp4", "poster.jpg"):
                    (assets / name).write_bytes(b"fixture")
                return {"source":"https://www.youtube.com/watch?v=1234567890a","title":"Offline test","artist":"Fixture"}
            notes = [{"start":.1,"end":.3,"pitch":64,"strength":.8,"velocity":90},
                     {"start":.6,"end":.9,"pitch":65,"strength":.8,"velocity":90}]
            serial = 0
            def post(url, *, json, headers, **_):
                nonlocal serial
                self.assertEqual(headers["HTTP-Referer"], "https://youtubetoguitartabs.com")
                self.assertEqual(headers["X-OpenRouter-Title"], "YouTube to Guitar Tabs")
                serial += 1
                response = Mock()
                if "position" in json["questions"]:
                    response.status_code = 402
                    response.json.return_value = {"error":{"message":"This request requires more credits"}}
                    response.raise_for_status.side_effect = requests.HTTPError(response=response)
                else:
                    options = json["questions"]["fingering"]["criteria"]
                    choice = next(iter(options))
                    response.status_code = 200
                    answer = {"choice":choice,"probabilities":{k:float(k==choice) for k in options},"confidence":1}
                    response.json.return_value = {"id":f"offline-{serial}","model":"fixture-model",
                                                  "usage":{"cost":.001},"answers":{"fingering":answer}}
                return response
            with patch.object(generate,"prepare",side_effect=prepare), patch.object(generate,"detect",return_value=notes), \
                    patch.object(generate.skill_review,"clip_bytes",return_value="fixture-video"), \
                    patch.object(generate.stills,"image",return_value={"type":"image_url"}), \
                    patch("requests.post",side_effect=post), patch("requests.get",side_effect=AssertionError("network")), \
                    patch("subprocess.check_output",return_value=b"1.0"):
                result = generate.generate(job, "offline-test-key")
                self.assertEqual(result["reviewCoverage"], {"reviewed":2,"total":2})
                generate.generate(job, "offline-test-key")
            cost = json.loads((job / "assets/generation-cost.json").read_text())
            self.assertEqual((serial,cost["requests"],cost["receiptCount"],cost["usd"]), (3,2,2,None))
            self.assertEqual((cost["noteCount"],cost["attackCount"]), (2,2))
            self.assertEqual(cost["providerBreakdown"], [{"provider":"OpenRouter","model":"fixture-model",
                             "inputType":"three-frames","receipts":2,"reportedRequests":2,"knownUsd":.002}])
            self.assertEqual(cost["timing"]["coverage"], "complete")
            self.assertTrue(all(t > 0 for t in cost["timing"]["stageSeconds"].values()))
            self.assertIsNone(cost["allInUsd"])
            self.assertEqual(cost["providerAccounting"]["unreceiptedAttempts"],1)
            self.assertIsNone(cost["providerAccounting"]["totalUsd"])

    def test_receipt_lookup_attributes_the_app(self):
        response = requests.Response()
        response.status_code = 200
        response._content = b'{"data":{"id":"fixture-receipt","total_cost":0.02}}'
        with patch.dict(os.environ, {"OPENROUTER_API_KEY":"offline-test-key"}), \
                patch("requests.get", return_value=response) as get:
            self.assertEqual(generate.generation_cost("fixture-receipt"), generate.usd("0.02"))
        self.assertEqual(get.call_args.args[0], "https://openrouter.ai/api/v1/generation")
        self.assertEqual(get.call_args.kwargs["headers"]["HTTP-Referer"], "https://youtubetoguitartabs.com")
        self.assertEqual(get.call_args.kwargs["headers"]["X-OpenRouter-Title"], "YouTube to Guitar Tabs")
