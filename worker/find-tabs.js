// Find existing guitar tabs for any YouTube video.
//
// The transcriber in this repo works best on solo guitar performances. Most videos people
// want tabs for are full-band songs, live versions, covers, lessons or lyric videos, where a
// tab already exists. This module works out which song a video is, then looks it up in
// Songsterr's public search API and returns the best matches with direct links.
//
// Everything here is pure ES2022 with an injectable fetch, so the local Node server,
// the Cloudflare Worker and the CLI share it.

const SONGSTERR = 'https://www.songsterr.com';
const USER_AGENT = 'yt-guitar-tabs-tab-finder/1.0';
const TIMEOUT_MS = 8000;

// Words that describe a version of a song rather than the song itself.
const VARIANTS = ['live', 'acoustic', 'unplugged', 'solo', 'cover', 'lesson', 'fingerstyle', 'remix', 'instrumental', 'demo', 'lyrics'];

const NOISE_PHRASES = [
  /\bofficial\s+(?:music\s+|lyrics?\s+|hd\s+|4k\s+)?(?:video|audio|visuali[sz]er|clip|mv)\b/gi,
  /\b(?:music|lyrics?|performance)\s+video\b/gi,
  /\bwith\s+lyrics\b/gi,
  /\b(?:lyrics?|lyric)\b/gi,
  /\bvisuali[sz]er\b/gi,
  /\b(?:full\s+)?(?:hd|hq|uhd|4k|8k|1080p|720p|480p)\b/gi,
  /\b(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+version)?\b/gi,
  /\b(?:explicit|clean)\s+version\b/gi,
  /\bofficial\b/gi,
  /\bm\/v\b/gi,
  /\bfull\s+song\b/gi,
  /\b(?:easy\s+)?(?:guitar\s+)?(?:lesson|tutorial|chords?|tabs?)\b(?:\s+(?:for\s+)?(?:beginners?|easy))?/gi,
  /\bhow\s+to\s+play\b/gi,
  /\b(?:(?:super\s+)?easy\s+)?(?:for\s+)?beginners?\b/gi,
  /\b(?:on|for)\s+guitar\b/gi,
  /\b(?:acoustic\s+|guitar\s+|piano\s+)?cover\b/gi,
];

const LIVE_PART = /\blive\b|\bunplugged\b|\bmtv\b|\bsession\b|\bconcert\b|\bfestival\b|\btour\b/i;

export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the\s+/, '')
    .trim();
}

function tokens(text) {
  return normalize(text).split(' ').filter(Boolean);
}

function dice(a, b) {
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  const counts = new Map();
  for (const item of a) counts.set(item, (counts.get(item) || 0) + 1);
  let shared = 0;
  for (const item of b) {
    const n = counts.get(item);
    if (n) { shared++; counts.set(item, n - 1); }
  }
  return 2 * shared / (a.length + b.length);
}

function bigrams(text) {
  const s = normalize(text).replace(/ /g, '');
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out.length ? out : (s ? [s] : []);
}

/** Similarity in [0, 1] that tolerates word order, small typos and a missing "The". */
export function similarity(a, b) {
  return Math.max(dice(tokens(a), tokens(b)), 0.95 * dice(bigrams(a), bigrams(b)));
}

function variantsIn(text) {
  const n = ' ' + normalize(text) + ' ';
  const found = new Set(VARIANTS.filter(word => n.includes(' ' + word + ' ')));
  if (/\b(?:tutorial|how to play|chords?|tabs?)\b/.test(n)) found.add('lesson');
  if (/\bmtv\b|\bsession\b|\bconcert\b/.test(n)) found.add('live');
  if (/\bunplugged\b/.test(n)) found.add('acoustic');
  return found;
}

