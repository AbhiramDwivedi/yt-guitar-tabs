const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const files = new Map([
  ['draft.json','application/json'], ['score.json','application/json'], ['decisions.json','application/json'], ['generation-cost.json','application/json'],
  ['performance.mp4','video/mp4'], ['poster.jpg','image/jpeg'], ['tab.txt','text/plain; charset=utf-8'],
  ['tab.gp5','application/octet-stream'], ['performance.mid','audio/midi'],
]);
const privateHeaders = {'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'};
const reply = (data, status = 200) => Response.json(data, {status, headers:privateHeaders});

export async function videoDuration(url, {runnerOrigin, runnerSecret, fetchImpl = fetch}) {
  const id = url.searchParams.get('id');
  if (url.searchParams.size !== 1 || id?.length !== 11 || !/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return reply({error:'invalid_video_id'}, 400);
  }
  const unavailable = () => reply({error:'duration_unavailable'}, 503);
  if (!runnerOrigin || !runnerSecret) return unavailable();
  try {
    const response = await fetchImpl(new URL('/video-duration/' + id, runnerOrigin).href, {
      headers:{Authorization:'Bearer ' + runnerSecret}, redirect:'manual', signal:AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      if (response.status === 422) {
        const problem = await response.json().catch(() => null);
        return problem?.error === 'source_unavailable'
          ? reply({error:'source_unavailable'}, 422)
          : unavailable();
      }
      await response.body?.cancel();
      return response.status === 429 ? reply({error:'runner_busy'}, 429) : unavailable();
    }
    const {durationSeconds, runtime, engineRevision} = await response.json();
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return unavailable();
    return Response.json({durationSeconds}, {headers:{'Cache-Control':'public, max-age=3600','X-Content-Type-Options':'nosniff',
      ...(runtime === 'cloudflare-container' && {'X-Transcription-Runtime':runtime}),
      ...(/^[0-9a-f]{64}$/.test(engineRevision) && {'X-Transcription-Revision':engineRevision})}});
  } catch { return unavailable(); }
}

export function generationRoute(path) {
  if (path === '/api/generations') return {method:'POST'};
  const [prefix, api, group, id, file, ...rest] = path.split('/');
  if (prefix || api !== 'api' || group !== 'generations' || !uuid.test(id) || rest.length) return null;
  if (file !== undefined && !files.has(file)) return null;
  return {method:'GET', id, file};
}

function valid(spec) {
  return spec && typeof spec === 'object' && Object.keys(spec).every(key => ['requestId','videoId','mode','startSeconds','resumeReviews','secondaryBudgetUsd','secondaryReviewMode','primaryReviewEnabled','reviewEngine','audioSource'].includes(key)) &&
    // A full song needs a review path that reads the separated guitar stem: Astra or audio only.
    (spec.audioSource === undefined || (spec.audioSource === 'mix' && (spec.reviewEngine === 'astra' || spec.primaryReviewEnabled === false))) &&
    (spec.reviewEngine === undefined || (spec.reviewEngine === 'astra' && spec.primaryReviewEnabled === true && (spec.secondaryBudgetUsd ?? 0) === 0)) &&
    (spec.primaryReviewEnabled === undefined || typeof spec.primaryReviewEnabled === 'boolean') &&
    (spec.primaryReviewEnabled !== false || (spec.secondaryBudgetUsd ?? 0) === 0) &&
    (spec.secondaryBudgetUsd === undefined || (Number.isFinite(spec.secondaryBudgetUsd) && spec.secondaryBudgetUsd >= 0)) &&
    (spec.secondaryReviewMode === undefined || ['full','sampled'].includes(spec.secondaryReviewMode)) &&
    (spec.resumeReviews === undefined || spec.resumeReviews === true) &&
    uuid.test(spec.requestId) && typeof spec.videoId === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(spec.videoId) &&
    ['preview','full'].includes(spec.mode) && Number.isFinite(spec.startSeconds) && spec.startSeconds >= 0;
}

// Both servers look up the private runner job through the current browser session.
// The browser's request ID provides idempotency and never functions as a bearer credential.
export async function generation(request, {route, get, reserve, openKey, runnerOrigin, runnerSecret, archived, observe, canSpend = true, fetchImpl = fetch}) {
  const creating = route.method === 'POST';
  let record;
  let resumeReviews = false;
  let id = route.id;
  if (creating) {
    const input = await request.json().catch(() => null);
    if (!valid(input)) return reply({error:'invalid_generation'}, 400);
    const {requestId, videoId, mode, startSeconds, secondaryBudgetUsd, secondaryReviewMode, primaryReviewEnabled, reviewEngine, audioSource} = input;
    // Expired grants can still identify the owner of a read-only legacy replay.
    if (!canSpend && primaryReviewEnabled !== false) {
      record = await get(requestId);
      if (!record || record.secondaryBudgetUsd === 0) return reply({error:'not_connected'}, 401);
    }
    id = requestId;
    resumeReviews = input.resumeReviews === true;
    record ??= resumeReviews ? await get(id) : await reserve(id, {
      runnerId:crypto.randomUUID(), videoId, mode, startSeconds, secondaryBudgetUsd:0, ...(reviewEngine && {reviewEngine}), ...(audioSource && {audioSource}),
      requestedSecondaryBudgetUsd:secondaryBudgetUsd ?? 0, secondaryReviewMode:secondaryReviewMode ?? 'full', primaryReviewEnabled:primaryReviewEnabled ?? true,
    });
    if (!record) return reply({error:'job_not_found'}, 404);
    if (record.reviewEngine !== reviewEngine || record.audioSource !== audioSource || record.videoId !== videoId || record.mode !== mode || record.startSeconds !== startSeconds ||
        (primaryReviewEnabled !== undefined && primaryReviewEnabled !== (record.primaryReviewEnabled ?? true)) ||
        (secondaryBudgetUsd !== undefined && record.secondaryBudgetUsd !== secondaryBudgetUsd && record.requestedSecondaryBudgetUsd !== secondaryBudgetUsd) ||
        (secondaryReviewMode !== undefined && secondaryReviewMode !== (record.secondaryReviewMode ?? 'full'))) {
      return reply({error:'conflicting_request'}, 409);
    }
  } else {
    record = await get(id);
    if (!record) return reply({error:'job_not_found'}, 404);
  }
  // Only zero-budget jobs may start or resume. A legacy replay reads the pinned runner or its archive.
  const submitToRunner = creating && record.secondaryBudgetUsd === 0 && (resumeReviews || record.requestedSecondaryBudgetUsd !== undefined);
  const repeatPublication = creating && (!resumeReviews || !submitToRunner) && record.archivePrefix && ['ready','failed'].includes(record.status);
  if (archived && (!creating || repeatPublication)) {
    const saved = await archived(record, creating ? new Request(request.url) : request, route);
    if (saved) return creating ? new Response(saved.body, {status:202, headers:saved.headers}) : saved;
  }
  if (!runnerOrigin || !runnerSecret) return reply({error:'generation_unavailable'}, 503);
  const {runnerId,videoId,mode,startSeconds,secondaryBudgetUsd,secondaryReviewMode='full',primaryReviewEnabled=true,reviewEngine,audioSource} = record;
  const path = submitToRunner ? '/jobs' : '/jobs/' + runnerId + (route.file ? '/' + route.file : '');
  const headers = {Authorization:'Bearer ' + runnerSecret};
  const options = {method:submitToRunner ? 'POST' : 'GET', headers, redirect:'manual'};
  if (submitToRunner) {
    headers['Content-Type'] = 'application/json';
    if (resumeReviews && record.status === 'ready') headers['X-Runner-Expected-State'] = 'ready';
    options.body = JSON.stringify({id:runnerId, videoId, startSeconds, mode, secondaryBudgetUsd, secondaryReviewMode, ...(reviewEngine && {reviewEngine}), ...(audioSource && {audioSource}), ...(resumeReviews && {resumeReviews:true}), ...(primaryReviewEnabled ? {apiKey:await openKey()} : {primaryReviewEnabled:false})});
  } else if (route.file && request.headers.has('range')) {
    headers.Range = request.headers.get('range');
  }
  let result;
  try { result = await fetchImpl(new URL(path, runnerOrigin).href, options); }
  catch { return reply({error:'generation_unavailable'}, 503); }
  if (!result.ok) {
    if (result.status === 416) return new Response(null,{status:416,headers:{...privateHeaders,'Content-Range':result.headers.get('content-range') || 'bytes */0'}});
    await result.body?.cancel();
    if (result.status === 404) return reply({error:'job_not_found'}, 404);
    if (result.status === 409) return reply({error:'conflicting_request'}, 409);
    if (result.status === 429) return reply({error:'runner_busy'}, 429);
    return reply({error:'generation_unavailable'}, 503);
  }
  if (route.file) {
    const out = new Headers(privateHeaders);
    out.set('Content-Type', files.get(route.file));
    for (const name of ['content-length','accept-ranges','content-range']) {
      if (result.headers.has(name)) out.set(name, result.headers.get(name));
    }
    if (request.method === 'HEAD') await result.body?.cancel();
    return new Response(request.method === 'HEAD' ? null : result.body, {status:result.status, headers:out});
  }
  const data = await result.json();
  if (!['queued','processing','ready','failed'].includes(data.status)) return reply({error:'generation_unavailable'}, 503);
  const summary = {id,videoId,mode,startSeconds,secondaryBudgetUsd,secondaryReviewMode,primaryReviewEnabled,reviewEngine,audioSource,status:data.status,stage:data.stage,error:data.error,title:data.title,
    artist:data.artist,reviewCoverage:data.reviewCoverage,retryable:data.retryable === true};
  const restarted = creating && record.status === 'failed' && record.retryable &&
    ['queued','processing','ready'].includes(summary.status);
  // The library may retain private diagnostics. Keep the browser response unchanged.
  if (observe) await observe(record, {...summary, diagnostics:data.diagnostics}, submitToRunner && (resumeReviews || restarted));
  return reply(summary, creating ? 202 : 200);
}
