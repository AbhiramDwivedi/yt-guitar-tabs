import { canRetryJob, generationRequestSignal, reviewProgress, stepStates } from './generation-steps.js';
import { plannedInput, reviewSelection, samePlannedRequest } from './generation-plan.js';
import { hasLibraryAccount, observeConnection, refreshConnection, remainingCredit } from './connection.js';
import { libraryEntries } from './song-picker.js';
import { checkoutPath } from './nocturne/checkout.js';
import { chooseGrant, fullTooLong, mountEstimate, previewPastEnd, signInForLibrary } from './generation-consent.js';

const byId = id => document.getElementById(id);
const draftKey = 'tab-session/generation-draft';
const jobsKey = 'tab-session/generations';
const pendingPrefix = 'tab-session/pending-generation/';
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function read(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}

export function savedJobs() {
  const jobs = read(jobsKey);
  return Array.isArray(jobs) ? jobs.filter(job => uuid.test(job?.id)) : [];
}

function rememberJob(job) {
  const jobs = savedJobs();
  const existing = jobs.find(item => item.id === job.id);
  const record = {id:job.id, title:job.title || existing?.title, mode:job.mode || existing?.mode};
  try { sessionStorage.setItem(jobsKey, JSON.stringify([record, ...jobs.filter(item => item.id !== job.id)])); } catch { /* The job URL still works. */ }
}

function timestamp(value) {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.floor(Number(value));
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(value);
  if (!parts) throw new Error('Use a YouTube timestamp such as 90 or 1m30s.');
  return Number(parts[1] || 0) * 3600 + Number(parts[2] || 0) * 60 + Number(parts[3] || 0);
}

export function youtubeInput(raw, mode) {
  const invalid = 'Enter a YouTube video link.';
  let url;
  const value = raw.trim();
  try { url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : 'https://' + value); } catch { throw new Error(invalid); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) throw new Error(invalid);
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let videoId;
  if (host === 'youtu.be') videoId = url.pathname.slice(1);
  if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
    videoId = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:embed|live|shorts)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }
  if (!/^[\w-]{11}$/.test(videoId || '')) throw new Error(invalid);
  const startSeconds = mode === 'full' ? 0 : timestamp(url.searchParams.get('t') || url.searchParams.get('start') || new URLSearchParams(url.hash.slice(1)).get('t'));
  if (!Number.isSafeInteger(startSeconds)) throw new Error('Enter a valid YouTube timestamp.');
  return {videoId, startSeconds, mode};
}

const stage = byId('add-song');
const transport = document.querySelector('.transport');
const emptySheet = byId('empty-sheet');
const navigatePage = path => location.assign(path);

new ResizeObserver(() => {
  const rows = emptySheet.querySelector('.blank-score');
  const first = rows.firstElementChild;
  if (!first.offsetHeight) return;
  const count = Math.max(1, Math.floor(emptySheet.clientHeight / first.offsetHeight));
  while (rows.childElementCount < count) rows.append(first.cloneNode(true));
  while (rows.childElementCount > count) rows.lastElementChild.remove();
}).observe(emptySheet);

export function showGenerationPage(title, {navigate = navigatePage} = {}) {
  restoreGenerationLayout();
  byId('title').textContent = title;
  byId('generation-announcement').textContent = '';
  byId('artist').textContent = '';
  byId('review-title').textContent = 'Analysis';
  byId('score-title').textContent = 'Tabs';
  byId('score-title').classList.remove('sr-only');
  document.querySelector('.workspace').hidden = false;
  stage.hidden = false;
  emptySheet.hidden = false;
  transport.inert = true;
  byId('generation-form').hidden = true;
  byId('generation-message').textContent = '';
  byId('refresh-job').hidden = true;
  byId('job-progress').hidden = true;
  byId('job-steps').hidden = true;
  const back = byId('edit-generation');
  back.hidden = true;
  back.textContent = 'Back to link';
  back.onclick = () => navigate('/?add=1');
  byId('song-meta').hidden = true;
  byId('setup').hidden = true;
}

function restoreGenerationLayout() {
  delete document.querySelector('.workspace').dataset.draft;
  if (stage.parentElement !== byId('video').parentElement) byId('video').after(stage);
  byId('sheet').setAttribute('aria-label', 'Guitar tab. Tap a fret or drag across the notes to seek.');
}

