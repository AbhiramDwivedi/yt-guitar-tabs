import { entryDirectory, nocturneRedirect } from './nocturne-route.js';
import {previewStudy, renderSharePage} from '../public/share.js';
import { DurableObject } from 'cloudflare:workers';
import { reviewEvent, reviewId, ReviewError } from './review.js';
import { OPENROUTER_APP_HEADERS, OPENROUTER_APP_TITLE, OPENROUTER_ORIGIN } from './openrouter.js';

import { generation, generationRoute, videoDuration } from './generation.js';
import { getJob, reserveJob, listJobs, archivedResponse, observeJob, archivePending } from './library.js';
import { serveMedia } from './media.js';
import { runnerFetch } from './runner.js';
export { TranscriptionRunner } from './runner.js';

const minute = 60_000;
const accountLifetime = 30 * 24 * 60 * minute;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const authCookie = origin => origin.startsWith('https:') ? '__Host-tabSession' : 'tabSession';
const encode = bytes => btoa(String.fromCharCode(...bytes));
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const url64 = bytes => encode(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const random = () => url64(crypto.getRandomValues(new Uint8Array(32)));
const hash = async value => url64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));

function headers(extra = {}) {
  return {'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff', ...extra};
}
function json(value, status = 200) {
  return Response.json(value, {status, headers:headers()});
}
function redirect(location) {
  return new Response(null, {status:303, headers:headers({Location:location})});
}
function cookie(response, origin, value, persistent = false) {
  const policy = '; Path=/; HttpOnly; SameSite=Lax' + (origin.startsWith('https:') ? '; Secure' : '');
  response.headers.set('Set-Cookie', authCookie(origin) + '=' + value + policy + (value ? (persistent ? '; Max-Age=' + accountLifetime / 1000 : '') : '; Max-Age=0'));
  return response;
}
function playerPath(value, origin) {
  if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  const parsed = new URL(value, origin);
  if (parsed.origin !== origin || parsed.pathname.startsWith('//') || /^\/(auth|api)\//.test(parsed.pathname)) return '/';
  parsed.searchParams.delete('connection');
  return parsed.pathname + parsed.search + parsed.hash;
}
function back(origin, path, reason) {
  const page = new URL(path || '/', origin);
  if (reason) page.searchParams.set('connection', reason);
  return redirect(page.pathname + page.search + page.hash);
}
async function readInput(request, isReview) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ReviewError(415, 'invalid_event');
  }
  if (Number(request.headers.get('content-length')) > 1024) throw new ReviewError(413, 'invalid_event');
  const reader = request.body?.getReader();
  if (!reader) throw new ReviewError(400, 'invalid_event');
  const bytes = new Uint8Array(1024);
  let offset = 0;
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    if (offset + value.length > bytes.length) {
      await reader.cancel();
      throw new ReviewError(413, 'invalid_event');
    }
    bytes.set(value, offset);
    offset += value.length;
  }
  let input;
  try { input = JSON.parse(decoder.decode(bytes.subarray(0, offset))); }
  catch { throw new ReviewError(400, 'invalid_event'); }
  if (isReview) reviewId(input);
  return JSON.stringify(input);
}

const routes = new Map([
  ['/auth/openrouter/start', 'GET'], ['/auth/callback', 'GET'], ['/auth/disconnect', 'POST'],
  ['/api/saved', 'GET'], ['/api/library', 'GET'], ['/api/video-duration', 'GET'], ['/api/connection', 'GET'], ['/api/review', 'POST'],
]);

// These are the complete set of rejected create responses. Polls and artifact
// reads never enter the submission counters.
const rejected = new Map([
  [400,'submit_invalid'],[413,'submit_invalid'],[415,'submit_invalid'],
  [401,'submit_not_connected'],[403,'submit_origin'],[404,'submit_job_not_found'],
  [409,'submit_conflicting_request'],[429,'submit_runner_busy'],[503,'submit_unavailable'],
]);
const events = new Set([
  ...rejected.values(),'submit_rejected','duration_runner_busy','duration_unavailable','duration_source_unavailable',
  'auth_start','auth_start_error','auth_success','auth_denied','auth_callback_error','auth_session_missing',
]);

