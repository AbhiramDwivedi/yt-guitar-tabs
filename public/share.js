import { isShare, sharedSong } from './nocturne/shared.js';

const homeDescription = 'Turn a guitar video into playable tabs. Follow each note as the video plays, then download the score as ASCII, Guitar Pro, or MIDI.';

function privateView(query) {
  return query.has('job') || query.has('library') || query.has('add');
}

function studyToken(query) {
  if (privateView(query) || query.has('song') || query.getAll('share').length !== 1) return;
  const token = query.get('share');
  if (isShare(token)) return token;
}

export async function previewStudy(url, readAsset) {
  const token = studyToken(url.searchParams);
  // Missing or invalid publications should still serve the player and its unavailable message.
  if (token) return sharedSong(token, undefined, readAsset).catch(() => undefined);
}

function publicSong(query, catalog) {
  if (query.has('share') || privateView(query) || query.getAll('song').length !== 1) return;
  const id = query.get('song');
  // Nocturne's full transcription and two excerpts share one performance card.
  if (['ej95s3triFs-full', 'ej95s3triFs', 'ej95s3triFs-195'].includes(id) &&
      catalog.some(item => item.nocturneStudies === true)) {
    return {id, title:'Autumn Leaves', artist:'Yenne Lee'};
  }
  if (/^[\w-]{11}$/.test(id)) return catalog.find(item => item.id === id);
}

export function shareInfo(url, catalog, study) {
  const token = studyToken(url.searchParams);
  if (token && study?.share === token) {
    const card = study.shareCard === true;
    const performance = study.artist ? study.artist + ' performing ' + study.title : study.title;
    return {
      title:study.title,
      description:study.artist ? 'Follow ' + study.artist + '’s performance note by note.' : 'Follow the performance note by note.',
      canonical:new URL('/?share=' + token, url.origin).href,
      image:new URL('/studies/' + token + (card ? '/share.jpg' : '/poster.jpg'), url.origin).href,
      alt:performance + (card ? ' with illuminated guitar tablature.' : '.'),
      poster:!card,
    };
  }
  const song = publicSong(url.searchParams, catalog);
  const demo = (song ?? catalog[0])?.syntheticDemo;
  const imageId = song?.id.slice(0, 11) || 'home';
  const canonical = new URL('/',url.origin);
  if (song) canonical.searchParams.set('song',song.id);
  return {
    title:song?.title || 'YouTube to Guitar Tabs',
    description:song?.syntheticDemo ? 'Follow an original string-crossing exercise beside its animated fretboard.' : song ? 'Follow ' + song.artist + '’s performance note by note.' : homeDescription,
    canonical:canonical.href,
    image:new URL('/share/' + imageId + (demo ? '-v2' : '') + '.jpg?v=3',url.origin).href,
    alt:demo ? 'An animated fretboard and illuminated guitar tablature in the dark player.'
      : song ? song.artist + ' performing ' + song.title + ' with illuminated guitar tablature.'
      : 'YouTube to Guitar Tabs with a guitar performance and illuminated tablature in the dark player.',
  };
}

function meta(info) {
  return [
    ['name','description',info.description],
    ['property','og:type','website'], ['property','og:site_name','YouTube to Guitar Tabs'],
    ['property','og:title',info.title], ['property','og:description',info.description], ['property','og:url',info.canonical],
    ['property','og:image',info.image], ['property','og:image:type','image/jpeg'],
    ['property','og:image:width',info.poster ? null : '1200'], ['property','og:image:height',info.poster ? null : '630'], ['property','og:image:alt',info.alt],
    ['name','twitter:card','summary_large_image'], ['name','twitter:title',info.title], ['name','twitter:description',info.description],
    ['name','twitter:image',info.image], ['name','twitter:image:alt',info.alt],
  ];
}

const escape = text => text.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const unlisted = {robots: 'noindex, nofollow', referrer: 'no-referrer'};

export function renderSharePage(html, url, catalog, study) {
  if (url.searchParams.has('share')) {
    const tags = Object.entries(unlisted).map(([key,value]) =>
      '<meta name="' + key + '" content="' + value + '" data-unlisted>');
    html = html.replace('<head>', '<head>\n  ' + tags.join('\n  '));
  }
  const data = shareInfo(url,catalog,study);
  const head = ['<title>' + escape(data.title) + '</title>', '<link rel="canonical" href="' + escape(data.canonical) + '">'];
  for (const [attr,key,value] of meta(data)) if (value !== null) head.push('<meta ' + attr + '="' + key + '" content="' + escape(value) + '">');
  return html.replace(/<title>[^<]*<\/title>/, () => head.join('\n  '));
}

export function updateSharePage(url, catalog, study) {
  const data = shareInfo(url,catalog,study);
  for (const [name, content] of Object.entries(unlisted)) {
    const existing = document.head.querySelector('meta[name="' + name + '"][data-unlisted]');
    if (!url.searchParams.has('share')) existing?.remove();
    else if (!existing) {
      const tag = document.createElement('meta');
      tag.dataset.unlisted = '';
      tag.name = name;
      tag.content = content;
      document.head.append(tag);
    }
  }
  document.title = data.title;
  let canonical = document.querySelector('link[rel="canonical"]');
  if (!canonical) {
    canonical = document.createElement('link');
    canonical.rel = 'canonical';
    document.head.append(canonical);
  }
  canonical.href = data.canonical;
  for (const [attr,key,value] of meta(data)) {
    let tag = document.querySelector('meta[' + attr + '="' + key + '"]');
    if (value === null) {
      tag?.remove();
      continue;
    }
    if (!tag) {
      tag = document.createElement('meta');
      tag.setAttribute(attr, key);
      document.head.append(tag);
    }
    tag.content = value;
  }
}
