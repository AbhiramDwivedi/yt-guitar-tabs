import { checkoutPath, playerReturn } from './nocturne/checkout.js';
import {astraNotice, astraPaymentIssue, generationRequestSignal} from './generation-steps.js';
import {updateSharePage} from './share.js';
import { mountAnalysis } from './analysis.js';
import { mountCost } from './cost.js';
import { generatedSong, hideGenerationPage, loadFinalScore, mountGenerationForm, mountReviewRetry, showDraftLayout, showGenerationPage, waitForJob } from './generations.js';
import { mountSongPicker } from './song-picker.js';
import { mountSnow } from './snow.js';
import { mountScore } from './score.js';
import { mountRecheck } from './recheck.js';
import { mountTransport } from './transport.js';
import { mountVideoSeek } from './video-seek.js';

const byId = id => document.getElementById(id);
mountSnow(byId('snow-toggle'));
const updateCost = mountCost();
const updateAnalysis = mountAnalysis();
const video = byId('video');
const scoreFiles = byId('exports');
const desktopLayout = matchMedia('(min-width: 1100px), (min-width: 1000px) and (min-aspect-ratio: 6/5)');
function placeScoreFiles() {
  const next = desktopLayout.matches && !byId('review').hidden ? document.querySelector('.review-foot') : byId('setup');
  next.before(scoreFiles);
}
desktopLayout.addEventListener('change', placeScoreFiles);
placeScoreFiles();
let videoSeek;
const updateClock = mountTransport(video, seek, () => videoSeek?.time ?? video.currentTime);
let stringLabels;
let score, staff, previousMeasure, reviewedEvent, frame;
let decisions;
let reviewNotice = '';
let reviewsDisabled = false;
let astraReview = false;
let revisedLibraryTab = false;
let selectRecheck;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function timestamp(time) {
  const centiseconds = Math.round(time * 100);
  return Math.floor(centiseconds / 6000) + ':' + String(Math.floor(centiseconds / 100) % 60).padStart(2, '0') + '.' + String(centiseconds % 100).padStart(2, '0');
}

function describeGrip(row, key, spoken = false) {
  if (key === 'unclear') return 'Unclear';
  return row.fingerings[key].map(note => {
    const pitch = stringLabels[note.string - 1];
    if (spoken) {
      const fret = note.fret === 0 ? 'open' : 'fret ' + note.fret;
      return pitch.toUpperCase() + ' string ' + note.string + ', ' + fret
        + (note.harmonic_touch_fret ? ', harmonic touch at fret ' + note.harmonic_touch_fret : '');
    }
    return pitch + note.fret + (note.harmonic_touch_fret ? ' ⟨' + note.harmonic_touch_fret + '⟩' : '');
  }).join(spoken ? ' and ' : ' + ');
}

// Round a single probability distribution as a whole so the displayed shares total 100.
function displayShares(probabilities) {
  const values = Object.entries(probabilities).map(([key, value]) => {
    const exact = value * 100;
    return { key, whole: Math.floor(exact), remainder: exact % 1 };
  });
  const left = 100 - values.reduce((sum, value) => sum + value.whole, 0);
  values.sort((a, b) => b.remainder - a.remainder);
  return Object.fromEntries(values.map((v, i) => [v.key, v.whole + Number(i < left)]));
}

