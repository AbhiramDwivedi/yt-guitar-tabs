import { mountSheet, setCuratedLink } from './sheets.js';

// Use the links published by each performer, not a search for the song
// title. Only a verified tab of the artist's own arrangement gets a CTA.
const artists = {
  '4fuF9uU26X8': {
    youtube: '@davidelabbatemusic', instagram: 'davidelabbate_music',
  },
  janKkHWiP38: {
    youtube: '@ChrisWhitemanGuitar', instagram: 'chriswhitemanmusic',
    spotify: '17IsXAmXshdrq8deqy6s92',
    tab: 'https://www.musicnotes.com/l/NtLMS',
    more: {
      Website: 'https://www.chriswhitemanmusic.com/',
      Facebook: 'https://www.facebook.com/ChrisWhitemanMusic/',
      Patreon: 'https://www.patreon.com/ChrisWhitemanMusic',
      'Apple Music': 'https://music.apple.com/us/artist/chris-whiteman/1511198281',
      HearNow: 'https://chriswhiteman.hearnow.com/',
      Arrangements: 'https://www.chriswhitemanmusic.com/chord-melody',
    },
  },
  gIrNZxDOYUY: {
    youtube: '@ilona.guitar', instagram: 'ilona.guitar', tiktok: '@ilona.guitar',
    tab: 'https://ilonaguitar.gumroad.com/l/chopinnocturne',
    more: {
      Patreon: 'https://www.patreon.com/ilonaguitar',
      'Guitar school': 'https://ilonaguitarschool.carrd.co/',
      'Buy Me a Coffee': 'https://www.buymeacoffee.com/ilonaguitar',
    },
  },
  ej95s3triFs: {
    youtube: '@YenneLee', instagram: 'yennelee', spotify: '5wF9b5ANxY6hvPee3UHcJB',
    // Her video links this 2024 edition. Her catalog also lists international stores.
    tab: 'https://yennelee.com/product/autumnleavesyennelee2024tab/',
    more: {
      Website: 'https://yennelee.com/',
      Facebook: 'https://www.facebook.com/ylguitar/',
      'Apple Music': 'https://music.apple.com/us/artist/yenne-lee/1146549108',
      Lessons: 'https://yennelee.com/lessons/',
      'Other tab stores': 'https://yennelee.com/sheet-music-list/',
    },
  },
  'qyOFmR5Om-4': {
    youtube: '@AntoineBoyerMusic', instagram: 'antoineboyermusic', spotify: '2UKlumP0ZZDFcnuOSeNxHP',
    more: {
      Website: 'https://www.antoineboyermusic.com/',
      Facebook: 'https://www.facebook.com/antoineboyermusic/',
      'Apple Music': 'https://music.apple.com/us/artist/antoine-boyer/519935732',
      Deezer: 'https://www.deezer.com/artist/5371171',
      Soundslice: 'https://www.soundslice.com/users/antoineboyermusic/',
      Store: 'https://www.antoineboyermusic.com/store',
    },
  },
  bApQqay1iJA: {
    youtube: '@GianPieroFerrini', instagram: 'gian.piero.ferrini', facebook: 'FerriniGianPiero',
  },
};

export function songDetails(song) {
  // The full transcription and the two studies share a recording, not a score.
  const id = song.videoId ?? song.id.replace(/-(full|195)$/, '');
  const start = song.sourceStart ? '&t=' + song.sourceStart + 's' : '';
  const data = artists[id] ?? {};
  const profiles = {};
  if (data.youtube) profiles.YouTube = 'https://www.youtube.com/' + data.youtube;
  if (data.instagram) profiles.Instagram = 'https://www.instagram.com/' + data.instagram + '/';
  if (data.spotify) profiles.Spotify = 'https://open.spotify.com/artist/' + data.spotify;
  if (data.facebook) profiles.Facebook = 'https://www.facebook.com/' + data.facebook;
  if (data.tiktok) profiles.TikTok = 'https://www.tiktok.com/' + data.tiktok;
  return {
    artist: song.artist.replace(' (Bee Gees)', ''),
    profiles, more: data.more ?? {}, tab: data.tab,
    video: song.syntheticDemo ? null : 'https://www.youtube.com/watch?v=' + id + start,
    downloads: song.share || song.data.startsWith('/nocturne/') ? song.data : '/songs/' + id,
  };
}

const serviceIcons = {
  'Apple Music': 'apple-music',
  'Buy Me a Coffee': 'coffee',
  'Guitar school': 'guitar-school',
  Lessons: 'guitar-school',
  HearNow: 'music',
  Arrangements: 'sheet-music',
  'Other tab stores': 'sheet-music',
};

function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}

function artistLink(service, url, artist) {
  const a = document.createElement('a');
  setCuratedLink(a, url);
  a.setAttribute('aria-label', service + ' · ' + artist);
  a.append(icon(serviceIcons[service] ?? service.toLowerCase()), service, icon('external'));
  return a;
}

export function mountDetails(film) {
  const movie = document.querySelector('#movie');
  const replay = document.querySelector('#replay');
  const playbackLabel = movie.getAttribute('aria-label');
  const trigger = document.querySelector('#show-details');
  const dialog = document.querySelector('#details');
  const links = dialog.querySelector('#artist-links');
  const support = dialog.querySelector('#artist-tab');
  // The movie is already a keyboard and touch button. Keep a single target
  // and let native play() restart the finished video.
  function setReplay(show) {
    replay.hidden = !show;
    movie.setAttribute('aria-label', show ? 'Replay song' : playbackLabel);
  }
  function sync() {
    trigger.hidden = !film.paused || film.seeking || film.readyState < 2 || !!film.error;
    setReplay(film.ended && film.paused && !film.seeking && !film.error);
    if (!film.paused && dialog.open) dialog.close();
  }
  for (const event of ['loadeddata', 'canplay', 'play', 'pause', 'ended', 'seeking', 'seeked', 'emptied', 'error']) {
    film.addEventListener(event, sync);
  }
  mountSheet(trigger, dialog);

  return song => {
    if (dialog.open) dialog.close();
    trigger.hidden = true;
    setReplay(false);
    const info = songDetails(song);
    dialog.querySelector('#details-song').textContent = song.title;
    dialog.querySelector('#details-artist').textContent = info.artist;
    const video = dialog.querySelector('#details-video');
    if (info.video) {
      setCuratedLink(video, info.video);
      video.setAttribute('aria-label', song.title + ' on YouTube');
    } else {
      video.removeAttribute('href');
      video.removeAttribute('aria-label');
    }
    const profiles = Object.entries({ ...info.profiles, ...info.more });
    dialog.querySelector('#artist-profiles').replaceChildren(
      ...profiles.map(([name, url]) => artistLink(name, url, info.artist)));
    links.hidden = !profiles.length && !info.tab;
    links.scrollTop = 0;
    support.hidden = !info.tab;
    if (info.tab) setCuratedLink(support, info.tab);
    else support.removeAttribute('href');
    const label = song.preview ? song.title + ' (' + song.sourceStart + 's excerpt)' : song.title;
    dialog.querySelector('#score-downloads').setAttribute('aria-label', song.preview
      ? 'Download generated tabs for this ' + Math.round(song.durationSeconds) + '-second excerpt' : 'Download generated tabs');
    for (const link of dialog.querySelectorAll('[data-file]')) {
      link.setAttribute('aria-label', 'Download ' + link.textContent + (song.preview ? ' excerpt' : ''));
      link.href = info.downloads + '/' + link.dataset.file;
      link.download = label + '.' + link.dataset.file.split('.').pop();
    }
  };
}
