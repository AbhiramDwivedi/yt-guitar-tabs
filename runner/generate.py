"""One isolated generation subprocess. Its OpenRouter key comes only from the job environment."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import importlib.util
import json
import math
import platform
import re
import os
from pathlib import Path
import signal
import resource
import sys
import tempfile
import threading
import time

from accounting import Ledger, record_posts, usd
from media import JobError, SourceError, prepare, ROOT, duration, still_picture, library_song

sys.path.insert(0, str(Path(__file__).with_name("engine")))
import requests
from export_tab import write_outputs
from fingerings import map_guitar, limit_sustains
from openrouter_attribution import openrouter_headers
import review as skill_review
from review import MODEL, review_events, save_json
from transcribe import detect, detector_info
from separate import NoGuitar, isolate_guitar
import stills
import second_opinion
import astra
from basic_evidence import detect_raw
from draft import draft_score

spec = importlib.util.spec_from_file_location("song_import", ROOT / "scripts/import-song.py")
song_import = importlib.util.module_from_spec(spec)
spec.loader.exec_module(song_import)
NAMES = ["E2", "A2", "D3", "G3", "B3", "E4"]
TUNING = [64, 59, 55, 50, 45, 40]


def guitar(record):
    if record.get("reviewEngine") == "astra" or record.get("primaryReviewEnabled") is False:
        # Older catalogs lack the string count for Boyer's seven-string performance.
        video_id = record["videoId"]
        song = library_song(video_id) or {}
        if song.get("stringCount", 7 if video_id == "qyOFmR5Om-4" else 6) == 7:
            return [*TUNING, 35], ["B1", *NAMES]
    return TUNING, NAMES


def progress(job, stage, **fields):
    save_json(job / "progress.json", {"stage": stage, **fields})


class DetectionError(JobError):
    def __init__(self, message, reason, detector):
        super().__init__(message)
        self.reason = reason
        self.detector = detector


def job_record(job):
    """The saved request, or an empty one (a solo job) where none was saved."""
    path = job / "job.json"
    return json.loads(path.read_text()) if path.is_file() else {}


def full_mix(record):
    return record.get("audioSource") == "mix"


def detector_audio(job, record):
    """Solo recordings feed the detectors directly. A full song first loses everything but its guitar."""
    video = job / "assets/performance.mp4"
    if not full_mix(record):
        return video, None
    try:
        return isolate_guitar(video, job / "work")
    except NoGuitar as exc:
        raise DetectionError(str(exc), "no_notes", None) from None


def prepare_job(job, request, ledger):
    work, assets = job / "work", job / "assets"
    work.mkdir(exist_ok=True)
    assets.mkdir(exist_ok=True)
    meta_path = work / "metadata.json"
    if not meta_path.exists():
        progress(job, "Preparing the performance video")
        with ledger.stage("mediaPreparation"):
            source = prepare(assets, request["videoId"], request["startSeconds"], request["mode"])
            save_json(meta_path, source)
    source = json.loads(meta_path.read_text())
    video = assets / "performance.mp4"
    if all((work / name).is_file() for name in ("notes.json", "tab.txt", "tab.gp5", "performance.mid")):
        return source, json.loads((work / "notes.json").read_text())["events"]
    tuning, names = guitar(request)
    with ledger.stage("noteDetection"):
        if full_mix(request):
            progress(job, "Separating the guitar from the full song", title=source["title"], artist=source["artist"])
        audio, separation = detector_audio(job, request)
        progress(job, "Detecting guitar notes with GAPS", title=source["title"], artist=source["artist"])
        notes = detect(audio, tuning, 22, work)
        if request.get("reviewEngine") == "astra":
            save_json(work / "gaps.json", notes)
        events, dropped = map_guitar(notes, tuning, 22)
        detection = detector_info()
        # Distorted guitar can produce no GAPS onsets. Keep the raw detectors
        # separate for review and map only filtered Basic Pitch attacks here.
        if not events and (request.get("reviewEngine") == "astra" or request.get("primaryReviewEnabled") is False):
            progress(job, "Detecting guitar notes with Basic Pitch", title=source["title"], artist=source["artist"])
            try:
                candidates = detect_raw(audio, tuning, 22, work)
            except Exception as exc:
                raise DetectionError("The second note detector was unavailable. Video review did not start.",
                                     "basic_pitch_unavailable", "Basic Pitch") from exc
            fallback = [dict(n, velocity=max(1, min(127, round(n["strength"] * 127))))
                        for n in candidates if n["kept"]]
            events, dropped = map_guitar(fallback, tuning, 22)
            detection = {"detector": "Basic Pitch", "basicPitchVersion": "0.4.0",
                         "onnxRuntimeVersion": "1.32.0", "fallbackFrom": "GAPS"}
        if not events:
            raise DetectionError("We couldn't isolate guitar notes in this passage. Video review did not start. "
                                 "Try a different timestamp or a clearer recording.", "no_notes", detection["detector"])
        limit_sustains(events)
    # The exact media in the player supplies the detector clock and the review frames.
    with ledger.stage("export"):
        write_outputs(work, source["title"], source["artist"], source["source"], events, tuning, 0, 22)
        ascii_path = work / "tab.txt"
        ascii_path.write_text(ascii_path.read_text().replace("from the start of the source",
                                                            "from the start of this passage"))
        settings = {"id": request["videoId"], "tuning_low_to_high": names, "capo": 0, "physical_frets": 22}
        save_json(work / "notes.json", {"source":source["source"], "sourceStartSeconds":request["startSeconds"],
                                        "settings":settings, "detection":detection,
                                        **({"separation":separation} if separation else {}), "events":events, "omitted_unplayable_detections":dropped})
    return source, events


def generation_cost(request_id):
    cost = None
    if os.environ.get("OPENROUTER_API_KEY"):
        # Some provider responses omit usage. Query the existing receipt without running inference.
        for attempt in range(3):
            try:
                response = requests.get("https://openrouter.ai/api/v1/generation",
                                        headers=openrouter_headers(os.environ["OPENROUTER_API_KEY"]),
                                        params={"id":request_id}, timeout=(5, 10), allow_redirects=False)
                if response.ok:
                    data = response.json()["data"]
                    if data.get("id") != request_id:
                        return None
                    cost = data["total_cost"]
                    break
                if response.status_code != 404:
                    return None
            except (requests.RequestException, KeyError, ValueError, TypeError):
                return None
            if attempt < 2:
                time.sleep(2 ** attempt)
    return usd(cost)


def saved_reviews(work, events):
    valid_times = {event["time"] for event in events}
    rows = {}
    for path in sorted((work / "decisions").glob("*.json")):
        row = json.loads(path.read_text())
        if row["time"] in valid_times:
            rows[row["time"]] = row
    if len({r["request_id"] for r in rows.values()}) != len(rows):
        raise ValueError("Repeated Decisions request IDs")
    return rows


OPENROUTER_LIMITS = {
    "openrouter_key_limit": "key_limit",
    "openrouter_credits": "account_balance",
    "openrouter_in_flight_budget": "in_flight_budget",
}


def diagnostic(exc):
    # Publish only known enums and explicit numeric estimates. Provider text can contain credentials.
    if isinstance(exc, requests.HTTPError) and exc.response is not None:
        status = exc.response.status_code
        kind = "provider_http"
        details = {}
        if status in (402,403):
            kind = "payment_required" if status == 402 else "provider_http"
            try:
                error = exc.response.json()["error"]
                text = str(error.get("message", ""))[:2000].lower()
                metadata = error.get("metadata") or {}
                source = metadata.get("limit_source") if isinstance(metadata,dict) else None
                if isinstance(source, str) and source in OPENROUTER_LIMITS:
                    details["limitSource"] = source
                match = re.search(r"estimated (?:request )?cost(?: of| is|:)?\s*\$([0-9]{1,8}(?:\.[0-9]{1,12})?)",text)
                if match:
                    details["estimatedRequestUsd"] = float(match.group(1))
            except (ValueError, TypeError, KeyError, AttributeError):
                text = ""
            if "limitSource" in details:
                kind = OPENROUTER_LIMITS[details["limitSource"]]
            elif any(s in text for s in ("estimated cost", "estimated request", "requires more credits",
                                       "can only afford", "more credits or fewer", "requested up to")):
                kind = "request_estimate"
            elif any(s in text for s in ("key limit", "key credit limit", "key spending limit")):
                kind = "key_limit"
            elif any(s in text for s in ("never purchased credits", "account balance", "account has no credits")):
                kind = "account_balance"
            elif "insufficient credits" in text or "not enough credits" in text:
                kind = "insufficient_credit_unspecified"
        return {"httpStatus":status, "kind":kind, **details}
    if isinstance(exc, (second_opinion.RepeatedInvalidOpinions, astra.InvalidTab)):
        return {"kind":"invalid_model_output"}
    return {"kind":"provider_connection" if isinstance(exc, requests.RequestException) else "review_interrupted"}


REVIEW_REASONS = {
    "reviews_disabled", "still_picture", "runner_restart", "basic_pitch_unavailable", "guitar_separation_unavailable",
    "invalid_astra_tab", "invalid_model_output", "provider_http", "provider_connection",
    "review_interrupted", "payment_required", "key_limit", "account_balance", "in_flight_budget", "request_estimate",
    "insufficient_credit_unspecified", "missing_price", "unmatched_charges", "allowance",
}


def result_diagnostics(phase, reason, detector, accounting):
    """Only expose fixed codes and cumulative ledger facts. Missing counts are unknown."""
    details = {"phase":phase, "reason":reason}
    if detector in ("GAPS", "Basic Pitch"):
        details["detector"] = detector
    try:
        provider = accounting["providerAccounting"]
        receipts = sum(row["receipts"] for row in accounting["providerBreakdown"])
        if provider["attempts"] is not None:
            # A request can fail before returning a receipt. Never infer a charge from an attempt.
            details["attempts"] = provider["attempts"]
            details["unpriced"] = (receipts - accounting["reportedRequests"]
                                   + provider["unreceiptedAttempts"] - provider["unreceiptedReportedRequests"])
        if receipts or provider["attempts"] is not None:
            details["receipts"] = receipts
        known = accounting["knownSubtotalUsd"]
        if known is not None and math.isfinite(known):
            details["knownUsd"] = known
    except Exception:
        # A damaged or older ledger must not prevent publishing a usable result.
        pass
    return details


def failure_diagnostics(job, exc):
    phase, reason, detector, accounting = "unknown", "generation_failed", None, None
    if isinstance(exc, SourceError):
        phase, reason = "media", exc.reason
    elif isinstance(exc, DetectionError):
        phase, reason, detector = "detection", exc.reason, exc.detector
    try:
        # Do not create a fresh zero-cost ledger when startup itself failed.
        if (job / "accounting.sqlite3").is_file():
            ledger = Ledger(job)
            if phase == "unknown":
                with ledger.db() as db:
                    last = db.execute("SELECT stage FROM stages ORDER BY rowid DESC LIMIT 1").fetchone()
                if last:
                    phase = {"mediaPreparation":"media", "noteDetection":"detection", "export":"export",
                             "visualReview":"review", "disputeReview":"review"}.get(last[0], "unknown")
            accounting = ledger.summary()
    except Exception:
        pass
    return result_diagnostics(phase, reason, detector, accounting)


def notice_for(reason):
    kind = reason.get("kind")
    if kind == "reviews_disabled":
        return "Fingerings were estimated from the audio. Video checks were turned off."
    if kind == "still_picture":
        return "The video contains a still image. Fingerings are estimated from the audio."
    if kind == "request_estimate":
        return "OpenRouter declined the estimated cost of the review request."
    if kind == "key_limit":
        return "OpenRouter reported a spending limit on the connected key."
    if kind == "runner_restart":
        return "The runner stopped. Completed checks and their receipts were saved."
    if kind == "invalid_astra_tab":
        return "Astra returned an unusable tab. Your last playable version was kept. A retry can incur a new charge."
    if kind == "guitar_separation_unavailable":
        return "The guitar could not be separated from the song. The GAPS tab is available. Resume to try Astra again."
    if kind == "basic_pitch_unavailable":
        return "Basic Pitch could not run. The GAPS tab is available. Resume to try Astra again."
    if kind == "invalid_model_output":
        return "The model repeatedly returned unusable fingering choices."
    if kind == "insufficient_credit_unspecified":
        return "OpenRouter reported insufficient credit for the review request."
    if kind == "account_balance":
        return "OpenRouter reported insufficient account credit for the review."
    if kind == "in_flight_budget":
        return "OpenRouter’s spending limit for requests in progress was reached. Wait for other requests to finish before resuming."
    return {401:"OpenRouter rejected the connected key. Reconnect to resume reviews.",
            402:"OpenRouter declined the fingering review request (HTTP 402).",
            429:"OpenRouter rate-limited the fingering review."}.get(reason.get("httpStatus"),
            "The fingering review stopped before all attacks were reviewed.")


class SupplementPaused(Exception):
    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


def check_review_allowance(ledger, allowance):
    spent = ledger.second_review_spend()
    if spent is None:
        raise SupplementPaused("missing_price")
    # Reserve the highest measured GLM request from the 8-call pilot, rounded up.
    # Near the allowance, requests run serially. In-flight prices can still vary.
    if usd(allowance) is None or spent + usd(".02") > usd(allowance):
        raise SupplementPaused("allowance")


def review_slots(ledger, allowance, mode):
    spent = ledger.second_review_spend()
    if spent is None:
        raise SupplementPaused("missing_price")
    slots = review_slots_for_remaining(usd(allowance) - spent)
    return min(slots, 2) if mode == "preview" else slots


def review_slots_for_remaining(remaining):
    # Additional simultaneous calls require four times each call's pilot peak
    # in headroom. Inside the last $0.16, checks run one at a time.
    if remaining >= usd(".24"):
        return 3
    if remaining >= usd(".16"):
        return 2
    return 1


def recover_charged_opinion(job, ledger, events, primary, policy, mode):
    """Match a legacy charged-but-uncached response only when the dispatch history proves its slot."""
    report = job / "assets/generation-cost.json"
    if not report.exists():
        return True
    old = json.loads(report.read_text()).get("secondReview") or {}
    if old.get("stopReason") != "review_interrupted":
        return True
    stages, attempts = ledger.previous_visual_attempts(second_opinion.IMAGE_TYPE)
    work = job / "work"
    plan, _ = second_opinion.review_plan(events, primary, policy)
    paths = [second_opinion.cache_path(work, item) for item in plan]
    saved = {i:json.loads(path.read_text()).get("request_id") for i,path in enumerate(paths) if path.exists()}
    unmatched = {row[0] for row in attempts if row[0]} - set(saved.values())
    if not unmatched:
        return True
    # These jobs bind each dispatch to its exact plan item. A missing match
    # after hash-based recovery cannot safely be inferred from dispatch order.
    if ledger.has_tracked_review_items():
        return False
    if (len(set(saved.values())) != len(saved) or not set(saved.values()).issubset({r[0] for r in attempts})
            or stages != 1 or len(unmatched) != 1 or len(attempts) > len(plan)
            or len({r[0] for r in attempts}) != len(attempts)
            or any(not r[0] or r[1] != 200 or usd(r[2]) is None for r in attempts)):
        return False
    # The first call was serial. Later complete waves were admitted by the
    # pre-existing scheduler from the settled prices of preceding waves.
    stop, spent = 0, usd(0)
    limit = usd(old.get("allowanceUsd"))
    if limit is None:
        return False
    while stop < len(attempts):
        width = review_slots_for_remaining(limit-spent) if stop and mode == "full" else 1
        end = min(stop + width, len(plan))
        if end > len(attempts):
            return False
        spent += sum(usd(row[2]) for row in attempts[stop:end])
        stop = end
    missing = set(range(stop)) - set(saved)
    if len(missing) != 1 or any(i >= stop for i in saved):
        return False
    i = missing.pop()
    save_json(paths[i], {"time":plan[i]["time"], "request_id":unmatched.pop(), "invalidOutput":True,
                         "model":second_opinion.MODEL, "inputType":second_opinion.IMAGE_TYPE})
    return True


def apply_supported_positions(events, primary, opinions):
    """Change a string only when both visual reviews clearly support the same playable position."""
    arranged = deepcopy(events)
    by_time = {event["time"]:event for event in arranged}
    sounding = {s:[] for s in range(1,7)}
    for event in arranged:
        for note in event["notes"]:
            sounding[note["string"]].append(note)
    adopted = set()
    for reply in opinions:
        onset, choice = reply["time"], reply["choice"]
        vote = primary[onset]
        if not reply.get("evidenceUsable") or choice == "unclear" or choice != vote["choice"] or choice == vote["baseline"]:
            continue
        probability = vote["probabilities"][choice]
        if probability < .5 or probability - max(p for k,p in vote["probabilities"].items() if k != choice) < .10:
            continue
        notes = by_time[onset]["notes"]
        shape = [(int(s),int(f)) for s,f in re.findall(r"string (\d+) fret (\d+)",vote["candidates"][choice])]
        if (len(shape) != len(notes) or len({s for s,_ in shape}) != len(notes)
                or any(not 1 <= s <= 6 or not 0 <= f <= 22 or TUNING[s-1]+f != n["pitch"]
                       for n,(s,f) in zip(notes,shape))):
            continue
        # Preserve ringing notes before and after this attack, including any earlier correction.
        members = {id(n) for n in notes}
        if any(id(other) not in members and other["start"] < n["end"] and n["start"] < other["end"]
               for n,(s,_) in zip(notes,shape) for other in sounding[s]):
            continue
        for n,(string,fret) in zip(notes,shape):
            sounding[n["string"]].remove(n)
            n.update(string=string,fret=fret)
            sounding[string].append(n)
        adopted.add(onset)
    return arranged, adopted


def publish(job, source, events, results, reason=None, ledger=None, disputes=None, dispute_reason=None, allowance=None, policy="full", astra_report=None):
    work, assets = job / "work", job / "assets"
    ledger = ledger or Ledger(job)
    results = sorted(results, key=lambda row: row["time"])
    complete = len(results) == len(events)
    coverage = {"reviewed":len(results), "total":len(events)}
    if astra_report is not None:
        coverage = astra_report["coverage"]
        complete = coverage["reviewed"] == coverage["total"]
    second_rows = disputes["results"] if disputes else []
    audio_only = (reason or {}).get("kind") == "reviews_disabled"
    secondary = None
    if not audio_only and (dispute_reason or {}).get("kind") == "disabled":
        secondary = {"skipped":True, "reviewed":0, "allowanceUsd":0, "notice":"Second reviews were turned off."}
    if disputes:
        secondary = {"model":second_opinion.MODEL, "eligible":disputes["eligible"], "reviewed":len(second_rows),
                     "allowanceUsd":allowance, "disputed":disputes.get("disputed",disputes["eligible"]),
                     "policy":policy}
        paused = False
        invalid = len(disputes.get("invalid", []))
        if invalid:
            secondary["invalidOutputs"] = invalid
        if disputes["unavailable"]:
            kind = (dispute_reason or {}).get("kind")
            if kind == "allowance":
                paused = True
                secondary["notice"] = "Second reviews stopped at the selected allowance." if allowance else "Second reviews were turned off."
            elif kind == "unmatched_charges":
                secondary["notice"] = "Second reviews paused because earlier charges could not be matched to individual fingerings."
            elif kind == "missing_price":
                paused = True
                secondary["notice"] = "Second reviews paused because OpenRouter has not reported a previous charge."
            else:
                secondary["notice"] = "Second reviews paused. " + notice_for(dispute_reason or reason or {})
            secondary["stopReason"] = kind or (reason or {}).get("kind", "interrupted")
            secondary["providerDiagnostic"] = dispute_reason or reason or {}
        if invalid:
            count = "One model response produced" if invalid == 1 else f"{invalid} model responses produced"
            secondary["notice"] = (secondary.get("notice", "") + f" {count} no usable fingering.").strip()
    by_time = {r["time"]:r for r in results}
    arranged, adopted = apply_supported_positions(events, by_time, second_rows) if second_rows else (events, set())
    if disputes:
        secondary["updated"] = len(adopted)
    # A provider may have returned a billable receipt even when its vote failed validation.
    # Reconcile every unique generation, including superseded responses from earlier attempts.
    ledger.record_saved(results)
    ledger.record_saved(second_rows)
    ledger.record_saved((disputes or {}).get("invalid", []))
    ledger.record_saved(json.loads(path.read_text()) for path in (work / "decisions").glob("*.json"))
    prices = ledger.prices()
    unpriced = [key for key, price in prices.items() if price is None]
    if not audio_only and unpriced and os.environ.get("OPENROUTER_API_KEY"):
        with ledger.stage("visualReview"), ThreadPoolExecutor(max_workers=4) as pool:
            found = dict(zip(unpriced, pool.map(generation_cost, unpriced)))
        ledger.set_prices(found)
        prices.update(found)
    published_costs = [prices[row["request_id"]] for row in results]
    if astra_report is not None:
        for item in astra_report["passes"]:
            price = prices.get(item["providerRequestId"])
            item["costUsd"] = None if price is None else float(price)
            published_costs.append(price)
    published = float(sum(published_costs)) if None not in published_costs and (published_costs or audio_only) else None
    for row, charge in zip(results, published_costs):
        row["cost_usd"] = float(charge) if charge is not None else None
    for row in second_rows:
        charge = prices[row["request_id"]]
        by_time[row["time"]]["secondOpinion"] = {"choice":row["choice"], "model":row["model"],
            "providerRequestId":row["request_id"], "costUsd":float(charge) if charge is not None else None,
            "inputType":row.get("inputType"), "frameTimes":row.get("frameTimes",[]),
            "evidenceUsable":row.get("evidenceUsable") is True, "primaryRequestId":by_time[row["time"]]["request_id"],
            "applied":row["time"] in adopted}
    static = (reason or {}).get("kind") == "still_picture"
    notice = None if complete else notice_for(reason or {})
    # The importer expects one distribution per attack. Astra returns an edited
    # score instead. Export it without votes and then attach its pass receipts.
    model = astra.MODEL if astra_report is not None else (None if audio_only else MODEL)
    save_json(work / "decisions.json", {**({"primaryReviewEnabled":False} if audio_only else {}),
                                       "model":model, "complete":complete and astra_report is None, "results":results,
                                       "notice":notice, "secondReview":secondary, "cost":{"total_usd":published}})
    note = "Times are relative to the start of this passage."
    if astra_report is not None:
        if coverage["reviewed"]:
            note += " GPT-6.3 Astra reviewed the tab using GAPS, Basic Pitch and video."
        if not complete:
            note += " Unreviewed passages retain audio-derived fingerings."
    if audio_only:
        note += " Fingerings were estimated from the audio."
    if full_mix(job_record(job)):
        note += " The guitar was separated from the full song with Demucs before note detection, so other instruments can leave stray notes."
    # The previous playable files stay readable throughout a resume, including open video byte ranges.
    # Score event IDs and media never change. Replace completed metadata and exports atomically.
    with tempfile.TemporaryDirectory(dir=job) as tmp:
        stage = Path(tmp)
        for name in ("performance.mp4", "poster.jpg"):
            os.link(assets / name, stage / name)
        with ledger.stage("export"):
            input_dir = work
            if adopted or astra_report is not None:
                input_dir = stage / "arrangement"
                input_dir.mkdir()
                notes = json.loads((work/"notes.json").read_text())
                save_json(input_dir/"notes.json", {**notes,"events":arranged})
                os.link(work/"decisions.json", input_dir/"decisions.json")
                tuning = [*TUNING,35] if len(notes["settings"]["tuning_low_to_high"]) == 7 else TUNING
                write_outputs(input_dir, source["title"], source["artist"], source["source"], arranged, tuning, 0, 22)
                tab = input_dir/"tab.txt"
                tab.write_text(tab.read_text().replace("from the start of the source", "from the start of this passage"))
            song_import.export_player_files(input_dir, stage, source["title"], source["artist"], note,
                                           include_receipts=True, allow_partial=True)
        if astra_report is not None:
            save_json(stage / "decisions.json", {**astra_report, "model":astra.MODEL, "complete":complete,
                      "results":[], "notice":notice, "primaryReviewEnabled":True})
        accounting = ledger.summary(skipped_stages=("visualReview",) if audio_only else ())
        # Old checkpoints predate the detector metadata and contain Basic Pitch notes.
        detection = json.loads((work / "notes.json").read_text()).get("detection")
        if detection is None:
            previous_cost = assets / "generation-cost.json"
            previous = json.loads(previous_cost.read_text()).get("execution", {}) if previous_cost.is_file() else {}
            detection = {"detector": "Basic Pitch", **{k:previous[k] for k in ("basicPitchVersion", "onnxRuntimeVersion") if k in previous}}
        save_json(stage / "generation-cost.json", {
            **accounting, **({"reviewModel":astra.MODEL, "reasoningEffort":"high",
                            "reviewCoverage":coverage} if astra_report is not None else {}), "execution":{"runtime":os.environ.get("TAB_SESSION_RUNTIME", "local-runner"),
                "engineRevision":os.environ.get("TAB_SESSION_ENGINE_REVISION"),
                "system":platform.system(), "architecture":platform.machine(), "kernel":platform.release(),
                **detection},
            "usd":accounting["providerAccounting"]["totalUsd"] if (complete or static or audio_only) and not (disputes and disputes["unavailable"]) else None, "publishedUsd":published,
            "secondReview":secondary, "requests":coverage["reviewed"], "receiptCount":len(prices), "currency":"USD",
            "attackCount":len(events), "noteCount":sum(len(event["notes"]) for event in events),
            "basis":"Unique OpenRouter generation receipts. Timing covers active runner stages across attempts. "
                    "Local compute and hosting have no per-job dollar measurement."})
        for p in stage.iterdir():
            if p.is_file() and p.name not in ("performance.mp4", "poster.jpg"):
                p.replace(assets / p.name)
    result = {"status":"ready", "title":source["title"], "artist":source["artist"],
              "reviewCoverage":coverage, "retryable":(not complete and not static and not audio_only) or bool(disputes and disputes["unavailable"] and not paused)}
    if (dispute_reason or {}).get("kind") == "missing_price":
        result["needsReceiptReconciliation"] = True
    stop = (secondary or {}).get("stopReason") or (not complete and (reason or {}).get("kind"))
    if not stop and not complete:
        stop = "review_interrupted"
    if stop and (not isinstance(stop, str) or stop not in REVIEW_REASONS):
        stop = "review_interrupted"
    phase = "complete" if not stop or audio_only or static else "review"
    if stop == "basic_pitch_unavailable":
        phase = "detection"
    result["diagnostics"] = result_diagnostics(phase, stop or "ok", detection.get("detector"), accounting)
    return result


def review_attacks(job, record, source, events):
    work, video = job / "work", job / "assets/performance.mp4"
    cache = work / "decisions"
    cache.mkdir(exist_ok=True)
    diagnostics_path = job / "review-diagnostics.json"
    previous = diagnostics_path if diagnostics_path.exists() else work / diagnostics_path.name
    history = json.loads(previous.read_text()) if previous.exists() else {}
    def remaining():
        saved = saved_reviews(work, events)
        return [e for e in events if e["time"] not in saved]
    def update(count):
        progress(job, f"Gemini Decisions 1 · {count} of {len(events)} note groups",
                 title=source["title"], artist=source["artist"])
    def remember(method, exc):
        history[method] = diagnostic(exc)
        save_json(diagnostics_path, history)
        return history[method]
    left = remaining()
    if not left:
        return None
    if history.get("video", {}).get("httpStatus") != 402:
        try:
            # Confirm the input/key combination with one actual request before concurrent video calls.
            for batch in (left[:1], left[1:]):
                if not batch:
                    continue
                already = len(events) - len(remaining())
                review_events(batch, video, record["videoId"], cache, TUNING, 0, 22, 3,
                              lambda rows: update(already + len(rows)))
            return None
        except Exception as exc:
            reason = remember("video", exc)
            if reason.get("httpStatus") != 402:
                return reason
    left = remaining()
    if left:
        try:
            already = len(events) - len(left)
            stills.review(left, video, duration(video), TUNING, cache, lambda count: update(already + count))
        except Exception as exc:
            return remember("three-frames", exc)
    return None


def astra_job(job, record, source, events, ledger, recover=False):
    video, work = job / "assets/performance.mp4", job / "work"
    seconds = duration(video)
    if record["mode"] == "preview":
        seconds = min(seconds, astra.WINDOW)
    total = 2 * math.ceil(seconds / astra.WINDOW)
    title = {"title":source["title"], "artist":source["artist"]}
    def checkpoint(count):
        progress(job, f"Astra · {count} of {total} passes", **title)
    reason = {"kind":"runner_restart"} if recover else None
    tuning, _ = guitar(record)
    if not recover:
        if not ledger.prices() and still_picture(video):
            reason = {"kind":"still_picture"}
        else:
            try:
                audio, _ = detector_audio(job, record)
            except JobError:
                raise
            except Exception:
                reason = {"kind":"guitar_separation_unavailable"}
            if not reason:
                try:
                    progress(job, "Detecting guitar notes with Basic Pitch", **title)
                    with ledger.stage("noteDetection"):
                        basic = detect_raw(audio, tuning, 22, work)
                        gaps = json.loads((work / "gaps.json").read_text())
                except Exception:
                    reason = {"kind":"basic_pitch_unavailable"}
            if not reason:
                try:
                    with ledger.stage("visualReview"):
                        astra.run(job, ledger, video, seconds, tuning, gaps, basic, checkpoint,
                                  audio=audio if full_mix(record) else None)
                except astra.InvalidTab:
                    reason = {"kind":"invalid_astra_tab"}
                except Exception as exc:
                    reason = diagnostic(exc)
    arranged, passes = astra.arrangement(job, seconds, events)
    if not recover:
        progress(job, "Preparing the score and downloads", **title)
    report = {"coverage":{"reviewed":len(passes), "total":total}, "passes":passes, "reviewEngine":"astra"}
    return publish(job, source, arranged, [], reason, ledger, astra_report=report)


def generate(job, key):
    record = json.loads((job / "job.json").read_text())
    ledger = Ledger(job)
    audio_only = record.get("primaryReviewEnabled") is False
    if audio_only:
        os.environ.pop("OPENROUTER_API_KEY", None)
    source, events = prepare_job(job, record, ledger)
    if audio_only:
        progress(job, "Preparing the score and downloads", title=source["title"], artist=source["artist"])
        return publish(job, source, events, [], {"kind":"reviews_disabled"}, ledger)
    draft_path = job / "assets/draft.json"
    if not draft_path.is_file():
        try:
            draft = draft_score(job, ROOT / "scripts/import-song.py")
            if draft:
                save_json(draft_path, {**draft, "playbackAvailable":True})
        except Exception as exc:
            # The optional early export must not stop the normal review and final publication.
            print(f"Audio draft unavailable ({type(exc).__name__})", file=sys.stderr)
    os.environ["OPENROUTER_API_KEY"] = key
    try:
        if record.get("reviewEngine") == "astra":
            return astra_job(job, record, source, events, ledger)
        with ledger.stage("visualReview"), record_posts(skill_review, ledger, "video"), record_posts(stills, ledger, "three-frames"):
            already_reviewed = ledger.prices() or saved_reviews(job / "work", events)
            if not already_reviewed and still_picture(job / "assets/performance.mp4"):
                reason = {"kind":"still_picture"}
            else:
                reason = review_attacks(job, record, source, events)
        primary = saved_reviews(job / "work", events)
        policy = record.get("secondaryReviewMode","full")
        if record.get("secondaryBudgetUsd") == 0:
            progress(job, "Preparing the score and downloads", title=source["title"], artist=source["artist"])
            return publish(job, source, events, primary.values(), reason, ledger, dispute_reason={"kind":"disabled"})
        second_opinion.recover_tracked_receipts(job / "work", events, primary, policy, ledger)
        recovered = recover_charged_opinion(job, ledger, events, primary, policy, record["mode"])
        disputes = second_opinion.saved_opinions(job / "work", events, primary, policy)
        dispute_reason = None if recovered else {"kind":"unmatched_charges"}
        allowance = record.get("secondaryBudgetUsd", 0)
        if disputes["unavailable"] and not reason and not dispute_reason:
            total = disputes["eligible"]
            def checkpoint(count):
                progress(job, f"GLM 5.3 Flash · {count} of {total} second reviews",
                         title=source["title"], artist=source["artist"])
            checkpoint(total - disputes["unavailable"])
            try:
                with ledger.stage("disputeReview"), record_posts(second_opinion, ledger, "fretboard-crops"):
                    check_review_allowance(ledger, allowance)
                    disputes = second_opinion.review_disputes(job / "work", job / "assets/performance.mp4",
                        duration(job / "assets/performance.mp4"), events, primary, checkpoint,
                        lambda: check_review_allowance(ledger, allowance), policy,
                        lambda: review_slots(ledger, allowance, record["mode"]))
            except SupplementPaused as exc:
                dispute_reason = {"kind":exc.kind}
                disputes = second_opinion.saved_opinions(job / "work", events, primary, policy)
            except Exception as exc:
                dispute_reason = diagnostic(exc)
                disputes = second_opinion.saved_opinions(job / "work", events, primary, policy)
        progress(job, "Preparing the score and downloads", title=source["title"], artist=source["artist"])
        return publish(job, source, events, primary.values(), reason, ledger, disputes, dispute_reason, allowance, policy)
    finally:
        os.environ.pop("OPENROUTER_API_KEY", None)


def reconcile_review_wave(job, evidence):
    """Operator-only import of verified account activity on a terminal job, without provider calls."""
    if (evidence.get("jobId") != job.name or evidence.get("model") != second_opinion.MODEL
            or not (job/"result.json").is_file() or json.loads((job/"result.json").read_text()).get("status") != "ready"):
        raise ValueError("Expected the corresponding terminal job and model")
    work = job/"work"
    events = json.loads((work/"notes.json").read_text())["events"]
    primary = saved_reviews(work,events)
    policy = json.loads((job/"job.json").read_text()).get("secondaryReviewMode","full")
    targets = evidence["onsets"]
    charges = {r["id"]:r["usd"] for r in evidence["charges"]}
    if len(charges) != len(evidence["charges"]) or len(set(targets)) != len(targets) or len(charges) != len(targets):
        raise ValueError("Expected one distinct billed request per affected position")
    plan = second_opinion.review_plan(events,primary,policy)[0]
    indices = [i for i,item in enumerate(plan) if item["time"] in targets]
    anchor_indices = []
    for i,item in enumerate(plan):
        path = second_opinion.cache_path(work,item)
        if path.is_file() and json.loads(path.read_text()).get("request_id") == evidence["anchorReceipt"]:
            anchor_indices.append(i)
    wave = sorted(indices + anchor_indices)
    if len(anchor_indices) != 1 or wave != list(range(wave[0],wave[0] + len(wave))) or len(wave) > 3:
        raise ValueError("Expected a single independently verified sibling in the same dispatch wave")
    paths = [second_opinion.cache_path(work,plan[i]) for i in indices]
    if len(paths) != len(targets) or any(path.exists() and not json.loads(path.read_text()).get("reconciledWave") for path in paths):
        raise ValueError("Evidence does not match only unresolved positions in the immutable review plan")
    ledger = Ledger(job)
    ledger.settle_review_wave(second_opinion.MODEL,evidence["anchorReceipt"],charges,[p.stem for p in paths])
    return publish_checkpoint(job)


def publish_checkpoint(job):
    """Build a fresh, playable partial from this job's saved files without contacting a provider."""
    os.environ.pop("OPENROUTER_API_KEY", None)
    work = job / "work"
    record = json.loads((job / "job.json").read_text())
    source = json.loads((work / "metadata.json").read_text())
    events = json.loads((work / "notes.json").read_text())["events"]
    policy = record.get("secondaryReviewMode", "full")
    allowance = record.get("secondaryBudgetUsd", 0)
    ledger = Ledger(job)
    restart = {"kind":"runner_restart"}
    if record.get("reviewEngine") == "astra":
        result = astra_job(job, record, source, events, ledger, recover=True)
    elif record.get("primaryReviewEnabled") is False:
        result = publish(job, source, events, [], {"kind":"reviews_disabled"}, ledger)
    elif record.get("secondaryBudgetUsd") == 0:
        result = publish(job, source, events, saved_reviews(work, events).values(), restart, ledger,
                         dispute_reason={"kind":"disabled"})
    else:
        primary = saved_reviews(work, events)
        second_opinion.recover_tracked_receipts(work, events, primary, policy, ledger)
        disputes = second_opinion.saved_opinions(work, events, primary, policy)
        secondary_stop = restart
        if disputes["unavailable"] and ledger.second_review_spend() is None:
            secondary_stop = {"kind":"missing_price"}
        result = publish(job, source, events, primary.values(), restart, ledger, disputes, secondary_stop, allowance, policy)
    save_json(job / "result.json", result)
    return result


