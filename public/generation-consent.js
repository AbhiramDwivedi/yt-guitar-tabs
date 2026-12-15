import {plannedInput} from './generation-plan.js';
import { checkoutPath } from './nocturne/checkout.js';
import {blockPrice, highRate, priceRange, projection} from './generation-pricing.js';
import {formatTime, stageTimes, totalTime} from './generation-time.js';
import {formatClock} from './transport.js';
import {grantExpiry, hasLibraryAccount, remainingCredit, observeConnection} from './connection.js';

const byId = id => document.getElementById(id);
const durations = new Map();
const dollars = value => '$' + value.toFixed(2);
// Match the full-track limit in runner/media.py. Previews can come from longer videos.
const maxFullSeconds = 20 * 60;
function secondsFor(input, duration = durations.get(input.videoId)) {
  if (Number.isFinite(input.segmentSeconds) && input.segmentSeconds > 0) return input.segmentSeconds;
  return input.mode === 'preview' ? Math.min(15, duration ? Math.max(0,duration-input.startSeconds) : 15) : duration;
}

export function allowanceFor(input) {
  const seconds = secondsFor(input);
  let projected;
  if (input.resumeReviews) {
    const {reviewed, total} = input.reviewCoverage || {};
    const primaryLeft = Number.isInteger(reviewed) && total > 0 ? Math.max(0, 1 - reviewed / total) : 1;
    projected = input.reviewEngine === 'astra'
      ? (Number.isInteger(total) && total > 0 ? total / 2 * blockPrice.high : projection(seconds ?? 60, input).high) * primaryLeft
      : (seconds ?? 60) * highRate * primaryLeft;
  } else {
    projected = input.reviewEngine === 'astra' ? projection(seconds ?? 60,input).high
      : seconds ? projection(seconds,input).high : null;
  }
  return {projected, requested:Math.max(.25, Math.ceil((projected || 0) * 4) / 4)};
}

export function previewPastEnd(input, duration = durations.get(input.videoId)) {
  return input.mode === 'preview' && input.startSeconds >= (duration ?? Infinity);
}

export function fullTooLong(input, duration = durations.get(input.videoId)) {
  return input.mode === 'full' && duration > maxFullSeconds;
}

export function generationQuote(input, durationSeconds, catalog = false) {
  const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null;
  const preview = input.mode === 'preview';
  const start = preview ? input.startSeconds : 0;
  const seconds = secondsFor(input, duration) ?? undefined;
  const error = previewPastEnd(input, duration) ? 'Past video end'
    : fullTooLong(input, duration) ? '20 min maximum' : '';
  if (error) return {span:'', cost:'', time:'', error, seconds};
  const span = seconds ? formatClock(start) + '–' + formatClock(Math.max(start + 1, Math.round(start + seconds))) : 'From 0:00';
  const cost = priceRange(projection(seconds ?? 60, input), seconds ? '' : '/min');
  const stages = seconds && stageTimes({seconds, preview, catalog, reviewEngine:input.reviewEngine, fullSong:input.audioSource === 'mix'});
  const time = stages ? formatTime(totalTime(stages, input.primaryReviewEnabled !== false)) : '';
  return {span, cost, time, error, seconds};
}

