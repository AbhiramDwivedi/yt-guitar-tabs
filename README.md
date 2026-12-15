# YouTube to Guitar Tabs

[Play the live catalog](https://youtubetoguitartabs.com/) · [Transcribe a performance](https://youtubetoguitartabs.com/?add=1&from=nocturne) · [Self-hosting guide](docs/self-hosting.md)

[![Yenne Lee playing Autumn Leaves above synchronized tablature with four notes glowing gold](docs/images/autumn-leaves.jpg)](https://youtubetoguitartabs.com/?song=ej95s3triFs-full&t=237.77)

Follow a guitar performance on a synchronized six- or seven-string score. Swipe along the strings to seek, slow down a phrase, or tap a fret to hear it again. The button at the top right cycles through seven lighting effects. Pause and open **Song details** for ASCII, Guitar Pro and MIDI downloads, artist profiles and official editions where available.

Have a feature request? [Reach out to me on X](https://x.com/swaglord__420). If you’ve already built it, [open a pull request](https://github.com/Robinnnnn/yt-guitar-tabs/compare).

## Run the player

Use Node.js 22 or later, npm and Python 3. The build creates scrub audio, video previews and per-note dynamics for the bundled exercise.

```sh
npm ci
npm run build
npm start
```

Open [localhost:4188](http://localhost:4188/) to try the 12-second string-crossing exercise. Playback and downloads work without credentials. The homepage and [direct song links](http://localhost:4188/?song=practice001) open the same player. Existing `/nocturne/` links still work.

This repository contains the player, checkout, API and transcription runner used by the site. The local catalog uses an original synthesized exercise. The hosted recordings, artist transcriptions, user libraries, billing records and production configuration stay out of the distribution.

Keep hosting configuration in a local `wrangler.jsonc` copied from [the template](wrangler.example.jsonc). Use the ignored `private/` directory for local source material. Git still tracks the bundled exercise, so keep personal recordings and account data separate from those sample files.

## How a transcription works

1. **Transcribe your own** opens the [checkout](public/generations.js). Paste a YouTube link, then choose a 15-second preview or a full performance. A link timestamp sets the preview start.
2. [GAPS](runner/engine/gaps_model.py) detects notes in the audio. If it finds none, the runner tries Basic Pitch before starting a review. The [fretboard mapper](runner/engine/fingerings.py) assigns strings and frets. This draft can run without a paid model call.
3. Optional [GPT-6.3 Astra review](runner/astra.py) adds [Basic Pitch candidates](runner/engine/basic_evidence.py). Astra reviews each complete 15-second passage with audio and video frames, then revisits uncertain notes. The app shows estimated OpenRouter charges before asking you to confirm a paid run.
4. The [exporter](runner/engine/export_tab.py) writes the tab and playback files. Fingerings are estimates, especially when several strings ring at once.

### Use your own agent

In **Transcribe your own**, leave **Your agent** selected. Choose **Get the free skill**, then **Copy skill**. Paste it into a coding agent with access to a terminal. The skill includes your YouTube link, preview start, length and review setting. You can also [give your agent the skill directly](.agents/skills/yt-guitar-tabs/SKILL.md) with a YouTube link.

The [local command](scripts/agent-tab.py) creates an audio draft on your computer. With review enabled, your agent checks each passage twice using the audio, video frames and Basic Pitch candidates. The review uses your agent’s available model and plan. This path skips checkout and requires no OpenRouter key. It returns local files and leaves the hosted library unchanged.

Choose **Cloud** for optional hosted processing with OpenRouter. For hosting instructions, see [local and Cloudflare setup](docs/self-hosting.md).

### Full songs

With **Cloud** selected, turn on **Full song with other instruments** for a recording with a band or vocals. Before note detection, the runner separates the guitar with [Demucs](https://github.com/facebookresearch/demucs) `htdemucs_6s` ([separate.py](runner/engine/separate.py)). It is a six-stem model with its own guitar stem. GAPS, Basic Pitch and Astra then hear only that stem. A song with almost no guitar stops before any paid review.

- **Several guitars:** all guitar parts end up in one stem, so rhythm and lead are transcribed together.
- **Bleed:** keys, vocals and bass can leak into the stem and add stray notes. The guitar stem is the weakest of the model's six.
- **Time:** separation runs on the CPU, at about a third of real time on 4 cores and slower on 2, so a 4-minute song adds about 1 to 6 minutes. The model weights add about 80 MB to the runner image.

## Development

- [Nocturne player](public/nocturne/player.js) handles playback, gestures and drawing. [Timing and layout](public/nocturne/navigation.js) keep the score on the recording clock.
- [Node server](server.js) provides a local preview. [Worker](worker/index.js) handles production sessions, saved tabs and job access.
- Run `npm test` for the web and API tests. The [test workflow](.github/workflows/check.yml) runs the Python suite in Docker when the runner, test fixtures or build inputs change, or when no matching test result is available. Start a manual check to run both suites from scratch.
- [Find possible chord slides](research/chord-slides/README.md) from a local score and an optional recording. The review tool leaves the score unchanged.
- [Research notes](research/fingering-review.md) and [earlier video experiments](research/phrase-position/README.md) document past approaches. Agreement with a proposed fingering alone does not establish correctness.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY.md)