function showReview(event) {
  const row = decisions.get(event.id);
  const opinion = row?.secondOpinion;
  const second = byId('second-opinion');
  second.hidden = !opinion;
  if (opinion) {
    const grip = describeGrip(row, opinion.choice);
    const display = opinion.applied ? grip + ' · applied to tab' : grip;
    second.textContent = 'GLM 5.3 Flash · ' + display;
    second.title = opinion.model;
  }
  byId('distribution').hidden = !row;
  byId('votes').hidden = !row;
  const message = byId('review-message');
  message.hidden = Boolean(row) && !reviewNotice;
  selectRecheck?.(event, row);
  if (!row) {
    byId('review').dataset.level = 'unreviewed';
    byId('votes').replaceChildren();
    byId('distribution').replaceChildren();
    const text = revisedLibraryTab && !reviewNotice ? 'Astra revised this passage. No saved Gemini vote matches this attack.'
      : astraReview || reviewsDisabled ? reviewNotice
      : ['No video check for this fingering.', reviewNotice].filter(Boolean).join(' ');
    if (message.textContent !== text) message.textContent = text;
    return;
  }
  if (reviewNotice && message.textContent !== reviewNotice) message.textContent = reviewNotice;
  const shares = displayShares(row.probabilities);
  const runnerUp = Math.max(...Object.entries(row.probabilities)
    .filter(([key]) => key !== row.choice)
    .map(([, probability]) => probability));
  const lead = row.probabilities[row.choice] - runnerUp;
  const close = lead < 0.10;
  byId('review').dataset.level = close ? 'close' : 'leading';
  const list = document.createDocumentFragment();
  const keys = [row.tabChoice, ...Object.keys(row.fingerings).filter(k => k !== row.tabChoice), 'unclear'];
  const distribution = document.createDocumentFragment();
  for (const [index, key] of keys.entries()) {
    const option = element('li','vote');
    const picked = key === row.choice;
    const swatch = picked ? 'picked' : 'choice-' + index;
    option.classList.add(swatch);
    if (key === 'unclear') option.classList.add('indeterminate');
    if (picked) option.classList.add('winner');
    const name = element('div','option-name',describeGrip(row,key));
    option.title = describeGrip(row, key, true) + (picked ? (close ? ' · narrow lead' : ' · model pick') : '') + (key === row.tabChoice ? ' · shown in the tab' : '');
    option.setAttribute('aria-label', option.title + ', ' + shares[key] + '%');
    const segment = element('span','segment ' + swatch + (key === 'unclear' ? ' indeterminate' : ''));
    segment.style.flexGrow = row.probabilities[key];
    distribution.append(segment);
    option.append(element('span','swatch'),name,element('span','percent',shares[key] + '%'));
    list.append(option);
  }
  byId('distribution').replaceChildren(distribution);
  byId('votes').replaceChildren(list);
}

function update(followNow = false) {
  if (!staff) return;
  const time = (videoSeek?.time ?? video.currentTime) + .0001;
  const measure = score.measures.findLast(m => m.start <= time) ?? score.measures[0];
  const attack = score.events.findLast(e => e.time <= time);
  const sounding = attack?.notes.some(note => note.end >= time);
  const attackChanged = staff.setActive(attack?.id, sounding);
  staff.setMeasure(measure.number);
  if (followNow || previousMeasure !== measure.number) {
    byId('progress').textContent = 'Passage ' + measure.number + ' / ' + score.measures.length;
  }
  if (followNow || attackChanged && !video.paused) staff.follow(attack?.measure ?? measure.number, followNow);
  previousMeasure = measure.number;
  const event = attack ?? score.events[0];
  if (event.id !== reviewedEvent && decisions) {
    showReview(event);
    reviewedEvent = event.id;
  }
}

function seek(time, eventId) {
  videoSeek?.seek(time, eventId);
  updateClock();
  update(true);
}

function tick() {
  update();
  if (!video.paused && !video.ended) frame = requestAnimationFrame(tick);
}

video.addEventListener('play', () => { cancelAnimationFrame(frame); update(true); tick(); });
video.addEventListener('pause', () => cancelAnimationFrame(frame));
video.addEventListener('timeupdate', () => update());
video.addEventListener('seeking', () => update(true));

const libraryData = new Map();
async function json(path, signal, cache = false) {
  if (cache && libraryData.has(path)) return libraryData.get(path);
  const response = await fetch(path, {signal, cache:'no-store'});
  if (!response.ok) throw new Error('Could not load ' + path);
  const data = await response.json();
  if (cache) libraryData.set(path, data);
  return data;
}

let routeController;
let selectSong;
const workspace = document.querySelector('.workspace');