/** A song title with brackets and version words removed, used to compare like with like. */
export function baseTitle(title) {
  const words = normalize(String(title).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')).split(' ')
    .filter(word => word && !VARIANTS.includes(word) && !['version', 'remastered', 'remaster', 'edit', 'mono', 'stereo'].includes(word));
  return words.join(' ') || normalize(title);
}

function stripNoise(text) {
  let out = String(text);
  for (const pattern of NOISE_PHRASES) out = out.replace(pattern, ' ');
  return out
    .replace(/#\S+/g, ' ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/^[\s"'“”‘’«»「」]+|[\s"'“”‘’«»「」.,!:;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripFeaturing(text) {
  return String(text).replace(/\s*[([]?\b(?:feat\.?|ft\.?|featuring|with)\s.+?(?:[)\]]|$)/i, '').trim();
}

/** Clean a YouTube channel name into something that may be an artist name. */
export function channelArtist(channel) {
  return String(channel ?? '')
    .replace(/\s*-\s*topic$/i, '')
    .replace(/vevo$/i, '')
    .replace(/\b(?:official|music|records|tv|channel)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNoisePart(part) {
  const cleaned = stripNoise(part);
  if (!cleaned) return true;
  if (/^\d{4}$/.test(cleaned)) return true;
  // "Live at Wembley 1986", "1994 MTV Live", "Live in Melbourne 2004".
  if (LIVE_PART.test(part) && (/\b(?:at|in|from|on)\b/i.test(part) || /\b\d{4}\b/.test(part) || /\bmtv\b/i.test(part))) return true;
  return false;
}

/**
 * Turn video metadata into ranked {artist, title} guesses.
 * meta: {title, channel, description?, music?: [{title, artist}], category?}
 */
export function songCandidates(meta) {
  const candidates = [];
  const add = (artist, title, source, weight) => {
    artist = stripNoise(stripFeaturing(artist || ''));
    title = stripNoise(stripFeaturing(title || ''));
    if (!title || title.length > 80 || artist.length > 60) return;
    const key = normalize(artist) + '|' + normalize(title);
    const existing = candidates.find(c => c.key === key);
    if (existing) { existing.weight = Math.max(existing.weight, weight); return; }
    candidates.push({key, artist, title, source, weight});
  };

  // 1. YouTube's own music metadata ("Music" section of the description) is the strongest signal.
  for (const song of meta.music || []) add(song.artist, song.title, 'youtube-music', 1);

  // 2. Auto-generated "Provided to YouTube by ..." descriptions carry "Title · Artist".
  const description = String(meta.description || '');
  if (/provided to youtube by/i.test(description)) {
    const line = description.split('\n').map(s => s.trim()).find(s => s.includes(' · '));
    if (line) {
      const [title, ...artists] = line.split(' · ');
      add(artists[0], title, 'youtube-music', 0.98);
    }
  }

  // "(Acoustic Cover) by Chiara & Simon" names the performer, not the songwriter.
  const raw = String(meta.title || '').replace(/(\bcover\b[^)\]]*[)\]]?)\s+by\s+[^-–—|()[\]]+$/i, '$1');
  const channel = channelArtist(meta.channel);
  const flags = variantsIn(raw);

  // 3. Parse the video title.
  const withoutBrackets = raw.replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】|（[^）]*）/g, ' ');
  // Artist "Song" or Artist 'Song'
  const quoted = /^(.*?)[\s\-–—:|]*["“‘']([^"”’']{2,80})["”’']/.exec(withoutBrackets);
  if (quoted && stripNoise(quoted[1])) add(quoted[1], quoted[2], 'title', 0.9);

  const howTo = /how\s+to\s+play\s+["“‘']?(.+?)["”’']?\s+by\s+(.+?)(?:\s+(?:on|-|\||–)\s+.*)?$/i.exec(withoutBrackets);
  if (howTo) add(howTo[2], howTo[1], 'title', 0.9);

  const parts = withoutBrackets.split(/\s+[-–—|:~•·]\s+|\s*\|\s*|\s+[-–—]\s*|\s*[-–—]\s+/)
    // "Eagles, Farewell Tour I, Live From Melbourne" -> "Eagles"
    .map(p => p.trim().replace(/\s*,.*\b(?:live|tour|concert|session|unplugged)\b.*$/i, '').replace(/\s+(?:live|unplugged)\b.*$/i, ''))
    .filter(p => p && !isNoisePart(p));
  // "Wonderwall (Oasis) - Acoustic Cover": a bracket that holds only a name may be the artist.
  const bracketNames = [...raw.matchAll(/\(([^)]{2,40})\)|\[([^\]]{2,40})\]/g)]
    .map(m => m[1] || m[2]).filter(inner => !variantsIn(inner).size && stripNoise(inner) && !/\d{4}/.test(inner));
  for (const name of bracketNames) for (const part of parts.slice(0, 2)) add(name, part, 'title', 0.7);

  if (parts.length >= 2) {
    const [a, b] = parts;
    // The channel tells us which side is the artist, when it matches.
    const aIsChannel = channel && similarity(a, channel) >= 0.8;
    const bIsChannel = channel && similarity(b, channel) >= 0.8;
    add(a, b, 'title', bIsChannel ? 0.55 : 0.8);
    add(b, a, 'title', aIsChannel ? 0.5 : bIsChannel ? 0.82 : 0.65);
    if (parts.length >= 3) {
      add(a, parts[2], 'title', 0.4);
      add(b, parts[2], 'title', 0.4);
    }
  } else if (parts.length === 1) {
    const only = parts[0];
    const by = /^(.+?)\s+by\s+(.+)$/i.exec(only);
    if (by) add(by[2], by[1], 'title', 0.75);
    // Auto-generated "Artist - Topic" and VEVO channels name the artist reliably.
    const official = /\s-\s*topic$|vevo$/i.test(String(meta.channel || ''));
    if (channel) add(channel, only, 'title+channel', official ? 0.95 : 0.6);
    add('', only, 'title', 0.3);
  }

  candidates.sort((x, y) => y.weight - x.weight);
  return {flags: [...flags], candidates: candidates.slice(0, 5).map(({key, ...c}) => c)};
}

