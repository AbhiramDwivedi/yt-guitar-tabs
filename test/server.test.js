import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createTabServer } from '../server.js';

const origin = 'https://tabs.example.test';
const callback = '/auth/callback';
const getCookie = response => response.headers.get('set-cookie')?.split(';')[0];

async function setup(t, overrides = {}) {
  const calls = [];
  let keyStatus = 200;
  let time = Date.parse('2026-12-08T12:00:00Z');
  const expiresAt = new Date(time + 3600000).toISOString();
  const server = createTabServer({
    publicOrigin:origin, production:true, now:() => time,
    fetchImpl:async (url, options) => {
      calls.push({url, options});
      if (url.endsWith('/auth/keys')) {
        return Response.json({key:'fixture-secret-key'});
      }
      return Response.json({data:{label:'private fixture', limit:0.25, limit_remaining:0.24, expires_at:expiresAt}}, {status:keyStatus});
    },
    ...overrides,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = 'http://127.0.0.1:' + server.address().port;
  function request(path, cookie, options={}) {
    const headers = {host:new URL(origin).host, ...options.headers};
    if (cookie) headers.cookie = cookie;
    return new Promise((resolve, reject) => {
      const req = httpRequest(address + path, {...options, headers}, async res => {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks), {status:res.statusCode, headers:res.headers}));
      });
      req.on('error', reject);
      req.end(options.body);
    });
  }
  async function start(returnTo='/') {
    const response = await request('/auth/openrouter/start?returnTo=' + encodeURIComponent(returnTo));
    const consent = new URL(response.headers.get('location'));
    const state = consent.searchParams.get('state');
    const finishPath = callback + '?state=' + state + '&code=fixture-code';
    return {cookie:getCookie(response), consent, finishPath, response};
  }
  return {request, start, calls, expiresAt, setStatus:status => {keyStatus = status;}, advance:ms => {time += ms;}};
}

test('the root serves the player directly and preserves checkout and job pages', async t => {
  const {request} = await setup(t);
  for (const path of ['/', '/index.html', '/?view=classic', '/?song=practice001&t=5.5', '/?library=1', '/?connection=denied']) {
    const page = await request(path);
    assert.equal(page.status, 200, path);
    const html = await page.text();
    assert.match(html, /src="\/nocturne\/player\.js"/);
    assert.doesNotMatch(html, /noindex|src="\/app\.js"/);
    for (const [, file] of html.matchAll(/(?:href|src)="([^"]+\.(?:js|css))"/g)) {
      assert.ok(file.startsWith('/nocturne/'), file);
      assert.equal((await request(file)).status, 200, file);
    }
  }
  const head = await request('/', null, {method:'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const path of ['/?add=1', '/?add=1&from=nocturne', '/?add=1&library=1', '/?job=fixture', '/?job=fixture&view=nocturne']) {
    const html = await (await request(path)).text();
    assert.match(html, /src="\/app\.js"/);
    assert.doesNotMatch(html, /src="\/nocturne\/player\.js"/);
  }
});