function count(env, ctx, event) {
  if (!events.has(event)) return;
  const hour = Math.floor(Date.now() / 3600000) * 3600000;
  try {
    ctx.waitUntil(env.LIBRARY.prepare(`INSERT INTO transcription_events(hour,event,count) VALUES (?,?,1)
      ON CONFLICT(hour,event) DO UPDATE SET count=count+1`).bind(hour,event).run().catch(() => {}));
  } catch { /* Metrics must never prevent a redirect or job response. */ }
}

async function dispatch(request, env, ctx, url) {
  const destination = nocturneRedirect(url, request.method);
  if (destination) return redirect(destination);
  const directory = entryDirectory(url, request.method);
  if (directory) {
    const readAsset = path => env.ASSETS.fetch(new Request(new URL(path,url)));
    const [page, catalog, study] = await Promise.all([
      readAsset(directory), readAsset('/data/songs.json'), previewStudy(url, readAsset),
    ]);
    if (!page.ok) return page;
    const songs = catalog.ok ? await catalog.json() : [];
    const html = renderSharePage(await page.text(), url, songs, study);
    return new Response(request.method === 'HEAD' ? null : html, {headers:{
      'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
    }});
  }
  if (!url.pathname.startsWith('/api/') && url.pathname.endsWith('.mp4') && ['GET','HEAD'].includes(request.method)) return serveMedia(request, env.ASSETS);
  if (!/^\/(auth|api)\//.test(url.pathname)) return env.ASSETS.fetch(request);
  if (env.PUBLIC_ORIGIN && url.origin !== env.PUBLIC_ORIGIN) return json({error:'unknown_host'}, 421);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return json({error:'https_required'}, 400);
  const job = generationRoute(url.pathname);
  const save = url.pathname === '/api/saved' && request.method === 'POST';
  const method = save ? 'POST' : job?.method ?? routes.get(url.pathname);
  if (!method) return json({error:'unknown_route'}, 404);
  if (method !== request.method && !(job?.file && request.method === 'HEAD')) return json({error:'method'}, 405);
  if (method === 'POST' && request.headers.get('origin') !== url.origin) return json({error:'origin'}, 403);

  if (url.pathname === '/api/video-duration') {
    return videoDuration(url, {runnerOrigin:env.RUNNER_ORIGIN, runnerSecret:env.RUNNER_SECRET, fetchImpl:runnerFetch(env)});
  }

  let id;
  let secret;
  const name = authCookie(url.origin);
  const value = request.headers.get('cookie')?.split(';').map(v => v.trim()).find(v => v.startsWith(name + '='))?.slice(name.length + 1);
  if (value && /^[0-9a-f]{64}\.[a-zA-Z0-9_-]{43}$/.test(value)) {
    const [objectId, supplied] = value.split('.');
    try { id = env.SESSIONS.idFromString(objectId); secret = supplied; } catch { /* Invalid namespace. */ }
  }
  const start = url.pathname === '/auth/openrouter/start';
  const disconnect = url.pathname === '/auth/disconnect';
  if (!id && !start) {
    if (url.pathname === '/api/saved' && !save) return json({signedIn:false, shares:[]});
    if (url.pathname === '/api/library') return json({scope:'signed-out', jobs:[]});
    if (url.pathname === '/api/connection' || disconnect) return json({connected:false});
    if (url.pathname === '/auth/callback') {
      count(env, ctx, 'auth_session_missing');
      return back(url.origin, '/', 'error');
    }
    return json({error:'not_connected'}, 401);
  }
  const review = url.pathname === '/api/review';
  const body = save || review || job?.method === 'POST' ? await readInput(request, review) : undefined;
  const call = (objectId, token, fresh = false) => env.SESSIONS.get(objectId).fetch(new Request(url, {
    method:request.method, body, redirect:'manual', headers:{...(request.headers.has('range') && {range:request.headers.get('range')}), 'X-Session-Secret':token, 'X-Session-New':fresh ? 'yes' : 'no'},
  }));
  if (id) {
    const result = await call(id, secret);
    if (!start || result.status !== 410) return result;
  }
  return call(env.SESSIONS.newUniqueId(), random(), true);
}

export default {
  async scheduled(_event, env) { await archivePending(env, runnerFetch(env)); },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;
    try { response = await dispatch(request, env, ctx, url); }
    catch (error) {
      response = error instanceof ReviewError ? json({error:error.code}, error.status) : json({error:'unavailable'}, 503);
    }
    if (response.status >= 400) {
      if (url.pathname === '/api/generations' && request.method === 'POST') {
        count(env, ctx, rejected.get(response.status) ?? 'submit_rejected');
      } else if (request.method === 'GET') {
        if (url.pathname === '/auth/openrouter/start') count(env, ctx, 'auth_start_error');
        if (url.pathname === '/auth/callback') count(env, ctx, 'auth_callback_error');
        if (url.pathname === '/api/video-duration' && response.status === 429) count(env, ctx, 'duration_runner_busy');
        if (url.pathname === '/api/video-duration' && response.status === 503) count(env, ctx, 'duration_unavailable');
        if (url.pathname === '/api/video-duration' && response.status === 422) count(env, ctx, 'duration_source_unavailable');
      }
    }
    if (url.pathname.startsWith('/studies/') || url.searchParams.has('share')) {
      response = new Response(response.body, response);
      response.headers.set('Referrer-Policy','no-referrer');
      response.headers.set('X-Robots-Tag','noindex');
    }
    return response;
  },
};