function isGuitar(track) {
  return (track.instrumentId >= 24 && track.instrumentId <= 31) || String(track.hash || '').startsWith('guitar_');
}

function slug(text) {
  return normalize(text).replace(/ /g, '-') || 'song';
}

export function songsterrUrl(song, trackIndex) {
  const base = `${SONGSTERR}/a/wsa/${slug(song.artist)}-${slug(song.title)}-tab-s${song.songId}`;
  return Number.isInteger(trackIndex) ? base + 't' + trackIndex : base;
}

/** Artist names also match when one contains the other ("Oasis" in "Oasis by Chiara & Simon"). */
export function artistSimilarity(a, b) {
  const sim = similarity(a, b);
  const [x, y] = [tokens(a), tokens(b)];
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  const contained = short.join('').length >= 3 && short.every(t => long.includes(t));
  return contained ? Math.max(sim, 0.85) : sim;
}

/** Score one Songsterr result against one candidate and the video's version flags. */
export function scoreResult(song, candidate, flags) {
  const titleSim = similarity(baseTitle(song.title), baseTitle(candidate.title));
  const artistSim = candidate.artist ? artistSimilarity(song.artist, candidate.artist) : 0;
  const guitarTracks = (song.tracks || []).filter(isGuitar);
  const views = guitarTracks.reduce((sum, t) => sum + (t.views || 0), 0);
  const songVariants = variantsIn(song.title.replace(baseTitle(song.title), ''));
  for (const word of variantsIn(song.title)) songVariants.add(word);
  let variant = 0;
  for (const word of songVariants) {
    if (word === 'lyrics' || word === 'lesson') continue;
    variant += flags.includes(word) ? 0.06 : -0.05;
  }
  const popularity = Math.min(1, Math.log10(1 + views) / 7);
  const score = 0.55 * titleSim + 0.35 * artistSim + 0.1 * popularity + variant;
  return {score, titleSim, artistSim, guitar: guitarTracks.length > 0};
}

function trackList(song, flags) {
  const tracks = (song.tracks || []).map((track, index) => ({...track, index})).filter(isGuitar);
  const wantsLead = flags.includes('solo');
  tracks.sort((a, b) => {
    if (wantsLead) {
      const lead = t => /lead|solo/i.test(t.name || '') ? 1 : 0;
      if (lead(b) !== lead(a)) return lead(b) - lead(a);
    }
    return (b.views || 0) - (a.views || 0);
  });
  return tracks.slice(0, 4).map(track => ({
    name: String(track.name || track.instrument || 'Guitar').split('|').map(s => s.trim()).filter(Boolean).join(' · '),
    instrument: track.instrument,
    difficulty: track.difficulty ?? null,
    tuning: Array.isArray(track.tuning) ? track.tuning : null,
    url: songsterrUrl(song, track.index),
  }));
}

