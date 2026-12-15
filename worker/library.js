// Only a trusted Worker session supplies the owner. All browser lookups include it.
const mime = {
  'score.json':'application/json', 'decisions.json':'application/json', 'generation-cost.json':'application/json',
  'performance.mp4':'video/mp4', 'poster.jpg':'image/jpeg', 'tab.txt':'text/plain; charset=utf-8',
  'tab.gp5':'application/octet-stream', 'performance.mid':'audio/midi',
};
const privateHeaders = {'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'};
const minute = 60_000;

function fromRow(row) {
  if (!row) return null;
  return {...JSON.parse(row.details), id:row.id, owner:row.owner, runnerId:row.runner_id,
    videoId:row.video_id, mode:row.mode, startSeconds:row.start_seconds, secondaryBudgetUsd:row.secondary_budget_usd ?? undefined,
    secondaryReviewMode:row.secondary_review_mode, primaryReviewEnabled:row.primary_review_enabled !== 0, revision:row.revision,
    status:row.status, createdAt:row.created_at, archivePrefix:row.archive_prefix,
    archivedRevision:row.archived_revision, archiveDetails:row.archive_details && JSON.parse(row.archive_details)};
}

function publicJob(record) {
  const {id, videoId, mode, startSeconds, secondaryBudgetUsd, secondaryReviewMode, primaryReviewEnabled, reviewEngine, audioSource, status, title, artist, stage, error, reviewCoverage, retryable} = record;
  return {id, videoId, mode, startSeconds, secondaryBudgetUsd, secondaryReviewMode, primaryReviewEnabled, reviewEngine, audioSource, status, title, artist, stage, error, reviewCoverage, retryable:retryable === true};
}

export async function getJob(env, owner, id) {
  return fromRow(await env.LIBRARY.prepare('SELECT * FROM library_jobs WHERE owner=? AND id=?').bind(owner,id).first());
}

export async function reserveJob(env, owner, id, spec) {
  const now = Date.now();
  await env.LIBRARY.prepare(`INSERT INTO library_jobs (owner,id,runner_id,video_id,mode,start_seconds,secondary_budget_usd,secondary_review_mode,primary_review_enabled,created_at,next_check,details)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING`)
    .bind(owner,id,spec.runnerId || crypto.randomUUID(),spec.videoId,spec.mode,spec.startSeconds,spec.secondaryBudgetUsd ?? null,
      spec.secondaryReviewMode ?? 'full',spec.primaryReviewEnabled === false ? 0 : 1,now,now,JSON.stringify({requestedSecondaryBudgetUsd:spec.requestedSecondaryBudgetUsd,reviewEngine:spec.reviewEngine,audioSource:spec.audioSource})).run();
  return getJob(env, owner, id);
}

export async function listJobs(env, owner) {
  const {results} = await env.LIBRARY.prepare('SELECT * FROM library_jobs WHERE owner=? ORDER BY created_at DESC,id')
    .bind(owner).all();
  return results.map(row => {
    const record = fromRow(row);
    return publicJob(record.status === 'failed' && record.archivePrefix
      ? {...record,...record.archiveDetails,status:'ready'} : record);
  });
}

const phases = new Set(['media','detection','review','export','complete','unknown']);
const reasons = new Set([
  'ok','reviews_disabled','still_picture','source_unavailable','source_delivery_failed','no_notes','basic_pitch_unavailable','guitar_separation_unavailable',
  'generation_failed','runner_restart','invalid_astra_tab','invalid_model_output','provider_http',
  'provider_connection','review_interrupted','payment_required','key_limit','account_balance','in_flight_budget',
  'request_estimate','insufficient_credit_unspecified','missing_price','unmatched_charges','allowance',
]);

// Keep only bounded categories and numbers. Runner messages, URLs and identifiers
// must never become diagnostics, even on an older or mismatched runner release.
function diagnosticsFor({status, diagnostics}) {
  if (!['failed','ready'].includes(status) || !diagnostics) return;
  const {phase,reason,detector,knownUsd} = diagnostics;
  if (!phases.has(phase) || !reasons.has(reason)) return;
  const saved = {phase,reason};
  if (detector === 'GAPS' || detector === 'Basic Pitch') saved.detector = detector;
  for (const key of ['attempts','receipts','unpriced']) {
    if (Number.isSafeInteger(diagnostics[key]) && diagnostics[key] >= 0) saved[key] = diagnostics[key];
  }
  if (Number.isFinite(knownUsd) && knownUsd >= 0) saved.knownUsd = knownUsd;
  return saved;
}

function jobDetails(summary, requestedSecondaryBudgetUsd, diagnostics) {
  const {title, artist, stage, error, reviewCoverage, retryable} = summary;
  return JSON.stringify({title, artist, stage, error, reviewCoverage, retryable:retryable === true, requestedSecondaryBudgetUsd, reviewEngine:summary.reviewEngine, audioSource:summary.audioSource, diagnostics});
}