export class TabSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.inFlight = new Map();
  }

  encryptionKey() {
    this.cryptoKey ??= crypto.subtle.importKey('raw', decode(this.env.SESSION_ENCRYPTION_KEY), 'AES-GCM', false, ['encrypt','decrypt']);
    return this.cryptoKey;
  }

  async seal(value, origin) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = encoder.encode(this.ctx.id.toString() + ' ' + origin);
    const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData}, await this.encryptionKey(), encoder.encode(value));
    return {iv:encode(iv), ciphertext:encode(new Uint8Array(ciphertext))};
  }

  async open(sealed, origin) {
    const additionalData = encoder.encode(this.ctx.id.toString() + ' ' + origin);
    const plain = await crypto.subtle.decrypt({name:'AES-GCM', iv:decode(sealed.iv), additionalData},
      await this.encryptionKey(), decode(sealed.ciphertext));
    return decoder.decode(plain);
  }

  async clear() {
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
  }

  async alarm() {
    const session = await this.storage.get('session');
    const now = Date.now();
    if (!session || session.until <= now) return this.clear();
    if (session.sealed && session.grantUntil <= now) await this.expireGrant(session);
    const next = session.sealed && session.grantUntil > now ? Math.min(session.grantUntil,session.until) : session.until;
    await this.storage.setAlarm(next);
  }

  async start(url, secret, digest, session) {
    const returnTo = playerPath(url.searchParams.get('returnTo'), url.origin);
    const requested = url.searchParams.get('limit');
    const expiration = url.searchParams.get('expiration');
    if (expiration !== null && !['1-hour','1-day'].includes(expiration)) return json({error:'invalid_expiration'},400);
    if (requested !== null && (!/^\d{1,6}(?:\.\d{1,2})?$/.test(requested) || Number(requested) <= 0)) {
      return json({error:'invalid_limit'},400);
    }
    if (requested === null && session?.sealed && (session.grantUntil ?? session.until) > Date.now()) {
      return back(url.origin, returnTo);
    }
    // Keep the previous library session if reconnecting is canceled or fails.
    const previous = session && (session.owner || session.sealed) ? session : null;
    const grantExpiration = expiration ?? this.env.OPENROUTER_KEY_EXPIRATION ?? '1-hour';
    await this.encryptionKey(); // Check deployment configuration before a user consents.
    const verifier = random();
    const state = random();
    const until = Date.now() + 10 * minute;
    await this.storage.setAlarm(Math.min(previous?.until ?? until,previous?.grantUntil ?? Infinity));
    await this.storage.put('session', {...previous, origin:url.origin, digest, verifier, state, returnTo, grantHours:grantExpiration === '1-hour' ? 1 : 24, until:previous?.until ?? until, consentUntil:until,
      ...(previous && {owner:previous.owner})});
    const consent = new URL('/auth', OPENROUTER_ORIGIN);
    consent.search = new URLSearchParams({
      callback_url:url.origin + '/auth/callback', state, key_label:OPENROUTER_APP_TITLE,
      code_challenge:await hash(verifier), code_challenge_method:'S256',
      expiration:grantExpiration, limit:requested ?? this.env.OPENROUTER_KEY_LIMIT ?? '0.25',
    });
    count(this.env, this.ctx, 'auth_start');
    const response = redirect(consent.href);
    response.headers.set('Referrer-Policy', 'strict-origin');
    return cookie(response, url.origin, this.ctx.id + '.' + secret, Boolean(previous?.owner));
  }

  async exchange(url, digest) {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const pending = await this.storage.transaction(async tx => {
      const saved = await tx.get('session');
      if (!saved?.verifier || saved.digest !== digest || (saved.consentUntil ?? saved.until) <= Date.now()) return null;
      // OpenRouter omits state on denial. That path cannot exchange a grant.
      if (saved.state !== state && (code || state)) return null;
      const {verifier, state:expected, ...rest} = saved;
      await tx.put('session', rest);
      return saved;
    });
    if (!pending) {
      count(this.env, this.ctx, 'auth_callback_error');
      return back(url.origin, '/', 'error');
    }
    if (!code) {
      count(this.env, this.ctx, 'auth_denied');
      return back(url.origin, pending.returnTo, 'denied');
    }
    try {
      const resp = await this.upstream(OPENROUTER_ORIGIN + '/api/v1/auth/keys', {
        method:'POST', headers:{...OPENROUTER_APP_HEADERS, 'Content-Type':'application/json'}, redirect:'manual', signal:AbortSignal.timeout(20_000),
        body:JSON.stringify({code, code_verifier:pending.verifier, code_challenge_method:'S256'}),
      });
      if (!resp.ok) throw new Error('exchange');
      const {key, user_id:providerUser} = await resp.json();
      if (typeof key !== 'string' || !key) throw new Error('exchange');
      const rotated = random();
      const owner = typeof providerUser === 'string' && providerUser.trim() ? await hash('openrouter:' + providerUser) : null;
      const grantUntil = Date.now() + (pending.grantHours || 24) * 60 * minute;
      const renewed = {origin:url.origin, digest:await hash(rotated), sealed:await this.seal(key, url.origin), grantUntil,
        until:owner ? Date.now() + accountLifetime : grantUntil, ...(owner && {owner})};
      const written = await this.storage.transaction(async tx => {
        const active = await tx.get('session');
        if (!active || active.digest !== digest || active.verifier || active.until <= Date.now()) return false;
        await tx.put('session', renewed);
        return true;
      });
      if (!written) throw new Error('superseded');
      await this.storage.setAlarm(Math.min(renewed.until,grantUntil));
      count(this.env, this.ctx, 'auth_success');
      return cookie(back(url.origin, pending.returnTo), url.origin, this.ctx.id + '.' + rotated, Boolean(owner));
    } catch {
      count(this.env, this.ctx, 'auth_callback_error');
      return back(url.origin, pending.returnTo, 'error');
    }
  }

  upstream(url, options) { return fetch(url, options); }

  async expireGrant(session) {
    await this.storage.transaction(async tx => {
      const current = await tx.get('session');
      if (!current || current.digest !== session.digest) return;
      const {sealed, grantUntil, ...identity} = current;
      await tx.put('session', identity);
    });
  }

  async status(session) {
    try {
      const key = await this.open(session.sealed, session.origin);
      const resp = await this.upstream(OPENROUTER_ORIGIN + '/api/v1/key', {
        headers:{...OPENROUTER_APP_HEADERS, Authorization:'Bearer ' + key}, redirect:'manual', signal:AbortSignal.timeout(12_000),
      });
      if (resp.status === 401 || resp.status === 403) {
        await this.expireGrant(session);
        return json({connected:false, signedIn:Boolean(session.owner)});
      }
      if (!resp.ok) return json({error:'unavailable'}, 503);
      const {data} = await resp.json();
      if (!data || !Object.hasOwn(data, 'limit')) return json({error:'unavailable'}, 503);
      const expiresAt = data.expires_at || null;
      const grantExpiry = expiresAt ? Date.parse(expiresAt) : Infinity;
      const until = Math.min(session.grantUntil ?? session.until, grantExpiry);
      if (!Number.isFinite(until) || until <= Date.now()) {
        await this.expireGrant(session);
        return json({connected:false, signedIn:Boolean(session.owner)});
      }
      const active = await this.storage.transaction(async tx => {
        const saved = await tx.get('session');
        if (saved?.digest !== session.digest || !saved.sealed) return false;
        await tx.put('session', {...saved, grantUntil:until, until:saved.owner ? saved.until : until});
        return true;
      });
      if (!active) return json({connected:false});
      await this.storage.setAlarm(Math.min(until,session.until));
      return json({connected:true, signedIn:Boolean(session.owner), limit:data.limit, remaining:data.limit_remaining ?? null, expiresAt});
    } catch {
      return json({error:'unavailable'}, 503);
    }
  }

  async savedShares(request, owner) {
    if (!owner) return request.method === 'GET' ? json({signedIn:false, shares:[]}) : json({error:'not_connected'},401);
    const db = this.env.LIBRARY;
    if (request.method === 'POST') {
      const input = await request.json();
      if (typeof input?.share !== 'string' || !/^[a-f0-9]{32}$/.test(input.share) ||
          typeof input.saved !== 'boolean' || Object.keys(input).length !== 2) return json({error:'invalid_share'},400);
      const {share,saved} = input;
      if (saved) {
        const path = '/studies/' + share + '/song.json';
        const publication = await this.env.ASSETS.fetch(new Request(new URL(path, request.url)));
        if (!publication.ok) return json({error:'share_not_found'},404);
        const song = await publication.json().catch(() => null);
        if (!song || typeof song !== 'object' || Array.isArray(song)) return json({error:'share_not_found'},404);
        await db.prepare('INSERT INTO saved_shares(owner,share,saved_at) VALUES (?,?,?) ON CONFLICT(owner,share) DO NOTHING')
          .bind(owner,share,Date.now()).run();
      } else {
        await db.prepare('DELETE FROM saved_shares WHERE owner=? AND share=?').bind(owner,share).run();
      }
    }
    const {results} = await db.prepare('SELECT share FROM saved_shares WHERE owner=? ORDER BY saved_at DESC, share')
      .bind(owner).all();
    return json({signedIn:true, shares:results.map(row => row.share)});
  }

  async review(input, session) {
    // A new release may change the event's candidate fingerings or its video frames.
    const id = 'review:' + (this.env.WORKER_VERSION?.id || 'local') + ':' + reviewId(input);
    const cached = await this.storage.get(id);
    if (cached) return json({...cached, cached:true});
    if (this.inFlight.has(id)) return json({...await this.inFlight.get(id), cached:true});
    const run = (async () => {
      const key = await this.open(session.sealed, session.origin);
      const readAsset = path => this.env.ASSETS.fetch(new Request(new URL(path, session.origin)));
      const result = await reviewEvent(input, key, readAsset, (url, options) => this.upstream(url, options));
      await this.storage.transaction(async tx => {
        const saved = await tx.get('session');
        if (saved?.digest === session.digest && saved.until > Date.now()) await tx.put(id, result);
      });
      return result;
    })();
    this.inFlight.set(id, run);
    try { return json(await run); }
    finally { this.inFlight.delete(id); }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const secret = request.headers.get('X-Session-Secret');
    const digest = await hash(secret);
    const stored = await this.storage.get('session');
    const session = stored?.digest === digest && stored.origin === url.origin && stored.until > Date.now() ? stored : null;
    if (url.pathname === '/auth/openrouter/start') {
      const fresh = request.headers.get('X-Session-New') === 'yes' && !stored;
      if (!session && !fresh) return json({error:'expired'}, 410);
      return this.start(url, secret, digest, session);
    }
    if (url.pathname === '/auth/callback') {
      if (!session) {
        count(this.env, this.ctx, 'auth_session_missing');
        return back(url.origin, '/', 'error');
      }
      return this.exchange(url, digest);
    }
    if (url.pathname === '/auth/disconnect') {
      if (session) await this.clear();
      return cookie(json({connected:false}), url.origin, '');
    }
    if (url.pathname === '/api/saved') return this.savedShares(request,session?.owner);
    const canSpend = Boolean(session?.sealed && (session.grantUntil ?? session.until) > Date.now());
    if (url.pathname === '/api/connection') return canSpend ? this.status(session) : json({connected:false, signedIn:Boolean(session?.owner)});
    if (url.pathname === '/api/library') {
      if (session?.owner) return json({scope:'account', jobs:await listJobs(this.env, session.owner)});
      if (!canSpend) return json({scope:'signed-out', jobs:[]});
      const jobs = await this.storage.list({prefix:'job:'});
      return json({scope:'session', jobs:[...jobs].map(([key,r]) => ({id:key.slice(4),mode:r.mode,title:r.title,status:r.status,secondaryBudgetUsd:r.secondaryBudgetUsd, secondaryReviewMode:r.secondaryReviewMode ?? 'full',primaryReviewEnabled:r.primaryReviewEnabled ?? true,reviewEngine:r.reviewEngine,audioSource:r.audioSource,updated:r.updated}))
        .sort((a,b) => (b.updated || 0) - (a.updated || 0))});
    }
    const job = generationRoute(url.pathname);
    if (!session || (!canSpend && !(session.owner && job))) return json({error:'not_connected'}, 401);
    if (job) {
      return generation(request, {
        route:job, canSpend,
        get:id => session.owner ? getJob(this.env, session.owner, id) : this.storage.get('job:' + id),
        reserve:(id, candidate) => session.owner ? reserveJob(this.env, session.owner, id, candidate) : this.storage.transaction(async tx => {
          const key = 'job:' + id;
          const existing = await tx.get(key);
          if (existing) return existing;
          await tx.put(key, candidate);
          return candidate;
        }),
        archived:session.owner ? (r, req, route) => archivedResponse(this.env, r, req, route) : null,
        observe:async (r, summary, resume) => {
          if (session.owner) await observeJob(this.env, session.owner, summary.id, summary, {revision:r.revision, resume});
          else await this.storage.put('job:' + summary.id, {...r, title:summary.title, status:summary.status, updated:Date.now()});
        },
        openKey:() => this.open(session.sealed, session.origin),
        runnerOrigin:this.env.RUNNER_ORIGIN, runnerSecret:this.env.RUNNER_SECRET,
        fetchImpl:runnerFetch(this.env, (address, options) => this.upstream(address, options)),
      });
    }
    try { return await this.review(await request.json(), session); }
    catch (error) {
      if (error instanceof ReviewError) {
        if (error.status === 401) await this.expireGrant(session);
        return json({error:error.code}, error.status);
      }
      return json({error:'unavailable'}, 503);
    }
  }
}
