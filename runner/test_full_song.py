"""A full test song with a known guitar part, for the full-song separation path.

The song is synthesized here, so it needs no download and its licence is ours. It has
eight bars at 100 BPM of A minor, F, C and G: drums, a bass line, piano chords, a sung
vowel melody and a plucked guitar arpeggio. Every guitar note is known, so a test can
measure how much of the guitar the separated stem keeps and how much of the band leaks in.

    python runner/test_full_song.py --write song.wav   # write the mix and its stems to listen to
    python -m unittest test_full_song                  # run from runner/

The checks against the real Demucs model run only where its checkpoint is installed,
as it is in the runner image.
"""
import argparse
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import torch
from torchaudio.functional import lfilter

sys.path.insert(0, str(Path(__file__).with_name("engine")))
import separate

SR = separate.SAMPLE_RATE
BEAT = 60 / 100
BARS = 8
SECONDS = BARS * 4 * BEAT + 2.0
SOURCES = ["drums", "bass", "other", "vocals", "guitar", "piano"]
# Root and chord tones (MIDI) for A minor, F, C and G, twice.
CHORDS = [(57, (57, 60, 64)), (53, (53, 57, 60)), (48, (48, 52, 55)), (55, (55, 59, 62))] * 2
# Eighth-note arpeggio over each bar: steps into root, third, fifth, octave.
ARPEGGIO = (0, 1, 2, 3, 2, 1, 2, 3)
MELODY = (69, 72, 71, 67, 69, 64, 67, 62)


def hz(midi):
    return 440.0 * 2 ** ((midi - 69) / 12)


def at(seconds):
    return int(round(seconds * SR))


def filt(audio, b, a):
    out = lfilter(torch.from_numpy(audio.astype(np.float64))[None], torch.tensor(a, dtype=torch.float64),
                  torch.tensor(b, dtype=torch.float64), clamp=False)
    return out[0].numpy()


def resonator(audio, freq, bandwidth):
    r = np.exp(-np.pi * bandwidth / SR)
    theta = 2 * np.pi * freq / SR
    return filt(audio, [1 - r, 0.0, 0.0], [1.0, -2 * r * np.cos(theta), r * r])


def pluck(midi, seconds, rng, decay=0.996, brightness=0.5):
    """Karplus-Strong string: a noise burst circulating in a damped delay line."""
    period = max(2, int(round(SR / hz(midi) - 0.5)))
    n = at(seconds)
    y = np.zeros(n + period + 1)
    burst = rng.uniform(-1, 1, period + 1)
    burst = filt(burst, [brightness, 1 - brightness], [1.0, 0.0])  # softer pick
    y[:period + 1] = burst
    for k in range(period + 1, len(y), period):
        end = min(k + period, len(y))
        y[k:end] = decay * 0.5 * (y[k - period:end - period] + y[k - period - 1:end - period - 1])
    return y[:n]


def add(track, start, sound, gain=1.0):
    i = at(start)
    j = min(len(track), i + len(sound))
    track[i:j] += gain * sound[:j - i]


def guitar_part(rng):
    track, notes = np.zeros(at(SECONDS)), []
    for bar, (root, (r, third, fifth)) in enumerate(CHORDS):
        tones = (r, third, fifth, r + 12)
        for step, index in enumerate(ARPEGGIO):
            start = (bar * 4 + step * 0.5) * BEAT
            pitch = tones[index]
            add(track, start, pluck(pitch, 1.2, rng) * np.exp(-np.arange(at(1.2)) / (0.5 * SR)))
            notes.append((round(start, 4), pitch))
    return track, notes


def bass_part(rng):
    track = np.zeros(at(SECONDS))
    for bar, (root, _) in enumerate(CHORDS):
        for beat in range(4):
            add(track, (bar * 4 + beat) * BEAT, pluck(root - 24 + (7 if beat == 3 else 0), BEAT, rng, .999, .2))
    return track


def drum_part(rng):
    track = np.zeros(at(SECONDS))
    t = np.arange(at(0.4)) / SR
    kick = np.sin(2 * np.pi * np.cumsum(45 + 75 * np.exp(-t / 0.03)) / SR) * np.exp(-t / 0.12)
    tone = np.sin(2 * np.pi * 185 * t[:at(0.2)]) * np.exp(-t[:at(0.2)] / 0.05)
    noise = rng.uniform(-1, 1, at(0.2))
    snare = 0.5 * tone + 0.6 * resonator(noise, 3000, 3000) * np.exp(-t[:at(0.2)] / 0.06)
    for bar in range(BARS):
        for beat in range(4):
            start = (bar * 4 + beat) * BEAT
            add(track, start, kick if beat % 2 == 0 else snare)
            for half in (0, .5):
                hat = np.diff(rng.uniform(-1, 1, at(0.05) + 1)) * np.exp(-np.arange(at(0.05)) / (0.012 * SR))
                add(track, start + half * BEAT, hat, 0.25)
    return track