test('unlisted previews read only unambiguous public manifests and escape poster metadata', async t => {
  const share = 'abc01234'.repeat(4);
  const calls = [];
  let manifest = {
    title:'Prelude "A" & <B>', artist:'A & B', videoId:'practice001', durationSeconds:20,
    shareCard:'false', poster:'https://invalid.test/', share:'other',
  };
  const {request} = await setup(t, {readAsset:async path => {
    calls.push(path);
    return manifest ? Response.json(manifest) : new Response(null, {status:404});
  }});
  const link = '/?share=' + share;
  for (const path of [link + '&share=' + share, link + '&job=secret', link + '&add=1',
    link + '&library=1', link + '&song=practice001', link + 'x', '/?share=../api/library']) {
    const html = await (await request(path)).text();
    assert.ok(html.includes('property="og:url" content="' + origin + '/"'));
    assert.ok(!html.includes(share));
  }
  assert.deepEqual(calls, []);
  const response = await request(link + '&utm_source=fixture');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  const html = await response.text();
  assert.deepEqual(calls, ['/studies/' + share + '/song.json']);
  assert.match(html, /property="og:title" content="Prelude &quot;A&quot; &amp; &lt;B&gt;"/);
  assert.match(html, /name="twitter:description" content="Follow A &amp; B’s performance/);
  for (const key of ['og:image', 'twitter:image']) {
    assert.ok(html.includes('="' + key + '" content="' + origin + '/studies/' + share + '/poster.jpg"'));
  }
  assert.ok(html.includes('property="og:url" content="' + origin + link + '"'));
  assert.doesNotMatch(html, /og:image:(width|height)|invalid.test|utm_source/);
  for (manifest of [{title:'Incomplete'}, null]) {
    const page = await request(link);
    assert.equal(page.status, 200);
    assert.ok(!(await page.text()).includes(share));
  }
});

test('player and checkout install the same standalone app at the public root', async t => {
  const {request} = await setup(t);
  for (const path of ['/', '/nocturne/', '/?song=practice001', '/?add=1', '/?job=fixture']) {
    const page = await (await request(path)).text();
    assert.match(page, /<link rel="manifest" href="\/manifest\.webmanifest">/);
    assert.match(page, /rel="apple-touch-icon"[^>]*href="\/apple-touch-icon\.png"/);
  }
  const response = await request('/manifest.webmanifest');
  assert.match(response.headers.get('content-type'), /^application\/manifest\+json/);
  const manifest = await response.json();
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.ok(manifest.name && manifest.short_name);
  const sizes = manifest.icons.filter(icon => !icon.purpose || icon.purpose === 'any').map(icon => icon.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'));
  assert.ok(manifest.icons.some(icon => icon.purpose === 'maskable'));
  for (const icon of [...manifest.icons, {src:'/apple-touch-icon.png', sizes:'180x180'}]) {
    const file = await request(icon.src);
    assert.equal(file.headers.get('content-type'), 'image/png');
    const png = Buffer.from(await file.arrayBuffer());
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), icon.sizes);
  }
});

test('existing Nocturne links preserve the original demo and their query', async t => {
  const {request} = await setup(t);
  const query = '?glow=echo&next=//example.org&name=a%20b';
  for (const path of ['/Nocturne', '/Nocturne/', '/nocturne', '/%5CNocturne', '/%5cnOCTURNE/']) {
    const response = await request(path + query);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/nocturne/' + query);
  }
  const share = await request('/?view=nocturne&glow=echo', null, {method:'HEAD'});
  assert.equal(share.headers.get('location'), '/nocturne/?glow=echo');
  const page = await request('/nocturne/' + query);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>YouTube to Guitar Tabs/);
  assert.equal((await request('/Nocturne/missing')).status, 404);
  assert.equal((await request('/Nocturne', null, {method:'POST'})).headers.get('location'), null);
});

test('a local recheck uses the connected grant, charges once per event, and reuses its result', async t => {
  const songId = 'practice001';
  let paidCalls = 0;
  const assets = {
    '/data/songs.json': [{id:songId, data:'/data'}],
    '/data/score.json': {events:[{id:0, time:1.5, notes:[{pitch:59}]}]},
    '/data/decisions.json': {results:[{id:0,candidates:{A:'string 4 fret 9',unclear:'Unclear'}}]},
    ['/review-frames/' + songId + '/index.json']: {'0':[1,2,3]},
  };
  const app = await setup(t, {
    readAsset:async path => path.endsWith('.jpg') ? new Response(Uint8Array.of(255,216,255,217)) : Response.json(assets[path]),
    fetchImpl:async (url, options) => {
      if (url.endsWith('/auth/keys')) return Response.json({key:'local-review-fixture'});
      assert.equal(options.headers.Authorization, 'Bearer local-review-fixture');
      assert.equal(options.headers['HTTP-Referer'], 'https://youtubetoguitartabs.com');
      assert.equal(options.headers['X-OpenRouter-Title'], 'YouTube to Guitar Tabs');
      assert.equal(new URL(url).pathname, '/api/alpha/decisions');
      paidCalls++;
      return Response.json({answers:{fingering:{choice:'A',confidence:.8,probabilities:{A:.8,unclear:.2}}},usage:{cost:.0003}});
    },
  });
  const config = {method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({songId,eventId:0})};
  assert.equal((await app.request('/api/review', null, config)).status, 401);
  const login = await app.start();
  const cookie = getCookie(await app.request(login.finishPath, login.cookie));
  const first = await app.request('/api/review', cookie, config);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).cached, false);
  const repeat = await app.request('/api/review', cookie, config);
  assert.equal((await repeat.json()).cached, true);
  assert.equal(paidCalls, 1);
});

