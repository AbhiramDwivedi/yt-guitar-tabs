"""Build the exact, clip-relative media used by both the player and the transcriber."""
import json
import math
from pathlib import Path
import re
from urllib.request import urlopen, Request
import subprocess
import shutil
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PREVIEW_SECONDS = 15
MAX_FULL_SECONDS = 20 * 60


class JobError(Exception):
    """A message suitable for the job owner."""


class SourceError(JobError):
    """A safe failure to report before model review starts."""


class SourceUnavailable(SourceError):
    reason, retryable = "source_unavailable", False

    def __init__(self, message="This YouTube recording is unavailable. Choose a finished public video."):
        super().__init__(message)


class SourceDeliveryFailed(SourceError):
    reason, retryable = "source_delivery_failed", True

    def __init__(self, message="YouTube could not deliver this recording. No model reviews ran on this attempt. Try again later."):
        super().__init__(message)


def duration(path):
    result = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
                                      "format=duration", "-of", "csv=p=0", str(path)],
                                     text=True, stderr=subprocess.DEVNULL)
    return float(result.strip())


def length_for(total, start, mode):
    if not math.isfinite(total) or total <= start:
        raise SourceUnavailable("The start time is past the end of the video.")
    length = total - start
    if mode == "preview":
        return min(PREVIEW_SECONDS, length)
    if length > MAX_FULL_SECONDS:
        raise SourceUnavailable("Full transcriptions support up to 20 minutes from the selected start time.")
    return length


def still_picture(video):
    """Return true only after every decoded video frame has the same pixel hash."""
    command = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-threads", "1", "-i", str(video), "-map", "0:v:0",
               "-an", "-fps_mode", "passthrough", "-threads", "1", "-f", "framemd5", "-"]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as process:
        first = None
        try:
            for line in process.stdout:
                if line.startswith("#") or not line.strip():
                    continue
                digest = line.rsplit(",", 1)[-1].strip()
                if not re.fullmatch(r"[0-9a-f]{32}", digest) or (first is not None and digest != first):
                    return False
                first = digest
            return process.wait() == 0 and first is not None
        finally:
            if process.poll() is None:
                process.terminate()


def library_song(video_id):
    catalog = json.loads((ROOT / "public/data/songs.json").read_text())
    return next((song for song in catalog if song["id"] == video_id), None)


def library_source(video_id):
    song = library_song(video_id)
    if song:
        path = ROOT / "public" / song["video"].split("?", 1)[0].lstrip("/")
        if path.is_file():
            return path, song["title"], song["artist"]
    return None


YOUTUBE_BASE = ["yt-dlp", "--ignore-config", "--no-plugin-dirs", "--no-cache-dir", "--no-playlist",
           "--no-cookies", "--no-cookies-from-browser", "--no-progress", "--no-warnings"]
YOUTUBE = [*YOUTUBE_BASE, "--socket-timeout", "20", "--retries", "2", "--extractor-retries", "1",
           "-f", "bv[height<=720][vcodec^=avc1][protocol=https]+ba[protocol=https]/b[height<=720][protocol=https]/bv[height<=720]+ba/b"]
# Only match source-specific explanations. Generic "Video unavailable", bot
# checks, format selection errors and HTTP errors can all affect public videos.
UNAVAILABLE_REASON = re.compile(
    r"(?:^|^Video unavailable[.!]\s+)(?:Private video\b|This video is private\b|"
    r"This video has been removed\b|This video is no longer available (?:due to a copyright claim|"
    r"because the YouTube account associated with this video has been terminated)\b|"
    r"The uploader has not made this video available in your country\b|"
    r"This video is not available from your location due to geo restriction\b|"
    r"Sign in to confirm your age\b|Join this channel to get access to members-only content\b)", re.IGNORECASE)
UNFINISHED = "Choose a finished public YouTube video with a known duration."


def renderer_text(value):
    return value.get("simpleText") or "".join(part["text"] for part in value.get("runs", []))


def positive_seconds(value):
    try:
        seconds = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return seconds if math.isfinite(seconds) and seconds > 0 else None


def watch_page_duration(video_id):
    url = "https://www.youtube.com/watch?v=" + video_id
    request = Request(url, headers={"User-Agent":"TabSession/1.0", "Accept":"text/html", "Accept-Language":"en"})
    with urlopen(request, timeout=3) as response:
        page = response.read(2 * 1024**2).decode("utf-8", errors="replace")
    match = re.search(r"\bytInitialPlayerResponse\s*=\s*", page)
    if not match:
        return None
    player, _ = json.JSONDecoder().raw_decode(page, match.end())
    details = player.get("videoDetails", {})
    playability = player.get("playabilityStatus", {})
    status = playability.get("status")
    if details.get("videoId") not in (None, video_id):
        return None
    if status == "LIVE_STREAM_OFFLINE" or any(details.get(key) is True for key in ("isLive", "isUpcoming", "isPostLiveDvr")):
        raise SourceUnavailable(UNFINISHED)
    if status in ("ERROR", "UNPLAYABLE", "LOGIN_REQUIRED", "AGE_CHECK_REQUIRED"):
        error = playability.get("errorScreen", {}).get("playerErrorMessageRenderer", {})
        reasons = (playability.get("reason") or "", renderer_text(error.get("reason", {})),
                   renderer_text(error.get("subreason", {})))
        if any(UNAVAILABLE_REASON.match(reason) for reason in reasons):
            raise SourceUnavailable()
    if status == "OK" and details.get("videoId") == video_id and not details.get("isLiveContent"):
        return positive_seconds(details.get("lengthSeconds"))
    return None