export function showDraftLayout(playback) {
  document.querySelector('.workspace').dataset.draft = playback ? 'video' : 'score';
  byId('review-message').before(stage);
  emptySheet.hidden = true;
  transport.inert = !playback;
  byId('score-title').textContent = 'Draft tablature';
  byId('sheet').setAttribute('aria-label', playback ? 'Draft guitar tab. Tap a fret to seek.' : 'Draft guitar tab. Select a fingering to inspect it.');
  byId('generation-announcement').textContent = 'Draft tablature is available.';
}

export function hideGenerationPage() {
  restoreGenerationLayout();
  stage.hidden = true;
  byId('score-title').classList.add('sr-only');
  emptySheet.hidden = true;
  transport.inert = false;
}

function mountCheckoutAccount(signal, openLibrary) {
  const account = byId('connection');
  const saved = byId('saved-tabs');
  const list = byId('saved-list');
  const signin = byId('library-signin');
  let revision = 0;
  saved.open = false;
  list.replaceChildren();
  observeConnection(connected => {
    signin.hidden = connected || hasLibraryAccount();
    saved.hidden = !signin.hidden;
    if (!signin.hidden) {
      revision++;
      saved.open = false;
      list.replaceChildren();
    } else if (openLibrary) {
      openLibrary = false;
      saved.open = true;
      saved.querySelector('summary').focus();
    }
  }, signal);
  signin.addEventListener('click', () => signInForLibrary('/?add=1&library=1', signal), {signal});
  saved.addEventListener('toggle', async () => {
    if (!saved.open) return;
    const version = ++revision;
    list.textContent = 'Loading tabs…';
    try {
      const entries = await libraryEntries();
      if (signal.aborted || version !== revision) return;
      const links = entries.filter(entry => entry.value).map(entry => {
        const link = document.createElement('a');
        link.href = checkoutPath(entry.value);
        const detail = document.createElement('small');
        detail.textContent = entry.detail;
        link.append(entry.title, detail);
        return link;
      });
      list.replaceChildren(...links);
      if (!links.length) list.textContent = 'Your transcriptions will appear here.';
    } catch {
      if (!signal.aborted && version === revision) list.textContent = 'Could not load your tabs. Reopen to try again.';
    }
  }, {signal});
  for (const menu of [account, saved]) {
    for (const event of ['pointerdown', 'focusin']) {
      document.addEventListener(event, e => {
        if (!menu.contains(e.target)) menu.open = false;
      }, {signal});
    }
    menu.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      menu.open = false;
      menu.querySelector('summary').focus();
    }, {signal});
  }
}

export function checkDuration(input) {
  if (previewPastEnd(input)) throw new Error('Choose a timestamp before the end of the video.');
  if (fullTooLong(input)) throw new Error('Full tracks can be up to 20 minutes. Choose a preview or a shorter video.');
}