test('PKCE grant is origin-bound, session-bound, single-use and server-only', async t => {
  const app = await setup(t);
  const returnTo = '/?song=abc&edition=slides#player';
  const a = await app.start(returnTo);
  const b = await app.start();
  assert.equal(a.response.status, 303);
  assert.equal(a.response.headers.get('referrer-policy'), 'strict-origin');
  assert.match(a.response.headers.get('set-cookie'), /__Host-tabSession=.+; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
  assert.equal(a.consent.origin + a.consent.pathname, 'https://openrouter.ai/auth');
  for (const [key,value] of Object.entries({callback_url:origin + callback, code_challenge_method:'S256', key_label:'YouTube to Guitar Tabs', limit:'0.25', expiration:'1-hour'})) {
    assert.equal(a.consent.searchParams.get(key), value);
  }
  assert.notEqual(a.cookie,b.cookie);
  assert.notEqual(a.consent.searchParams.get('state'), b.consent.searchParams.get('state'));
  const mismatch = await app.request(a.finishPath,b.cookie);
  assert.equal(mismatch.headers.get('location'), '/?connection=error');
  assert.equal(app.calls.length,0);
  const success = await app.request(a.finishPath,a.cookie);
  assert.equal(success.headers.get('location'),returnTo);
  assert.equal(success.headers.get('referrer-policy'),'no-referrer');
  assert.match(success.headers.get('cache-control'),/no-store/);
  const grant = getCookie(success);
  assert.notEqual(a.cookie,grant);
  assert.ok(!grant.includes('fixture'));
  const [exchange] = app.calls;
  assert.equal(exchange.url,'https://openrouter.ai/api/v1/auth/keys');
  assert.equal(exchange.options.headers['HTTP-Referer'], 'https://youtubetoguitartabs.com');
  assert.equal(exchange.options.headers['X-OpenRouter-Title'], 'YouTube to Guitar Tabs');
  const body = JSON.parse(exchange.options.body);
  assert.equal(body.code, 'fixture-code');
  assert.equal(body.code_challenge_method, 'S256');
  assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), a.consent.searchParams.get('code_challenge'));
  await app.request(a.finishPath,a.cookie);
  assert.equal(app.calls.length,1);
  const status = await app.request('/api/connection',grant);
  assert.deepEqual(await status.json(), {connected:true, limit:0.25, remaining:0.24, expiresAt:app.expiresAt});
  assert.equal(app.calls.at(-1).url,'https://openrouter.ai/api/v1/key');
  assert.equal(app.calls.at(-1).options.headers.Authorization,'Bearer fixture-secret-key');
  assert.equal(app.calls.at(-1).options.headers['HTTP-Referer'], 'https://youtubetoguitartabs.com');
  assert.equal(app.calls.at(-1).options.headers['X-OpenRouter-Title'], 'YouTube to Guitar Tabs');
  assert.deepEqual(await (await app.request('/api/connection', b.cookie)).json(), {connected:false});
  assert.equal((await app.request('/auth/disconnect',grant,{method:'POST',headers:{origin:'https://elsewhere.test'}})).status,403);
  assert.deepEqual(await (await app.request('/auth/disconnect',grant,{method:'POST',headers:{origin}})).json(),{connected:false});
  assert.deepEqual(await (await app.request('/api/connection',grant)).json(), {connected:false});
});

test('an unavailable provider preserves the grant; revocation and expiry remove it', async t => {
  const app = await setup(t);
  let attempt = await app.start();
  let grant = getCookie(await app.request(attempt.finishPath, attempt.cookie));
  app.setStatus(503);
  assert.equal((await app.request('/api/connection',grant)).status,503);
  app.setStatus(200);
  assert.equal((await (await app.request('/api/connection',grant)).json()).connected,true);
  app.setStatus(401);
  assert.deepEqual(await (await app.request('/api/connection',grant)).json(), {connected:false});
  app.setStatus(200);
  assert.deepEqual(await (await app.request('/api/connection',grant)).json(), {connected:false});
  attempt = await app.start();
  grant = getCookie(await app.request(attempt.finishPath, attempt.cookie));
  await app.request('/api/connection',grant);
  app.advance(3600001);
  assert.deepEqual(await (await app.request('/api/connection',grant)).json(), {connected:false});
});