function navigate(href) {
  const url = new URL(checkoutPath(href), location.href);
  // Public song links leave the transcription workspace for the main player.
  if (url.searchParams.has('song')) return location.assign(url);
  if (url.href !== location.href) history.pushState(null, '', url);
  renderRoute();
}

function clearPlayer(analysisInDialog = false) {
  if (byId('analysis-dialog').open) byId('analysis-dialog').close();
  byId('review').hidden = analysisInDialog;
  byId('analysis-trigger').hidden = !analysisInDialog;
  placeScoreFiles();
  staff = decisions = selectRecheck = score = undefined;
  reviewedEvent = previousMeasure = null;
  reviewsDisabled = false;
  astraReview = false;
  revisedLibraryTab = false;
  reviewNotice = '';
  cancelAnimationFrame(frame);
  video.pause();
  video.parentElement.querySelector('.performance-poster')?.remove();
  byId('connection').open = false;
  for (const id of ['setup', 'review-model',
    'request-count', 'second-opinion', 'generation-cost', 'retry-reviews', 'recheck', 'recheck-result']) {
    byId(id).hidden = true;
  }
  for (const id of ['votes', 'distribution', 'progress', 'sheet']) {
    byId(id).replaceChildren();
  }
  byId('sheet').scrollTop = 0;
  byId('review').dataset.level = '';
  byId('review-title').textContent = 'Analysis';
  byId('score-title').textContent = 'Tablature';
  byId('review-message').textContent = 'Loading...';
  byId('review-message').hidden = false;
  if (byId('cost-dialog').open) byId('cost-dialog').close();
}

function preparePoster(url, signal) {
  const poster = new Image();
  poster.className = 'performance-poster';
  poster.alt = '';
  poster.fetchPriority = 'high';
  // A missing thumbnail must never prevent playback. Use the decoded image
  // itself so even a private, non-cacheable poster only needs one request.
  return new Promise(resolve => {
    const finish = result => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      resolve(result);
    };
    const cancel = () => finish(null);
    const timeout = setTimeout(cancel, 4000);
    signal.addEventListener('abort', cancel, {once:true});
    poster.src = url;
    poster.decode().then(() => finish(poster), cancel);
  });
}