async function getJson(fetchImpl, url, accept = 'application/json') {
  const response = await fetchImpl(url, {headers: {Accept: accept, 'User-Agent': USER_AGENT}, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS)});
  if (!response.ok) throw new Error('HTTP ' + response.status + ' from ' + new URL(url).host);
  return accept === 'application/json' ? response.json() : response.text();
}

export async function searchSongsterr(query, fetchImpl = fetch) {
  const url = `${SONGSTERR}/api/songs?size=10&pattern=${encodeURIComponent(query)}`;
  const results = await getJson(fetchImpl, url);
  return Array.isArray(results) ? results.filter(s => s && Number.isInteger(s.songId) && s.title && s.artist && !s.isJunk) : [];
}

/** Pick the confident Songsterr matches for the candidates. */
export async function lookUpTabs({candidates, flags}, fetchImpl = fetch) {
  const queries = [];
  for (const c of candidates.slice(0, 3)) {
    const q = (c.artist ? c.artist + ' ' : '') + c.title;
    if (!queries.some(x => normalize(x.q) === normalize(q))) queries.push({q, c});
  }
  const scored = new Map();
  const errors = [];
  for (const {q} of queries) {
    let results;
    try { results = await searchSongsterr(q, fetchImpl); } catch (error) { errors.push(error.message); continue; }
    for (const song of results) {
      for (const c of candidates) {
        const s = scoreResult(song, c, flags);
        const accept = s.guitar && s.titleSim >= 0.75 && (c.artist ? s.artistSim >= 0.6 : s.titleSim >= 0.95 && c.weight >= 0.9);
        if (!accept) continue;
        const total = s.score + 0.15 * c.weight;
        const previous = scored.get(song.songId);
        if (!previous || previous.total < total) scored.set(song.songId, {song, total, candidate: c});
      }
    }
    // Stop early once a strong match from a strong candidate is in hand.
    if ([...scored.values()].some(m => m.total > 1.0)) break;
  }
  if (!scored.size && errors.length === queries.length && queries.length) throw new Error(errors[0]);
  return [...scored.values()].sort((a, b) => b.total - a.total).slice(0, 3);
}

/** Extract a JSON object assigned in a page script, e.g. `var ytInitialData = {...};`. */
export function extractAssignedJson(html, name) {
  const at = html.indexOf(name + ' = {');
  const start = at < 0 ? html.indexOf(name + '={') : at;
  if (start < 0) return null;
  let i = html.indexOf('{', start);
  const begin = i;
  let depth = 0, inString = false, escaped = false;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(begin, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function text(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.simpleText) return node.simpleText;
  if (node.content) return node.content;
  if (Array.isArray(node.runs)) return node.runs.map(r => r.text).join('');
  return '';
}

/** Find the songs YouTube lists in a video's "Music" description section. */
export function musicSection(initialData) {
  const songs = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 40 || songs.length >= 3) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (node.videoAttributeViewModel) {
      const v = node.videoAttributeViewModel;
      const title = text(v.title), artist = text(v.subtitle);
      if (title && artist) songs.push({title, artist});
    }
    if (node.carouselLockupRenderer?.infoRows) {
      const rows = Object.fromEntries(node.carouselLockupRenderer.infoRows.map(r => {
        const row = r.infoRowRenderer || {};
        return [text(row.title).toUpperCase(), text(row.defaultMetadata) || text(row.expandedMetadata)];
      }));
      if (rows.SONG && rows.ARTIST) songs.push({title: rows.SONG, artist: rows.ARTIST});
    }
    for (const value of Array.isArray(node) ? node : Object.values(node)) walk(value, depth + 1);
  };
  walk(initialData, 0);
  return songs;
}

