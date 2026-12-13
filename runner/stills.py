"""OpenRouter Decisions fallback using the player's three-JPEG evidence format."""
import base64
import math
import os
import subprocess

import requests
from openrouter_attribution import openrouter_headers
from review import candidates, ENDPOINT, MODEL, save_json

PROMPT = ("Three frames of the same guitar performance in time order: just before the attack, at the attack, "
          "and just after. Inspect both hands at the middle frame. String 1 is the highest string. "
          "Choose unclear if the exact fingering cannot be seen.")


def image(video, at):
    frame = subprocess.check_output(["ffmpeg", "-nostdin", "-v", "error", "-ss", str(at), "-i", str(video),
                                     "-an", "-frames:v", "1", "-vf", "scale='min(1024,iw)':-2",
                                     "-threads", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"])
    if not 4 <= len(frame) <= 512 * 1024 or not frame.startswith(b"\xff\xd8"):
        raise ValueError("Unavailable review frame")
    return {"type":"image_url", "image_url":{"url":"data:image/jpeg;base64," + base64.b64encode(frame).decode()}}


def review_one(video, seconds, event, tuning, cache):
    # These correspond to the offsets and 12 fps frame selection in build-review-frames.py.
    times = [max(0, min(max(0, seconds - .1), math.floor((event["time"] + dt) * 12 + .5) / 12))
             for dt in (-.13, .04, .20)]
    shapes, baseline = candidates(event, tuning, 22)
    options = {key:" + ".join(f"string {s} fret {f}" for s, f in grip) for key, grip in shapes.items()}
    options["unclear"] = "Unclear from the video"
    pitches = ", ".join(str(note["pitch"]) for note in event["notes"])
    question = f"Which fingering produces the newly attacked MIDI pitches {pitches} at {event['time']} seconds? "
    question += " | ".join(f"{key} = {description}" for key, description in options.items())
    payload = {"model": MODEL, "state":[PROMPT, *(image(video, at) for at in times)],
               "questions":{"fingering":{"type":"choice","instructions":question,"criteria":dict.fromkeys(options)}}}
    response = requests.post(ENDPOINT, headers=openrouter_headers(os.environ["OPENROUTER_API_KEY"]),
                             json=payload, timeout=(20,180), allow_redirects=False)
    response.raise_for_status()
    data = response.json()
    answer = data["answers"]["fingering"]
    probs, confidence = answer["probabilities"], answer["confidence"]
    if (set(probs) != set(options) or answer["choice"] not in probs or not 0 <= confidence <= 1
            or not all(0 <= p <= 1 for p in probs.values()) or not math.isclose(sum(probs.values()), 1, abs_tol=.002)
            or not isinstance(data["id"], str) or not data["id"]):
        raise ValueError("Invalid Decisions reply")
    row = {"time":event["time"], "candidates":options, "baseline":baseline, "choice":answer["choice"],
           "probabilities":probs, "confidence":confidence, "request_id":data["id"], "model":data.get("model") or MODEL,
           "inputType":"three-frames", "cost_usd":(data.get("usage") or {}).get("cost")}
    save_json(cache / f"frames-{event['time']:.5f}.json", row)
    return row


def review(events, video, seconds, tuning, cache, checkpoint):
    # Probe serially. Additional paid requests start only after one three-frame response succeeds.
    count = 0
    for event in events:
        review_one(video, seconds, event, tuning, cache)
        count += 1
        checkpoint(count)
