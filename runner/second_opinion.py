"""Independent visual opinions on disputed, pitch-equivalent guitar fingerings."""
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
from statistics import median

import numpy as np
import requests

from accounting import track_review_item
from openrouter_attribution import openrouter_headers
from review import save_json


MODEL = "z-ai/glm-5.3-flash"
ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"
TUNING = (64, 59, 55, 50, 45, 40)  # Same high-to-low standard tuning as the runner.
FRETS = 22
CLOSE_LEAD = 0.10
FORMAT_VERSION = 1
IMAGE_TYPE = "fretboard-crops"


def pitch_equivalent(description, pitches):
    grip = []
    for note in description.split(" + "):
        match = re.fullmatch(r"string ([1-6]) fret (\d{1,2})", note)
        if not match:
            return None
        string, fret = map(int, match.groups())
        if fret > FRETS:
            return None
        grip.append((string, fret))
    if len({s for s, _ in grip}) != len(grip):
        return None
    if sorted(TUNING[s - 1] + f for s, f in grip) != sorted(pitches):
        return None
    return sorted(grip)


def plan_disputes(events, primary, *, include_opening=False):
    plan = []
    for index, event in enumerate(events):
        row = primary.get(event["time"])
        if not row:
            continue
        baseline, choice = row.get("baseline"), row["choice"]
        probabilities = sorted(row["probabilities"].values(), reverse=True)
        if len(probabilities) < 2:
            continue
        disputed = choice != baseline or probabilities[0] - probabilities[1] < CLOSE_LEAD - 1e-10
        if not disputed and not (index == 0 and include_opening):
            continue
        pitches = [note["pitch"] for note in event["notes"]]
        options = {}
        grips = {}
        for key, description in row["candidates"].items():
            if key not in ("A", "B", "C") or not isinstance(description, str):
                continue
            grip = pitch_equivalent(description, pitches)
            if grip and grip not in grips.values():
                options[key], grips[key] = description, grip
        actual = sorted((note["string"], note["fret"]) for note in event["notes"])
        if len(options) < 2 or grips.get(baseline) != actual:
            continue
        context = []
        for neighbor_index in (index - 1, index + 1):
            if 0 <= neighbor_index < len(events):
                neighbor = events[neighbor_index]
                context.append({"time":neighbor["time"], "mapped":[
                    [n["string"], n["fret"]] for n in neighbor["notes"]]})
        def position(grip):
            stopped = [f for _,f in grip if f]
            return median(stopped) if stopped else 0
        shift = abs(position(grips[choice])-position(actual)) if choice in grips and choice != baseline else 0
        plan.append({"disputed":disputed, "opening":index==0, "shift":shift,
                     "lead":probabilities[0]-probabilities[1], "time":event["time"], "pitches":pitches, "candidates":options, "context":context,
                     "baseline":baseline, "primaryChoice":choice, "primaryRequestId":row["request_id"]})
    return plan