export function mountEstimate(signal, readInput, selectedMode, songs = [], selection = () => ({primary:true}),
    lookupEnabled = () => true, onSourceUnavailable = () => {}) {
  for (const song of songs) {
    if (Number.isFinite(song.durationSeconds) && song.durationSeconds > 0) durations.set(song.id, song.durationSeconds);
  }
  let connected = false;
  let timer;
  let pending;
  let lookupId;
  let unavailableId;
  function paint() {
    let full;
    let preview;
    try { full = readInput('full'); } catch { /* Wait for a complete video link. */ }
    if (full) {
      try { preview = readInput('preview'); } catch { /* A malformed timestamp affects only the preview. */ }
    }
    const unavailable = Boolean(full && lookupEnabled() && full.videoId === unavailableId);
    onSourceUnavailable(unavailable);
    const seconds = durations.get(full?.videoId);
    const catalog = songs.some(song => song.id === full?.videoId);
    const selected = selectedMode();
    const plan = selection();
    const sample = mode => plannedInput({mode, startSeconds:0}, plan);
    const quotes = {
      full:generationQuote(full || sample('full'), seconds, catalog),
      preview:full && !preview ? {error:'Invalid timestamp'}
        : generationQuote(preview || sample('preview'), seconds, catalog),
    };
    for (const [mode, quote] of Object.entries(quotes)) {
      byId(mode + '-span').textContent = quote.error || quote.span;
      byId('total-' + mode + '-time').textContent = quote.time || '';
      byId('estimate-' + mode).textContent = quote.cost || '—';
    }
    byId('checkout-billing').textContent = plan.primary
      ? 'Estimated time and OpenRouter cost for both passes.'
      : 'Audio-only tabs use no paid model calls.';
    const input = selected === 'full' ? full : preview;
    const quote = quotes[selected];
    const renewal = !unavailable && connected && input && quote.cost && input.primaryReviewEnabled !== false
      && !grantDecision(input,remainingCredit() ?? Infinity).fits;
    const notice = byId('remote-limit-note');
    notice.hidden = !renewal;
    notice.textContent = renewal ? 'OpenRouter will offer a new spending limit for this ' + (selected === 'full' ? 'track.' : 'preview.') : '';

    const estimate = byId('signin-estimate');
    // A duration lookup can finish during consent. Keep the visible estimate
    // paired with the allowance that was calculated when the dialog opened.
    if (!byId('signin-dialog').open) {
      byId('signin-estimate-label').textContent = selected === 'full' ? 'Full track estimate' : 'Preview estimate';
      byId('signin-span').textContent = quote.span || '';
      byId('signin-estimate-amount').textContent = quote.cost || '';
      estimate.hidden = unavailable || !input || !quote.cost;
    }
    return full?.videoId;
  }
  observeConnection(value => { connected = value; paint(); },signal);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    pending?.abort();
  }, {once:true});
  return () => {
    const videoId = paint();
    const id = lookupEnabled() ? videoId : null;
    if (id === lookupId) return;
    clearTimeout(timer);
    pending?.abort();
    lookupId = id;
    unavailableId = undefined;
    if (!id || durations.has(id)) return;
    timer = setTimeout(async () => {
      const controller = new AbortController();
      pending = controller;
      try {
        const response = await fetch('/api/video-duration?' + new URLSearchParams({id}), {signal:controller.signal});
        if (response.status === 422) {
          const problem = await response.json();
          if (problem?.error === 'source_unavailable' && !controller.signal.aborted && !signal.aborted && id === lookupId) {
            unavailableId = id;
            paint();
          }
          return;
        }
        if (!response.ok) return;
        const {durationSeconds} = await response.json();
        if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
          durations.set(id, durationSeconds);
          if (!controller.signal.aborted && !signal.aborted && id === lookupId) paint();
        }
      } catch { /* The per-minute estimate also works when duration is unavailable. */ }
    }, 300);
  };
}

function grantDecision(input, remaining) {
  const {projected, requested} = allowanceFor(input);
  const renewal = typeof remaining === 'number';
  const full = input.mode === 'full';
  const expiration = full ? '1-day' : '1-hour';
  const validity = full ? '24 hours' : 'one hour';
  const seconds = secondsFor(input) ?? 60;
  const stages = stageTimes({seconds, preview:!full, reviewEngine:input.reviewEngine, fullSong:input.audioSource === 'mix'});
  const [, estimatedHigh] = totalTime(stages, true);
  const needed = input.reviewEngine === 'astra' ? Math.min(23 * 3600, estimatedHigh + 120)
    : full ? Math.min(23 * 3600, Math.max(900, 2 * seconds)) : 180;
  const until = grantExpiry();
  const short = Number.isFinite(until) && until - Date.now() < needed * 1000;
  return {renewal, short, requested, expiration, validity, fits:renewal && remaining >= (projected ?? requested) && !short};
}

// An existing key may cover the whole estimate. Still require a distinct
// confirmation that starts the job, just as when returning from OAuth.
async function confirmPaid(input, signal) {
  const title = byId('signin-title');
  const description = byId('signin-description');
  const submit = byId('signin-confirm');
  const label = submit.firstElementChild ?? submit;
  const brand = submit.lastElementChild;
  const estimate = byId('signin-estimate');
  const estimateHidden = estimate.hidden;
  const saved = [title.textContent, description.textContent, label.textContent];
  if (brand) brand.hidden = true;
  if (input.resumeReviews) estimate.hidden = true;
  const full = input.mode === 'full';
  const duration = secondsFor(input);
  title.textContent = input.resumeReviews ? 'Resume Astra review?' : full ? 'Transcribe full track?' : 'Transcribe preview?';
  description.textContent = input.resumeReviews ? 'The remaining passes will use your existing OpenRouter credits.'
    : (full && !duration
    ? 'The duration is unknown. The price shown is per minute for the entire track. ' : '')
    + 'Astra will use your existing OpenRouter credits. The final cost depends on the recording.';
  label.textContent = input.resumeReviews ? 'Resume review' : full ? 'Start full track' : 'Start preview';
  try {
    if (!await confirmOpenRouter(signal)) return 'cancel';
    if (!input.resumeReviews && full && duration !== secondsFor(input)) {
      throw new Error('The video length is now available. Review the updated full-track estimate.');
    }
    return 'existing';
  } finally {
    [title.textContent, description.textContent, label.textContent] = saved;
    estimate.hidden = estimateHidden;
    if (brand) brand.hidden = false;
  }
}