export function mountGenerationForm({signal = new AbortController().signal, navigate = navigatePage, songs = []} = {}) {
  const form = byId('generation-form');
  const url = byId('youtube-url');
  const preview = byId('generate-preview');
  const full = byId('generate-full');
  const legacyButton = byId('legacy-resume');
  const remoteOpen = byId('remote-open');
  const message = byId('checkout-status');
  const linkError = byId('checkout-error');
  message.textContent = linkError.textContent = '';
  const draft = read(draftKey) || {};
  // Older drafts kept just one ID. It may be the only record of a lost response.
  if (!draft.version && typeof draft.signature === 'string' && uuid.test(draft.requestId)
      && !savedJobs().some(job => job.id === draft.requestId)) {
    const key = pendingPrefix + draft.signature;
    try {
      if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, draft.requestId);
    } catch { /* Submission checks that the draft can be saved before proceeding. */ }
  }
  const primary = byId('plan-primary');
  const fullSong = byId('plan-full-song');
  let previous;
  try { previous = JSON.parse(draft.signature); } catch { /* A fresh form has no saved request. */ }
  if (previous && reviewSelection(previous).primary && !previous.reviewEngine &&
      uuid.test(draft.requestId) && (draft.resume || sessionStorage.getItem(pendingPrefix + draft.signature) === draft.requestId)) {
    draft.legacy = {input:previous, requestId:draft.requestId, retry:draft.resume === true};
  }
  const legacy = draft.legacy;
  legacyButton.hidden = !legacy;
  legacyButton.textContent = legacy?.retry ? 'Resume previous Gemini transcription (uses credits)'
    : 'Open previous Gemini transcription';
  const restored = draft.reviewSelection || reviewSelection(previous || {});
  primary.checked = restored.primary;
  fullSong.checked = restored.fullSong === true;
  function selection() {
    return {primary:primary.checked, fullSong:fullSong.checked};
  }
  // Separation runs only in the cloud runner; the local agent command transcribes the recording as is.
  function requested() {
    return {...selection(), fullSong:fullSong.checked && byId('use-cloud').checked};
  }
  function readInput(kind) {
    return plannedInput(youtubeInput(url.value, kind), requested());
  }
  const callback = new URL(location.href);
  mountCheckoutAccount(signal, callback.searchParams.get('library') === '1');
  const requestedMode = callback.searchParams.get('action');
  const returning = ['preview','full','legacy'].includes(requestedMode);
  if (returning) {
    callback.searchParams.delete('action');
    history.replaceState(history.state, '', callback);
  }
  const cloud = byId('use-cloud');
  const agent = byId('use-agent');
  cloud.checked = returning || draft.processing === 'cloud' || (!draft.processing && Boolean(draft.resume || legacy));
  agent.checked = !cloud.checked;
  let mode = ['preview','full'].includes(requestedMode) ? requestedMode : draft.mode === 'full' ? 'full' : 'preview';
  full.checked = mode === 'full';
  preview.checked = !full.checked;
  setBusy(false);
  url.removeAttribute('aria-invalid');
  url.setCustomValidity('');
  url.value = draft.url?.trim() ? draft.url : '';
  url.addEventListener('keydown', event => {
    // Enter while editing the URL should never initiate paid work.
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      (cloud.checked ? remoteOpen : byId('local-open')).focus();
    }
  }, {signal});
  let firstClick = false;
  url.addEventListener('focus', () => {
    url.select();
    firstClick = true;
  }, {signal});
  url.addEventListener('click', () => {
    if (firstClick) {
      // WebKit places the caret after dispatching the first tap's click.
      requestAnimationFrame(() => {
        if (!signal.aborted && document.activeElement === url) url.select();
      });
    }
    firstClick = false;
  }, {signal});
  url.addEventListener('input', () => { firstClick = false; }, {signal});
  form.hidden = false;

  function setBusy(busy) {
    url.disabled = remoteOpen.disabled = preview.disabled = full.disabled = legacyButton.disabled = busy;
    cloud.disabled = agent.disabled = byId('local-open').disabled = primary.disabled = fullSong.disabled = byId('library-signin').disabled = busy;
    form.setAttribute('aria-busy', String(busy));
  }
  function save() {
    draft.version = 2;
    draft.processing = cloud.checked ? 'cloud' : 'agent';
    draft.url = url.value;
    draft.mode = mode;
    draft.reviewSelection = selection();
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
  }
  let connected = false;
  function updateActions() {
    let resume = false;
    if (draft.resume) {
      try { resume = samePlannedRequest(draft.signature, readInput(mode)); } catch { /* Incomplete link. */ }
    }
    const signedIn = connected || hasLibraryAccount();
    form.classList.toggle('agent-mode', !cloud.checked);
    remoteOpen.hidden = !cloud.checked;
    byId('local-open').hidden = cloud.checked;
    byId('processing-help').textContent = cloud.checked
      ? 'Run on our servers with your OpenRouter account.'
      : 'Give your coding agent a free SKILL.md to run on your computer. No sign-in required.';
    byId('full-song-summary').textContent = fullSong.checked
      ? 'Demucs separates the guitar from vocals, drums, bass and keys first. Other instruments can still add stray notes.'
      : 'For a solo guitar recording. Turn on for a song with a band or vocals.';
    byId('review-title').textContent = cloud.checked ? 'GPT-6.3 Astra review' : 'Video review';
    byId('review-summary').textContent = !cloud.checked
      ? (primary.checked ? 'Your agent checks notes and fingerings against the video.' : 'Create an audio-only tab on your computer.')
      : primary.checked
      ? 'Check notes and fingerings against the video. Turn off for a free audio-only tab.'
      : 'GAPS estimates notes and fingerings from the audio.' + (signedIn ? '' : ' Sign in to save the tab.');
    const action = mode === 'full' ? 'full track' : 'preview';
    const brand = remoteOpen.lastElementChild;
    const label = remoteOpen.firstElementChild ?? remoteOpen;
    if (brand) brand.hidden = signedIn;
    label.textContent = !signedIn ? (brand ? 'Continue with' : 'Continue with OpenRouter')
      : primary.checked ? 'Review ' + action + ' cost' : (resume ? 'Resume ' : 'Start ') + action;
  }
  const unavailableMessage = 'YouTube can’t play this video here. Choose another finished YouTube video.';
  let sourceUnavailable = false;
  function showSourceAvailability(unavailable) {
    sourceUnavailable = unavailable;
    if (unavailable) {
      if (linkError.textContent !== unavailableMessage) linkError.textContent = unavailableMessage;
      url.setAttribute('aria-invalid', 'true');
    } else if (linkError.textContent === unavailableMessage) {
      linkError.textContent = '';
      url.removeAttribute('aria-invalid');
    }
  }
  const refreshEstimate = mountEstimate(signal, readInput, () => mode, songs, requested, () => cloud.checked, showSourceAvailability);
  function edited() {
    mode = full.checked ? 'full' : 'preview';
    message.textContent = linkError.textContent = '';
    url.removeAttribute('aria-invalid');
    try { save(); } catch { /* Submit reports if the draft cannot be saved. */ }
    updateActions();
    refreshEstimate();
  }
  url.addEventListener('input', edited, {signal});
  for (const control of [agent, cloud, primary, fullSong, preview, full]) control.addEventListener('change', edited, {signal});
  let announced = false;
  observeConnection(value => {
    connected = value;
    updateActions();
    if (!returning || announced || (!value && !hasLibraryAccount())) return;
    announced = true;
    message.textContent = 'OpenRouter connected. Review your selection to continue.';
    (requestedMode === 'legacy' && legacy ? legacyButton : remoteOpen).focus();
  }, signal);
  refreshEstimate();

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (url.disabled || ![remoteOpen,legacyButton].includes(event.submitter)) return;
    if (event.submitter === remoteOpen && !cloud.checked) return;
    message.textContent = linkError.textContent = '';
    if (legacy && event.submitter === legacyButton) {
      setBusy(true);
      let leaving = false;
      try {
        save();
        const path = '/?job=' + legacy.requestId;
        const result = await fetch('/api/generations/' + legacy.requestId, {cache:'no-store',signal});
        if (result.status === 401) {
          leaving = await signInForLibrary('/?add=1&action=legacy', signal);
          return;
        }
        if (!result.ok) throw new Error(result.status === 404
          ? 'There is no saved Gemini transcription for this request. Choose a new transcription to continue.'
          : generationError(result.status));
        const job = await result.json();
        if (job.id !== legacy.requestId) throw new Error('Could not confirm the previous transcription.');
        rememberJob(job);
        if (legacy.retry && job.status === 'failed' && canRetryJob(job) && !job.reviewEngine) {
          const connected = await refreshConnection();
          if (signal.aborted) return;
          if (connected === null) throw new Error('Could not read your OpenRouter allowance.');
          const approved = await chooseGrant(legacy.input, connected ? remainingCredit() ?? Infinity : null, signal, '/?add=1&action=legacy');
          if (approved !== 'existing') {
            leaving = approved === 'redirect';
            return;
          }
          const response = await fetch('/api/generations', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({...legacy.input,primaryReviewEnabled:true,requestId:legacy.requestId}),
          });
          if (!response.ok) throw new Error(generationError(response.status, (await response.json().catch(() => ({}))).error));
        }
        if (signal.aborted) return;
        leaving = true;
        navigate(path);
      } catch (error) {
        if (!signal.aborted) message.textContent = error instanceof TypeError ? 'Could not reach the server. Try again to open the previous transcription.' : error.message;
      } finally {
        if (!leaving && !signal.aborted) setBusy(false);
      }
      return;
    }
    mode = full.checked ? 'full' : 'preview';
    refreshEstimate();
    let input;
    try {
      input = readInput(mode);
      if (sourceUnavailable) throw new Error(unavailableMessage);
      checkDuration(input);
    } catch (error) {
      linkError.textContent = error.message;
      url.setAttribute('aria-invalid', 'true');
      url.focus();
      return;
    }
    const signature = JSON.stringify(input);
    const pendingKey = pendingPrefix + signature;
    try {
      if (draft.signature !== signature || !uuid.test(draft.requestId)) {
        // A previous version may have sent this request before losing its response.
        // Reuse its ID while sending only the terms shown on the current form.
        let pending = sessionStorage.getItem(pendingKey);
        if (!uuid.test(pending) && samePlannedRequest(draft.signature, input)) pending = draft.requestId;
        if (!uuid.test(pending)) {
          for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key?.startsWith(pendingPrefix) && samePlannedRequest(key.slice(pendingPrefix.length), input)) {
              pending = sessionStorage.getItem(key);
              if (uuid.test(pending)) break;
            }
          }
        }
        const resume = Boolean(draft.resume && pending === draft.requestId);
        if (resume && JSON.parse(draft.signature).secondaryBudgetUsd !== 0) {
          sessionStorage.setItem(pendingPrefix + draft.signature, pending);
        }
        draft.resume = resume;
        draft.signature = signature;
        draft.requestId = uuid.test(pending) ? pending : crypto.randomUUID();
      }
      save();
    } catch {
      message.textContent = 'Enable session storage to save your link before generating.';
      return;
    }
    setBusy(true);
    let navigating = false;
    try {
      const connected = await refreshConnection();
      if (signal?.aborted) return;
      if (connected === null) throw new Error('Could not check your OpenRouter connection. Please try again.');
      // An older paid submission may already have been accepted. Check its ID
      // before asking for a new grant, including after returning from sign-in.
      let olderSubmission = false;
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (!key?.startsWith(pendingPrefix) || key === pendingKey || sessionStorage.getItem(key) !== draft.requestId) continue;
        const oldSignature = key.slice(pendingPrefix.length);
        if (samePlannedRequest(oldSignature, input) && JSON.parse(oldSignature).secondaryBudgetUsd !== 0) olderSubmission = true;
      }
      if (olderSubmission) {
        if (!connected && !hasLibraryAccount()) {
          navigating = await signInForLibrary('/?add=1&action=' + mode, signal);
          return;
        }
        const existing = await fetch('/api/generations/' + draft.requestId, {cache:'no-store', signal});
        if (existing.ok) {
          const job = await existing.json();
          if (job.id !== draft.requestId || !samePlannedRequest(JSON.stringify(job), input)) {
            throw new Error('Could not confirm the previous transcription.');
          }
          rememberJob(job);
          navigating = true;
          navigate('/?job=' + job.id);
          return;
        }
        if (existing.status !== 404) throw new Error(generationError(existing.status));
      }
      if (sourceUnavailable) {
        showSourceAvailability(true);
        return;
      }
      checkDuration(input);
      const audioOnly = input.primaryReviewEnabled === false;
      if (audioOnly) {
        if (!connected && !hasLibraryAccount()) {
          navigating = await signInForLibrary('/?add=1&action=' + mode, signal, true);
          return;
        }
      } else {
        const approved = await chooseGrant(input, connected ? remainingCredit() ?? Infinity : null, signal, '/?add=1&action=' + mode, true);
        if (approved !== 'existing') {
          navigating = approved === 'redirect';
          return;
        }
      }
      if (signal.aborted) return;
      if (sourceUnavailable) {
        showSourceAvailability(true);
        return;
      }
      checkDuration(input);
      message.textContent = 'Starting transcription…';
      // The result can be lost even after the server accepts the job. Keep the ID
      // for this exact input across draft edits until a response confirms the job.
      const requestId = draft.requestId;
      sessionStorage.setItem(pendingKey, requestId);
      // A paid submission can succeed after the user switches songs. Save its job
      // in this tab's picker, while the route signal protects the current screen.
      let res = await fetch('/api/generations', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...input, requestId}),
      });
      if (res.status === 409) {
        // A job accepted under older terms already exists. Recover it without resubmitting.
        const existing = await fetch('/api/generations/' + requestId, {cache:'no-store'});
        if (existing.ok) {
          const job = await existing.clone().json();
          if (job.id === requestId && samePlannedRequest(JSON.stringify(job), input)) res = existing;
        }
      }
      if (res.status !== 401) {
        if (!res.ok) {
          const problem = await res.json().catch(() => ({}));
          throw new Error(generationError(res.status, problem.error));
        }
        const job = await res.json();
        if (!uuid.test(job.id)) throw new Error('Could not confirm the transcription. Try again to check this request.');
        rememberJob({...input, ...job});
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const key = sessionStorage.key(i);
          if (key?.startsWith(pendingPrefix) && sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key);
        }
        if (signal?.aborted) return;
        navigating = true;
        navigate('/?job=' + job.id);
        return;
      }
      if (signal?.aborted) return;
      message.textContent = '';
      if (audioOnly) {
        navigating = await signInForLibrary('/?add=1&action=' + mode, signal, true);
        return;
      }
      const grant = await chooseGrant(input, null, signal, '/?add=1&action=' + mode);
      navigating = grant === 'redirect';
    } catch (error) {
      if (signal?.aborted) return;
      message.textContent = error instanceof TypeError ? 'Could not reach the server. Try again to check this request.' : error.message;
    } finally {
      if (!navigating && !signal.aborted) {
        setBusy(false);
        refreshEstimate();
        if (document.activeElement === document.body) remoteOpen.focus({preventScroll:true});
      }
    }
  }, {signal});
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      setBusy(false);
      message.textContent = '';
    }
  }, {signal});
}