async function load(songs, context) {
  const {signal} = context;
  const url = new URL(location.href);
  updateSharePage(url, songs);
  const params = url.searchParams;
  const back = playerReturn(params);
  const checkout = params.get('add') === '1' && !params.has('job');
  document.body.classList.toggle('player-checkout', checkout);
  document.body.classList.toggle('player-job', params.has('job'));
  document.querySelector('meta[name="theme-color"]').content = checkout ? '#0c0c0d' : '#fcf9f0';
  byId('return-player').hidden = !checkout && !params.has('job');
  byId('return-player').href = back || '/';
  byId('generation-form').hidden = !checkout;
  if (params.get('edition') === 'slides') {
    params.delete('edition');
    params.delete('slide');
    history.replaceState(history.state, '', url);
  }
  let song, closePrivatePlayer;
  let draftController, draftPlaying = false, draftPosition = 0, draftScroll = 0;
  if (params.has('job') || params.get('add') === '1') {
    const id = params.get('job');
    clearPlayer();
    selectSong.select(params.has('job') ? '/?job=' + id : '/?add=1');
    if (checkout) {
      hideGenerationPage();
      workspace.hidden = true;
      document.title = 'Transcribe your own · YouTube to Guitar Tabs';
    } else showGenerationPage('Your transcription', context);
    if (video.hasAttribute('src')) {
      video.removeAttribute('src');
      video.removeAttribute('poster');
      video.load();
    }
    workspace.removeAttribute('aria-busy');
    if (!params.has('job')) {
      mountGenerationForm({...context, songs});
      return;
    }
    draftController = new AbortController();
    signal.addEventListener('abort', () => draftController.abort(), {once:true});
    const draftSignal = draftController.signal;
    let fetchingDraft = false;
    let finalizing = false;
    async function requestDraft(job) {
      if (fetchingDraft || finalizing || draftSignal.aborted || workspace.dataset.draft) return;
      fetchingDraft = true;
      try {
        const response = await fetch('/api/generations/' + id + '/draft.json', {signal:generationRequestSignal(draftSignal), cache:'no-store'});
        if (!response.ok) return;
        const draft = await response.json();
        if (draftSignal.aborted || finalizing || !draft.events?.length || !draft.measures?.length || !Array.isArray(draft.sections)) return;
        const playback = draft.playbackAvailable === true;
        const choose = playback ? seek : (time, eventId) => {
          draftPosition = time;
          const event = draft.events.find(e => String(e.id) === String(eventId));
          if (!event) return;
          staff.setActive(event.id);
          staff.setMeasure(event.measure);
          byId('progress').textContent = 'Passage ' + event.measure + ' / ' + draft.measures.length;
        };
        const view = new AbortController();
        try {
          // Layout is revealed only after the staff is built. ResizeObserver handles its new width.
          staff = mountScore(byId('sheet'), draft, choose, view.signal);
        } catch (error) {
          view.abort();
          throw error;
        }
        draftSignal.addEventListener('abort', () => view.abort(), {once:true});
        score = draft;
        showDraftLayout(playback);
        byId('title').textContent = job.title || draft.title || 'Your transcription';
        byId('artist').textContent = job.artist || draft.artist || '';
        if (playback) {
          const media = generatedSong(job);
          video.poster = media.poster;
          video.src = media.video;
          videoSeek = mountVideoSeek(video, null, draftSignal);
        }
        update();
      } catch { /* The status endpoint remains authoritative. A later poll can retry the draft. */ }
      finally { fetchingDraft = false; }
    }
    closePrivatePlayer = () => {
      draftController.abort();
      videoSeek = null;
      clearPlayer();
      video.removeAttribute('src');
      video.removeAttribute('poster');
      video.load();
      showGenerationPage('Your transcription', context);
    };
    document.addEventListener('library-sign-out', () => {
      closePrivatePlayer();
      void renderRoute(); // Revalidate the job under the new session.
    }, {once:true, signal});
    const job = await waitForJob(id, {...context, requestDraft, onAccessLost:closePrivatePlayer});
    if (!job || signal.aborted) return;
    finalizing = true;
    song = generatedSong(job);
  } else {
    song = songs.find(item => item.id === params.get('song')) ?? songs[0];
    selectSong.select('/?song=' + song.id);
  }
  const reviewFiles = fetchReviewFiles(song, signal);
  const [songScore, poster] = await Promise.all([
    song.job ? loadFinalScore(song.job, signal, closePrivatePlayer) : json(song.data + '/score.json', signal, true),
    preparePoster(song.poster, signal),
  ]);
  if (signal.aborted || !songScore) return;
  if (workspace.dataset.draft) {
    draftPlaying = workspace.dataset.draft === 'video' && !video.paused;
    if (workspace.dataset.draft === 'video') draftPosition = videoSeek?.time ?? video.currentTime;
    draftScroll = byId('sheet').scrollTop;
  }
  draftController?.abort();
  videoSeek = null;
  clearPlayer(Boolean(song.analysis));
  score = songScore;
  hideGenerationPage();
  workspace.hidden = false;
  workspace.removeAttribute('aria-busy');
  byId('song-meta').hidden = false;
  if (poster) {
    video.removeAttribute('poster');
    video.after(poster);
    const revealFrame = () => poster.remove();
    video.addEventListener('playing', revealFrame, {once:true, signal});
    video.addEventListener('seeked', revealFrame, {once:true, signal});
  } else {
    video.poster = song.poster;
  }
  video.src = song.video;
  videoSeek = mountVideoSeek(video, song.job ? null : '/review-frames/' + song.id, signal);
  const startAt = draftPosition || Number(params.get('t'));
  byId('title').textContent = score.title;
  byId('artist').textContent = score.artist;
  const sourceUrl = song.job ? 'https://youtu.be/' + song.job.videoId : score.source;
  const sourceLink = byId('source');
  sourceLink.hidden = !sourceUrl;
  sourceLink.previousElementSibling.hidden = !sourceUrl;
  if (sourceUrl) {
    const source = new URL(sourceUrl);
    const sourceOffset = song.job?.startSeconds || 0;
    function updateSourceLink() {
      const seconds = Math.floor(sourceOffset + (video.currentTime || 0));
      if (seconds > 0) source.searchParams.set('t', seconds);
      else source.searchParams.delete('t');
      sourceLink.href = source.href;
    }
    updateSourceLink();
    for (const event of ['pointerdown', 'contextmenu', 'focus', 'auxclick', 'click']) {
      sourceLink.addEventListener(event, updateSourceLink, {signal});
    }
    sourceLink.addEventListener('click', () => video.pause(), {signal});
  }
  if (score.setup && !/^standard tuning$/i.test(score.setup.trim())) {
    byId('setup').textContent = score.setup;
    byId('setup').hidden = false;
  }
  stringLabels = (score.stringLabels || ['E','B','G','D','A','E']).map((pitch, index, pitches) => {
    if (index === 0 && pitch.toUpperCase() === 'E' && pitches[5].toUpperCase() === 'E') return 'e';
    return pitch;
  });
  for (const link of byId('exports').querySelectorAll('a[data-file]')) {
    const file = link.dataset.file;
    link.href = (song.downloads || '/songs/' + song.id) + '/' + file;
    if (file !== 'tab.txt') link.download = song.title + '.' + file.split('.').pop();
  }
  if (!song.job && !song.syntheticDemo && !song.analysis) selectRecheck = mountRecheck(song.id, describeGrip, timestamp, seek, signal);
  staff = mountScore(byId('sheet'), score, seek, signal, song.christmasHighlights);
  update();
  if (Number.isFinite(startAt) && startAt > 0 && startAt <= score.duration) {
    seek(startAt);
  }
  if (draftScroll) byId('sheet').scrollTop = draftScroll;
  if (draftPlaying) void video.play().catch(() => {});
  if (song.job) byId('generation-announcement').textContent = song.job.retryable
    ? (song.job.reviewEngine === 'astra' ? 'Your tabs are available. Astra review is incomplete.'
      : 'Your tabs are available. Some video checks are incomplete.')
    : 'Your tabs are ready to play.';
  if (song.analysis) {
    return updateAnalysis(song, score, reviewFiles.cost, signal);
  }
  const paymentIssue = await loadReviews(song, signal, reviewFiles);
  if (!signal.aborted && song.job) {
    mountReviewRetry({...song.job, segmentSeconds:score.duration}, renderRoute, {...context, paymentIssue});
  }
}

