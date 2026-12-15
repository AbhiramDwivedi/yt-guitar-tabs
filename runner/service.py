"""Authenticated loopback API for the YT Guitar Tabs media runner."""
from collections import OrderedDict
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import time
import threading
from urllib.parse import urlsplit

from media import SourceUnavailable, youtube_duration

ID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}")
ASSETS = {
    "score.json":"application/json", "decisions.json":"application/json",
    "generation-cost.json":"application/json", "performance.mp4":"video/mp4", "poster.jpg":"image/jpeg",
    "performance.mid":"audio/midi", "tab.gp5":"application/octet-stream", "tab.txt":"text/plain; charset=utf-8",
}
RETENTION_SECONDS = 30 * 86400
MAX_RETAINED = 256
MAX_ROOT_BYTES = 8 * 1024**3
MIN_FREE_BYTES = 2 * 1024**3
INTERRUPTED = {"status":"failed", "retryable":True, "error":"The runner restarted. Resume this transcription to continue."}


def read(path):
    return json.loads(path.read_text())


def save(path, obj):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        json.dump(obj, out, allow_nan=False)
    os.replace(out.name, path)


class Problem(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


def submission(data):
    if not isinstance(data, dict) or set(data) - {"id", "videoId", "startSeconds", "mode", "apiKey", "resumeReviews", "secondaryBudgetUsd", "secondaryReviewMode", "primaryReviewEnabled", "reviewEngine", "audioSource"}:
        raise Problem(400, "Invalid generation request")
    job_id, video_id, key = data.get("id"), data.get("videoId"), data.get("apiKey")
    primary = data.get("primaryReviewEnabled", True)
    if type(primary) is not bool or (primary and (not isinstance(key, str) or not re.fullmatch(r"[!-~]{1,512}", key))):
        raise Problem(400, "Invalid review authorization")
    if not primary and ("apiKey" in data or data.get("secondaryBudgetUsd", 0) != 0):
        raise Problem(400, "Audio-only jobs cannot authorize paid reviews")
    mode, start = data.get("mode"), data.get("startSeconds", 0)
    if (type(data.get("resumeReviews", False)) is not bool or not isinstance(job_id, str) or not ID.fullmatch(job_id)
            or not isinstance(video_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id)
            or mode not in ("preview", "full") or type(start) not in (int, float)
            or not 0 <= start <= 1_000_000 or not math.isfinite(start)):
        raise Problem(400, "Invalid generation request")
    spec = {"id":job_id, "videoId":video_id, "startSeconds":start, "mode":mode}
    if "reviewEngine" in data:
        if data["reviewEngine"] != "astra" or not primary or data.get("secondaryBudgetUsd", 0) != 0:
            raise Problem(400, "Invalid review engine")
        spec["reviewEngine"] = "astra"
    if not primary:
        spec.update(primaryReviewEnabled=False, secondaryBudgetUsd=0)
    if "audioSource" in data:
        # Only the current review paths read a separated stem. Older Gemini reviews assume a solo recording.
        if data["audioSource"] != "mix" or (primary and spec.get("reviewEngine") != "astra"):
            raise Problem(400, "Invalid audio source")
        spec["audioSource"] = "mix"
    if "secondaryReviewMode" in data:
        review_mode = data["secondaryReviewMode"]
        if review_mode not in ("full", "sampled"):
            raise Problem(400, "Invalid secondary review mode")
        spec["secondaryReviewMode"] = review_mode
    if "secondaryBudgetUsd" in data:
        budget = data["secondaryBudgetUsd"]
        if type(budget) not in (int, float) or not 0 <= budget <= sys.float_info.max:
            raise Problem(400, "Invalid secondary review budget")
        spec["secondaryBudgetUsd"] = budget
    return spec, key


class Durations:
    SOURCE_UNAVAILABLE = object()

    def __init__(self):
        self.cache = OrderedDict()
        self.active = set()
        self.lock = threading.Lock()

    def get(self, video_id):
        with self.lock:
            if video_id in self.cache:
                expires, value = self.cache[video_id]
                if expires > time.monotonic():
                    self.cache.move_to_end(video_id)
                    return value
                del self.cache[video_id]
            if video_id in self.active or len(self.active) >= 2:
                raise Problem(429, "Metadata lookup busy")
            self.active.add(video_id)
        try:
            try:
                seconds = youtube_duration(video_id)
            except SourceUnavailable:
                seconds = self.SOURCE_UNAVAILABLE
            ttl = 60 if seconds is None or seconds is self.SOURCE_UNAVAILABLE else 86400
            with self.lock:
                self.cache[video_id] = (time.monotonic() + ttl, seconds)
                if len(self.cache) > 512:
                    self.cache.popitem(last=False)
            return seconds
        finally:
            with self.lock:
                self.active.remove(video_id)


class Jobs:
    def __init__(self, root):
        self.root = root
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.pending = queue.Queue(maxsize=8)
        self.active = set()
        threading.Thread(target=self.work, daemon=True).start()

    def recover(self, job):
        work = job / "work"
        if not (work / "notes.json").is_file() or not (work / "metadata.json").is_file():
            return read(job / "published.json") if (job / "published.json").is_file() else INTERRUPTED
        # This subprocess only reads saved detections/dispositions and exports the
        # ledger, including any requests interrupted before they produced receipts.
        env = {k:os.environ[k] for k in ("PATH", "HOME", "TMPDIR", "LANG", "TAB_SESSION_RUNTIME",
               "TAB_SESSION_ENGINE_REVISION", "PYTHONDONTWRITEBYTECODE", "OPENBLAS_NUM_THREADS") if k in os.environ}
        command = [sys.executable, str(Path(__file__).with_name("generate.py")), "--publish-checkpoint", str(job)]
        try:
            subprocess.run(command, check=True, env=env, timeout=120, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return read(job / "result.json")
        except (subprocess.SubprocessError, OSError):
            return {**INTERRUPTED, "error":"The saved checkpoint could not be published. Earlier exports are preserved."}

    def status(self, job):
        with self.lock:
            if not (job / "job.json").is_file():
                raise Problem(404, "Unknown job")
            if (job / "result.json").is_file():
                result = read(job / "result.json")
            elif job.name not in self.active:
                result = self.recover(job)
            elif (job / "progress.json").is_file():
                result = {"status":"processing", **read(job / "progress.json")}
            else:
                result = {"status":"queued"}
            spec = read(job / "job.json")
            summary = {**result, "secondaryReviewMode":spec.get("secondaryReviewMode", "full")}
            if spec.get("primaryReviewEnabled") is False:
                summary["primaryReviewEnabled"] = False
            if "reviewEngine" in spec:
                summary["reviewEngine"] = spec["reviewEngine"]
            if "audioSource" in spec:
                summary["audioSource"] = spec["audioSource"]
            if "secondaryBudgetUsd" in spec:
                summary["secondaryBudgetUsd"] = spec["secondaryBudgetUsd"]
            return summary

    def capacity(self, resuming=None):
        cutoff = time.time() - RETENTION_SECONDS
        count = used = 0
        for job in self.root.iterdir():
            marker = job / "job.json"
            if job.is_symlink() or not ID.fullmatch(job.name) or not marker.is_file():
                continue
            last_change = job / "result.json"
            last_change = last_change if last_change.exists() else marker
            if job != resuming and job.name not in self.active and last_change.stat().st_mtime < cutoff:
                shutil.rmtree(job)
                continue
            count += job != resuming
            for directory, _, files in os.walk(job):
                for name in files:
                    try:
                        used += (Path(directory) / name).stat().st_size
                    except FileNotFoundError:
                        pass  # The current job may have finished an intermediate file.
        return count < MAX_RETAINED and used < MAX_ROOT_BYTES and shutil.disk_usage(self.root).free >= MIN_FREE_BYTES

    def submit(self, spec, key, resume_reviews=False):
        job = self.root / spec["id"]
        with self.lock:
            if (job / "job.json").is_file():
                original = read(job / "job.json")
                if "secondaryBudgetUsd" not in spec and "secondaryBudgetUsd" in original:
                    spec = {**spec, "secondaryBudgetUsd":original["secondaryBudgetUsd"]}
                original.setdefault("secondaryReviewMode", "full")
                spec = {**spec, "secondaryReviewMode":spec.get("secondaryReviewMode", original["secondaryReviewMode"])}
                if original != spec:
                    raise Problem(409, "Job ID already used with different input")
                state = self.status(job)
                if (original.get("secondaryBudgetUsd") != 0 or job.name in self.active or not state.get("retryable")
                        or (state["status"] == "ready" and not resume_reviews)):
                    return state
            elif resume_reviews:
                raise Problem(404, "Unknown job")
            elif spec.get("secondaryBudgetUsd", 0) != 0:
                raise Problem(409, "Second reviews are unavailable for new jobs")
            else:
                spec = {**spec, "secondaryBudgetUsd":0}
            if self.pending.full() or not self.capacity(resuming=job):
                raise Problem(429, "Runner is busy")
            job.mkdir(mode=0o700, exist_ok=True)
            if (job / "result.json").is_file() and self.status(job)["status"] == "ready":
                save(job / "published.json", self.status(job))
            save(job / "job.json", {**spec, "secondaryReviewMode":spec.get("secondaryReviewMode", "full")})
            (job / "result.json").unlink(missing_ok=True)
            (job / "progress.json").unlink(missing_ok=True)
            self.active.add(job.name)
            self.pending.put_nowait((job, key))
            return self.status(job)

    def work(self):
        while True:
            try:
                job, key = self.pending.get(timeout=3600)
            except queue.Empty:
                with self.lock:
                    self.capacity()
                continue
            try:
                with self.lock:
                    if shutil.disk_usage(self.root).free < MIN_FREE_BYTES:
                        published = job / "published.json"
                        result = read(published) if published.exists() else {"status":"failed", "error":"The runner is out of storage."}
                        save(job / "result.json", result)
                        continue
                save(job / "progress.json", {"stage":"Starting transcription"})
                # The media child gets the submitting user's key and the runtime paths.
                # Omit the bearer secret, developer credentials and unrelated host environment.
                env = {name:os.environ[name] for name in (
                    "PATH", "HOME", "TMPDIR", "LANG", "TAB_SESSION_MODEL_DIR", "PYTHONDONTWRITEBYTECODE",
                    "SSL_CERT_FILE", "XDG_CACHE_HOME", "TAB_SESSION_RUNTIME", "TAB_SESSION_ENGINE_REVISION", "OPENBLAS_NUM_THREADS") if name in os.environ}
                if key is not None:
                    env["OPENROUTER_API_KEY"] = key
                with subprocess.Popen([sys.executable, str(Path(__file__).with_name("generate.py")), str(job)],
                                      env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, start_new_session=True) as proc:
                    env.clear()
                    key = None
                    proc.wait()
                published = job / "published.json"
                result = read(job / "result.json") if (job / "result.json").exists() else INTERRUPTED
                if result["status"] == "failed" and published.exists():
                    result = self.recover(job)
                save(job / "result.json", result)
                if result["status"] == "ready" and not result.get("retryable") and not result.get("needsReceiptReconciliation"):
                    published.unlink(missing_ok=True)
                    shutil.rmtree(job / "work", ignore_errors=True)
            except Exception:
                if not (job / "result.json").exists():
                    published = job / "published.json"
                    save(job / "result.json", self.recover(job) if published.exists() else INTERRUPTED)
            finally:
                key = None
                with self.lock:
                    self.active.discard(job.name)
                self.pending.task_done()


def interval(header, size):
    if header is None:
        return 0, size - 1
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", header, re.ASCII)
    if not match or not any(match.groups()) or len(header) > 128:
        raise Problem(416, "Invalid range")
    a, b = match.groups()
    if not a:
        start, end = max(0, size - int(b)), size - 1
    else:
        start, end = int(a), min(int(b), size - 1) if b else size - 1
    if not 0 <= start <= end < size:
        raise Problem(416, "Invalid range")
    return start, end


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def parse_request(self):
        if not super().parse_request():
            return False
        supplied = self.headers.get("Authorization", "").encode("utf-8")
        if not hmac.compare_digest(supplied, self.server.auth):
            self.reply(401, {"error":"Unauthorized"})
            return False
        return True

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def reply(self, status, payload, **headers):
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Content-Length", str(len(body)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_POST(self):
        try:
            if self.path != "/jobs":
                raise Problem(404, "Unknown endpoint")
            n = self.headers.get("Content-Length", "")
            if not n.isascii() or not n.isdecimal() or len(n) > 5 or int(n) > 8192:
                raise Problem(400, "Invalid request length")
            try:
                data = json.loads(self.rfile.read(int(n)))
                spec, key = submission(data)
            except (ValueError, UnicodeError, RecursionError):
                raise Problem(400, "Invalid request JSON")
            self.reply(202, self.server.jobs.submit(spec, key, data.get("resumeReviews", False)))
        except Problem as exc:
            self.reply(exc.status, {"error":str(exc)})

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            if self.path == "/health":
                self.reply(200, {"runtime":os.environ.get("TAB_SESSION_RUNTIME", "local-runner")})
                return
            parts = urlsplit(self.path).path.split("/")
            if len(parts) == 3 and parts[:2] == ["", "video-duration"]:
                if self.command != "GET" or not re.fullmatch(r"[A-Za-z0-9_-]{11}", parts[2]):
                    raise Problem(400, "Invalid metadata request")
                seconds = self.server.durations.get(parts[2])
                if seconds is Durations.SOURCE_UNAVAILABLE:
                    raise Problem(422, "source_unavailable")
                if seconds is None:
                    raise Problem(503, "Duration unavailable")
                result = {"durationSeconds":seconds}
                if os.environ.get("TAB_SESSION_RUNTIME"):
                    result["runtime"] = os.environ["TAB_SESSION_RUNTIME"]
                if os.environ.get("TAB_SESSION_ENGINE_REVISION"):
                    result["engineRevision"] = os.environ["TAB_SESSION_ENGINE_REVISION"]
                self.reply(200, result)
                return
            if len(parts) not in (3, 4) or parts[:2] != ["", "jobs"] or not ID.fullmatch(parts[2]):
                raise Problem(404, "Unknown endpoint")
            job = self.server.jobs.root / parts[2]
            if len(parts) == 4 and (job / "job.json").is_file():
                name = parts[3]
                draft = job / "assets/draft.json"
                if name == "draft.json":
                    if draft.is_file():
                        self.serve_asset(draft, "application/json")
                    else:
                        self.reply(404, {"error":"Draft unavailable"}, **{"X-Runner-Draft":"pending"})
                    return
                if name in ("performance.mp4", "poster.jpg") and draft.is_file():
                    self.serve_asset(job / "assets" / name, ASSETS[name])
                    return
            status = self.server.jobs.status(job)
            if len(parts) == 3:
                self.reply(200, status)
                return
            name = parts[3]
            if name not in ASSETS or (status["status"] != "ready" and not (job / "published.json").is_file()):
                raise Problem(404, "Unknown asset")
            self.serve_asset(job / "assets" / name, ASSETS[name])
        except Problem as exc:
            self.reply(exc.status, {"error":str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def serve_asset(self, path, mime):
        if not path.is_file():
            raise Problem(404, "Unknown asset")
        with path.open("rb") as stream:
            size = os.fstat(stream.fileno()).st_size
            header = self.headers.get("Range")
            try:
                start, end = interval(header, size)
            except Problem:
                self.reply(416, {"error":"Invalid range"}, **{"Content-Range":f"bytes */{size}"})
                return
            self.send_response(206 if header else 200)
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("Accept-Ranges", "bytes")
            if header:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            remaining = end - start + 1
            self.send_header("Content-Length", str(remaining))
            self.end_headers()
            if self.command != "HEAD":
                stream.seek(start)
                while remaining:
                    chunk = stream.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)


def main():
    os.umask(0o077)
    secret = os.environ.pop("RUNNER_SECRET", "")
    if not secret:
        raise SystemExit("Set RUNNER_SECRET for the authenticated Worker transport.")
    root = Path(os.environ.get("TAB_SESSION_JOB_ROOT", Path.home() / ".local/share/yt-guitar-tabs/jobs")).resolve()
    with ThreadingHTTPServer((os.environ.get("TAB_SESSION_BIND", "127.0.0.1"), 4191), Handler) as server:
        server.auth = ("Bearer " + secret).encode("utf-8")
        server.jobs = Jobs(root)
        server.durations = Durations()
        server.serve_forever()


if __name__ == "__main__":
    main()