function generationError(status, error) {
  const messages = {
    400:'The server could not use this video or timestamp.',
    402:'Your OpenRouter credits or key limit are insufficient.',
    403:'This transcription is unavailable in this browser session.',
    404:'This transcription is unavailable in this browser session.',
    409:'The request conflicts with an existing transcription.',
    429:'Too many requests. Please try again later.',
    503:'Transcription is currently unavailable. Please try again later.',
  };
  if (typeof error === 'string' && /\s/.test(error)) return error;
  return messages[status] || 'Could not confirm the transcription. Try again to check this request.';
}

function renderJobProgress(job, unchangedMs = 0) {
  const stage = String(job.stage || '');
  const review = reviewProgress(stage);
  const metered = review?.metered;
  const phase = review ? review.phase
    : stage.startsWith('Detecting guitar notes') ? 'Listening for notes'
    : stage.includes('score and downloads') ? 'Preparing your tabs'
    : stage.includes('performance video') ? 'Preparing video'
    : stage && stage !== 'Starting transcription' ? stage.replaceAll('_', ' ')
    : job.status === 'queued' ? 'Waiting to start' : 'Starting transcription';
  const title = byId('job-phase');
  if (title.textContent !== phase) title.textContent = phase;
  byId('job-progress').hidden = false;
  const meter = byId('job-meter');
  meter.hidden = !metered;
  byId('job-count').parentElement.hidden = !metered;
  if (metered) {
    byId('job-step').textContent = review.label;
    byId('job-count').textContent = review.count;
    meter.setAttribute('aria-label', phase);
    meter.max = review.total;
    meter.value = review.done;
  }
  byId('job-hint').textContent = job.status === 'ready' || !job.status ? ''
    : metered && unchangedMs >= 60_000 ? 'Waiting for the next progress update.'
    : 'You can return to this tab later.';
}