/** Fetch what YouTube says about a video. oEmbed is required; the watch page is best effort. */
export async function videoMetadata(videoId, fetchImpl = fetch) {
  const watch = 'https://www.youtube.com/watch?v=' + videoId;
  let oembed;
  try {
    oembed = await getJson(fetchImpl, 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(watch));
  } catch (error) {
    const unavailable = new Error('YouTube has no public details for this video. It may be private, removed or age restricted.');
    unavailable.code = 'video_unavailable';
    unavailable.cause = error;
    throw unavailable;
  }
  const meta = {videoId, title: String(oembed.title || ''), channel: String(oembed.author_name || ''), description: '', music: [], category: null};
  try {
    const html = await fetchImpl(watch + '&hl=en&gl=US', {headers: {'Accept-Language': 'en-US,en;q=0.8', 'User-Agent': 'Mozilla/5.0 (compatible; ' + USER_AGENT + ')'}, signal: AbortSignal.timeout(TIMEOUT_MS)})
      .then(r => r.ok ? r.text() : '');
    const player = extractAssignedJson(html, 'ytInitialPlayerResponse');
    meta.description = String(player?.videoDetails?.shortDescription || '');
    meta.category = player?.microformat?.playerMicroformatRenderer?.category || null;
    meta.music = musicSection(extractAssignedJson(html, 'ytInitialData'));
  } catch { /* The title and channel are enough to try. */ }
  return meta;
}

function searchLinks(query) {
  return [
    {site: 'Ultimate Guitar', url: 'https://www.ultimate-guitar.com/search.php?search_type=title&value=' + encodeURIComponent(query)},
    {site: 'Songsterr', url: SONGSTERR + '/?pattern=' + encodeURIComponent(query)},
  ];
}

/**
 * The whole pipeline. Returns a plain object:
 * {video, song: {artist, title, source, flags} | null, matches: [...], search: [...], message}
 */
export async function findTabsForVideo(videoId, {fetchImpl = fetch, meta} = {}) {
  meta ??= await videoMetadata(videoId, fetchImpl);
  const parsed = songCandidates(meta);
  const video = {id: videoId, title: meta.title, channel: meta.channel, category: meta.category};
  const matches = parsed.candidates.length ? await lookUpTabs(parsed, fetchImpl) : [];
  const best = matches[0]?.candidate || parsed.candidates[0];
  const song = matches.length
    ? {artist: matches[0].song.artist, title: matches[0].song.title, source: best.source, flags: parsed.flags}
    : null;
  const query = best ? ((best.artist ? best.artist + ' ' : '') + best.title) : meta.title;
  return {
    video,
    song,
    matches: matches.map(({song: s, total, candidate}) => ({
      source: 'Songsterr', songId: s.songId, artist: s.artist, title: s.title,
      confidence: total >= 0.95 && candidate.weight >= 0.75 ? 'high' : total >= 0.8 ? 'medium' : 'low',
      url: songsterrUrl(s, Number.isInteger(s.popularTrackGuitar) ? s.popularTrackGuitar : undefined),
      tracks: trackList(s, parsed.flags),
    })),
    search: matches.length || parsed.candidates.length ? searchLinks(query) : [],
    message: matches.length ? null
      : parsed.candidates.length
        ? 'No published tab matched this video. The search links may still find one, or you can transcribe it.'
        : 'This video doesn’t look like a song, so there is no tab to find.',
  };
}

/** Pull an 11-character video id out of any common YouTube URL form. */
export function videoIdFrom(raw) {
  const value = String(raw ?? '').trim();
  if (/^[\w-]{11}$/.test(value)) return value;
  let url;
  try { url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : 'https://' + value); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let id;
  if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
  if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:embed|live|shorts|v)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

/** HTTP handler shared by server.js and the Worker: GET /api/find-tabs?url=… */
export async function findTabs(url, {fetchImpl = fetch} = {}) {
  const headers = {'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff'};
  const input = url.searchParams.get('url') ?? url.searchParams.get('id');
  const id = videoIdFrom(input);
  if (!id) return Response.json({error: 'invalid_video', message: 'Enter a YouTube video link.'}, {status: 400, headers});
  try {
    return Response.json(await findTabsForVideo(id, {fetchImpl}), {headers});
  } catch (error) {
    const status = error.code === 'video_unavailable' ? 404 : 502;
    return Response.json({error: error.code || 'lookup_failed', message: error.code ? error.message : 'Tab search is unavailable right now. Try again later.'},
      {status, headers: {...headers, 'Cache-Control': 'no-store'}});
  }
}