def piano_part():
    track = np.zeros(at(SECONDS))
    t = np.arange(at(2 * BEAT)) / SR
    for bar, (_, chord) in enumerate(CHORDS):
        for beat in (0, 2):
            for pitch in chord:
                f = hz(pitch - 12)
                tone = sum(np.sin(2 * np.pi * f * h * np.sqrt(1 + 4e-4 * h * h) * t) / h ** 1.5 * np.exp(-t * h / 1.2)
                           for h in range(1, 9))
                add(track, (bar * 4 + beat) * BEAT, tone * np.minimum(1, t / 0.004), 0.25)
    return track


def vocal_part():
    track = np.zeros(at(SECONDS))
    for bar, pitch in enumerate(MELODY):
        t = np.arange(at(4 * BEAT * 0.95)) / SR
        f = hz(pitch) * (1 + 0.012 * np.sin(2 * np.pi * 5.5 * t))
        phase = np.cumsum(f) / SR
        pulses = 2 * (phase % 1) - 1
        voice = sum(resonator(pulses, formant, width) * gain
                    for formant, width, gain in ((730, 90, 1.0), (1090, 110, .5), (2440, 160, .25)))
        envelope = np.minimum(1, t / 0.08) * np.minimum(1, (t[-1] - t) / 0.15)
        add(track, bar * 4 * BEAT, voice * envelope)
    return track


def normalize(track, peak):
    return track * (peak / max(1e-9, np.abs(track).max()))


def song(seed=7):
    """Return (mix, stems, guitar notes). Audio is stereo float32 at 44.1 kHz."""
    rng = np.random.default_rng(seed)
    guitar, notes = guitar_part(rng)
    mono = {"drums": normalize(drum_part(rng), .5), "bass": normalize(bass_part(rng), .35),
            "vocals": normalize(vocal_part(), .3), "guitar": normalize(guitar, .3), "piano": normalize(piano_part(), .2)}
    pan = {"drums": 0, "bass": 0, "vocals": 0, "guitar": -.35, "piano": .35}
    stems = {name: np.stack([track * (1 - pan[name]), track * (1 + pan[name])]).astype(np.float32) / 1.4
             for name, track in mono.items()}
    stems["other"] = np.zeros_like(stems["guitar"])
    mix = sum(stems.values())
    return mix, stems, notes


def sdr(reference, estimate):
    """Signal-to-distortion ratio in dB, the usual separation score."""
    noise = reference - estimate
    return 10 * np.log10((reference ** 2).sum() / max(1e-12, (noise ** 2).sum()))


def onsets_heard(stem, notes, window=0.08):
    """Share of guitar notes whose pitch is clearly present in the stem just after the onset."""
    heard = 0
    for start, pitch in notes:
        segment = stem[at(start + .01):at(start + .01 + window)]
        spectrum = np.abs(np.fft.rfft(segment * np.hanning(len(segment)), n=1 << 15))
        freqs = np.fft.rfftfreq(1 << 15, 1 / SR)
        band = lambda f: spectrum[(freqs > f * .97) & (freqs < f * 1.03)].max()
        floor = np.median(spectrum[(freqs > 60) & (freqs < 2000)])
        heard += band(hz(pitch)) > 8 * floor
    return heard / len(notes)


def note_f1(detected, notes, tolerance=0.05):
    """F1 of detected notes against the known part: same pitch, onset within the tolerance."""
    unmatched = sorted(notes)
    hits = 0
    for note in detected:
        match = next((truth for truth in unmatched
                      if truth[1] == note["pitch"] and abs(truth[0] - note["start"]) <= tolerance), None)
        if match:
            unmatched.remove(match)
            hits += 1
    return 2 * hits / (len(detected) + len(notes)) if detected or notes else 1.0


def gaps_installed():
    try:
        import gaps_model  # noqa: F401 (needs the runner's full requirements)
        import gaps_weights
        gaps_weights.verify(gaps_weights.checkpoint_path())
        return True
    except (ImportError, OSError, ValueError):
        return False


def write(path, audio):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    raw = Path(path).with_suffix(".f32")
    np.ascontiguousarray(audio.T, dtype="<f4").tofile(raw)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", str(audio.shape[0]),
                    "-i", str(raw), str(path)], check=True)
    raw.unlink()


class Oracle(torch.nn.Module):
    """Stands in for the model; the test hands back the song's true stems in its place."""
    samplerate, audio_channels, segment, sources = SR, 2, 4.0, SOURCES


def installed_checkpoint():
    path = separate.checkpoint_path()
    try:
        separate.verify(path)
        return True
    except (OSError, ValueError):
        return False