function pollDelay(ms, signal, shortcut) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      shortcut?.removeEventListener('click', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, {once:true});
    shortcut?.addEventListener('click', done, {once:true});
  });
}

function showAccessProblem(id, status, signal) {
  const check = byId('refresh-job');
  byId('job-progress').hidden = true;
  byId('job-steps').hidden = true;
  byId('edit-generation').hidden = false;
  if (status === 401) {
    byId('generation-message').textContent = 'Sign in to open this saved tab.';
    check.hidden = false;
    check.textContent = 'Sign in with OpenRouter';
    check.addEventListener('click', () => signInForLibrary('/?job=' + id, signal), {signal});
    signal.addEventListener('abort', () => { check.textContent = 'Check again'; }, {once:true});
  } else {
    byId('generation-message').textContent = 'This tab is unavailable for this account or session.';
  }
}

export async function loadFinalScore(job, signal, onAccessLost) {
  const check = byId('refresh-job');
  let failures = 0;
  while (!signal.aborted) {
    try {
      const response = await fetch('/api/generations/' + job.id + '/score.json', {
        cache:'no-store', signal:generationRequestSignal(signal)
      });
      if ([401,403,404].includes(response.status)) {
        if (signal.aborted) return;
        onAccessLost();
        showAccessProblem(job.id, response.status, signal);
        return;
      }
      if (!response.ok) throw new Error('Final score unavailable');
      return await response.json();
    } catch {
      if (signal.aborted) return;
      byId('generation-message').textContent = 'The finished tabs could not be loaded. Checking again automatically.';
      check.hidden = false;
      await pollDelay(Math.min(30_000, 3000 * 2 ** failures++), signal, check);
      if (!signal.aborted) check.hidden = true;
    }
  }
}