test('untrusted hosts, expired states and external redirect targets cannot establish a grant', async t => {
  const app = await setup(t);
  assert.equal((await app.request('/auth/openrouter/start',null,{headers:{host:'invalid.example'}})).status,421);
  const a = await app.start('/a/..//elsewhere.test');
  const denied = await app.request(callback+'?error=access_denied',a.cookie);
  assert.equal(denied.headers.get('location'),'/?connection=denied');
  assert.equal(app.calls.length,0);
  app.advance(600001);
  assert.equal((await app.request(a.finishPath,a.cookie)).headers.get('location'),'/?connection=error');
  assert.equal(app.calls.length,0);
});

test('public assets serve video byte ranges while private and hidden paths stay inaccessible', async t => {
  const app = await setup(t);
  for (const path of ['/index.html','/data/songs.json','/app.js']) assert.equal((await app.request(path)).status,200);
  const movie = '/media/performance.mp4';
  const range = await app.request(movie,null,{headers:{range:'bytes=0-0'}});
  assert.equal(range.status,206);
  assert.match(range.headers.get('content-range'),/^bytes 0-0\//);
  assert.equal((await range.arrayBuffer()).byteLength,1);
  assert.equal((await app.request(movie,null,{headers:{range:'bytes=9999999999-'}})).status,416);
  for (const path of ['/.git/config','/.env','/server.js','/package.json']) assert.ok((await app.request(path)).status >=400);
});

test('generated media belongs to the session that submitted the YouTube clip', async t => {
  const runner = new Map();
  const app = await setup(t, {
    runnerOrigin:'https://runner.example', runnerSecret:'runner-fixture',
    fetchImpl: async (address, options) => {
      const url = new URL(address);
      if (url.origin === 'https://openrouter.ai') return Response.json({key:'listener-fixture'});
      assert.equal(url.origin,'https://runner.example');
      assert.equal(options.headers.Authorization,'Bearer runner-fixture');
      if (url.pathname === '/jobs') {
        const data = JSON.parse(options.body);
        assert.equal(data.apiKey,'listener-fixture');
        assert.equal(data.secondaryBudgetUsd,0);
        assert.equal(data.secondaryReviewMode,'sampled');
        runner.set(data.id,data.videoId);
        return Response.json({status:'queued'});
      }
      assert.ok(runner.has(url.pathname.split('/')[2]));
      return Response.json({status:'ready', title:'Sample'});
    },
  });
  async function login() {
    const attempt = await app.start();
    return getCookie(await app.request(attempt.finishPath,attempt.cookie));
  }
  const [first,second] = await Promise.all([login(),login()]);
  const input = {requestId:crypto.randomUUID(),videoId:'practice002',mode:'preview',startSeconds:8,secondaryBudgetUsd:0.015,secondaryReviewMode:'sampled'};
  const submit = {method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(input)};
  const path = '/api/generations/' + input.requestId;
  assert.equal((await app.request('/api/generations',first,submit)).status,202);
  assert.equal((await app.request('/api/generations',first,submit)).status,202);
  const retry = {...input};
  delete retry.secondaryBudgetUsd;
  delete retry.secondaryReviewMode;
  assert.equal((await app.request('/api/generations',first,{...submit,body:JSON.stringify(retry)})).status,202);
  assert.equal((await app.request('/api/generations',first,{...submit,body:JSON.stringify({...input,secondaryReviewMode:'full'})})).status,409);
  const conflicting = {...input,secondaryBudgetUsd:0.02,resumeReviews:true};
  assert.equal((await app.request('/api/generations',first,{...submit,body:JSON.stringify(conflicting)})).status,409);
  assert.equal((await (await app.request('/api/library',first)).json()).jobs[0].secondaryBudgetUsd,0);
  assert.equal(runner.size,1);
  assert.equal((await app.request(path + '/performance.mp4',second)).status,404);
  assert.equal((await app.request(path + '/score.json')).status,401);
  assert.equal((await (await app.request(path,first)).json()).title,'Sample');
  const astra = {...input, requestId:crypto.randomUUID(), reviewEngine:'astra', primaryReviewEnabled:true, secondaryBudgetUsd:0};
  assert.equal((await app.request('/api/generations',first,{...submit,body:JSON.stringify(astra)})).status,202);
  const jobs = (await (await app.request('/api/library',first)).json()).jobs;
  assert.equal(jobs.find(job => job.id === astra.requestId).reviewEngine, 'astra');
});

test('public duration metadata uses only the runner and validates the returned duration', async t => {
  let value = 19;
  let failure;
  let calls = 0;
  const app = await setup(t, {
    runnerOrigin:'https://runner.example', runnerSecret:'metadata-test',
    fetchImpl:async (url, options) => {
      assert.equal(url, 'https://runner.example/video-duration/practice005');
      assert.equal(options.headers.Authorization, 'Bearer metadata-test');
      calls++;
      if (failure) return Response.json(failure, {status:422});
      return Response.json({durationSeconds:value, extra:'private'});
    },
  });
  for (const query of ['?id=', '?id=file:///etc', '?id=practice005&id=extra', '?id=practice005%0a']) {
    assert.equal((await app.request('/api/video-duration' + query)).status, 400);
  }
  const path = '/api/video-duration?id=practice005';
  assert.equal((await app.request(path, null, {method:'POST'})).status, 405);
  assert.equal(calls, 0);
  const result = await app.request(path);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {durationSeconds:19});
  assert.equal(result.headers.get('set-cookie'), null);
  value = -1;
  assert.equal((await app.request(path)).status, 503);
  failure = {error:'source_unavailable', extra:'private'};
  const unavailable = await app.request(path);
  assert.equal(unavailable.status, 422);
  assert.deepEqual(await unavailable.json(), {error:'source_unavailable'});
  failure = {error:'unknown_runner_error'};
  assert.equal((await app.request(path)).status, 503);
});

