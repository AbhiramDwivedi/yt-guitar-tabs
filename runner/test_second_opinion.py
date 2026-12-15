"""Dispute eligibility, real frame crops, provider validation and resume behavior."""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).with_name("engine")))
try:
    import requests
    import second_opinion as opinion
except ModuleNotFoundError as exc:
    if exc.name not in {"numpy", "requests"}:
        raise
    opinion = None


@unittest.skipIf(opinion is None, "requires the transcription runtime")
class IndependentReviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.events = [{"time":at, "notes":[{"pitch":64, "string":1, "fret":0}]} for at in (0.1, 0.2, 0.3)]
        self.primary = {e["time"]:{"time":e["time"], "candidates":{"A":"string 1 fret 0", "B":"string 2 fret 5",
                         "C":"string 3 fret 9", "unclear":"Unclear from the video"}, "baseline":"A", "choice":"A",
                         "probabilities":{"A":0.85,"B":0.1,"C":0.03,"unclear":0.02},
                         "request_id":f"primary-{i}"} for i, e in enumerate(self.events)}
        self.primary[0.2]["choice"] = "B"
        self.primary[0.2]["probabilities"] = {"A":0.1,"B":0.7,"C":0.15,"unclear":0.05}
        self.primary[0.3]["choice"] = "unclear"
        self.frames = ([0.08, 0.2, 0.34], [{"type":"image_url", "image_url":{"url":"fixture"}}])

    @staticmethod
    def reply(choice="B", contact=True, suffix="1"):
        data = {"id":"secondary-" + suffix, "model":opinion.MODEL, "usage":{"cost":0.00087}, "choices":[
            {"message":{"content":json.dumps({"choice":choice, "visible_contact":contact})}}]}
        return Mock(json=Mock(return_value=data))

    def test_independent_prompt_and_eligibility(self):
        before = copy.deepcopy((self.events,self.primary))
        plan = opinion.plan_disputes(self.events, self.primary)
        self.assertEqual([item["time"] for item in plan], [0.2, 0.3])
        self.assertEqual([n["time"] for n in plan[0]["context"]], [0.1, 0.3])
        with patch.object(opinion, "evidence", return_value=self.frames), \
                patch.dict(os.environ, {"OPENROUTER_API_KEY":"fixture"}), \
                patch.object(opinion.requests, "post", return_value=self.reply()) as call:
            row = opinion.ask(plan[0], "source.mp4", 3)
        self.assertEqual(call.call_args.kwargs["headers"]["HTTP-Referer"], "https://youtubetoguitartabs.com")
        self.assertEqual(call.call_args.kwargs["headers"]["X-OpenRouter-Title"], "YouTube to Guitar Tabs")
        payload = call.call_args.kwargs["json"]
        self.assertEqual(set(payload), {"messages","model","response_format"})
        text = payload["messages"][0]["content"][0]["text"]
        self.assertNotIn("primaryChoice", text)
        self.assertNotIn("baseline", text)
        self.assertNotIn("primary-1", text)
        self.assertIn("hypotheses", text)
        self.assertTrue(row["evidenceUsable"])
        self.assertEqual((row["choice"],row["cost_usd"],row["inputType"]), ("B",0.00087,"fretboard-crops"))
        self.assertEqual((self.events,self.primary), before)

    def test_close_lead_and_chord_pitches(self):
        row = self.primary[0.1]
        row["probabilities"] = {"A":0.47, "B":0.38, "C":0.1, "unclear":0.05}
        self.assertEqual(opinion.plan_disputes(self.events, self.primary)[0]["time"], 0.1)
        row["probabilities"] = {"A":0.47, "B":0.37, "C":0.11, "unclear":0.05}
        self.assertEqual(opinion.plan_disputes(self.events, self.primary)[0]["time"], 0.2)
        event = {"time":0.2, "notes":[{"pitch":64, "string":1, "fret":0}, {"pitch":59, "string":2, "fret":0}]}
        row = self.primary[0.2]
        row["candidates"] = {"A":"string 1 fret 0 + string 2 fret 0", "B":"string 3 fret 4 + string 2 fret 5",
                             "C":"string 2 fret 5 + string 2 fret 0"}
        options = opinion.plan_disputes([event], self.primary)[0]["candidates"]
        self.assertEqual(set(options), {"A","B"})
        row["candidates"]["B"] = "string 3 fret 4 + string 2 fret 6"
        self.assertEqual(opinion.plan_disputes([event], self.primary), [])
        self.assertIsNone(opinion.pitch_equivalent("string 1 fret 23",[87]))

    def test_unclear_and_invalid_responses(self):
        item = opinion.plan_disputes(self.events, self.primary)[0]
        with patch.object(opinion, "evidence", return_value=self.frames), \
                patch.dict(os.environ, {"OPENROUTER_API_KEY":"fixture"}), patch.object(opinion.requests, "post") as call:
            call.return_value = self.reply(contact=False)
            result = opinion.ask(item, "source", 1)
            self.assertEqual((result["choice"],result["evidenceUsable"]), ("unclear",False))
            call.return_value = self.reply(choice="D")
            with self.assertRaises(ValueError):
                opinion.ask(item, "source", 1)

    def test_paid_invalid_opinion_is_not_a_vote_and_is_never_rebilled(self):
        bad = self.reply(choice="D",suffix="bad")
        with patch.object(opinion,"evidence",return_value=self.frames), patch.dict(os.environ, {"OPENROUTER_API_KEY":"fixture"}), \
                patch.object(opinion.requests,"post",side_effect=[self.reply(),bad,self.reply(suffix="last")]) as post:
            result = opinion.review_disputes(self.work,"video",3,self.events,self.primary,lambda _:None)
            self.assertEqual(result["unavailable"],0)
            self.assertEqual([r["time"] for r in result["results"]],[.1,.3])
            self.assertEqual([r["time"] for r in result["invalid"]],[.2])
            self.assertNotIn("choice",result["invalid"][0])
            self.assertEqual(result,opinion.review_disputes(self.work,"video",3,self.events,self.primary,lambda _:None))
            self.assertEqual(post.call_count,3)

    def test_invoice_survives_a_lost_choice_and_unknown_attempt_keeps_its_group(self):
        from accounting import Ledger, record_posts
        ledger = Ledger(self.work)
        plan, _ = opinion.review_plan(self.events,self.primary,"full")
        billed = self.reply(suffix="saved")
        billed.status_code = 200
        with patch.object(opinion,"evidence",return_value=self.frames), patch.dict(os.environ,{"OPENROUTER_API_KEY":"fixture"}), \
                patch.object(opinion.requests,"post",side_effect=[billed,requests.ConnectionError()]) as send, \
                record_posts(opinion,ledger,opinion.IMAGE_TYPE):
            with self.assertRaises(requests.ConnectionError):
                opinion.review_disputes(self.work,"video",3,self.events,self.primary,lambda _:None)
            self.assertEqual(send.call_count,2)
        first,second=[opinion.cache_path(self.work,p) for p in plan[:2]]
        first.unlink()  # Snapshot caught the first receipt before its vote file was written.
        opinion.recover_tracked_receipts(self.work,self.events,self.primary,"full",ledger)
        lost=json.loads(first.read_text())
        self.assertTrue(lost["invalidOutput"])
        self.assertEqual(lost["request_id"],billed.json()["id"])
        self.assertFalse(second.exists())
        with ledger.db() as db:
            tracked=list(db.execute("SELECT item_hash,sent_ms,received_ms FROM review_attempt_items ORDER BY attempt"))
        self.assertEqual([r[0] for r in tracked],[first.stem,second.stem])
        self.assertGreaterEqual(tracked[0][2],tracked[0][1])
        self.assertIsNone(tracked[1][2])
        self.assertIsNone(ledger.second_review_spend())

    def test_repeated_malformed_replies_pause_and_survive_resume(self):
        events = self.events + [{**self.events[1],"time":1.}]
        primary = {**self.primary,1.:{**self.primary[.2],"time":1.,"request_id":"p-extra"}}
        replies=[self.reply(choice="D",suffix=str(i)) for i in range(3)] + [self.reply()]
        with patch.object(opinion,"evidence",return_value=self.frames), patch.dict(os.environ, {"OPENROUTER_API_KEY":"fixture"}), \
                patch.object(opinion.requests,"post",side_effect=replies) as post:
            with self.assertRaises(opinion.RepeatedInvalidOpinions):
                opinion.review_disputes(self.work,"video",3,events,primary,lambda _:None)
            self.assertEqual(post.call_count,3)
            done=opinion.review_disputes(self.work,"video",3,events,primary,lambda _:None)
            self.assertEqual((len(done["invalid"]),len(done["results"]),done["unavailable"]),(3,1,0))
            self.assertEqual(post.call_count,4)

    def test_interrupted_batch_resumes_only_remaining_and_invalidates_changed_candidates(self):
        for index,event in enumerate(self.events,1):
            event["measure"] = index
        refusal = requests.Response()
        refusal.status_code = 402
        with patch.object(opinion, "evidence", return_value=self.frames), \
                patch.dict(os.environ, {"OPENROUTER_API_KEY":"fixture"}), \
                patch.object(opinion.requests, "post", side_effect=[self.reply(),refusal,self.reply(suffix="2")]) as call:
            step = Mock()
            with self.assertRaises(requests.HTTPError):
                opinion.review_disputes(self.work, "video", 3, self.events, self.primary, step, policy="sampled")
            snapshot = opinion.saved_opinions(self.work, self.events, self.primary, "sampled")
            self.assertEqual((snapshot["eligible"],snapshot["unavailable"]), (2,1))
            self.assertEqual(len(snapshot["results"]), 1)
            done = opinion.review_disputes(self.work, "video", 3, self.events, self.primary, step, policy="sampled")
            self.assertEqual(done,opinion.saved_opinions(self.work,self.events,self.primary,"sampled"))
            self.assertEqual((done["unavailable"],call.call_count), (0,3))
            self.primary[0.2]["candidates"].pop("C")
            self.assertEqual(opinion.saved_opinions(self.work, self.events, self.primary, "sampled")["unavailable"],1)

    def test_one_visual_landmark_per_pair_of_displayed_passages(self):
        selected, disputed = opinion.passage_samples(self.events,self.primary)
        self.assertEqual(disputed, 2)
        self.assertEqual([r["time"] for r in selected], [.2])
        # A clear first mapping still gets an opening position check if there is no disagreement.
        alone, disputed = opinion.passage_samples(self.events[:1],self.primary)
        self.assertEqual((disputed,alone[0]["time"]),(0,.1))

    def test_parallel_wave_keeps_sibling_success_and_stops_on_refusal(self):
        rows = dict(self.primary)
        events = list(self.events)
        for now in (1.,2.,3.):
            event = dict(self.events[1],time=now)
            events.append(event)
            rows[now] = dict(self.primary[.2],time=now,request_id=str(now))
        sent = []
        def provider(item,*_):
            sent.append(item["time"])
            if item["time"] == .2:
                raise ValueError("refused")
            return {"time":item["time"],"request_id":str(item["time"])}
        with patch.object(opinion,"ask",side_effect=provider):
            with self.assertRaisesRegex(ValueError,"refused"):
                opinion.review_disputes(self.work,"video",4,events,rows,lambda _:None,wave_size=lambda:3)
        self.assertCountEqual(sent,[.1,.2,.3,1.])
        saved = opinion.saved_opinions(self.work,events,rows)["results"]
        self.assertEqual([r["time"] for r in saved],[.1,.3,1.])

    def test_ffmpeg_crops_real_landscape_and_portrait_frames(self):
        for dims in ("240x120","120x240"):
            with self.subTest(dims=dims):
                video = self.work / f"{dims}.mp4"
                subprocess.run(["ffmpeg","-nostdin","-v","error","-f","lavfi","-i",
                                f"testsrc2=size={dims}:rate=25","-t","0.5","-threads","1",
                                "-c:v","libx264","-pix_fmt","yuv420p",str(video)],check=True)
                times, images = opinion.evidence(video,0.5,0.45)
                self.assertEqual(len(images), 4)
                self.assertEqual(times, sorted(times))
                self.assertTrue(all(image["image_url"]["url"].startswith("data:image/jpeg;base64,/9j/") for image in images))
                frame = opinion.rgb_frame(video, 0.1)
                panels = opinion.crop_panels([frame,frame,frame])
                self.assertEqual(panels[0].shape[0],round(frame.shape[0]*0.62))
                self.assertEqual(panels[0].shape[1],2*round(frame.shape[1]*0.62))


if __name__ == "__main__":
    unittest.main()
