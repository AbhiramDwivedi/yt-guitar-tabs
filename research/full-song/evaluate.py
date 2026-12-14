"""Measure whether separating the guitar gives GAPS better notes than the raw mix.

Real guitar recordings with exact note labels (GuitarSet) are mixed over real band
stems without guitar (drums, bass and vocals from the MUSDB18 sample) at several guitar
levels. Each way of preparing the audio is transcribed with GAPS and scored against
the labels, so the full-song switch is kept only for a way that beats the mix.

    python research/full-song/evaluate.py --guitarset DIR --clips 24 --out results.json

Run it in the runner's uv environment, with musdb installed for the band stems.
"""
import argparse
import json
from pathlib import Path
import sys
import tempfile

import numpy as np

RUNNER = Path(__file__).resolve().parents[2] / "runner"
sys.path[:0] = [str(RUNNER / "engine")]

SR = 44_100
TUNING = [64, 59, 55, 50, 45, 40]
LEVELS_DB = (-12, -6, 0, 6)  # guitar level against the band
BAND = ("drums", "bass", "vocals")
SECONDS = 6.75  # the MUSDB18 sample tracks run about 6.8 s, so a longer clip finds no band


def jams_notes(path):
    """GuitarSet labels every string separately; merge them into (onset, MIDI pitch) pairs."""
    data = json.loads(Path(path).read_text())
    notes = []
    for annotation in data["annotations"]:
        if annotation["namespace"] != "note_midi":
            continue
        notes += [(float(note["time"]), int(round(note["value"]))) for note in annotation["data"]]
    return sorted(notes)


def note_f1(detected, notes, tolerance=0.05):
    """F1 of detected notes against labels: same pitch, onset within the tolerance."""
    unmatched = sorted(notes)
    hits = 0
    for note in detected:
        match = next((truth for truth in unmatched
                      if truth[1] == note["pitch"] and abs(truth[0] - note["start"]) <= tolerance), None)
        if match:
            unmatched.remove(match)
            hits += 1
    return 2 * hits / (len(detected) + len(notes)) if detected or notes else 1.0


def power(audio):
    return float(np.mean(np.square(audio, dtype=np.float64))) or 1e-12


def at_level(guitar, band, level_db):
    """Mix a mono guitar over a stereo band so the guitar sits level_db above the band."""
    n = min(guitar.shape[-1], band.shape[-1])
    guitar, band = np.stack([guitar[:n]] * 2), band[:, :n]
    gain = np.sqrt(power(band) / power(guitar) * 10 ** (level_db / 10))
    mix = guitar * gain + band
    return (mix / max(1.0, np.abs(mix).max() / .99)).astype(np.float32)


def strategies(sources, names, mix):
    """The audio each candidate hands to GAPS, as mono signals."""
    stem = {name: sources[i].mean(0) for i, name in enumerate(names)}
    mono = mix.mean(0)
    return {
        "mix": mono,
        "guitar stem": stem["guitar"],
        "mix without drums, bass and vocals": mono - stem["drums"] - stem["bass"] - stem["vocals"],
    }


def read_mono(path):
    import soundfile as sf
    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    if rate != SR:
        import librosa
        audio = librosa.resample(audio.T, orig_sr=rate, target_sr=SR).T
    return audio.mean(1)


def pick_recordings(recordings, count):
    """Spread count recordings evenly over the players, half accompaniment and half solo.

    GuitarSet names each excerpt's comp and solo takes next to each other, so stepping
    through one sorted list with an even step picks only one kind.
    """
    recordings = list(recordings)
    pools = [sorted(path for path in recordings if kind in Path(path).name) for kind in ("_comp_", "_solo_")]
    picked = []
    for i in range(count):
        pool = pools[i % 2] or pools[(i + 1) % 2]
        if pool:
            picked.append(pool[int((i + .5) / count * len(pool))])
    return sorted(picked)


def band_clips(seconds):
    """Yield stereo band stems without guitar from the MUSDB18 sample (downloads about 150 MB once)."""
    import musdb
    for track in musdb.DB(download=True, subsets="train"):
        band = sum(track.targets[name].audio for name in BAND).T.astype(np.float32)
        if track.rate != SR:
            continue
        if band.shape[1] >= seconds * SR:
            yield track.name, band[:, :int(seconds * SR)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--guitarset", required=True, type=Path,
                        help="folder holding GuitarSet's audio_mono-mic and annotation folders")
    parser.add_argument("--clips", type=int, default=24)
    parser.add_argument("--seconds", type=float, default=SECONDS)
    parser.add_argument("--out", type=Path, default=Path("full-song-evaluation.json"))
    args = parser.parse_args()

    import separate
    from transcribe import detect
    import soundfile as sf

    model = separate.load_model()
    names = list(model.sources)
    recordings = pick_recordings((args.guitarset / "audio_mono-mic").glob("*_mic.wav"), args.clips)
    if not recordings:
        sys.exit(f"No GuitarSet recordings in {args.guitarset / 'audio_mono-mic'}")
    bands = list(band_clips(args.seconds))
    if not bands:
        sys.exit(f"No MUSDB18 band clip is {args.seconds} s long. Lower --seconds (the sample tracks run about 6.8 s).")
    rows = []
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        for number, recording in enumerate(recordings):
            labels = args.guitarset / "annotation" / (recording.name.removesuffix("_mic.wav") + ".jams")
            notes = [(t, p) for t, p in jams_notes(labels) if t < args.seconds - .1]
            guitar = read_mono(recording)[:int(args.seconds * SR)]
            band_name, band = bands[number % len(bands)]
            for level in LEVELS_DB:
                mix = at_level(guitar, band, level)
                sources = np.concatenate(list(separate.split(model, mix)), axis=-1)
                cache = work / f"{number}-{level}"
                cache.mkdir()
                for strategy, audio in strategies(sources, names, mix).items():
                    path = cache / (strategy.replace(" ", "-").replace(",", "") + ".wav")
                    sf.write(path, audio, SR, subtype="FLOAT")
                    score = note_f1(detect(path, TUNING, 22, cache), notes)
                    rows.append({"recording": recording.name, "band": band_name, "guitarDb": level,
                                 "strategy": strategy, "f1": round(score, 4),
                                 "guitarShare": round(float(np.sqrt(power(sources[names.index("guitar")]) / power(mix))), 4)})
                print(recording.name, level, {r["strategy"]: r["f1"] for r in rows[-3:]}, flush=True)
    args.out.write_text(json.dumps(rows, indent=1))
    print("\nMean note F1 by guitar level (dB against the band)")
    for strategy in dict.fromkeys(r["strategy"] for r in rows):
        means = [np.mean([r["f1"] for r in rows if r["strategy"] == strategy and r["guitarDb"] == level])
                 for level in LEVELS_DB]
        print(f"{strategy:38}" + "".join(f"{level:+4d} dB {mean:5.0%}   " for level, mean in zip(LEVELS_DB, means)))


if __name__ == "__main__":
    main()