def repair(job):
    # Recover a terminal job from the earlier runner. The original response body was never retained.
    os.environ.pop("OPENROUTER_API_KEY", None)
    previous = json.loads((job / "result.json").read_text())
    if previous != {"status":"failed", "error":"The connected OpenRouter key has insufficient credit."}:
        raise ValueError("Expected a previously failed HTTP 402 job")
    work = job / "work"
    events = json.loads((work / "notes.json").read_text())["events"]
    source = json.loads((work / "metadata.json").read_text())
    reason = {"httpStatus":402, "kind":"payment_required"}
    save_json(job / "review-diagnostics.json", {"video":reason})
    result = publish(job, source, events, saved_reviews(work, events).values(), reason)
    save_json(job / "result.json", result)
    return result


def watch_service():
    # EOF means the parent service exited. Kill FFmpeg/review children as well so a
    # restarted service can safely resume the same job using the completed-attack cache.
    os.read(0, 1)
    os.killpg(os.getpgrp(), signal.SIGKILL)


def main():
    os.umask(0o077)
    if len(sys.argv) == 4 and sys.argv[1] == "--reconcile-review-wave":
        reconcile_review_wave(Path(sys.argv[2]), json.loads(Path(sys.argv[3]).read_text()))
        return
    if len(sys.argv) == 3 and sys.argv[1] == "--publish-checkpoint":
        publish_checkpoint(Path(sys.argv[2]))
        return
    if len(sys.argv) == 3 and sys.argv[1] == "--repair-id":
        from service import ID
        if not ID.fullmatch(sys.argv[2]):
            raise SystemExit("Expected a job UUID")
        root = Path(os.environ.get("TAB_SESSION_JOB_ROOT", Path.home() / ".local/share/yt-guitar-tabs/jobs"))
        print(json.dumps(repair(root / sys.argv[2])))
        return
    job = Path(sys.argv[1])
    key = os.environ.pop("OPENROUTER_API_KEY", None)
    # Also covers FFmpeg downloads whose final size is unknown in the manifest.
    max_file = 768 * 1024**2
    resource.setrlimit(resource.RLIMIT_FSIZE, (max_file, max_file))
    threading.Thread(target=watch_service, daemon=True).start()
    try:
        result = generate(job, key)
    except JobError as exc:
        result = {"status":"failed", "error":str(exc), "retryable":isinstance(exc, SourceError) and exc.retryable,
                  "diagnostics":failure_diagnostics(job, exc)}
    except Exception as exc:
        result = {"status":"failed", "error":"The selected performance could not be transcribed.",
                  "diagnostics":failure_diagnostics(job, exc)}
    save_json(job / "result.json", result)


if __name__ == "__main__":
    main()
