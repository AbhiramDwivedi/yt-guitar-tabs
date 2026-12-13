import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from media import SourceDeliveryFailed, SourceUnavailable, prepare, youtube_duration, youtube_source


class PublicMetadataTests(unittest.TestCase):
    def setUp(self):
        self.video_id = "practice005"

    def page(self, status, live=False, **playability):
        player = {"playabilityStatus":{"status":status, **playability}, "videoDetails":{
            "videoId":self.video_id, "lengthSeconds":"19", "isLiveContent":live}}
        return io.BytesIO(("var ytInitialPlayerResponse = " + json.dumps(player) + ";").encode())

    def test_uses_available_public_player_metadata(self):
        with patch("media.urlopen", return_value=self.page("OK")), patch("media.subprocess.check_output") as extract:
            self.assertEqual(youtube_duration(self.video_id),19)
            extract.assert_not_called()

    def test_format_selection_recovers_missing_player_metadata(self):
        finished = json.dumps({"id":self.video_id,"live_status":"was_live","duration":32})
        with patch("media.urlopen", return_value=self.page("LOGIN_REQUIRED")), patch("media.subprocess.check_output",return_value=finished) as extract:
            self.assertEqual(youtube_duration(self.video_id),32)
            self.assertIn("--dump-single-json", extract.call_args.args[0])

    def test_live_and_invalid_metadata_have_no_reported_duration(self):
        with patch("media.urlopen", return_value=self.page("OK",live=True)), patch("media.subprocess.check_output",return_value="null"):
            self.assertIsNone(youtube_duration(self.video_id))

    def test_active_and_upcoming_videos_have_explicit_source_failures(self):
        for state in ("is_live", "is_upcoming", "post_live"):
            output = json.dumps({"id":self.video_id,"live_status":state,"duration":32})
            with self.subTest(state=state), patch("media.urlopen", side_effect=TimeoutError), \
                    patch("media.subprocess.check_output", return_value=output), self.assertRaises(SourceUnavailable):
                youtube_duration(self.video_id)

    def test_private_player_reason_disambiguates_extractor_failure(self):
        page = self.page("LOGIN_REQUIRED", reason="Private video")
        with patch("media.urlopen", return_value=page), \
                patch("media.subprocess.check_output", side_effect=subprocess.TimeoutExpired("yt-dlp", 10)), \
                self.assertRaises(SourceUnavailable):
            youtube_duration(self.video_id)

    def test_inconclusive_extractor_errors_leave_duration_unknown(self):
        for message in ("Video unavailable", "Sign in to confirm you’re not a bot", "HTTP Error 403: Forbidden"):
            error = subprocess.CalledProcessError(1, "yt-dlp", stderr=f"ERROR: [youtube] {self.video_id}: {message}")
            with self.subTest(message=message), patch("media.urlopen", side_effect=TimeoutError), \
                    patch("media.subprocess.check_output", side_effect=error):
                self.assertIsNone(youtube_duration(self.video_id))

    def test_incomplete_and_mismatched_metadata_leave_duration_unknown(self):
        for info in ({"id":self.video_id,"duration":32},
                     {"id":self.video_id,"live_status":"not_live","duration":None},
                     {"id":"practice006","live_status":"not_live","duration":32}):
            with self.subTest(info=info), patch("media.urlopen", side_effect=TimeoutError), \
                    patch("media.subprocess.check_output", return_value=json.dumps(info)):
                self.assertIsNone(youtube_duration(self.video_id))

    def test_library_duration_skips_youtube(self):
        with patch("media.library_source", return_value=(Path("library.mp4"), "Fixture", "Test")), \
                patch("media.duration", return_value=19), patch("media.urlopen") as watch, \
                patch("media.subprocess.check_output") as extract:
            self.assertEqual(youtube_duration(self.video_id), 19)
        watch.assert_not_called()
        extract.assert_not_called()

    def test_passage_past_end_never_downloads(self):
        output = json.dumps({"id":self.video_id,"live_status":"not_live","duration":12})
        with tempfile.TemporaryDirectory() as tmp, patch("media.subprocess.check_output", return_value=output), \
                patch("media.subprocess.run") as download, self.assertRaisesRegex(SourceUnavailable, "past the end"):
            youtube_source(self.video_id, 12, "preview", Path(tmp))
        download.assert_not_called()

    def test_download_timeout_remains_retryable_without_a_second_download(self):
        output = json.dumps({"id":self.video_id,"live_status":"not_live","duration":32,"title":"Fixture"})
        with tempfile.TemporaryDirectory() as tmp, patch("media.subprocess.check_output", return_value=output), \
                patch("media.subprocess.run", side_effect=subprocess.TimeoutExpired("yt-dlp", 1200)) as download, \
                self.assertRaises(SourceDeliveryFailed):
            youtube_source(self.video_id, 0, "preview", Path(tmp))
        download.assert_called_once()

    def test_partial_clip_and_ffmpeg_error_are_retryable_and_private(self):
        source = (Path("source.mkv"), 0, 15, "Fixture", "Test")
        for ffmpeg_error in (None, subprocess.CalledProcessError(1, "ffmpeg", stderr="fixture-secret")):
            with self.subTest(ffmpeg_error=ffmpeg_error), tempfile.TemporaryDirectory() as tmp, \
                    patch("media.youtube_source", return_value=source), patch("media.duration", return_value=5), \
                    patch("media.subprocess.run", side_effect=ffmpeg_error) as ffmpeg, \
                    self.assertRaises(SourceDeliveryFailed) as failed:
                prepare(Path(tmp), self.video_id, 0, "preview")
            self.assertEqual(ffmpeg.call_args.kwargs["stderr"], subprocess.DEVNULL)
            self.assertNotIn("fixture-secret", str(failed.exception))