class TestSong(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(tempfile.mkdtemp())
        cls.mix, cls.stems, cls.notes = song()
        cls.video = cls.root / "song.m4a"
        write(cls.video.with_suffix(".wav"), cls.mix)
        subprocess.run(["ffmpeg", "-v", "error", "-i", str(cls.video.with_suffix(".wav")), "-c:a", "aac",
                        "-b:a", "192k", str(cls.video)], check=True)

    def test_song_is_a_band_with_a_known_guitar_part(self):
        self.assertEqual(len(self.notes), BARS * len(ARPEGGIO))
        self.assertTrue(all(40 <= pitch <= 76 for _, pitch in self.notes))
        share = separate.rms(self.stems["guitar"]) / separate.rms(self.mix)
        self.assertTrue(.15 < share < .6, share)
        # The guitar is audible but far from the whole mix, so the mix alone scores badly.
        self.assertLess(sdr(self.stems["guitar"].mean(0), self.mix.mean(0)), 0)
        self.assertGreater(onsets_heard(self.stems["guitar"].mean(0), self.notes), .9)
        perfect = [{"pitch": pitch, "start": start + .01} for start, pitch in self.notes]
        self.assertEqual(note_f1(perfect, self.notes), 1)
        self.assertAlmostEqual(note_f1(perfect[::2], self.notes), 2 / 3)
        self.assertEqual(note_f1([{**note, "pitch": note["pitch"] + 1} for note in perfect], self.notes), 0)

    def test_a_perfect_separator_hands_the_detectors_the_guitar_alone(self):
        truth = torch.from_numpy(np.stack([self.stems[name] for name in SOURCES]))

        def apply(model, mix, **_):
            # isolate_guitar scales the mix to unit spread first and undoes it afterwards.
            stems = torch.zeros(1, len(SOURCES), 2, mix.shape[-1])
            n = min(mix.shape[-1], truth.shape[-1])
            stems[..., :n] = truth[None, ..., :n] / torch.from_numpy(self.mix).mean(0).std()
            return stems
        (self.root / "oracle").mkdir()
        with patch("demucs.apply.apply_model", apply):
            stem, report = separate.isolate_guitar(self.video, self.root / "oracle", Oracle)
        audio = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(stem), "-f", "f32le", "-ar", str(SR),
                                         "-ac", "1", "pipe:1"])
        guitar = np.frombuffer(audio, dtype="<f4")
        truth_mono = self.stems["guitar"].mean(0)[:len(guitar)]
        self.assertGreater(sdr(truth_mono, guitar[:len(truth_mono)]), 15)
        self.assertGreater(report["guitarShare"], separate.MIN_GUITAR_SHARE)

    @classmethod
    def demucs_stem(cls):
        """Separate the test song once with the real model and keep the stem for every check."""
        if not hasattr(cls, "_demucs"):
            cache = cls.root / "demucs"
            cache.mkdir(exist_ok=True)
            stem, report = separate.isolate_guitar(cls.video, cache)
            audio = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(stem), "-f", "f32le", "-ac", "1",
                                             "pipe:1"])
            cls._demucs = stem, report, np.frombuffer(audio, dtype="<f4")
        return cls._demucs

    @unittest.skipUnless(installed_checkpoint(), "the Demucs htdemucs_6s checkpoint is not installed")
    def test_demucs_pulls_the_guitar_out_of_the_band(self):
        _, report, guitar = self.demucs_stem()
        truth = self.stems["guitar"].mean(0)
        n = min(len(guitar), len(truth))
        baseline = sdr(truth[:n], self.mix.mean(0)[:n])
        separated = sdr(truth[:n], guitar[:n])
        print(f"\nguitar SDR {separated:.1f} dB (mix alone {baseline:.1f} dB), "
              f"notes heard {onsets_heard(guitar, self.notes):.0%} (mix alone {onsets_heard(self.mix.mean(0), self.notes):.0%}), "
              f"shares {report['stemShares']}")
        # The bar is relative to the mix: a player transcribing the song gets the mix otherwise.
        # A synthesized guitar is not what the model was trained on, so a fixed share of notes is no fair bar.
        self.assertGreater(separated, baseline + 6)
        self.assertGreaterEqual(onsets_heard(guitar, self.notes), 2 * onsets_heard(self.mix.mean(0), self.notes))

    @unittest.skipUnless(installed_checkpoint() and gaps_installed(), "Demucs or GAPS is not installed")
    def test_gaps_finds_more_guitar_notes_in_the_stem_than_in_the_mix(self):
        """The check that matters for a tab: notes GAPS detects, scored against the known guitar part."""
        from transcribe import detect
        tuning = [64, 59, 55, 50, 45, 40]
        stem, _, _ = self.demucs_stem()
        alone = self.root / "guitar-alone.wav"
        write(alone, self.stems["guitar"])
        cache = self.root / "gaps"
        cache.mkdir(exist_ok=True)
        scores = {name: note_f1(detect(path, tuning, 22, cache), self.notes)
                  for name, path in (("guitar alone", alone), ("stem", stem), ("mix", self.video.with_suffix(".wav")))}
        print("\nGAPS note F1 " + ", ".join(f"{name} {score:.0%}" for name, score in scores.items()))
        self.assertGreater(scores["stem"], scores["mix"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", help="write the mix here, and each stem beside it")
    args, rest = parser.parse_known_args()
    if args.write:
        mix, stems, notes = song()
        write(args.write, mix)
        for name in ("drums", "bass", "vocals", "guitar", "piano"):
            write(Path(args.write).with_name(Path(args.write).stem + "-" + name + ".wav"), stems[name])
        print(len(notes), "guitar notes; first", notes[:4])
    else:
        unittest.main(argv=[sys.argv[0], *rest])