test('share metadata distinguishes public songs and keeps private or ambiguous URLs generic', async t => {
  const {request} = await setup(t);
  const songs = await (await request('/data/songs.json')).json();
  for (const song of songs) {
    const page = await request('/?song=' + song.id + '&t=12&title=private-marker');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('cache-control'), /no-store/);
    const html = await page.text();
    assert.ok(html.includes('<meta property="og:title" content="' + song.title + '">'));
    assert.ok(html.includes('content="' + origin + '/share/' + song.id + '-v2.jpg?v=3"'));
    assert.ok(!html.includes('private-marker'));
    const alias = await request('/nocturne/?song=' + song.id + '&t=12');
    assert.equal(alias.status, 200);
    assert.equal(await alias.text(), html);
    assert.ok(html.includes('<meta name="twitter:image" content="' + origin + '/share/' + song.id + '-v2.jpg?v=3">'));
    assert.match(html, /property="og:image:alt" content="An animated fretboard/);
    for (const path of ['/?job=private-marker&song=' + song.id, '/?song=' + song.id + '&song=private-marker', '/index.html',
      '/nocturne/?song=ej95s3triFs-full', '/?song=ej95s3triFs-195', '/?song=ej95s3triFs',
      '/?library=1&song=' + song.id, '/?add=1&song=' + song.id, '/?song=..%2Fprivate-marker']) {
      const generic = await (await request(path)).text();
      assert.ok(generic.includes('<title>YouTube to Guitar Tabs</title>'));
      assert.ok(generic.includes('content="' + origin + '/share/home-v2.jpg?v=3"'));
      assert.ok(!generic.includes('private-marker'));
    }
  }
});

test('OpenRouter returns to Nocturne checkout on both sign-in and cancellation', async t => {
  const app = await setup(t);
  const path = '/?add=1&action=preview&from=nocturne';
  const launch = await app.start(path);
  const success = await app.request(launch.finishPath, launch.cookie);
  assert.equal(success.headers.get('location'), path);
  const retry = await app.start(path);
  const denied = await app.request(callback + '?error=access_denied', retry.cookie);
  assert.equal(denied.headers.get('location'), path + '&connection=denied');
  assert.ok(app.calls.every(({url}) => !url.includes('/generations')));
});