async function reviewFile(song, name, signal) {
  const path = song.data + '/' + name + '.json';
  // The score can be playable while a newly archived receipt is still in transit.
  // Keep the score live and retry transient private-file reads in the background.
  const waits = song.job ? [0, 1000, 3000, 7000, 15000] : [0];
  for (const delay of waits) {
    if (delay) await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, {once:true});
    });
    if (signal.aborted) break;
    try { return await json(path, signal, !song.job); }
    catch { /* Retry only while this song owns the player. */ }
  }
  return null;
}

function fetchReviewFiles(song, signal) {
  return {
    votes: song.analysis ? null : reviewFile(song, 'decisions', signal),
    cost: reviewFile(song, 'generation-cost', signal),
  };
}

async function loadReviews(song, signal, files) {
  const votes = await files.votes;
  if (signal.aborted) return;
  const valid = Array.isArray(votes?.results);
  if (!valid && decisions) throw new Error('Could not reload the video checks. Check again.');
  const rows = valid ? votes.results : [];
  decisions = new Map(rows.map(row => [row.id, row]));
  const total = score.events.length;
  reviewsDisabled = valid && votes.primaryReviewEnabled === false;
  reviewNotice = '';
  if (!valid) reviewNotice = 'The review data could not be loaded.';
  else if (decisions.size < total && typeof votes.notice === 'string') reviewNotice = votes.notice.trim();
  if (votes?.secondReview?.notice && !votes.secondReview.skipped) reviewNotice = [reviewNotice, votes.secondReview.notice].filter(Boolean).join(' ');
  const count = byId('request-count');
  const someFrames = rows.some(row => row.inputType === 'three-frames');
  const subject = someFrames ? ['fingering checked', 'fingerings checked'] : ['clip reviewed', 'clips reviewed'];
  const coverage = decisions.size < total ? decisions.size.toLocaleString('en-US') + ' of ' : '';
  count.textContent = coverage + total.toLocaleString('en-US') + ' ' + subject[total === 1 ? 0 : 1];
  count.title = someFrames ? 'One fingering check per attack, including chords' : 'One performance clip per attack, including chords';
  count.hidden = !decisions.size;
  astraReview = song.job?.reviewEngine === 'astra';
  revisedLibraryTab = song.transcriptionAgent === 'gpt-6.3-astra' && !song.job;
  const passCoverage = astraReview ? song.job.reviewCoverage ?? votes?.coverage : null;
  if (Number.isInteger(passCoverage?.reviewed) && passCoverage.total > 0) {
    count.textContent = passCoverage.reviewed + ' of ' + passCoverage.total + ' Astra passes';
    count.title = 'Astra review and recheck progress';
    count.hidden = false;
  }
  if (astraReview && valid) {
    reviewNotice = astraNotice(votes.notice, passCoverage?.reviewed);
  }

  const model = byId('review-model');
  model.replaceChildren();
  model.hidden = (!astraReview && !decisions.size) || !votes?.model;
  if (!model.hidden) {
    if (/^google\/gemini-decision-1(?:$|[-:])/.test(votes.model)) {
      const link = element('a', 'text-link', 'Gemini Decisions 1');
      link.href = 'https://openrouter.ai/google/gemini-decision-1';
      link.target = '_blank';
      link.rel = 'noopener';
      link.referrerPolicy = 'strict-origin';
      model.append(link);
    } else {
      model.textContent = astraReview ? 'GPT-6.3 Astra' : votes.model;
    }
  }
  reviewedEvent = null;
  update();
  const cost = await files.cost;
  if (signal.aborted) return;
  if (cost) updateCost(cost, score.events, valid && !astraReview && !reviewsDisabled ? decisions : null, votes?.model, song.transcriptionAgent, passCoverage);
  else byId('generation-cost').hidden = true;
  return astraReview ? astraPaymentIssue(votes?.notice) : null;
}

async function renderRoute() {
  routeController?.abort();
  videoSeek = null;
  routeController = new AbortController();
  const context = {signal:routeController.signal, navigate};
  video.pause();
  workspace.setAttribute('aria-busy', 'true');
  try {
    const songs = await json('/data/songs.json', context.signal, true);
    if (context.signal.aborted) return;
    selectSong ??= mountSongPicker(songs, navigate);
    await load(songs, context);
    const url = new URL(location.href);
    if (!context.signal.aborted && url.searchParams.get('library') === '1') {
      url.searchParams.delete('library');
      history.replaceState(history.state, '', url);
      if (!document.body.classList.contains('player-checkout')) selectSong.open();
    }
  } catch {
    if (context.signal.aborted) return;
    clearPlayer();
    document.body.classList.remove('player-checkout');
    showGenerationPage('Performance unavailable', context);
    video.removeAttribute('src');
    video.removeAttribute('poster');
    video.load();
    workspace.removeAttribute('aria-busy');
    byId('generation-message').textContent = 'This tab could not be loaded.';
    const retry = byId('refresh-job');
    retry.hidden = false;
    retry.addEventListener('click', renderRoute, {once:true, signal:context.signal});
  }
}

window.addEventListener('popstate', renderRoute);
renderRoute();
