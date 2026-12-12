import {youtubeInput} from './generations.js';

const byId = id => document.getElementById(id);
const dialog = byId('tabs-dialog');
const results = byId('tabs-results');
const urlInput = byId('youtube-url');
const button = byId('find-tab-open');
const difficulty = ['', 'very easy', 'easy', 'medium', 'hard', 'very hard'];
const allowedHosts = new Set(['www.songsterr.com', 'www.ultimate-guitar.com']);

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(child => child != null));
  return node;
}

function link(href, text) {
  // Only link to the tab sites the API is expected to return.
  let url;
  try { url = new URL(href); } catch { return document.createTextNode(text); }
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname)) return document.createTextNode(text);
  return el('a', {href: url.href, textContent: text, className: 'text-link', target: '_blank', rel: 'noopener noreferrer'});
}

function render(data) {
  const nodes = [];
  if (data.song) {
    const flags = data.song.flags.filter(flag => flag !== 'lyrics');
    nodes.push(el('p', {className: 'tabs-song', textContent: `This looks like ${data.song.artist} – ${data.song.title}${flags.length ? ` (${flags.join(', ')} video)` : ''}.`}));
  }
  for (const match of data.matches) {
    const header = el('h3', {}, link(match.url, `${match.artist} – ${match.title}`), el('span', {className: 'tabs-confidence', textContent: match.confidence + ' match'}));
    const tracks = el('ul', {}, ...match.tracks.map(track => el('li', {},
      link(track.url, track.name),
      el('span', {className: 'tabs-difficulty', textContent: difficulty[track.difficulty] || ''}))));
    nodes.push(el('section', {className: 'tabs-match'}, header, tracks));
  }
  if (data.message) nodes.push(el('p', {textContent: data.message}));
  if (data.search?.length) {
    nodes.push(el('p', {className: 'tabs-search'}, ...data.search.map(s => link(s.url, 'Search ' + s.site))));
  }
  results.replaceChildren(...nodes);
}

urlInput.addEventListener('input', () => urlInput.setCustomValidity(''));
byId('tabs-close').addEventListener('click', () => dialog.close());
button.addEventListener('click', async () => {
  let videoId;
  try { ({videoId} = youtubeInput(urlInput.value, 'full')); }
  catch {
    urlInput.setCustomValidity('Enter a YouTube video link.');
    urlInput.reportValidity();
    return;
  }
  results.replaceChildren(el('p', {textContent: 'Looking up the song and its tabs…'}));
  dialog.showModal();
  button.disabled = true;
  try {
    const response = await fetch('/api/find-tabs?url=' + encodeURIComponent('https://youtu.be/' + videoId), {credentials: 'omit'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Tab search is unavailable right now.');
    render(data);
  } catch (error) {
    results.replaceChildren(el('p', {textContent: error.message || 'Tab search is unavailable right now.'}));
  } finally {
    button.disabled = false;
  }
});