export async function chooseGrant(input, remaining, signal, returnTo, confirmStart = false) {
  const {renewal,short,requested,expiration,validity,fits} = grantDecision(input,remaining);
  if (fits && input.paymentIssue !== 'key_limit') return confirmStart ? confirmPaid(input, signal) : 'existing';
  const title = byId('signin-title');
  const previousTitle = title.textContent;
  if (renewal || hasLibraryAccount()) title.textContent = 'OpenRouter spending limit';
  const detail = byId('signin-grant');
  detail.hidden = false;
  const estimate = byId('signin-estimate');
  const estimateHidden = estimate.hidden;
  const accuracy = byId('accuracy-note');
  const accuracyText = accuracy.textContent;
  if (input.resumeReviews || input.reviewEngine !== 'astra') estimate.hidden = true;
  if (input.reviewEngine !== 'astra') accuracy.textContent = 'A clear view of the fretboard helps Gemini check the fingerings.';
  const usage = input.reviewEngine === 'astra'
    ? 'Astra uses your existing credits. Approving a limit does not add funds to your OpenRouter account.'
    : 'Gemini Decisions 1 uses credits to check fingerings.';
  const provisional = input.reviewEngine === 'astra' && input.mode === 'full' && !input.resumeReviews && !secondsFor(input)
    ? 'The duration is unknown. This limit covers an estimated minute. Longer tracks may need a higher limit. ' : '';
  const approve = 'Approve a ' + dollars(requested) + ' spending limit for ' + validity + ' on OpenRouter. ';
  detail.textContent = (renewal && Number.isFinite(remaining) ? dollars(remaining) + ' remaining. ' : '')
    + (short ? 'The current limit may expire before the review finishes. ' : '') + provisional + approve + usage;
  const existing = byId('signin-existing');
  existing.hidden = !renewal || remaining <= 0;
  const dialog = byId('signin-dialog');
  const description = byId('signin-description');
  const saved = description.textContent;
  description.textContent = renewal
    ? 'If your allowance runs out, your score and completed reviews are saved.'
    : input.resumeReviews ? 'After you approve a spending limit, you’ll return here to resume the review.'
      : 'After you approve a spending limit, you’ll return here to start the transcription.';
  let answer;
  try {
    await confirmOpenRouter(signal);
    answer = dialog.returnValue;
  } finally {
    title.textContent = previousTitle;
    description.textContent = saved;
    detail.hidden = true;
    estimate.hidden = estimateHidden;
    accuracy.textContent = accuracyText;
    existing.hidden = true;
  }
  if (signal.aborted) return 'cancel';
  if (answer === 'continue') {
    location.assign('/auth/openrouter/start?' + new URLSearchParams({returnTo:checkoutPath(returnTo), limit:requested.toFixed(2), expiration}));
    return 'redirect';
  }
  return answer;
}

export function confirmOpenRouter(signal) {
  if (signal.aborted) return Promise.resolve(false);
  const dialog = byId('signin-dialog');
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    const cancel = () => dialog.close('cancel');
    dialog.addEventListener('close', () => {
      signal.removeEventListener('abort', cancel);
      resolve(!signal.aborted && dialog.returnValue === 'continue');
    }, {once:true});
    signal.addEventListener('abort', cancel, {once:true});
    dialog.showModal();
  });
}

export async function signInForLibrary(returnTo, signal = new AbortController().signal, audioOnly = false) {
  const dialog = byId('signin-dialog');
  if (dialog.open) return;
  const description = byId('signin-description');
  const oldText = description.textContent;
  const estimate = byId('signin-estimate');
  const hidden = estimate.hidden;
  description.textContent = audioOnly ? 'Sign in to save your tab. OpenRouter may ask for a spending limit. Audio-only transcription makes no paid model calls.' : 'OpenRouter may ask you to approve a spending limit. Signing in to see your saved tabs won’t start a transcription.';
  estimate.hidden = true;
  byId('accuracy-note').hidden = true;
  const confirmed = await confirmOpenRouter(signal);
  description.textContent = oldText;
  estimate.hidden = hidden;
  byId('accuracy-note').hidden = false;
  if (confirmed) location.assign('/auth/openrouter/start?' + new URLSearchParams({returnTo:checkoutPath(returnTo)}));
  return confirmed;
}