export async function waitForJob(id, {signal, navigate = navigatePage, requestDraft, onAccessLost} = {}) {
  const message = byId('generation-message');
  const check = byId('refresh-job');
  const edit = byId('edit-generation');
  edit.onclick = () => navigate('/?add=1');
  if (!uuid.test(id)) {
    message.textContent = 'This transcription link is invalid.';
    edit.hidden = false;
    return;
  }
  message.textContent = '';
  renderJobProgress({stage:'Checking transcription status…'});
  const completed = new Set();
  const showSteps = job => {
    const steps = byId('job-steps');
    steps.hidden = false;
    stepStates(job, completed).forEach((state, i) => {
      const step = steps.children[i];
      step.dataset.state = state;
      if (i === 2) step.firstChild.nodeValue = job.reviewEngine === 'astra' ? 'Astra review' : 'Review';
      const label = step.firstChild.textContent;
      if (!step.lastElementChild) step.append(document.createElement('small'));
      step.lastElementChild.textContent = state === 'skipped' ? 'Skipped' : state === 'incomplete' ? 'Incomplete' : '';
      step.setAttribute('aria-label', label + (['complete','incomplete','skipped'].includes(state) ? ', ' + state : ''));
      if (state === 'current') step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
  };
  showSteps({});
  let previousStage, stageSince, lastJob, failures = 0;
  while (!signal?.aborted) {
    let job;
    try {
      const response = await fetch('/api/generations/' + id, {cache:'no-store', signal:generationRequestSignal(signal)});
      if (!response.ok) {
        byId('job-progress').hidden = true;
        if ([401,403,404].includes(response.status)) {
          onAccessLost?.();
          byId('job-steps').hidden = true;
          showAccessProblem(id, response.status, signal);
          return;
        }
        throw new Error('Could not check progress.');
      }
      job = await response.json();
      if (job.id !== id || !['queued','processing','ready','failed'].includes(job.status)) throw new Error('Unknown status.');
    } catch {
      if (signal?.aborted) return;
      if (lastJob) {
        renderJobProgress(lastJob);
        byId('job-phase').textContent = 'Last reported progress';
        byId('job-hint').textContent = '';
      } else byId('job-progress').hidden = true;
      showSteps({...lastJob, status:'unknown'});
      message.textContent = 'Could not reach the status service. Checking again automatically.';
      check.hidden = false;
      await pollDelay(Math.min(30_000, 3000 * 2 ** failures++), signal, check);
      if (signal?.aborted) return;
      check.hidden = true;
      continue;
    }
    if (signal?.aborted) return;
    failures = 0;
    lastJob = job;
    message.textContent = '';
    rememberJob(job);
    showSteps(job);
    if (job.title) byId('title').textContent = job.title;
    if (job.status === 'ready') {
      renderJobProgress({stage:'Opening your tabs',status:'ready'});
      document.dispatchEvent(new Event('library-job-ready'));
      return job;
    }
    if (job.status === 'failed') {
      void requestDraft?.(job);
      byId('job-progress').hidden = true;
      message.textContent = typeof job.error === 'string' && job.error.trim() ? job.error.replaceAll('_', ' ') : 'Transcription failed.';
      edit.hidden = false;
      if (job.retryable && !canRetryJob(job)) {
        edit.hidden = true;
        edit.onclick = null;
        return;
      }
      if (canRetryJob(job)) edit.textContent = 'Return to link to resume';
      edit.onclick = () => {
        const url = 'https://youtu.be/' + job.videoId + (job.startSeconds ? '?t=' + job.startSeconds : '');
        // Keep the job's own choices, so a band recording is not resubmitted as a solo.
        const draft = {url, mode:job.mode, allowance:job.secondaryBudgetUsd ?? '',reviewMode:job.secondaryReviewMode || 'full',
          reviewSelection:reviewSelection(job)};
        if (canRetryJob(job)) {
          const input = youtubeInput(url, job.mode);
          if (job.primaryReviewEnabled !== undefined) input.primaryReviewEnabled = job.primaryReviewEnabled;
          if (job.reviewEngine) input.reviewEngine = job.reviewEngine;
          if (job.audioSource) input.audioSource = job.audioSource;
          if (job.secondaryBudgetUsd !== undefined && job.secondaryBudgetUsd !== null) {
            Object.assign(input,{secondaryReviewMode:draft.reviewMode,secondaryBudgetUsd:job.secondaryBudgetUsd});
          }
          draft.requestId = job.id;
          draft.signature = JSON.stringify(input);
          draft.resume = true;
        }
        sessionStorage.setItem(draftKey, JSON.stringify(draft));
        navigate('/?add=1');
      };
      return;
    }
    message.textContent = '';
    if (job.stage !== previousStage || stageSince === undefined) {
      previousStage = job.stage;
      stageSince = Date.now();
    }
    renderJobProgress(job, Date.now() - stageSince);
    if (job.status === 'processing') void requestDraft?.(job);
    await pollDelay(3000, signal);
  }
}

export function generatedSong(job) {
  const data = '/api/generations/' + job.id;
  return {id:job.id, title:job.title || 'Your transcription', data, downloads:data,
    video:data + '/performance.mp4', poster:data + '/poster.jpg', job};
}

export function mountReviewRetry(job, reloadReviews, {signal, paymentIssue} = {}) {
  const box = byId('retry-reviews');
  if (!canRetryJob(job) || job.primaryReviewEnabled === false) {
    box.hidden = true;
    return;
  }
  const button = byId('retry-reviews-button');
  const status = byId('retry-reviews-status');
  const astra = job.reviewEngine === 'astra';
  const billing = astra ? 'Remaining Astra passes use your OpenRouter credits.' : 'Remaining checks use your OpenRouter credits.';
  const retryLabel = astra ? 'Resume Astra review' : 'Retry video checks';
  byId('retry-openrouter-credits').hidden = paymentIssue !== 'unknown' && paymentIssue !== 'account_balance';
  byId('retry-openrouter-keys').hidden = paymentIssue !== 'unknown' && paymentIssue !== 'key_limit';
  status.textContent = billing;
  button.textContent = retryLabel;
  button.disabled = false;
  let checking = false;
  box.hidden = false;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      if (!checking) {
        const connected = await refreshConnection(generationRequestSignal(signal));
        if (signal?.aborted) return;
        if (connected === null) throw new Error('Could not read your OpenRouter allowance.');
        const grant = await chooseGrant({...job,resumeReviews:true,paymentIssue},
          connected ? remainingCredit() ?? Infinity : null,signal,'/?job=' + job.id, Boolean(paymentIssue));
        if (grant !== 'existing') return;
        status.textContent = astra ? 'Resuming Astra review…' : 'Requesting remaining video checks…';
        // If the response is lost, the next action only reads the original job.
        checking = true;
        const response = await fetch('/api/generations', {
          method:'POST', signal:generationRequestSignal(signal, 60_000), headers:{'Content-Type':'application/json'},
          body:JSON.stringify({requestId:job.id, videoId:job.videoId, mode:job.mode, startSeconds:job.startSeconds, resumeReviews:true,
            ...(astra ? {primaryReviewEnabled:true,reviewEngine:'astra'} : {}), ...(job.audioSource ? {audioSource:job.audioSource} : {})}),
        });
        if (!response.ok) {
          checking = response.status >= 500;
          if (response.status === 401) throw new Error('Your OpenRouter session expired.');
          const problem = await response.json().catch(() => ({}));
          throw new Error(generationError(response.status, problem.error));
        }
      }
      while (!signal?.aborted) {
        const response = await fetch('/api/generations/' + job.id, {cache:'no-store', signal:generationRequestSignal(signal)});
        if (!response.ok) throw new Error('Could not check progress. Check again.');
        const current = await response.json();
        if (current.id !== job.id) throw new Error('Could not confirm the job status.');
        if (current.status === 'ready') {
          await reloadReviews();
          if (signal?.aborted) return;
          checking = false;
          box.hidden = !canRetryJob(current) || current.primaryReviewEnabled === false;
          status.textContent = billing;
          break;
        }
        if (current.status === 'failed') {
          checking = false;
          throw new Error(current.error || (astra ? 'Astra review could not finish.' : 'The video checks could not finish.'));
        }
        if (current.status !== 'queued' && current.status !== 'processing') throw new Error('Could not confirm the job status.');
        const review = reviewProgress(current.stage);
        status.textContent = review ? review.phase + (review.metered ? ' · ' + review.count : '')
          : current.stage || (astra ? 'Waiting for Astra review…' : 'Checking the remaining fingerings…');
        await pollDelay(3000, signal);
      }
    } catch (error) {
      if (signal?.aborted) return;
      status.textContent = error.name === 'TimeoutError' ? 'The server took too long to respond. Check again.'
        : error instanceof TypeError ? 'Could not reach the server. Check again.' : error.message;
    } finally {
      if (!signal?.aborted) {
        button.textContent = checking ? 'Check review status' : retryLabel;
        button.disabled = false;
      }
    }
  }, {signal});
}