def watch_duration(video_id):
    try:
        return watch_page_duration(video_id)
    except (OSError, ValueError, AttributeError, TypeError, KeyError):
        return None


def youtube_info(video_id, *, quick=False):
    options = ["--socket-timeout", "5", "--retries", "0", "--extractor-retries", "0"] if quick else []
    try:
        output = subprocess.check_output([
            *YOUTUBE, *options, "--skip-download", "--dump-single-json", "--", "https://www.youtube.com/watch?v=" + video_id,
        ], text=True, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=10 if quick else 90)
        info = json.loads(output)
    except subprocess.CalledProcessError as exc:
        # The extractor uses a separate prefix-free error for country blocks.
        # Examine stderr in memory and only retain the classification.
        prefix = f"ERROR: [youtube] {video_id}: "
        for line in (exc.stderr or "").splitlines():
            if (line.startswith(prefix) and UNAVAILABLE_REASON.match(line[len(prefix):])
                    or line.startswith("ERROR: The uploader has not made this video available in your country")):
                raise SourceUnavailable() from None
        raise SourceDeliveryFailed() from None
    except (OSError, subprocess.SubprocessError, ValueError):
        raise SourceDeliveryFailed() from None
    if not isinstance(info, dict) or info.get("id") != video_id:
        raise SourceDeliveryFailed()
    if info.get("is_live") is True or info.get("live_status") in ("is_live", "is_upcoming", "post_live"):
        raise SourceUnavailable(UNFINISHED)
    return info, output


def youtube_duration(video_id):
    recording = library_source(video_id)
    if recording:
        try:
            return positive_seconds(duration(recording[0]))
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
    blocked = None
    try:
        seconds = watch_duration(video_id)
        if seconds:
            return seconds
    except SourceUnavailable as exc:
        blocked = exc
    # A partial metadata print can return literal NA values even when the same
    # public video has playable formats. Select formats as the generation path does.
    try:
        info, _ = youtube_info(video_id, quick=True)
        if info.get("live_status") in ("not_live", "was_live") and (seconds := positive_seconds(info.get("duration"))):
            return seconds
    except SourceDeliveryFailed:
        pass
    if blocked:
        raise blocked
    return None


def youtube_source(video_id, start, mode, temp):
    info_path = temp / "info.json"
    try:
        info, output = youtube_info(video_id)
    except SourceDeliveryFailed:
        # One cheap probe can confirm a source-specific loss even when the
        # extractor could not produce metadata. It cannot verify downloadability.
        try:
            watch_duration(video_id)
        except SourceUnavailable as exc:
            raise exc from None
        raise
    total = positive_seconds(info.get("duration")) or watch_duration(video_id)
    if total is None:
        raise SourceDeliveryFailed()
    length = length_for(total, start, mode)
    try:
        title, artist = info.get("track") or info["title"], info.get("artist") or info.get("uploader") or ""
        # Only the temporary file and the download process need the signed URLs.
        info_path.write_text(output)
        # yt-dlp passes range seeks to FFmpeg for separate audio and video streams.
        # Accurate cuts need re-encoding at the first frame, including non-keyframe starts.
        subprocess.run([*YOUTUBE, "--load-info-json", str(info_path),
                        "--download-sections", f"*{start}-{start+length:.6f}", "--force-keyframes-at-cuts",
                        "--merge-output-format", "mkv", "--max-filesize", "768M",
                        "-o", str(temp / "source.%(ext)s")],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=1200)
        sources = [p for p in temp.glob("source.*") if p.suffix in (".mkv", ".mp4", ".webm", ".mov")]
        if len(sources) != 1:
            raise SourceDeliveryFailed()
        return sources[0], 0, length, title, artist
    except (subprocess.SubprocessError, KeyError, ValueError, OSError):
        raise SourceDeliveryFailed() from None


def prepare(folder, video_id, start, mode):
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        temp = Path(tmp)
        try:
            library = library_source(video_id)
            if library:
                source, title, artist = library
                total = positive_seconds(duration(source))
                if total is None:
                    raise ValueError("Missing library media duration")
                offset, length = start, length_for(total, start, mode)
            else:
                source, offset, length, title, artist = youtube_source(video_id, start, mode, temp)
            video, poster = temp / "performance.mp4", temp / "poster.jpg"
            if library and mode == "full" and start == 0:
                shutil.copyfile(source, video)
            else:
                subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", str(offset),
                                "-i", str(source), "-t", str(length), "-map", "0:v:0", "-map", "0:a:0",
                                "-map_metadata", "-1", "-vf",
                                "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
                                "-c:v", "libx264", "-threads", "3", "-preset", "veryfast", "-crf", "22",
                                "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
                                str(video)], stderr=subprocess.DEVNULL, check=True, timeout=1200)
            seconds = positive_seconds(duration(video))
            if seconds is None or abs(seconds - length) > 1.5:
                raise SourceDeliveryFailed("The downloaded recording ended before the selected passage. Try again later.")
            subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", str(min(seconds / 2, 1)),
                            "-i", str(video), "-frames:v", "1", "-q:v", "3", str(poster)],
                           stderr=subprocess.DEVNULL, check=True, timeout=60)
            if not poster.is_file():
                raise SourceDeliveryFailed("The selected passage yielded no video frames. Try again later.")
            video.replace(folder / video.name)
            poster.replace(folder / poster.name)
        except (OSError, subprocess.SubprocessError, ValueError):
            raise SourceDeliveryFailed("The recording could not be prepared. No model reviews ran on this attempt. Try again later.") from None
        return {"title":title, "artist":artist, "source":"https://www.youtube.com/watch?v=" + video_id
                + (f"&t={start}s" if start else ""), "sourceStartSeconds":start}