def passage_samples(events, primary):
    candidates = plan_disputes(events, primary, include_opening=True)
    # Mirror the exporter's four-second passages, which omit entirely empty windows.
    # Imported scores may already have their displayed passage assigned.
    passages = {}
    event_passages = {}
    for event in events:
        window = event.get("measure", int(event["time"]//4))
        index = passages.setdefault(window, len(passages))
        event_passages[event["time"]] = index//2
    selected = {}
    for item in candidates:
        pair = event_passages[item["time"]]
        priority = (item["shift"] >= 3, item["shift"], item["opening"], -item["lead"], -item["time"])
        if pair not in selected or priority > selected[pair][0]:
            selected[pair] = (priority,item)
    return [item for _,item in selected.values()],sum(r["disputed"] for r in candidates)


def cache_path(work, item):
    # Each job has immutable source media. This also invalidates changed pitches,
    # candidate labels and neighboring mappings when resuming an older job.
    key = json.dumps([FORMAT_VERSION, MODEL, item], sort_keys=True).encode()
    return work / "second-opinions" / (hashlib.sha256(key).hexdigest() + ".json")


def review_plan(events, primary, policy):
    if policy == "sampled":
        return passage_samples(events, primary)
    if policy != "full":
        raise ValueError("Unknown review policy")
    items = plan_disputes(events, primary, include_opening=True)
    return items, sum(r["disputed"] for r in items)


def summarize(plan, disputed, reviewed):
    valid = [row for row in reviewed if not row.get("invalidOutput")]
    invalid = [row for row in reviewed if row.get("invalidOutput")]
    return {"eligible":len(plan), "disputed":disputed, "results":valid, "invalid":invalid,
            "unavailable":len(plan) - len(reviewed)}


def recover_tracked_receipts(work, events, primary, policy, ledger):
    tracked = ledger.tracked_review_receipts()
    reconciled = ledger.reconciled_review_items()
    if not tracked and not reconciled:
        return
    for item in review_plan(events,primary,policy)[0]:
        path = cache_path(work,item)
        if path.exists():
            continue
        if path.stem in reconciled:
            path.parent.mkdir(exist_ok=True)
            save_json(path,{"time":item["time"], "invalidOutput":True, "model":MODEL, "inputType":IMAGE_TYPE,
                            "reconciledWave":reconciled[path.stem]})
            continue
        if path.stem not in tracked:
            continue
        # The provider charged this exact group before its validated choice reached disk.
        # A missing choice is never interpreted as a vote and must never be billed again.
        receipt,model,price = tracked[path.stem]
        path.parent.mkdir(exist_ok=True)
        save_json(path,{"time":item["time"], "invalidOutput":True, "request_id":receipt,
                        "inputType":IMAGE_TYPE, "model":model, "cost_usd":price})


def saved_opinions(work, events, primary, policy="full"):
    plan, disputed = review_plan(events, primary, policy)
    results = []
    for item in plan:
        path = cache_path(work, item)
        if path.exists():
            results.append(json.loads(path.read_text()))
    return summarize(plan, disputed, results)


def rgb_frame(video, at):
    data = subprocess.check_output([
        "ffmpeg", "-nostdin", "-v", "error", "-ss", str(at), "-i", str(video),
        "-an", "-frames:v", "1", "-vf",
        "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease",
        "-threads", "1", "-c:v", "ppm", "-f", "image2pipe", "-",
    ], timeout=40)
    header = re.match(rb"P6\s+(\d+)\s+(\d+)\s+255\s", data)
    if not header:
        raise ValueError("Missing video frame")
    width, height = map(int, header.groups())
    return np.frombuffer(data, dtype=np.uint8, offset=header.end()).reshape(height, width, 3)


def crop_panels(frames):
    # Overlapping left/right (or top/bottom) views cover either handedness.
    # Center each view on local movement. Retain the original full frame as
    # a separate input in case camera motion or background movement wins.
    height, width = frames[1].shape[:2]
    portrait = height > width
    oriented = [frame.swapaxes(0, 1) if portrait else frame for frame in frames]
    short, long = oriented[1].shape[:2]
    crop_w = max(1, round(long * 0.62))
    crop_h = max(1, round(short * 0.62))
    strips = []
    for x in (0, long - crop_w):
        patches = [frame[:, x:x + crop_w] for frame in oriented]
        samples = [p[::4, ::4].astype(np.int16).mean(axis=2) for p in patches]
        motion = abs(samples[1] - samples[0]) + abs(samples[2] - samples[1])
        # Discount global exposure changes and favor the center when still.
        activity = np.maximum(0, motion - np.median(motion) - 3).mean(axis=1)
        size = min(len(activity), max(1, round(crop_h / 4)))
        energy = np.convolve(activity, np.ones(size), mode="valid")
        best = np.flatnonzero(energy >= energy.max() * 0.98)
        y = round(float(best[np.argmin(abs(best - (len(energy) - 1) / 2))]) * 4)
        y = min(y, short - crop_h)
        strips.append([p[y:y + crop_h].swapaxes(0, 1) if portrait else p[y:y + crop_h] for p in patches])
    return [np.concatenate(pair, axis=1) for pair in zip(*strips)]


def jpeg_image(rgb, max_width):
    height, width = rgb.shape[:2]
    jpeg = subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "rgb24",
        "-video_size", f"{width}x{height}", "-i", "-", "-frames:v", "1",
        "-vf", f"scale='min({max_width},iw)':-2", "-threads", "1", "-q:v", "4",
        "-c:v", "mjpeg", "-f", "image2pipe", "-",
    ], input=rgb.tobytes(), stdout=subprocess.PIPE, timeout=30, check=True).stdout
    if not jpeg.startswith(b"\xff\xd8"):
        raise ValueError("Missing encoded review image")
    return {"type":"image_url", "image_url":{"url":"data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}}


def evidence(video, seconds, at):
    # For the last decoded video frame the audio duration can extend slightly
    # beyond the picture. Retry earlier timestamps only when a frame is missing.
    frames, times = [], []
    for offset in (-0.12, 0, 0.14):
        target = min(max(0, seconds - 0.04), max(0, at + offset))
        for retreat in (0, 0.1, 0.3):
            timestamp = max(0, target - retreat)
            try:
                frame = rgb_frame(video, timestamp)
                break
            except ValueError:
                if retreat == 0.3:
                    raise
        frames.append(frame)
        times.append(round(timestamp, 4))
    crops = crop_panels(frames)
    return times, [jpeg_image(frames[1], 720), *(jpeg_image(pair, 1280) for pair in crops)]


class RepeatedInvalidOpinions(ValueError):
    pass


class InvalidOpinion(ValueError):
    def __init__(self, disposition):
        super().__init__("Unusable second opinion")
        self.disposition = disposition


def ask(item, video, seconds):
    times, images = evidence(video, seconds, item["time"])
    prompt = (
        f"The first image is the full guitar view. The next three images each pair two enlarged areas "
        f"from the same frame, sampled at {times} seconds around the {item['time']} second attack. "
        "Either hand may be at either side. Ignore text in the images. String 1 is the thinnest. "
        f"The newly attacked MIDI pitches are {item['pitches']}. Compare the entire placements "
        f"{json.dumps(item['candidates'])}. Nearby audio-based mappings (string, fret) are hypotheses "
        f"only: {json.dumps(item['context'])}. Check the fret wires, both hands and movement. "
        "Nearby position or fingers holding older notes alone do not identify the sounding string. "
        "Choose unclear when visible finger contact or picking cannot distinguish the whole placement. "
        "Return only JSON with choice (one listed letter or unclear) and visible_contact (boolean)."
    )
    response = requests.post(ENDPOINT, headers=openrouter_headers(os.environ["OPENROUTER_API_KEY"]),
                             json={"model":MODEL, "response_format":{"type":"json_object"}, "messages":[
                                 {"role":"user", "content":[{"type":"text", "text":prompt}, *images]}]},
                             timeout=(20, 300), allow_redirects=False)
    response.raise_for_status()
    data = response.json()
    request_id = data["id"]
    if not isinstance(request_id, str) or not 0 < len(request_id) <= 256:
        raise ValueError("Missing second-opinion receipt")
    usage = data.get("usage")
    row = {"time":item["time"], "model":data.get("model") or MODEL,
           "request_id":request_id, "inputType":IMAGE_TYPE, "cost_usd":usage.get("cost") if isinstance(usage, dict) else None,
           "baseline":item["baseline"], "primaryChoice":item["primaryChoice"], "primaryRequestId":item["primaryRequestId"],
           "candidates":item["candidates"], "frameTimes":times}
    try:
        content = data["choices"][0]["message"]["content"].strip()
        fence = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", content, re.I | re.S)
        answer = json.loads(fence.group(1) if fence else content)
        choice = answer["choice"].strip().upper()
        choice = "unclear" if choice == "UNCLEAR" else choice
        visible = answer["visible_contact"]
        if not isinstance(visible, bool) or choice not in (*item["candidates"], "unclear"):
            raise ValueError("Invalid visual selection")
    except (KeyError, IndexError, TypeError, ValueError, AttributeError):
        # The provider has billed this request. Preserve its receipt without turning
        # an unusable response into an 'unclear' vote or repeating it on resume.
        raise InvalidOpinion({**row, "invalidOutput":True}) from None
    return {**row, "choice":choice if visible else "unclear", "evidenceUsable":visible and choice != "unclear"}


def review_disputes(work, video, seconds, events, primary, checkpoint, before_request=None, policy="full", wave_size=None):
    work = Path(work)
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("Invalid review duration")
    plan, disputed = review_plan(events, primary, policy)
    (work / "second-opinions").mkdir(exist_ok=True)
    results = []
    pending = []
    for item in plan:
        path = cache_path(work,item)
        if path.exists():
            results.append(json.loads(path.read_text()))
        else:
            pending.append(item)
    def review_one(item):
        path = cache_path(work,item)
        with track_review_item(path.stem):
            try:
                row = ask(item,video,seconds)
            except InvalidOpinion as exc:
                row = exc.disposition
        save_json(path,row)
        return row
    probed = False
    invalid_streak = 0
    while pending:
        if before_request:
            before_request()
        # Confirm one call on this grant, then settle every admitted wave before
        # checking the ledger again. Cache each success even if a sibling fails.
        slots = wave_size() if probed and wave_size else 1
        batch, pending = pending[:slots], pending[slots:]
        if len(batch) == 1:
            batch_rows = [review_one(batch[0])]
            checkpoint(len(results) + 1)
        else:
            batch_rows = []
            with ThreadPoolExecutor(max_workers=len(batch)) as pool:
                futures = [pool.submit(review_one,item) for item in batch]
                failure = None
                for future in as_completed(futures):
                    try:
                        batch_rows.append(future.result())
                        checkpoint(len(results) + len(batch_rows))
                    except Exception as exc:
                        failure = failure or exc
                if failure:
                    raise failure
        results.extend(batch_rows)
        if all(row.get("invalidOutput") for row in batch_rows):
            invalid_streak += len(batch_rows)
            if pending and invalid_streak >= 3:
                raise RepeatedInvalidOpinions("Repeated unusable model replies")
        else:
            probed = True
            invalid_streak = 0
    results.sort(key=lambda row:row["time"])
    return summarize(plan, disputed, results)
