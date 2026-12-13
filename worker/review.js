import { OPENROUTER_APP_HEADERS, OPENROUTER_ORIGIN } from './openrouter.js';

const model = 'google/gemini-decision-1';

export class ReviewError extends Error {
  constructor(status, code) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function reviewId(input) {
  if (!input || Object.keys(input).length !== 2 || typeof input.songId !== 'string'
      || !/^[A-Za-z0-9_-]{11}$/.test(input.songId) || !Number.isSafeInteger(input.eventId) || input.eventId < 0) {
    throw new ReviewError(400, 'invalid_event');
  }
  return input.songId + ':' + input.eventId;
}

async function readJson(readAsset, path) {
  const response = await readAsset(path);
  if (!response.ok) throw new ReviewError(503, 'evidence_unavailable');
  return response.json();
}

async function readFrame(readAsset, path) {
  const response = await readAsset(path);
  if (!response.ok) throw new ReviewError(503, 'evidence_unavailable');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 4 || bytes.length > 512 * 1024 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new ReviewError(503, 'evidence_unavailable');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return {type:'image_url', image_url:{url:'data:image/jpeg;base64,' + btoa(binary)}};
}

export async function reviewEvent(input, key, readAsset, fetchImpl = fetch) {
  reviewId(input);
  const {songId, eventId} = input;
  const songs = await readJson(readAsset, '/data/songs.json');
  const song = songs.find(item => item.id === songId);
  if (!song) throw new ReviewError(404, 'unknown_event');
  const frameFolder = '/review-frames/' + songId;
  const [score, votes, indices] = await Promise.all([
    readJson(readAsset, song.data + '/score.json'),
    readJson(readAsset, song.data + '/decisions.json'),
    readJson(readAsset, frameFolder + '/index.json'),
  ]);
  const event = score.events.find(row => row.id === eventId);
  const choices = votes.results.find(row => row.id === eventId)?.candidates;
  if (!event || !choices) throw new ReviewError(404, 'unknown_event');
  const frames = indices[eventId];
  if (!Array.isArray(frames) || frames.length !== 3 || !frames.every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new ReviewError(503, 'evidence_unavailable');
  }
  const images = await Promise.all(frames.map(n => readFrame(readAsset, frameFolder + '/' + n + '.jpg')));
  const pitches = event.notes.map(note => note.pitch).join(', ');
  const body = {
    model,
    state:[
      'Three frames of the same guitar performance in time order: just before the attack, at the attack, and just after. Inspect both hands at the middle frame. String 1 is the highest string. Choose unclear if the exact fingering cannot be seen.',
      ...images,
    ],
    questions:{fingering:{type:'choice',
      instructions:'Which fingering produces the newly attacked MIDI pitches ' + pitches + ' at ' + event.time + ' seconds? '
        + Object.entries(choices).map(([label, description]) => label + ' = ' + description).join(' | '),
      criteria:Object.fromEntries(Object.keys(choices).map(label => [label, null])),
    }},
  };
  let response;
  try {
    response = await fetchImpl(OPENROUTER_ORIGIN + '/api/alpha/decisions', {
      method:'POST', headers:{...OPENROUTER_APP_HEADERS, Authorization:'Bearer ' + key, 'Content-Type':'application/json'},
      body:JSON.stringify(body), redirect:'manual', signal:AbortSignal.timeout(180_000),
    });
  } catch {
    throw new ReviewError(502, 'provider_unavailable');
  }
  if (response.status === 401) throw new ReviewError(401, 'not_connected');
  if (response.status === 402) throw new ReviewError(402, 'insufficient_credits');
  if (response.status === 429) throw new ReviewError(429, 'rate_limited');
  if (!response.ok) throw new ReviewError(502, 'provider_unavailable');
  const result = await response.json().catch(() => ({}));
  const answer = result.answers?.fingering;
  const probs = answer?.probabilities;
  if (!answer || !Object.hasOwn(choices, answer.choice) || !probs
      || Object.keys(probs).length !== Object.keys(choices).length
      || !Object.keys(choices).every(k => Number.isFinite(probs[k]) && probs[k] >= 0 && probs[k] <= 1)
      || Math.abs(Object.values(probs).reduce((total, p) => total + p, 0) - 1) > .002
      || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
    throw new ReviewError(502, 'invalid_decision');
  }
  return {choice:answer.choice, confidence:answer.confidence, probabilities:probs, model:result.model || model,
    costUsd:Number.isFinite(result.usage?.cost) ? result.usage.cost : null, cached:false};
}
