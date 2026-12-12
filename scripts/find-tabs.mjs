#!/usr/bin/env node
// Find published guitar tabs for any YouTube video.
// Usage: node scripts/find-tabs.mjs <youtube-url> [--json]
import { findTabsForVideo, videoIdFrom } from '../worker/find-tabs.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const link = args.find(arg => !arg.startsWith('--'));
const id = videoIdFrom(link);
if (!id) {
  console.error('Usage: node scripts/find-tabs.mjs <youtube-url> [--json]');
  process.exit(2);
}
try {
  const result = await findTabsForVideo(id);
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Video: ${result.video.title} (${result.video.channel})`);
    if (result.song) console.log(`Song:  ${result.song.artist} – ${result.song.title}${result.song.flags.length ? ' [' + result.song.flags.join(', ') + ']' : ''}`);
    for (const match of result.matches) {
      console.log(`\n${match.artist} – ${match.title} (${match.confidence} confidence)\n  ${match.url}`);
      for (const track of match.tracks) console.log(`  · ${track.name}${track.difficulty ? ` (difficulty ${track.difficulty}/5)` : ''}\n    ${track.url}`);
    }
    if (result.message) console.log('\n' + result.message);
    for (const link of result.search) console.log(`Search ${link.site}: ${link.url}`);
  }
  process.exit(result.matches.length ? 0 : 1);
} catch (error) {
  console.error(error.message);
  process.exit(3);
}
