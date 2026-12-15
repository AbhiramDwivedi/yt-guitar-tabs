import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { songDetails } from '../public/nocturne/details.js';
import { loadPerformance, openingTime, songURL } from '../public/nocturne/library.js';
import { savedEntries, saveShare, sharedSong } from '../public/nocturne/shared.js';
import { renderSharePage } from '../public/share.js';

const share = 'abc01234'.repeat(4);
const root = '/studies/' + share;
const study = {
  title: 'Prelude', artist: 'Guitar solo', videoId: 'practice001', sourceStart: 92,
  preview: true, durationSeconds: 15, timing: { fps: 24, frameCount: 360, height: 180 },
};

test('shared media, downloads and scrub previews stay in the study directory', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const path = url.pathname || url;
    requests.push(path);
    if (path === root + '/song.json') return Response.json({ ...study, video: '//invalid', data: '/api/generations' });
    if (path === root + '/score.json') return Response.json({ duration: 15, events: [{ time: 0, notes: [{}] }] });
    return Response.json([70]);
  });
  const song = await sharedSong(share);
  const { events, config } = await loadPerformance(song);
  assert.deepEqual(requests, ['song.json', 'score.json', 'dynamics.json'].map(file => root + '/' + file));
  assert.equal(config.root, root + '/');
  assert.equal(song.video, root + '/performance.mp4');
  assert.equal(song.poster, root + '/poster.jpg');
  assert.equal(events[0].notes[0].dynamics, 70);
  assert.equal(openingTime(song, events, new URLSearchParams('t=1.5')), 1.5);
  assert.equal(songDetails(song).downloads, root);
  assert.equal(songDetails(song).video, 'https://www.youtube.com/watch?v=practice001&t=92s');
});

test('invalid share values cannot select another asset, job or API', async t => {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
  for (const token of ['../api/library', share.toUpperCase(), share + '0', share.slice(1), null]) {
    await assert.rejects(sharedSong(token), /Invalid share/);
    await assert.rejects(saveShare(token, true, true), /Invalid share/);
  }
  assert.equal(network.mock.callCount(), 0);
});

test('unresolved shared links omit tokens from metadata and switching songs clears the share parameter', () => {
  const url = songURL('https://example.org/?song=practice001&t=1', share);
  assert.equal(url.search, '?share=' + share);
  const home = songURL(url, 'practice001');
  assert.equal(home.search, '?song=practice001');
  const html = readFileSync('public/nocturne/index.html', 'utf8');
  const page = renderSharePage(html, url, []);
  assert.doesNotMatch(page, new RegExp(share));
  assert.match(page, /name="robots" content="noindex, nofollow"/);
  assert.match(page, /name="referrer" content="no-referrer"/);
  assert.doesNotMatch(renderSharePage(html, home, []), /noindex/);
});

test('device saves stay local, account saves use authenticated API and never import device entries', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let stored;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => stored, setItem: (_, value) => { stored = value; },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  let signedIn = false, shares = [];
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === root + '/song.json') return Response.json(study);
    assert.equal(url, '/api/saved');
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push(body);
      shares = body.saved ? [body.share] : [];
    } else assert.equal(options.cache, 'no-store');
    return Response.json({ signedIn, shares });
  });
  assert.deepEqual(await savedEntries(), []);
  await saveShare(share, true, false);
  const [label, entry] = await savedEntries();
  assert.equal(label.title, 'My Library');
  assert.equal(entry.value, '/?share=' + share);
  signedIn = true;
  assert.deepEqual(await savedEntries(), []);
  assert.deepEqual(writes, []);
  await saveShare(share, true, true);
  assert.equal((await savedEntries())[1].title, study.title);
  await saveShare(share, false, true);
  assert.deepEqual(writes, [{ share, saved: true }, { share, saved: false }]);
  assert.deepEqual(await savedEntries(), []);
  signedIn = false;
  assert.equal((await savedEntries())[1].value, entry.value);
  await saveShare(share, false, false);
  assert.deepEqual(await savedEntries(), []);
});
