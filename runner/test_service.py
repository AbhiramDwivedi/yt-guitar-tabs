"""Offline regression checks for private jobs, restarts and video seeking."""
from contextlib import closing
import concurrent.futures
import http.client
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import uuid

from media import SourceUnavailable
from service import Durations, Handler, Jobs, Problem, ThreadingHTTPServer, save, submission


class RunnerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        with patch.object(Jobs, "work", return_value=None):
            self.jobs = Jobs(self.root)
        self.spec = {"id":str(uuid.uuid4()), "videoId":"practice001", "startSeconds":5, "mode":"preview"}

    def test_audio_only_admission_reposts_and_immutable_authorization(self):
        free = {**self.spec, "primaryReviewEnabled":False, "secondaryBudgetUsd":0}
        spec, key = submission(free)
        self.assertIsNone(key)
        self.assertFalse(self.jobs.submit(spec, key)["primaryReviewEnabled"])
        queued, queued_key = self.jobs.pending.get_nowait()
        self.assertIsNone(queued_key)
        self.assertFalse(json.loads((queued / "job.json").read_text())["primaryReviewEnabled"])
        self.assertEqual(self.jobs.submit(*submission(free))["status"],"queued")
        with self.assertRaises(Problem) as upgraded:
            self.jobs.submit(*submission({**self.spec,"apiKey":"fixture"}), resume_reviews=True)
        self.assertEqual(upgraded.exception.status,409)
        for overrides in ({"apiKey":"fixture"},{"secondaryBudgetUsd":0.1},{"primaryReviewEnabled":True},
                          {"primaryReviewEnabled":None},{"primaryReviewEnabled":0}):
            with self.subTest(overrides=overrides), self.assertRaises(Problem):
                submission({**free,**overrides})
        self.assertTrue(self.jobs.pending.empty())

    def test_astra_requires_a_grant_and_cannot_switch_review_engines(self):
        paid = {**self.spec, "reviewEngine":"astra", "apiKey":"fixture"}
        for overrides in ({"apiKey":None}, {"reviewEngine":"other"}, {"secondaryBudgetUsd":1},
                          {"primaryReviewEnabled":False, "apiKey":None}):
            with self.subTest(overrides=overrides), self.assertRaises(Problem):
                submission({**paid, **overrides})
        with self.assertRaises(Problem):
            submission({**self.spec, "reviewEngine":"astra", "primaryReviewEnabled":False})
        spec, key = submission(paid)
        self.assertEqual(self.jobs.submit(spec, key)["reviewEngine"], "astra")
        self.assertEqual(self.jobs.submit(spec, key)["status"], "queued")
        self.assertEqual(self.jobs.pending.qsize(), 1)
        with self.assertRaises(Problem) as conflict:
            self.jobs.submit(self.spec, key, resume_reviews=True)
        self.assertEqual(conflict.exception.status, 409)

    def test_full_song_separation_is_part_of_the_job_and_needs_a_current_review_path(self):
        paid = {**self.spec, "reviewEngine":"astra", "apiKey":"fixture", "audioSource":"mix"}
        free = {**self.spec, "primaryReviewEnabled":False, "audioSource":"mix"}
        for request in (paid, free):
            spec, key = submission(request)
            self.assertEqual(spec["audioSource"], "mix")
        for request in ({**paid, "audioSource":"solo"}, {**paid, "audioSource":True},
                        {**self.spec, "apiKey":"fixture", "audioSource":"mix"}):
            with self.subTest(request=request), self.assertRaises(Problem):
                submission(request)
        spec, key = submission(paid)
        self.assertEqual(self.jobs.submit(spec, key)["audioSource"], "mix")
        solo, _ = submission({**self.spec, "id":spec["id"], "reviewEngine":"astra", "apiKey":"fixture"})
        with self.assertRaises(Problem) as conflict:
            self.jobs.submit(solo, key)
        self.assertEqual(conflict.exception.status, 409)

    def test_idempotent_keyless_recovery(self):
        spec, key = submission({**self.spec, "apiKey":"test-connected-key"})
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            records = list(pool.map(lambda _: self.jobs.submit(spec, key), range(4)))
        self.assertTrue(all(record["status"] == "queued" for record in records))
        self.assertEqual(self.jobs.pending.qsize(), 1)
        job = self.root / spec["id"]
        self.assertEqual(json.loads((job / "job.json").read_text()), {"secondaryReviewMode":"full", "secondaryBudgetUsd":0, **spec})
        self.assertNotIn(key, (job / "job.json").read_text())
        with self.assertRaises(Problem) as conflict:
            self.jobs.submit({**spec, "startSeconds":6}, key)
        self.assertEqual(conflict.exception.status, 409)
        with patch.object(Jobs, "work", return_value=None):
            restarted = Jobs(self.root)
        self.assertTrue(restarted.status(job)["retryable"])
        self.assertEqual(restarted.submit(spec, key)["status"], "queued")
        save(job / "result.json", {"status":"ready"})
        self.assertEqual(restarted.submit(spec, key)["status"], "ready")
        self.assertEqual(restarted.pending.qsize(), 1)

    def test_budget_is_immutable_across_omitted_retry_and_recovered_publication(self):
        spec, key = submission({**self.spec, "apiKey":"fixture", "secondaryBudgetUsd":0})
        self.assertEqual(self.jobs.submit(spec, key)["secondaryBudgetUsd"], 0)
        self.assertEqual(self.jobs.submit(self.spec, "renewed")["secondaryBudgetUsd"], 0)
        job = self.root / spec["id"]
        save(job / "published.json", {"status":"ready", "retryable":True, "title":"Previous"})
        with patch.object(Jobs, "work", return_value=None):
            restarted = Jobs(self.root)
        self.assertEqual(restarted.status(job)["secondaryBudgetUsd"], 0)
        restarted.submit(self.spec, "renewed", resume_reviews=True)
        self.assertEqual(json.loads((job / "job.json").read_text()), {"secondaryReviewMode":"full", **spec})
        with self.assertRaises(Problem) as conflict:
            restarted.submit({**self.spec, "secondaryBudgetUsd":0.01}, key, resume_reviews=True)
        self.assertEqual(conflict.exception.status, 409)

    def test_paid_legacy_requests_can_only_read_existing_results(self):
        legacy = {**self.spec, "secondaryBudgetUsd":1, "secondaryReviewMode":"full"}
        with self.assertRaises(Problem) as denied:
            self.jobs.submit(legacy, "key")
        self.assertEqual(denied.exception.status, 409)
        self.assertTrue(self.jobs.pending.empty())
        job = self.root / legacy["id"]
        job.mkdir()
        save(job / "job.json", legacy)
        save(job / "result.json", {"status":"ready", "retryable":True})
        self.assertEqual(self.jobs.submit(legacy, "key")["status"], "ready")
        self.assertTrue(self.jobs.pending.empty())
        self.assertEqual(self.jobs.submit(legacy, "key", resume_reviews=True)["status"], "ready")
        self.assertTrue(self.jobs.pending.empty())
        self.assertEqual(json.loads((job / "job.json").read_text()), legacy)

    def test_review_mode_defaults_and_resume_uses_original_choice(self):
        legacy_job = self.root / self.spec["id"]
        legacy_job.mkdir()
        save(legacy_job / "job.json", self.spec)
        self.assertEqual(self.jobs.status(legacy_job)["secondaryReviewMode"], "full")
        self.assertEqual(self.jobs.submit({**self.spec, "secondaryReviewMode":"full"}, "key")["secondaryReviewMode"], "full")
        with self.assertRaises(Problem) as changed:
            self.jobs.submit({**self.spec, "secondaryReviewMode":"sampled"}, "key")
        self.assertEqual(changed.exception.status, 409)
        new = {**self.spec, "id":str(uuid.uuid4())}
        spec, key = submission({**new, "apiKey":"key", "secondaryReviewMode":"sampled"})
        self.assertEqual(self.jobs.submit(spec, key)["secondaryReviewMode"], "sampled")
        self.assertEqual(self.jobs.submit(new, key)["secondaryReviewMode"], "sampled")
        with self.assertRaises(Problem):
            self.jobs.submit({**new, "secondaryReviewMode":"full"}, key, resume_reviews=True)

    def test_rejects_invalid_inputs(self):
        for name, value in [("id","../x"), ("videoId","file:///tmp"), ("mode",[]),
                            ("secondaryReviewMode", None), ("secondaryReviewMode", True), ("secondaryReviewMode", "less"),
                            ("secondaryBudgetUsd", True), ("secondaryBudgetUsd", None), ("secondaryBudgetUsd", "0"),
                            ("secondaryBudgetUsd", -0.001), ("secondaryBudgetUsd", float("inf")),
                            ("secondaryBudgetUsd", float("nan")), ("startSeconds", True), ("startSeconds",float("nan")), ("apiKey","test\nkey")]:
            with self.subTest(name=name), self.assertRaises(Problem):
                submission({**self.spec, "apiKey":"test", name:value})

    def test_expired_job_is_pruned_on_admission(self):
        job = self.root / self.spec["id"]
        job.mkdir()
        save(job / "job.json", self.spec)
        save(job / "result.json", {"status":"ready"})
        os.utime(job / "result.json", (0, 0))
        self.assertTrue(self.jobs.capacity())
        self.assertFalse(job.exists())

    def test_metadata_lookups_are_bounded_across_requests(self):
        durations = Durations()
        fetching = threading.Barrier(3, timeout=5)
        release = threading.Event()

        def lookup(video_id):
            fetching.wait()
            self.assertTrue(release.wait(timeout=5))
            return 19

        with patch("service.youtube_duration", side_effect=lookup), concurrent.futures.ThreadPoolExecutor(2) as pool:
            requests = [pool.submit(durations.get, video_id) for video_id in ("practice005", "practice001")]
            try:
                fetching.wait()
                for video_id in ("practice005", "practice002"):
                    with self.assertRaises(Problem) as busy:
                        durations.get(video_id)
                    self.assertEqual(busy.exception.status, 429)
            finally:
                release.set()
            self.assertEqual([request.result() for request in requests], [19, 19])

    def test_http_auth_and_ranges(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        server.auth, server.jobs, server.durations = b"Bearer runner-test", self.jobs, Durations()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        job = self.root / self.spec["id"]
        (job / "assets").mkdir(parents=True)
        save(job / "job.json", {**self.spec, "secondaryBudgetUsd":0})
        save(job / "result.json", {"status":"ready"})
        (job / "assets/performance.mp4").write_bytes(b"12345678")
        path = "/jobs/" + job.name + "/performance.mp4"
        def request(method, url, auth=True, **headers):
            with closing(http.client.HTTPConnection("127.0.0.1", server.server_port)) as client:
                if auth:
                    headers["Authorization"] = "Bearer runner-test"
                client.request(method, url, headers=headers)
                response = client.getresponse()
                return response.status, response.headers, response.read()
        draft_path = "/jobs/" + job.name + "/draft.json"
        (job / "result.json").unlink()
        self.jobs.active.add(job.name)
        self.assertEqual(request("GET", draft_path)[0], 404)
        self.assertEqual(request("GET", path)[0], 404)
        save(job / "assets/draft.json", {"events":[{"id":0}], "playbackAvailable":True})
        self.assertEqual(request("GET", draft_path, auth=False)[0], 401)
        self.assertEqual(json.loads(request("GET", draft_path)[2])["events"], [{"id":0}])
        self.assertEqual(request("GET", path, Range="bytes=1-3")[2], b"234")
        self.assertEqual(request("GET", "/jobs/" + job.name + "/score.json")[0], 404)
        self.assertEqual(request("GET", "/jobs/" + job.name + "/generation-cost.json")[0], 404)
        self.jobs.active.remove(job.name)
        save(job / "result.json", {"status":"ready"})
        metadata = "/video-duration/" + self.spec["videoId"]
        self.assertEqual(request("GET", metadata, auth=False)[0], 401)
        self.assertEqual(request("GET", "/video-duration/invalid")[0], 400)
        with patch("service.youtube_duration", return_value=19) as lookup:
            for _ in range(2):
                self.assertEqual(json.loads(request("GET", metadata)[2])["durationSeconds"], 19)
            lookup.assert_called_once_with(self.spec["videoId"])
        with patch("service.youtube_duration", return_value=None) as lookup:
            for _ in range(2):
                self.assertEqual(request("GET", "/video-duration/practice005")[0], 503)
            lookup.assert_called_once()
        with patch("service.youtube_duration", side_effect=SourceUnavailable) as lookup:
            for _ in range(2):
                status, _, body = request("GET", "/video-duration/practice006")
                self.assertEqual((status, json.loads(body)), (422, {"error":"source_unavailable"}))
            lookup.assert_called_once()
        for method in ("GET","POST","HEAD","DELETE"):
            self.assertEqual(request(method, path, auth=False)[0], 401)
        self.assertEqual(request("GET", "/jobs/" + job.name + "/job.json")[0], 404)
        self.assertEqual(request("GET", "/jobs/" + job.name + "/../job.json")[0], 404)
        status, headers, data = request("GET", path, Range="bytes=-3")
        self.assertEqual((status, headers["Content-Range"], data), (206, "bytes 5-7/8", b"678"))
        self.assertEqual(request("GET", path, Range="bytes=3-4")[2], b"45")
        self.assertEqual(request("GET", path, Range="bytes=8-")[0], 416)
        self.assertEqual(request("HEAD", path)[2], b"")
        partial = {"status":"ready", "retryable":True, "secondaryBudgetUsd":0, "reviewCoverage":{"reviewed":0, "total":40}, "secondaryReviewMode":"full"}
        save(job / "result.json", partial)
        self.assertEqual(self.jobs.submit(self.spec, "test-key"), partial)
        self.assertEqual(self.jobs.pending.qsize(), 0)
        self.assertEqual(self.jobs.submit(self.spec, "test-key", resume_reviews=True)["status"], "queued")
        self.assertEqual(self.jobs.submit(self.spec, "test-key", resume_reviews=True)["status"], "queued")
        self.assertEqual(self.jobs.pending.qsize(), 1)
        self.assertEqual(request("GET", path, Range="bytes=3-4")[2], b"45")
        with patch.object(Jobs, "work", return_value=None):
            self.assertEqual(Jobs(self.root).status(job), partial)


if __name__ == "__main__":
    unittest.main()
