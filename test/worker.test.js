import test from 'node:test';
import { availableStudies, songList } from '../public/nocturne/library.js';
import { readFile, readdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const origin = 'https://tabs.example.com';
const songId = 'practice001';
const json = value => new Response(JSON.stringify(value), {headers:{'content-type':'application/json'}});
const cookieOf = resp => resp.headers.get('set-cookie').split(';')[0];

test('worker binds OAuth and paid votes to individual durable browser sessions', async t => {
  const labels = {A:'string 4 fret 9', B:'string 2 fret 0', unclear:'Unclear from the video'};
  const assets = new Map([
    ['/data/songs.json', [{id:songId, data:'/data', title:'Practice', artist:'Example'}]],
    ['/data/score.json', {events:[{id:0, time:1.5, notes:[{pitch:59}]}]}],
    ['/data/decisions.json', {results:[{id:0, candidates:labels}]}],
    ['/review-frames/' + songId + '/index.json', {0:[16,19,20]}],
  ]);
  const grants = new Map();
  const generationJobs = new Map();
  let exchanges = 0;
  let reviews = 0;
  let withheld = false;
  let revoked = false;
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules:await Promise.all(['index.js','nocturne-route.js','../public/share.js','../public/nocturne/shared.js','review.js','openrouter.js','media.js','generation.js','library.js','runner.js','runner-release.generated.js','launch-runner.py','verify-runner-job.py','../runner/draft.py'].map(async file => ({type:file.endsWith('.py') ? 'Text' : 'ESModule', path:'worker/' + file, contents:await readFile('worker/' + file, 'utf8')}))),
    modulesRoot:'.', compatibilityDate:'2026-12-09',
    bindings:{SESSION_ENCRYPTION_KEY:randomBytes(32).toString('base64'),RUNNER_ORIGIN:'https://runner.example',RUNNER_SECRET:'fixture-runner'},
    d1Databases:['LIBRARY'], r2Buckets:['ARTIFACTS'],
    durableObjects:{SESSIONS:{className:'TabSession', useSQLite:true}},
    serviceBindings:{ASSETS:async req => {
      const path = new URL(req.url).pathname;
      if (path === '/') return new Response('<title>Checkout</title><script src="/app.js"></script>');
      if (path === '/nocturne/') return new Response('<title>Nocturne</title><script src="/nocturne/player.js"></script>');
      if (assets.has(path)) return json(assets.get(path));
      if (path.endsWith('.jpg')) return new Response(new Uint8Array([255,216,255,217]));
      return new Response(null, {status:404});
    }},
    outboundService:async req => {
      const url = new URL(req.url);
      if (url.origin === 'https://runner.example') {
        assert.equal(req.headers.get('Authorization'), 'Bearer fixture-runner');
        if (url.pathname === '/video-duration/' + songId) return json({durationSeconds:95.759});
        if (req.method === 'POST') {
          const input = await req.json();
          if (input.primaryReviewEnabled === false) assert.equal(Object.hasOwn(input,'apiKey'), false);
          else assert.equal(input.apiKey, 'test-grant-alice');
          assert.equal(url.pathname, '/jobs');
          assert.equal(input.secondaryBudgetUsd, 0);
          assert.equal(input.secondaryReviewMode, 'full');
          if (input.resumeReviews) assert.ok(generationJobs.has(input.id));
          generationJobs.set(input.id, input.videoId);
          return json({status:'queued'});
        }
        const [,group,id,file] = url.pathname.split('/');
        assert.equal(group, 'jobs');
        assert.ok(generationJobs.has(id));
        if (!file) return json({status:'ready', title:'Test clip'});
        if (file === 'draft.json') return json({events:[{id:0}], playbackAvailable:true});
        assert.equal(req.headers.get('range'), 'bytes=0-1');
        return new Response(new Uint8Array([8,7]), {status:206,headers:{'content-range':'bytes 0-1/25'}});
      }
      assert.equal(url.origin, 'https://openrouter.ai');
      assert.equal(req.headers.get('HTTP-Referer'), 'https://youtubetoguitartabs.com');
      assert.equal(req.headers.get('X-OpenRouter-Title'), 'YouTube to Guitar Tabs');
      if (url.pathname === '/api/v1/auth/keys') {
        const grant = await req.json();
        const challenge = createHash('sha256').update(grant.code_verifier).digest('base64url');
        assert.equal(challenge, grants.get(grant.code));
        exchanges++;
        return json({key:'test-grant-alice',
          user_id:grant.code.startsWith('member') ? 'provider-member' : grant.code.startsWith('other') ? 'provider-other' : null});
      }
      assert.equal(req.headers.get('Authorization'), 'Bearer test-grant-alice');
      if (url.pathname === '/api/v1/key') {
        if (revoked) return new Response(null, {status:401});
        if (withheld) return new Response(null, {status:503});
        return json({data:{limit:0.25, limit_remaining:0.2, expires_at:new Date(Date.now() + 3600000).toISOString()}});
      }
      assert.equal(url.pathname, '/api/alpha/decisions');
      reviews++;
      const body = await req.json();
      assert.equal(body.model, 'google/gemini-decision-1');
      assert.deepEqual(Object.keys(body.questions.fingering.criteria), Object.keys(labels));
      assert.equal(body.state.filter(entry => entry.type === 'image_url').length, 3);
      await new Promise(resolve => setTimeout(resolve, 50));
      return json({model:body.model, answers:{fingering:{choice:'A', confidence:0.8, probabilities:{A:.8, B:.1, unclear:.1}}}, usage:{cost:.0004}});
    },
  }));
  t.after(() => worker.dispose());
  const request = (path, cookie, options = {}) => worker.dispatchFetch(origin + path, {
    redirect:'manual', ...options, headers:{...(cookie && {cookie}), ...options.headers},
  });
  await t.test('public and demo catalogs use the same player at root, including previous classic links', async () => {
    const song = assets.get('/data/songs.json')[0];
    for (const demo of [false, true]) {
      song.syntheticDemo = demo;
      for (const path of ['/', '/index.html', '/?view=classic', '/?song=practice001&t=2', '/?library=1']) {
        const response = await request(path);
        assert.equal(response.status, 200, path);
        assert.ok((await response.text()).includes('src="/nocturne/player.js"'), path);
      }
    }
    delete song.syntheticDemo;
    for (const path of ['/?add=1&from=nocturne', '/?add=1&action=full&connection=denied', '/?job=fixture&song=practice001']) {
      const response = await request(path);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /src="\/app\.js"/);
    }
  });
  await t.test('Nocturne aliases redirect once and preserve the player query', async () => {
    for (const path of ['/Nocturne?', '/Nocturne/?', '/nocturne?', '/%5CNocturne?', '/?view=nocturne&']) {
      const response = await request(path + 'glow=echo');
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/nocturne/?glow=echo');
    }
    assert.equal(await (await request('/nocturne/?glow=echo')).text(), await (await request('/')).text());
    assert.equal((await request('/Nocturne/missing')).status, 404);
  });
  await t.test('hosted player serves matching social cards for songs and study links', async () => {
    const catalog = assets.get('/data/songs.json');
    catalog[0].nocturneStudies = true;
    const songs = songList(catalog);
    for (const song of [...songs, ...availableStudies(songs)]) {
      const canonical = origin + '/?song=' + song.id;
      const image = origin + '/share/' + (song.id === songId ? songId : 'ej95s3triFs') + '.jpg?v=3';
      for (const path of ['/', '/nocturne/']) {
        const page = await request(path + '?song=' + song.id + '&t=12&glow=echo');
        assert.equal(page.status, 200);
        const html = await page.text();
        for (const [key, value] of Object.entries({
          'og:title':song.title, 'og:url':canonical, 'og:image':image, 'og:image:type':'image/jpeg',
          'og:image:width':'1200', 'og:image:height':'630', 'twitter:title':song.title, 'twitter:image':image,
        })) assert.ok(html.includes('="' + key + '" content="' + value + '">'), key);
        assert.ok(html.includes('<link rel="canonical" href="' + canonical + '">'));
        assert.ok(html.includes('name="twitter:image:alt" content="' + song.artist));
      }
    }
    for (const query of ['song=ej95s3triFs-123', 'song=ej95s3triFs&job=secret', 'song=ej95s3triFs&song=ej95s3triFs-full']) {
      const html = await (await request('/nocturne/?' + query)).text();
      assert.ok(html.includes('property="og:image" content="' + origin + '/share/home.jpg?v=3"'));
    }
    delete catalog[0].nocturneStudies;
  });
  await t.test('published unlisted cards identify the performance across both player URLs', async () => {
    const share = 'abc01234'.repeat(4);
    const root = '/studies/' + share;
    const canonical = origin + '/?share=' + share;
    const image = origin + root + '/share.jpg';
    assets.set(root + '/song.json', {
      title:'Prelude', artist:'Example', videoId:songId, durationSeconds:42, shareCard:true,
    });
    for (const path of ['/', '/nocturne/']) {
      const page = await request(path + '?share=' + share + '&t=8&glow=echo');
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(page.headers.get('x-robots-tag'), 'noindex');
      const html = await page.text();
      assert.ok(html.includes('<link rel="canonical" href="' + canonical + '">'));
      for (const [key, value] of Object.entries({
        'og:title':'Prelude', 'og:url':canonical, 'og:image':image, 'og:image:type':'image/jpeg',
        'og:image:width':'1200', 'og:image:height':'630', 'twitter:title':'Prelude', 'twitter:image':image,
      })) assert.ok(html.includes('="' + key + '" content="' + value + '">'), key);
      assert.doesNotMatch(html, /share\/home|glow=echo/);
    }
    assets.delete(root + '/song.json');
  });
  const duration = await request('/api/video-duration?id=' + songId);
  assert.equal(duration.status, 200);
  assert.deepEqual(await duration.json(), {durationSeconds:95.759});
  assert.equal(duration.headers.get('set-cookie'), null);
  assert.equal((await request('/api/video-duration?id=bad')).status, 400);
  const start = await request('/auth/openrouter/start?returnTo=' + encodeURIComponent('/?song=' + songId));
  assert.equal(start.status, 303, await start.clone().text());
  assert.match(start.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Secure/);
  const consent = new URL(start.headers.get('location'));
  assert.equal(start.headers.get('referrer-policy'), 'strict-origin');
  assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(consent.searchParams.get('callback_url'), origin + '/auth/callback');
  assert.equal(consent.searchParams.get('key_label'), 'YouTube to Guitar Tabs');
  assert.equal(consent.searchParams.get('limit'), '0.25');
  assert.equal(consent.searchParams.get('expiration'), '1-hour');
  const pending = cookieOf(start);
  grants.set('alice', consent.searchParams.get('code_challenge'));
  const callback = '/auth/callback?code=alice&state=' + consent.searchParams.get('state');
  assert.equal((await request(callback)).headers.get('location'), '/?connection=error');
  assert.equal((await request('/auth/callback?code=alice&state=wrong', pending)).headers.get('location'), '/?connection=error');
  const [first, replay] = await Promise.all([request(callback, pending), request(callback, pending)]);
  const success = [first, replay].find(resp => resp.headers.get('set-cookie'));
  assert.ok(success, JSON.stringify([pending.length, exchanges, ...[first,replay].map(r=>[r.status,r.headers.get('location')])]));
  assert.equal(exchanges, 1);
  assert.equal(success.headers.get('location'), '/?song=' + songId);
  const alice = cookieOf(success);
  assert.notEqual(alice, pending);
  assert.equal((await (await request('/api/connection', alice)).json()).connected, true);
  assert.equal((await (await request('/api/connection', pending)).json()).connected, false);
  withheld = true;
  assert.equal((await request('/api/connection', alice)).status, 503);
  withheld = false;

  const post = (cookie, input, headerOrigin = origin) => request('/api/review', cookie, {
    method:'POST', headers:{Origin:headerOrigin, 'Content-Type':'application/json'}, body:JSON.stringify(input),
  });
  const event = {songId, eventId:0};
  assert.equal((await post(null, event)).status, 401);
  assert.equal((await post(alice, event, 'https://elsewhere.example')).status, 403);
  assert.equal((await post(alice, {...event, model:'anything'})).status, 400);
  assert.equal((await post(alice, {...event, extra:'a'.repeat(2000)})).status, 413);
  assert.equal((await post(alice, {...event, eventId:3})).status, 404);
  const answers = await Promise.all([post(alice, event), post(alice, event)]);
  const bodies = await Promise.all(answers.map(answer => answer.json()));
  assert.deepEqual(bodies.map(answer => answer.cached).sort(), [false, true]);
  assert.equal(bodies[0].costUsd, .0004);
  assert.equal((await (await post(alice, event)).json()).cached, true);
  assert.equal(reviews, 1);
  const newId = crypto.randomUUID();
  const input = {requestId:newId,videoId:songId,mode:'preview',startSeconds:16};
  const create = (cookie, payload) => request('/api/generations', cookie, {
    method:'POST', headers:{Origin:origin,'Content-Type':'application/json'}, body:JSON.stringify(payload),
  });
  assert.equal((await create(null,input)).status,401);
  assert.equal((await create(alice,{...input,extra:1})).status,400);
  for (const invalid of [null,-0.1,true,"0"]) {
    assert.equal((await create(alice,{...input,secondaryBudgetUsd:invalid})).status,400);
  }
  for (const invalid of [null,true,'skip']) {
    assert.equal((await create(alice,{...input,secondaryReviewMode:invalid})).status,400);
  }
  const budgeted = {...input,secondaryBudgetUsd:0};
  const jobs = await Promise.all([create(alice,budgeted),create(alice,budgeted)]);
  const body = await jobs[0].text();
  assert.equal(jobs[0].status,202,body);
  assert.equal(jobs[1].status,202);
  const posted = JSON.parse(body);
  assert.equal(posted.secondaryBudgetUsd,0);
  assert.equal(posted.secondaryReviewMode,'full');
  assert.equal((await create(alice,{...input,secondaryReviewMode:'full'})).status,202);
  assert.equal((await create(alice,{...input,secondaryReviewMode:'sampled'})).status,409);
  assert.equal((await create(alice,{...input,secondaryBudgetUsd:0.01})).status,409);
  assert.equal((await create(alice,{...input,secondaryBudgetUsd:0.01,resumeReviews:true})).status,409);
  assert.equal((await create(alice,{...input,resumeReviews:true})).status,202);
  assert.equal((await create(alice,{...input,requestId:crypto.randomUUID(),resumeReviews:true})).status,404);
  assert.equal(generationJobs.size,1);
  assert.ok(!generationJobs.has(newId));
  assert.equal((await create(alice,{...input,startSeconds:22})).status,409);
  const jobPath = '/api/generations/' + newId;
  assert.equal((await request(jobPath + '/performance.mp4')).status,401);
  assert.equal((await request(jobPath + '/draft.json')).status,401);
  assert.equal((await request('/api/generations/' + crypto.randomUUID() + '/draft.json',alice)).status,404);
  const draft = await request(jobPath + '/draft.json',alice);
  assert.equal(draft.headers.get('cache-control'),'private, no-store');
  assert.equal((await draft.json()).playbackAvailable,true);
  assert.equal((await request('/api/generations/' + crypto.randomUUID(),alice)).status,404);
  const status = await (await request(jobPath,alice)).json();
  assert.equal(status.title,'Test clip');
  assert.equal(status.id,newId);
  assert.ok(!('runnerId' in status));
  const privateVideo = await request(jobPath + '/performance.mp4',alice,{headers:{Range:'bytes=0-1'}});
  assert.equal(privateVideo.status,206);
  assert.deepEqual([...new Uint8Array(await privateVideo.arrayBuffer())],[8,7]);
  assert.equal(privateVideo.headers.get('cache-control'),'private, no-store');
  const db = await worker.getD1Database('LIBRARY');
  const migrations = (await readdir('migrations')).filter(path => path.endsWith('.sql')).sort();
  const migration = (await Promise.all(migrations.map(path => readFile('migrations/' + path, 'utf8')))).join('\n');
  for (const statement of migration.replace(/^--.*$/gm,'').split(';').filter(s=>s.trim())) await db.prepare(statement).run();
  const fullConsent = await request('/auth/openrouter/start?limit=1.25&expiration=1-day');
  const destination = new URL(fullConsent.headers.get('location'));
  assert.equal(destination.searchParams.get('expiration'),'1-day');
  assert.equal(destination.searchParams.get('limit'),'1.25');
  assert.equal((await request('/auth/openrouter/start?expiration=never')).status,400);
  const publicLibrary = await request('/api/library');
  assert.deepEqual(await publicLibrary.json(),{scope:'signed-out',jobs:[]});
  const temporary = await (await request('/api/library',alice)).json();
  assert.equal(temporary.scope,'session');
  assert.equal(temporary.jobs[0].id,newId);
  assert.equal(temporary.jobs[0].secondaryBudgetUsd,0);
  const astra = {...budgeted, requestId:crypto.randomUUID(), reviewEngine:'astra', primaryReviewEnabled:true};
  assert.equal((await create(alice,astra)).status,202);
  const sessionJobs = (await (await request('/api/library',alice)).json()).jobs;
  assert.equal(sessionJobs.find(job => job.id === astra.requestId).reviewEngine,'astra');
  async function login(code) {
    const start = await request('/auth/openrouter/start');
    const consent = new URL(start.headers.get('location'));
    grants.set(code,consent.searchParams.get('code_challenge'));
    const response = await request('/auth/callback?code=' + code + '&state=' + consent.searchParams.get('state'),cookieOf(start));
    assert.match(response.headers.get('set-cookie'), /Max-Age=2592000/);
    return cookieOf(response);
  }
  const member = await login('member-first');
  const staleBudget = {...input, secondaryBudgetUsd:0.08};
  const freshMemberJob = await create(member,staleBudget);
  assert.equal(freshMemberJob.status,202);
  assert.equal((await freshMemberJob.json()).secondaryBudgetUsd,0);
  assert.equal((await create(member,staleBudget)).status,202);
  assert.equal((await create(member,{...budgeted,resumeReviews:true})).status,202);
  assert.equal((await create(member,input)).status,202);
  assert.equal((await create(member,{...input,secondaryBudgetUsd:0.02})).status,409);
  assert.equal((await (await request(jobPath,member)).json()).status,'ready');
  const recovered = await login('member-reconnect');
  assert.equal((await (await request('/api/library',recovered)).json()).jobs[0].title,'Test clip');
  const other = await login('other');
  assert.deepEqual((await (await request('/api/library',other)).json()).jobs,[]);
  assert.equal((await request(jobPath,other)).status,404);
  assert.equal((await request(jobPath+'/tab.gp5',other)).status,404);
  revoked = true;
  assert.equal((await (await request('/api/connection',recovered)).json()).connected,false);
  await t.test('saved studies belong to a library account, independent of its spending grant', async () => {
    const share = '0123456789abcdef'.repeat(2);
    const path = '/studies/' + share + '/song.json';
    const read = async cookie => (await request('/api/saved',cookie)).json();
    const save = (cookie,input,source=origin) => request('/api/saved',cookie,{
      method:'POST',headers:{Origin:source,'Content-Type':'application/json'},body:JSON.stringify(input),
    });
    const add = {share,saved:true};
    for (const cookie of [null,alice]) {
      assert.deepEqual(await read(cookie),{signedIn:false,shares:[]});
      assert.equal((await save(cookie,add)).status,401);
    }
    assert.equal((await save(member,add,'https://elsewhere.example')).status,403);
    for (const input of [{share:newId,saved:true},{share:share.toUpperCase(),saved:true},{...add,saved:1},{...add,owner:'other'}]) {
      assert.equal((await save(member,input)).status,400);
    }
    assert.equal((await save(member,add)).status,404);
    assets.set(path,{title:'Published study'});
    for (const url of ['/?share=' + share,path,'/studies/' + share + '/performance.mp4']) {
      const response = await request(url);
      assert.equal(response.headers.get('referrer-policy'),'no-referrer');
      assert.equal(response.headers.get('x-robots-tag'),'noindex');
    }
    for (const cookie of [recovered,member]) {
      const response = await save(cookie,add);
      assert.equal(response.headers.get('cache-control'),'private, no-store');
      assert.deepEqual(await response.json(),{signedIn:true,shares:[share]});
    }
    assert.deepEqual(await read(other),{signedIn:true,shares:[]});
    assets.delete(path);
    await save(other,{share,saved:false});
    assert.deepEqual(await read(recovered),{signedIn:true,shares:[share]});
    await save(recovered,{share,saved:false});
    assert.deepEqual(await read(member),{signedIn:true,shares:[]});
  });
  assert.equal((await request(jobPath,recovered)).status,200);
  assert.equal((await create(recovered,{...input,requestId:crypto.randomUUID()})).status,401);
  const audioOnly = {...input, requestId:crypto.randomUUID(), primaryReviewEnabled:false, secondaryBudgetUsd:0};
  assert.equal((await create(recovered,{...audioOnly,secondaryBudgetUsd:0.1})).status,400);
  assert.equal((await create(recovered,{...audioOnly,primaryReviewEnabled:'no'})).status,400);
  assert.equal((await create(recovered,audioOnly)).status,202);
  const audioJob = (await (await request('/api/library',recovered)).json()).jobs.find(j => j.id === audioOnly.requestId);
  assert.equal(audioJob.primaryReviewEnabled,false);
  assert.equal((await create(recovered,audioOnly)).status,202);
  assert.equal((await create(recovered,{...audioOnly,primaryReviewEnabled:true})).status,401);
  assert.equal((await create(member,{...audioOnly,primaryReviewEnabled:true})).status,409);
  assert.equal((await request('/api/generations/'+audioOnly.requestId,other)).status,404);
  const ended = await request('/auth/disconnect', alice, {method:'POST', headers:{Origin:origin}});
  assert.equal(ended.status, 200);
  assert.equal((await post(alice, event)).status, 401);
});
