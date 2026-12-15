"""Make a local GAPS tab and optionally exchange review packets with a coding agent."""
import argparse
import base64
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runner"))
import generate
import astra
from media import JobError, duration
from review import save_json


def read(path):
    return json.loads(path.read_text())


def prepare(job, args):
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", args.video_id) or args.start < 0:
        raise JobError("Use an 11-character YouTube ID and a nonnegative start in seconds.")
    request = {"videoId": args.video_id, "startSeconds": args.start,
               "mode": "full" if args.full else "preview", "review": args.review}
    job.mkdir(parents=True, exist_ok=True)
    manifest = job / "agent-job.json"
    if any(job.iterdir()):
        if not manifest.is_file() or read(manifest) != request:
            raise JobError("Use an empty output directory or resume with the same prepare arguments.")
    else:
        save_json(manifest, request)

    # Only use the runner's media, GAPS and export stages. The Astra setting retains raw candidates.
    record = {**request, "reviewEngine": "astra" if args.review else None, "primaryReviewEnabled": False}
    generate.prepare_job(job, record, generate.Ledger(job))
    work, video = job / "work", job / "assets/performance.mp4"
    if args.review and not (work / "review.json").exists():
        tuning, _ = generate.guitar(record)
        seconds = duration(video)
        if not args.full:
            seconds = min(seconds, astra.WINDOW)
        try:
            basic = generate.detect_raw(video, tuning, 22, work)
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            raise JobError(f"Basic Pitch failed. GAPS exports are in {work}. Retry prepare to resume.") from exc
        save_json(work / "review.json", {"seconds": seconds, "tuning": tuning, "basic": basic})


def packet(job, folder, start, stop, review, gaps, draft, previous):
    table, disputed = astra.evidence(gaps, review["basic"], start, stop)
    prompt, audio, *frames = astra.inputs(job / "assets/performance.mp4", start, stop - start,
                                          review["tuning"], table, disputed, draft, previous)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "prompt.txt").write_text(prompt["text"])
    (folder / "audio.wav").write_bytes(base64.b64decode(audio["input_audio"]["data"]))
    for i, frame in enumerate(frames, 1):
        (folder / f"{i:03}.jpg").write_bytes(base64.b64decode(frame["image_url"].split(",", 1)[1]))
    return {"status": "review", "draft": str(job / "work"),
            "prompt": str(folder / "prompt.txt"), "audio": str(folder / "audio.wav"),
            "frames": [str(path) for path in sorted(folder.glob("*.jpg"))],
            "csv": str(folder / "answer.csv")}


def validate(csv, start, stop, review, gaps, draft):
    notes = astra.parse(csv.read_text(), start, stop, review["seconds"], review["tuning"])
    if not notes and (draft or astra.has_attacks(gaps, review["basic"], start, stop)):
        raise JobError("Unexpected empty score for a window with detected notes.")
    ends = {}
    for note in notes:
        if note["start"] < ends.get(note["string"], 0):
            raise JobError(f"Overlapping notes on string {note['string']}.")
        ends[note["string"]] = note["end"]
    return notes


def export(job, review):
    work, final = job / "work", job / "final"
    with tempfile.TemporaryDirectory(dir=job) as temp:
        stage = Path(temp)
        if review:
            source, score = read(work / "metadata.json"), read(work / "notes.json")
            events, passes = astra.arrangement(job, review["seconds"], score["events"])
            generate.write_outputs(stage, source["title"], source["artist"], source["source"],
                                   events, review["tuning"], 0, 22)
            tab = stage / "tab.txt"
            tab.write_text(tab.read_text().replace("from the start of the source", "from the start of this passage"))
            save_json(stage / "notes.json", {**score, "events": events, "agentReviewPasses": len(passes)})
        else:
            for name in ("tab.txt", "tab.gp5", "performance.mid", "notes.json"):
                shutil.copyfile(work / name, stage / name)
        final.mkdir(exist_ok=True)
        for path in stage.iterdir():
            path.replace(final / path.name)
    return {"status": "complete", "final": str(final)}


def advance(job, command, csv=None):
    work = job / "work"
    manifest = job / "agent-job.json"
    if not manifest.is_file() or not (work / "notes.json").is_file():
        raise JobError("Run prepare first.")
    review = None
    if read(manifest)["review"]:
        if not (work / "review.json").is_file():
            raise JobError("Retry prepare to finish Basic Pitch detection.")
        review, gaps = read(work / "review.json"), read(work / "gaps.json")
        cache = work / "astra"
        cache.mkdir(exist_ok=True)
        previous = []
        for i, (start, stop) in enumerate(astra.windows(review["seconds"])):
            draft = None
            for j in range(2):
                saved = cache / f"{i}-{j}.json"
                if not saved.is_file():
                    folder = job / "review" / f"{i+1:03}-{j+1}"
                    if command == "finish":
                        raise JobError("Review is incomplete. Run next to resume.")
                    if csv is None:
                        return packet(job, folder, start, stop, review, gaps, draft, previous)
                    if csv != folder / "answer.csv" or not (folder / "prompt.txt").is_file():
                        raise JobError(f"Expected {folder / 'answer.csv'}. Run next for this review.")
                    notes = validate(csv, start, stop, review, gaps, draft)
                    # No provider receipt for an agent-authored pass.
                    save_json(saved, {"request_id": None, "notes": notes})
                    csv = None
                draft = read(saved)["notes"]
            previous = [(n["string"], n["fret"]) for n in draft[-8:]]
    if csv is not None:
        raise JobError("No pending review.")
    return export(job, review)


def main(argv=None):
    os.environ.pop("OPENROUTER_API_KEY", None)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    new = commands.add_parser("prepare", help="Generate a 15-second GAPS tab or a full performance")
    new.add_argument("video_id")
    new.add_argument("--output", type=Path, required=True)
    new.add_argument("--start", type=int, default=0, help="Start time in whole seconds")
    new.add_argument("--full", action="store_true")
    new.add_argument("--review", action="store_true", help="Prepare two agent reviews per 15-second window")
    for name, help_text in (("next", "Show the next review packet"), ("accept", "Validate the pending answer.csv"),
                            ("finish", "Rebuild the completed exports")):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("output", type=Path)
        if name == "accept":
            command.add_argument("csv", type=Path)
    args = parser.parse_args(argv)
    job = args.output.resolve()
    try:
        if args.command == "prepare":
            # GAPS prints segment progress. Keep stdout machine-readable.
            with redirect_stdout(sys.stderr):
                prepare(job, args)
        csv = args.csv.resolve() if args.command == "accept" else None
        print(json.dumps(advance(job, args.command, csv)))
    except (JobError, ValueError, OSError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    os.umask(0o077)
    main()