// The caller captures revision before contacting the runner. A reply from an
// older request cannot change the state of a newly acknowledged retry.
export async function observeJob(env, owner, id, summary, {revision, resume=false} = {}) {
  const status = summary.status;
  if (!['queued','processing','ready','failed'].includes(status)) throw new Error('Invalid job status');
  if (revision === undefined) {
    const record = await getJob(env, owner, id);
    if (!record) return;
    revision = record.revision;
  }
  const details = jobDetails(summary, undefined, diagnosticsFor(summary));
  if (resume) {
    await env.LIBRARY.prepare(`UPDATE library_jobs SET status=?,
      details=json_patch(json_remove(details,'$.error','$.stage','$.missingRunner','$.diagnostics'),?),revision=revision+1,
      next_check=?,lease=NULL,lease_until=0 WHERE owner=? AND id=? AND revision=?`)
      .bind(status,details,status === 'failed' ? null : Date.now(),owner,id,revision).run();
    return;
  }
  // Status checks may finish out of order. Processing cannot regress to queued,
  // and an ordinary repeat submission cannot reopen a terminal revision.
  await env.LIBRARY.prepare(`UPDATE library_jobs SET status=?,
    details=json_patch(json_remove(details,'$.missingRunner','$.error'),?),
    next_check=CASE WHEN ?='failed' THEN NULL ELSE coalesce(next_check,?) END
    WHERE owner=? AND id=? AND revision=?
    AND (status IN ('queued','processing') OR json_extract(details,'$.missingRunner')=1)
    AND NOT (status='processing' AND ?='queued')
    AND (status<>? OR details<>json_patch(json_remove(details,'$.missingRunner','$.error'),?))`)
    .bind(status,details,status,Date.now(),owner,id,revision,status,status,details).run();
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const first = match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
  const last = match[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1;
  return Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 0 && first <= last
    ? {offset:first, length:last-first+1} : null;
}

export async function archivedResponse(env, record, request, route) {
  if (!record || request.method === 'POST') return null;
  if (!route.file) {
    if (record.status === 'failed' && !record.archivePrefix) return Response.json(publicJob(record), {headers:privateHeaders});
    if (!record.archivePrefix || (record.archivedRevision !== record.revision && record.status !== 'failed')) return null;
    const restored = {...record,...record.archiveDetails,status:'ready'};
    return Response.json(publicJob(restored), {headers:privateHeaders});
  }
  if (!record.archivePrefix || !Object.hasOwn(mime,route.file)) return null;
  // Keep the prior playable score during a retry. As soon as the runner
  // finishes, use its revised files until the new archive is ready.
  if (record.status === 'ready' && record.archivedRevision !== record.revision) return null;
  const key = record.archivePrefix + '/' + route.file;
  const range = request.headers.get('range');
  const head = range !== null || request.method === 'HEAD';
  let object = head ? await env.ARTIFACTS.head(key) : await env.ARTIFACTS.get(key);
  if (!object) return null;
  const size = object.size;
  let part;
  const headers = new Headers({...privateHeaders,'Content-Type':mime[route.file], 'Accept-Ranges':'bytes'});
  if (range !== null) {
    part = byteRange(range,size);
    if (!part) {
      headers.set('Content-Range','bytes */' + size);
      return new Response(null,{status:416,headers});
    }
    headers.set('Content-Range','bytes ' + part.offset + '-' + (part.offset+part.length-1) + '/' + size);
    if (request.method !== 'HEAD') object = await env.ARTIFACTS.get(key,{range:part});
    if (!object) return null;
  }
  headers.set('Content-Length',String(part?.length ?? size));
  headers.set('ETag',object.httpEtag);
  return new Response(request.method === 'HEAD' ? null : object.body,{status:part ? 206 : 200, headers});
}

function runnerRequest(env, fetchImpl, record, file) {
  const suffix = file ? '/' + file : '';
  return fetchImpl(new URL('/jobs/' + record.runnerId + suffix, env.RUNNER_ORIGIN).href, {
    redirect:'manual', headers:{Authorization:'Bearer ' + env.RUNNER_SECRET, 'Accept-Encoding':'identity'},
    signal:AbortSignal.timeout(file ? 8 * minute : 20_000),
  });
}

async function removeGarbage(env, now) {
  const {results} = await env.LIBRARY.prepare('SELECT prefix FROM library_archive_gc WHERE collect_after<=? ORDER BY collect_after LIMIT 4')
    .bind(now).all();
  for (const {prefix} of results) {
    await env.ARTIFACTS.delete(Object.keys(mime).map(file => prefix + '/' + file));
    await env.LIBRARY.prepare('DELETE FROM library_archive_gc WHERE prefix=?').bind(prefix).run();
  }
}

async function archiveReady(env, record, summary, lease, fetchImpl) {
  const db = env.LIBRARY;
  const prefix = 'jobs/' + record.runnerId + '/' + lease;
  const gcTime = Date.now() + 24 * 60 * minute;
  await db.prepare('INSERT INTO library_archive_gc (prefix,collect_after) VALUES (?,?)').bind(prefix,gcTime).run();
  for (const [file, contentType] of Object.entries(mime)) {
    const response = await runnerRequest(env,fetchImpl,record,file);
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error('Runner artifact unavailable');
    }
    const saved = await env.ARTIFACTS.put(prefix + '/' + file, response.body, {httpMetadata:{contentType}});
    const expected = response.headers.get('content-length');
    if (!saved || !saved.size || (expected !== null && saved.size !== Number(expected))) throw new Error('Incomplete artifact');
  }
  // A retry can publish while the previous version is being copied. Confirm
  // the source is still ready, then atomically switch all eight files together.
  const confirmation = await runnerRequest(env,fetchImpl,record);
  if (!confirmation.ok) { await confirmation.body?.cancel(); throw new Error('Runner busy'); }
  const final = await confirmation.json();
  if (final.status !== 'ready' || jobDetails(final) !== jobDetails(summary)) return;
  const details = jobDetails(final);
  // Diagnostics are private metadata and do not determine artifact identity.
  const diagnostics = diagnosticsFor(final) ?? diagnosticsFor(summary) ?? diagnosticsFor(record);
  const claim = 'owner=? AND id=? AND revision=? AND lease=?';
  const args = [record.owner,record.id,record.revision,lease];
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO library_archive_gc (prefix,collect_after)
      SELECT archive_prefix,? FROM library_jobs WHERE ${claim} AND archive_prefix IS NOT NULL`).bind(gcTime,...args),
    db.prepare(`DELETE FROM library_archive_gc WHERE prefix=? AND EXISTS (SELECT 1 FROM library_jobs WHERE ${claim})`).bind(prefix,...args),
    db.prepare(`UPDATE library_jobs SET archive_prefix=?,archive_details=?,archived_revision=revision,
      status='ready',details=?,next_check=NULL,lease=NULL,lease_until=0 WHERE ${claim}`).bind(prefix,details,jobDetails({...final,reviewEngine:record.reviewEngine,audioSource:record.audioSource},record.requestedSecondaryBudgetUsd,diagnostics),...args),
  ]);
}

async function reconcile(env, record, now, fetchImpl) {
  const lease = crypto.randomUUID();
  const claim = await env.LIBRARY.prepare(`UPDATE library_jobs SET lease=?,lease_until=?
    WHERE owner=? AND id=? AND revision=? AND next_check<=? AND lease_until<=?`)
    .bind(lease,now+12*minute,record.owner,record.id,record.revision,now,now).run();
  if (!claim.meta.changes) return;
  try {
    const response = await runnerRequest(env,fetchImpl,record);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 && now - record.createdAt > 10*minute) {
        await env.LIBRARY.prepare(`UPDATE library_jobs SET status='failed',details=?,next_check=NULL
          WHERE owner=? AND id=? AND lease=?`)
          .bind(JSON.stringify({requestedSecondaryBudgetUsd:record.requestedSecondaryBudgetUsd,reviewEngine:record.reviewEngine,audioSource:record.audioSource,missingRunner:true,error:'The recording is unavailable on the media server.'}),record.owner,record.id,lease).run();
      }
      return;
    }
    const summary = await response.json();
    await observeJob(env,record.owner,record.id,summary,{revision:record.revision});
    if (summary.status === 'ready') await archiveReady(env,record,summary,lease,fetchImpl);
  } finally {
    await env.LIBRARY.prepare(`UPDATE library_jobs SET next_check=CASE WHEN next_check IS NULL THEN NULL ELSE ? END,
      lease=NULL,lease_until=0 WHERE owner=? AND id=? AND lease=?`)
      .bind(Date.now()+minute,record.owner,record.id,lease).run();
  }
}

export async function archivePending(env, fetchImpl = fetch) {
  const now = Date.now();
  await removeGarbage(env,now);
  const {results} = await env.LIBRARY.prepare(`SELECT * FROM library_jobs WHERE next_check<=? AND lease_until<=?
    ORDER BY next_check LIMIT 2`).bind(now,now).all();
  const attempts = await Promise.allSettled(results.map(row => reconcile(env,fromRow(row),now,fetchImpl)));
  if (attempts.some(a => a.status === 'rejected')) throw new Error('Artifact sync will retry');
}
