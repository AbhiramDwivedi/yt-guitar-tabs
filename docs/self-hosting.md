# Run the transcription service

From the repository root, install the dependencies with `npm ci`. Use Node.js 22 or newer, npm and Python 3.

## Local runner

Install uv, FFmpeg, ffprobe and Deno. With the frontend built, run the following in a local shell. Both processes receive the same temporary secret. Keep the terminal open while using the player.

```sh
export RUNNER_SECRET="$(openssl rand -base64 32)"
./runner/start &
runner_pid=$!
npm start
kill "$runner_pid"
unset RUNNER_SECRET
```

Open the [local player](http://localhost:4188/) and choose **Transcribe your own**. The first run downloads Python packages and the GAPS checkpoint. The optional Astra path also needs access to Basic Pitch model files and a user-authorized OpenRouter grant. The browser and local API use port 4188. The runner listens on loopback port 4191 by default. Keep secrets and the local job directory out of version control.

## Test the runner without Docker

The runner's Python tests run in the same uv environment as the local runner. From `runner/`, the first two commands download the GAPS and Demucs checkpoints and check their hashes. The third runs every runner test. [The full-song evaluation](../research/full-song/README.md) measures separation quality on real recordings.

```sh
cd runner
uv run --no-project --python 3.12 --with-requirements requirements.txt python engine/gaps_weights.py
uv run --no-project --python 3.12 --with-requirements requirements.txt python engine/separate.py
uv run --no-project --python 3.12 --with-requirements requirements.txt python -m unittest discover -p 'test_*.py' -v
```

Without the checkpoints, the tests that need them are skipped. Add `python test_full_song.py --write song.wav` in place of the test command to listen to the test song and its stems.

## Cloudflare

Copy the [example configuration](../wrangler.example.jsonc) to a local file before adding any account information.

```sh
cp wrangler.example.jsonc wrangler.jsonc
```

Git ignores the local `wrangler.jsonc`. Keep secrets in the runtime secret store. The configuration uses Cloudflare Workers, Durable Objects, Containers, D1 and a private R2 bucket. Enable these services in your account and install Docker for the initial image deployment. The Node demo server serves the frontend and uses process-local state. Use the Worker for durable account history.

1. Authenticate with `npx wrangler login`. Create the database and bucket with `npx wrangler d1 create yt-guitar-tabs-library` and `npx wrangler r2 bucket create yt-guitar-tabs-library`.
2. Set the generated D1 database ID in your local `wrangler.jsonc`. Adjust resource names there if your account already uses them. Keep the R2 bucket private. The internal container origin in that file is routed by the Worker.
3. Generate two independent random secrets and pipe them directly to Wrangler.

   ```sh
   openssl rand -base64 32 | npx wrangler secret put SESSION_ENCRYPTION_KEY
   openssl rand -base64 32 | npx wrangler secret put RUNNER_SECRET
   ```

4. Run `npx wrangler d1 migrations apply yt-guitar-tabs-library --remote`, then `npm run build` and `npm run deploy:image`. Visit the deployment URL printed by Wrangler. Subsequent application changes can use `npm run deploy`. Rebuild the image when changing native or Python dependencies.
5. Try a preview through the deployed site. OpenRouter supplies a user-authorized spending key through PKCE. The origin must stay stable for users returning to their saved tabs. Account-backed scores, videos, exports and cost records persist through D1 and R2. If the provider omits an account identifier, the generated tab stays associated with that browser session.

The remote runner uses yt-dlp to fetch the source video. Download availability varies by region, video and hosting provider. Charges shown during consent are estimates. The final breakdown reports known provider charges and identifies missing receipts.
