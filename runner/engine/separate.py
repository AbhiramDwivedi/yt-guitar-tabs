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


# A full-length song is separated a minute at a time, so memory stays near one chunk's worth
# whatever the song length. Chunks overlap and cross-fade so their seams are not audible.
CHUNK_SECONDS = 60.0
OVERLAP_SECONDS = 2.0


def rms(audio, block=1 << 20):
    """Root mean square without a float64 copy of the whole signal."""
    if not audio.size:
        return 0.0
    flat = audio.reshape(-1)
    total = sum(float(np.dot(part, part)) for part in (flat[i:i + block].astype(np.float64)
                                                       for i in range(0, flat.size, block)))
    return float(np.sqrt(total / flat.size))


def chunk_starts(length, chunk, hop):
    starts = [0]
    while starts[-1] + chunk < length:
        starts.append(starts[-1] + hop)
    return starts


def split(model, mix, chunk_seconds=None, overlap_seconds=None):
    """Yield the separated sources one chunk at a time on the mix's clock.

    Each block is a (sources, channels, samples) array. Blocks follow each other
    without gaps, so their samples add up to the whole mix.
    """
    import torch
    from demucs.apply import apply_model
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    chunk = int((chunk_seconds or CHUNK_SECONDS) * SAMPLE_RATE)
    overlap = int((overlap_seconds or OVERLAP_SECONDS) * SAMPLE_RATE)
    length = mix.shape[1]
    # Demucs's own separate command normalizes by the mono reference of the whole track.
    reference = mix.mean(0)
    mean, std = float(reference.mean()), float(reference.std()) + 1e-8
    del reference
    fade = np.linspace(0, 1, overlap, dtype=np.float32)
    tail = None
    starts = chunk_starts(length, chunk, chunk - overlap)
    for number, start in enumerate(starts):
        segment = torch.from_numpy((mix[:, start:start + chunk] - mean) / std)
        with torch.inference_mode():
            out = apply_model(model, segment[None], shifts=0, split=True, overlap=0.25,
                              progress=False, device="cpu")[0].numpy()
        out = out * std + mean
        if tail is not None:
            out[..., :overlap] = tail * (1 - fade) + out[..., :overlap] * fade
        if number == len(starts) - 1:
            yield out
        else:
            tail = out[..., -overlap:].copy()
            yield out[..., :-overlap]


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
    names = list(model.sources)
    guitar_index = names.index("guitar")
    squares = np.zeros(len(names))
    import soundfile as sf
    with tempfile.NamedTemporaryFile(dir=cache, suffix=".wav", delete=False) as output:
        temp = Path(output.name)
    try:
        # Every detector downmixes to mono, so a mono stem halves the disk use of long tracks.
        # Only the guitar is kept; the other sources contribute their levels and are dropped.
        with sf.SoundFile(temp, "w", SAMPLE_RATE, 1, subtype="FLOAT") as wav:
            for block in split(model, mix):
                squares += [float(np.sum(np.square(source, dtype=np.float64))) for source in block]
                wav.write(block[guitar_index].mean(0))
        mix_level = rms(mix)
        count = mix.size
        levels = {name: round(float(np.sqrt(squares[i] / count)) / mix_level, 4) if mix_level else 0.0
                  for i, name in enumerate(names)}
        report = {**separator_info(), "guitarShare": levels["guitar"], "stemShares": levels}
        if levels["guitar"] < MIN_GUITAR_SHARE:
            report_path.write_text(json.dumps(report))
            raise NoGuitar("No guitar part was found in this song.")
        os.replace(temp, stem)
    finally:
        temp.unlink(missing_ok=True)
    report_path.write_text(json.dumps(report))
    return stem, report


if __name__ == "__main__":
    print(provision())
