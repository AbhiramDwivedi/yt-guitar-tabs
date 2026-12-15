# Full-song evaluation

The **Full song with other instruments** switch separates the guitar with Demucs before GAPS detects notes. It only helps if GAPS finds more of the right notes that way than in the raw mix. A first check on one clip found the opposite when the guitar was loud or alone, so this script measures it on real recordings before the switch ships.

It mixes [GuitarSet](https://guitarset.weebly.com/) recordings, which come with exact note labels from a hexaphonic pickup, over drums, bass and vocals from the [MUSDB18](https://sigsep.github.io/datasets/musdb.html) sample at four guitar levels. GAPS then transcribes each candidate and the result is scored against the labels.

Candidates:

- **Mix:** no separation, as the solo path does today.
- **Guitar stem:** what the switch uses now.
- **Mix without drums, bass and vocals:** removes only the stems Demucs separates well, so a guitar it files under piano or other is kept.

Each row also records the guitar's share of the mix, so a rule that picks the mix for loud guitars can be checked from the same results.

```sh
cd runner
uv run --no-project --python 3.12 --with-requirements requirements.txt --with musdb \
  python ../research/full-song/evaluate.py --guitarset ~/data/GuitarSet --clips 24
```

Download GuitarSet's `audio_mono-mic` and `annotation` folders into the folder that `--guitarset` names. The script downloads the MUSDB18 sample, about 150 MB, the first time. The clips are 6.75 seconds, the length of the band samples, and are split evenly between accompaniment and solo takes across all six players. Twenty-four clips at four levels take about 40 minutes on four CPU cores.

GuitarSet is solo acoustic guitar. The results say nothing yet about distorted electric guitar or songs with two guitars.

`python -m unittest discover -s research/full-song` checks the scoring and mixing without the models.
