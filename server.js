import { entryDirectory, nocturneRedirect } from './worker/nocturne-route.js';
import {previewStudy, renderSharePage} from './public/share.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { generation, generationRoute, videoDuration } from './worker/generation.js';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import serveStatic from 'serve-static';
import { reviewEvent, reviewId, ReviewError } from './worker/review.js';
import { OPENROUTER_APP_HEADERS, OPENROUTER_APP_TITLE, OPENROUTER_ORIGIN } from './worker/openrouter.js';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const minute = 60_000;
const token = () => randomBytes(32).toString('base64url');

function configuredOrigins(port, publicOrigin, production) {
  const origins = production ? [] : ['http://localhost:' + port, 'http://127.0.0.1:' + port];
  if (publicOrigin) {
    const url = new URL(publicOrigin);
    if (url.origin !== publicOrigin.replace(/\/$/, '') || url.protocol !== 'https:') {
      throw new Error('PUBLIC_ORIGIN must be a public HTTPS origin, e.g. https://tabs.example.com');
    }
    origins.push(url.origin);
  }
  if (!origins.length) throw new Error('Set PUBLIC_ORIGIN before starting in production.');
  return origins;
}

function playerPath(value, origin) {
  if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  try {
    const url = new URL(value, origin);
    // Normalize before checking: a path like /a/..//other.example becomes //other.example.
    if (url.origin !== origin || url.pathname.startsWith('//') || /^\/(auth|api)\//.test(url.pathname)) return '/';
    url.searchParams.delete('connection');
    return url.pathname + url.search + url.hash;
  } catch {
    return '/';
  }
}

function json(res, status, data) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify(data));
}

async function readPublicAsset(path) {
  const file = resolve(publicDir, '.' + path);
  if (!file.startsWith(resolve(publicDir) + sep)) return new Response(null, {status:404});
  try {
    return new Response(await readFile(file));
  } catch (error) {
    if (error.code === 'ENOENT') return new Response(null, {status:404});
    throw error;
  }
}

function redirect(res, location) {
  res.writeHead(303, {Location: location});
  res.end();
}

function returnToPlayer(res, origin, path, error) {
  const url = new URL(path || '/', origin);
  if (error) url.searchParams.set('connection', error);
  redirect(res, url.pathname + url.search + url.hash);
}

