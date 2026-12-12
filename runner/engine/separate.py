"""Isolate the guitar in a full song before note detection.

Demucs v4's six-source hybrid transformer (htdemucs_6s, MIT license, by Meta AI
Research) splits a mix into drums, bass, vocals, guitar, piano and other. The
detectors then read the guitar stem in place of the whole mix. The stem keeps the
mix's clock, so detected times still match the original video.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import urlopen

import numpy as np

MODEL_NAME = "htdemucs_6s"
CHECKPOINT = "5c90dfd2-34c22ccb.th"
# Demucs names each checkpoint by its signature and the first 8 hex digits of its SHA-256.
CHECKPOINT_SHA256_PREFIX = CHECKPOINT.rsplit("-", 1)[1].split(".")[0]
CHECKPOINT_URL = "https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/" + CHECKPOINT
SAMPLE_RATE = 44_100
# Below about -40 dB relative to the mix, the guitar stem is leakage rather than a part.
MIN_GUITAR_SHARE = 0.01


class NoGuitar(ValueError):
    """The separated guitar stem is too quiet to transcribe."""


def checkpoint_path():
    directory = Path(os.environ.get("TAB_SESSION_MODEL_DIR", Path.home() / ".cache" / "yt-guitar-tabs" / "models"))
    return directory / "demucs" / CHECKPOINT


def verify(path):
    with path.open("rb") as stream:
        if not hashlib.file_digest(stream, "sha256").hexdigest().startswith(CHECKPOINT_SHA256_PREFIX):
            raise ValueError("Demucs checkpoint failed SHA-256 verification")


def provision():
    path = checkpoint_path()
    if path.exists():
        verify(path)
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temp = Path(output.name)
    try:
        with urlopen(CHECKPOINT_URL, timeout=300) as source, temp.open("wb") as output:
            shutil.copyfileobj(source, output)
        verify(temp)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
    return path


def separator_info():
    return {"separator": "Demucs", "model": MODEL_NAME, "checkpoint": CHECKPOINT, "stem": "guitar"}


def load_model():
    from demucs.states import load_model as load
    model = load(provision())
    model.eval()
    return model


def read_mix(media):
    pcm = subprocess.check_output(["ffmpeg", "-v", "error", "-nostdin", "-i", str(media), "-vn",
                                   "-af", "aresample=async=1:first_pts=0", "-ac", "2", "-ar", str(SAMPLE_RATE),
                                   "-f", "f32le", "pipe:1"])
    return np.frombuffer(pcm, dtype="<f4").reshape(-1, 2).T.copy()


def rms(audio):
    return float(np.sqrt(np.mean(np.square(audio, dtype=np.float64)))) if audio.size else 0.0


def split(model, mix):
    """Return every stem as a (sources, channels, samples) array on the mix's clock."""
    import torch
    from demucs.apply import apply_model
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    wav = torch.from_numpy(mix)
    # Demucs's own separate command normalizes by the mono reference before inference.
    reference = wav.mean(0)
    mean, std = reference.mean(), reference.std() + 1e-8
    with torch.inference_mode():
        stems = apply_model(model, ((wav - mean) / std)[None], shifts=0, split=True, overlap=0.25,
                            progress=False, device="cpu")[0]
    return (stems * std + mean).numpy()


def isolate_guitar(media, cache, model_loader=load_model):
    """Write the guitar stem as a mono WAV file and return its path and a level report."""
    stat = media.stat()
    key = hashlib.sha256(repr((media.name, stat.st_size, stat.st_mtime_ns, CHECKPOINT)).encode())
    key.update(Path(__file__).read_bytes())
    stem = cache / ("guitar-" + key.hexdigest()[:16] + ".wav")
    report_path = stem.with_suffix(".json")
    if report_path.is_file():
        report = json.loads(report_path.read_text())
        if report["guitarShare"] < MIN_GUITAR_SHARE:
            raise NoGuitar("No guitar part was found in this song.")
        if stem.is_file():
            return stem, report
    mix = read_mix(media)
    if not mix.shape[1]:
        raise NoGuitar("The video has no audio.")
    model = model_loader()
    stems = split(model, mix)
    names = list(model.sources)
    guitar = stems[names.index("guitar")]
    mix_level = rms(mix)
    levels = {name: round(rms(stems[i]) / mix_level, 4) if mix_level else 0.0 for i, name in enumerate(names)}
    report = {**separator_info(), "guitarShare": levels["guitar"], "stemShares": levels}
    if levels["guitar"] < MIN_GUITAR_SHARE:
        report_path.write_text(json.dumps(report))
        raise NoGuitar("No guitar part was found in this song.")
    import soundfile as sf
    with tempfile.NamedTemporaryFile(dir=cache, suffix=".wav", delete=False) as output:
        temp = Path(output.name)
    try:
        # Every detector downmixes to mono, so a mono stem halves the disk use of long tracks.
        sf.write(temp, guitar.mean(0), SAMPLE_RATE, subtype="FLOAT")
        os.replace(temp, stem)
    finally:
        temp.unlink(missing_ok=True)
    report_path.write_text(json.dumps(report))
    return stem, report


if __name__ == "__main__":
    print(provision())
