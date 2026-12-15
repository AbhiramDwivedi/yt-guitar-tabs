import { isShare } from './shared.js';
import { previewConfig } from './strip-config.js';

export const defaultSong = 'qyOFmR5Om-4';

// Use the original recording with Nocturne's new transcription. The archived
// take under /songs has a different score and stays out of the classic catalog.
const autumnLeaves = {
  id: 'ej95s3triFs-full',
  title: 'Autumn Leaves',
  artist: 'Yenne Lee',
  data: '/nocturne/autumn-leaves-full',
  poster: '/songs/ej95s3triFs/poster.jpg',
  video: '/songs/ej95s3triFs/performance.mp4',
  durationSeconds: 440.32,
};

// Keep the original study's share links. Each excerpt has its own local
// playback clock, score and scrub frames. Only the label uses source time.
export const studies = [
  { id: 'ej95s3triFs', sourceStart: 0, data: '/nocturne/autumn-leaves', poster: autumnLeaves.poster },
  { id: 'ej95s3triFs-195', sourceStart: 195, data: '/nocturne/autumn-leaves-middle' },
].map(clip => ({
  ...clip,
  title: autumnLeaves.title,
  artist: autumnLeaves.artist,
  poster: clip.poster ?? clip.data + '/poster.jpg',
  video: clip.data + '/performance.mp4',
  durationSeconds: 30,
  preview: true,
}));

export function songList(catalog) {
  // Standalone catalogs contain only the tracks provided by their owner.
  if (!catalog.some(song => song.nocturneStudies)) return catalog;
  const reserved = new Set([autumnLeaves.id, ...studies.map(song => song.id)]);
  const songs = catalog.filter(song => !reserved.has(song.id));
  // Follow catalog order, inserting the full Autumn Leaves before My Foolish Heart.
  const index = songs.findIndex(song => song.id === defaultSong);
  songs.splice(index < 0 ? songs.length : index, 0, autumnLeaves);
  return songs;
}

export function availableStudies(songs) {
  return songs.includes(autumnLeaves) ? studies : [];
}

export function songForId(songs, id) {
  return songs.find(song => song.id === id) ?? availableStudies(songs).find(song => song.id === id)
    ?? songs.find(song => song.id === defaultSong) ?? songs[0];
}

export function songURL(current, id) {
  const url = new URL(current);
  url.pathname = '/';
  url.searchParams.delete('song');
  url.searchParams.delete('share');
  url.searchParams.set(isShare(id) ? 'share' : 'song', id);
  url.searchParams.delete('t');
  url.searchParams.delete('glow');
  url.searchParams.delete('view');
  return url;
}

export function openingTime(song, events, params, legacyDemo = false) {
  const requested = Number(params.get('t'));
  if (params.has('t') && Number.isFinite(requested) && requested >= 0 && requested < song.durationSeconds) {
    return requested;
  }
  // Preserve the original demo links. Songs chosen from the menu open
  // just before their first attack and can be scrubbed back to zero.
  if (legacyDemo && song.id === defaultSong && !params.has('song')) return params.get('glow') ? 66.69 : 64.01;
  return Math.max(0, events[0].time - 0.45);
}

export async function loadPerformance(song, signal) {
  const config = previewConfig(song);
  if (song.share) config.root = song.data + '/';
  const [score, levels] = await Promise.all([
    fetch(song.data + '/score.json', { signal }).then(response => {
      if (!response.ok) throw new Error('Missing tab');
      return response.json();
    }),
    fetch(new URL(config.root + 'dynamics.json', import.meta.url), { signal }).then(r => r.ok ? r.json() : null).catch(() => null),
  ]);
  const { events } = score;
  const notes = events.flatMap(event => event.notes);
  const strings = score.stringLabels?.length ?? 6;
  if (!notes.length || ![6, 7].includes(strings) || Math.abs(song.durationSeconds - score.duration) > 0.1) {
    throw new Error('Recording and score do not match');
  }
  if (Array.isArray(levels) && levels.length === notes.length && levels.every(Number.isFinite)) {
    notes.forEach((note, i) => { note.dynamics = levels[i]; });
  }
  return { events, strings, config };
}