function setCookie(res, name, value, secure) {
  const removal = value ? '' : '; Max-Age=0';
  res.setHeader('Set-Cookie', name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax' + (secure ? '; Secure' : '') + removal);
}

export function createTabServer({
  port = Number(process.env.PORT || 4188),
  publicOrigin = process.env.PUBLIC_ORIGIN,
  production = process.env.NODE_ENV === 'production',
  fetchImpl = fetch,
  readAsset = readPublicAsset,
  now = Date.now,
  runnerOrigin = process.env.RUNNER_ORIGIN || 'http://127.0.0.1:4191',
  runnerSecret = process.env.RUNNER_SECRET,
  keyLimit = process.env.OPENROUTER_KEY_LIMIT || '0.25',
  keyExpiration = process.env.OPENROUTER_KEY_EXPIRATION || '1-hour',
} = {}) {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(keyLimit) || Number(keyLimit) <= 0) throw new Error('Invalid OPENROUTER_KEY_LIMIT');
  if (!['1-hour', '1-day', '7-days', '30-days', '90-days', '180-days', '1-year', 'never'].includes(keyExpiration)) throw new Error('Invalid OPENROUTER_KEY_EXPIRATION');
  const origins = new Map(configuredOrigins(port, publicOrigin, production).map(origin => [new URL(origin).host, origin]));
  const files = serveStatic(publicDir, {dotfiles: 'deny', fallthrough: false, redirect: false});
  const sessions = new Map();

  function current(id, origin) {
    const session = sessions.get(id);
    if (!session || session.origin !== origin) return null;
    if (session.until > now()) return session;
    sessions.delete(id);
    return null;
  }

  async function handle(req, res) {
    const origin = origins.get(req.headers.host?.toLowerCase());
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!origin) return json(res, 421, {error:'unknown_host'});
    if (!req.url.startsWith('/') || req.url.startsWith('//')) return json(res, 400, {error:'bad_path'});
    const url = new URL(req.url, origin);
    const {pathname} = url;
    if (pathname.startsWith('/studies/') || url.searchParams.has('share')) {
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Robots-Tag', 'noindex');
    }
    const destination = nocturneRedirect(url, req.method);
    if (destination) return redirect(res, destination);
    const directory = entryDirectory(url, req.method);
    if (directory) {
      const [html, catalogText, study] = await Promise.all([
        readFile(resolve(publicDir, '.' + directory, 'index.html'), 'utf8'),
        readFile(resolve(publicDir, 'data/songs.json'), 'utf8'),
        previewStudy(url, readAsset),
      ]);
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store'});
      return res.end(req.method === 'HEAD' ? undefined : renderSharePage(html, url, JSON.parse(catalogText), study));
    }
    if (!/^\/(auth|api)\//.test(pathname)) {
      return files(req, res, error => {
        const status = error?.status || 404;
        if (error?.headers) for (const [key, val] of Object.entries(error.headers)) res.setHeader(key, val);
        res.writeHead(status);
        res.end();
      });
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (pathname === '/api/video-duration') {
      if (req.method !== 'GET') return json(res, 405, {error:'method'});
      const response = await videoDuration(url, {runnerOrigin, runnerSecret, fetchImpl});
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(await response.text());
    }
    const secure = origin.startsWith('https:');
    const cookieName = secure ? '__Host-tabSession' : 'tabSession';
    const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='));
    const id = cookie?.slice(cookieName.length + 1);
    const session = current(id, origin);

    if (pathname === '/api/library' && req.method === 'GET') {
      if (!session?.key) return json(res, 200, {scope:'signed-out', jobs:[]});
      const jobs = [...(session.jobs || [])].reverse().map(([id, job]) => ({id, mode:job.mode, title:job.title, status:job.status, secondaryBudgetUsd:job.secondaryBudgetUsd, secondaryReviewMode:job.secondaryReviewMode ?? 'full', primaryReviewEnabled:job.primaryReviewEnabled ?? true, reviewEngine:job.reviewEngine}));
      return json(res, 200, {scope:'session', jobs});
    }
    const job = generationRoute(pathname);
    if (job) {
      if (req.method !== job.method && !(job.file && req.method === 'HEAD')) return json(res, 405, {error:'method'});
      if (job.method === 'POST' && req.headers.origin !== origin) return json(res, 403, {error:'origin'});
      if (!session?.key) return json(res, 401, {error:'not_connected'});
      let body;
      if (job.method === 'POST') {
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, {error:'invalid_generation'});
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 1024) return json(res, 413, {error:'invalid_generation'});
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      session.jobs ??= new Map();
      const input = new Request(url, {method:req.method, body, headers:req.headers.range ? {range:req.headers.range} : {}});
      const response = await generation(input, {
        route:job, get:id => session.jobs.get(id),
        reserve:(id, candidate) => {
          if (!session.jobs.has(id)) session.jobs.set(id, candidate);
          return session.jobs.get(id);
        },
        observe:(record, summary) => session.jobs.set(summary.id, {...record,title:summary.title,status:summary.status}),
        openKey:() => session.key, runnerOrigin, runnerSecret, fetchImpl,
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      return pipeline(Readable.fromWeb(response.body), res);
    }

    if (pathname === '/api/review') {
      if (req.method !== 'POST') return json(res, 405, {error:'method'});
      if (req.headers.origin !== origin) return json(res, 403, {error:'origin'});
      if (!session?.key) return json(res, 401, {error:'not_connected'});
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return json(res, 415, {error:'invalid_event'});
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024) return json(res, 413, {error:'invalid_event'});
        chunks.push(chunk);
      }
      let event;
      let eventKey;
      try {
        event = JSON.parse(Buffer.concat(chunks).toString());
        eventKey = reviewId(event);
      } catch {
        return json(res, 400, {error:'invalid_event'});
      }
      session.reviews ??= new Map();
      const cached = session.reviews.has(eventKey);
      if (!cached) session.reviews.set(eventKey, reviewEvent(event, session.key, readAsset, fetchImpl));
      const call = session.reviews.get(eventKey);
      try {
        return json(res, 200, {...await call, cached});
      } catch (error) {
        if (session.reviews.get(eventKey) === call) session.reviews.delete(eventKey);
        if (error instanceof ReviewError) {
          if (error.status === 401) sessions.delete(id);
          return json(res, error.status, {error:error.code});
        }
        return json(res, 502, {error:'provider_unavailable'});
      }
    }

    if (pathname === '/auth/disconnect') {
      if (req.method !== 'POST') return json(res, 405, {error:'method'});
      if (req.headers.origin !== origin) return json(res, 403, {error:'origin'});
      if (session) sessions.delete(id);
      setCookie(res, cookieName, '', secure);
      return json(res, 200, {connected:false});
    }

    if (req.method !== 'GET') return json(res, 405, {error:'method'});
    if (pathname === '/auth/openrouter/start') {
      const returnTo = playerPath(url.searchParams.get('returnTo'), origin);
      const requested = url.searchParams.get('limit');
      const expiration = url.searchParams.get('expiration');
      if (expiration !== null && !['1-hour','1-day'].includes(expiration)) return json(res,400,{error:'invalid_expiration'});
      if (requested !== null && (!/^\d{1,6}(?:\.\d{1,2})?$/.test(requested) || Number(requested) <= 0)) {
        return json(res, 400, {error:'invalid_limit'});
      }
      if (session?.key && requested === null) return returnToPlayer(res, origin, returnTo);
      if (session) sessions.delete(id);
      const pendingId = token();
      const state = token();
      const verifier = token();
      sessions.set(pendingId, {origin, state, verifier, returnTo, jobs:session?.jobs, until:now() + 10 * minute});
      setCookie(res, cookieName, pendingId, secure);
      const authorize = new URL('/auth', OPENROUTER_ORIGIN);
      authorize.search = new URLSearchParams({
        callback_url: origin + '/auth/callback',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state, key_label: OPENROUTER_APP_TITLE, limit: requested ?? keyLimit, expiration: expiration ?? keyExpiration,
      });
      res.setHeader('Referrer-Policy', 'strict-origin');
      return redirect(res, authorize.href);
    }

    if (pathname === '/auth/callback') {
      if (!session?.verifier) return returnToPlayer(res, origin, '/', 'error');
      const code = url.searchParams.get('code');
      if (!code && !url.searchParams.has('state')) {
        // OpenRouter omits state on denial. There is no grant to accept or exchange.
        return returnToPlayer(res, origin, session.returnTo, 'denied');
      }
      if (session.state !== url.searchParams.get('state')) return returnToPlayer(res, origin, '/', 'error');
      const {verifier} = session;
      delete session.verifier; // Consume before awaiting the upstream exchange.
      delete session.state;
      if (!code) return returnToPlayer(res, origin, session.returnTo, 'denied');

      try {
        const response = await fetchImpl(OPENROUTER_ORIGIN + '/api/v1/auth/keys', {
          method:'POST', headers:{...OPENROUTER_APP_HEADERS, 'Content-Type':'application/json'},
          body:JSON.stringify({code, code_verifier:verifier, code_challenge_method:'S256'}),
          redirect:'error', signal:AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error('Exchange failed');
        const {key} = await response.json();
        if (typeof key !== 'string' || !key || !current(id, origin)) throw new Error('Invalid grant');
        const grantId = token();
        sessions.set(grantId, {origin, key, jobs:session.jobs, until:now() + 24 * 60 * minute});
        setCookie(res, cookieName, grantId, secure);
        return returnToPlayer(res, origin, session.returnTo);
      } catch {
        return returnToPlayer(res, origin, session.returnTo, 'error');
      } finally {
        sessions.delete(id);
      }
    }

    if (pathname === '/api/connection') {
      if (!session?.key) return json(res, 200, {connected:false});
      try {
        const response = await fetchImpl(OPENROUTER_ORIGIN + '/api/v1/key', {
          headers:{...OPENROUTER_APP_HEADERS, Authorization:'Bearer ' + session.key}, redirect:'error', signal:AbortSignal.timeout(12_000),
        });
        if (response.status === 401 || response.status === 403) {
          sessions.delete(id);
          return json(res, 200, {connected:false});
        }
        if (!response.ok) throw new Error('Key lookup failed');
        const {data} = await response.json();
        if (!data || !Object.hasOwn(data, 'limit')) throw new Error('Invalid key metadata');
        const expiresAt = data.expires_at || null;
        if (expiresAt) session.until = Math.min(session.until, Date.parse(expiresAt));
        if (!current(id, origin)) return json(res, 200, {connected:false});
        return json(res, 200, {connected:true, limit:data.limit, remaining:data.limit_remaining ?? null, expiresAt});
      } catch {
        return json(res, 503, {error:'unavailable'});
      }
    }
    return json(res, 404, {error:'unknown_route'});
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) return res.destroy();
      json(res, 500, {error:'request_failed'});
    });
  });
  const cleanup = setInterval(() => {
    for (const [id, session] of sessions) if (session.until <= now()) sessions.delete(id);
  }, minute).unref();
  server.on('close', () => { clearInterval(cleanup); sessions.clear(); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4188);
  const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  const runnerSecret = process.env.RUNNER_SECRET || (process.env.RUNNER_SECRET_FILE &&
    (await readFile(process.env.RUNNER_SECRET_FILE, 'utf8')).trim());
  createTabServer({port, runnerSecret}).listen(port, host, () => console.log('YT Guitar Tabs listening on ' + host + ':' + port));
}
