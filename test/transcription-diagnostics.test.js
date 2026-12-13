import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {archivePending, observeJob} from '../worker/library.js';

test('only aggregate outcomes and private terminal diagnostics reach D1', async t => {
  const origin = 'https://tabs.example.com';
  const files = ['worker/index.js','public/share.js','public/nocturne/shared.js','runner/draft.py',
    ...(await readdir('worker')).filter(f => f !== 'index.js' && /\.(js|py)$/.test(f)).map(f => 'worker/' + f)];
  const diagnostics = {phase:'review',reason:'provider_http',attempts:2,receipts:1,unpriced:1,knownUsd:.37,detector:'Basic Pitch'};
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules:await Promise.all(files.map(async path => ({path,type:path.endsWith('.py') ? 'Text' : 'ESModule', contents:await readFile(path,'utf8')}))),
    modulesRoot:'.', compatibilityDate:'2026-12-09', d1Databases:['LIBRARY'],
    durableObjects:{SESSIONS:{className:'TabSession',useSQLite:true}},
    bindings:{SESSION_ENCRYPTION_KEY:Buffer.alloc(32).toString('base64'), RUNNER_ORIGIN:'https://runner.example', RUNNER_SECRET:'fixture'},
    outboundService:async req => {
      const path = new URL(req.url).pathname;
      if (path === '/api/v1/auth/keys') return Response.json({key:'fixture', user_id:'private-name'});
      if (path === '/video-duration/practice002') return Response.json({error:'source_unavailable'},{status:422});
      if (path.startsWith('/video-duration/')) return new Response(null,{status:429});
      if (path === '/jobs') return Response.json({status:'failed',diagnostics:{...diagnostics,name:'private-name'}});
      return new Response(null,{status:503});
    },
  }));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database('LIBRARY');
  let cookie;
  const get = path => worker.dispatchFetch(origin + path,{redirect:'manual',headers:cookie ? {cookie} : {}});
  const post = body => worker.dispatchFetch(origin + '/api/generations',{method:'POST',body,headers:{origin,'content-type':'application/json',...(cookie && {cookie})}});
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    const sql = (await readFile('migrations/' + file,'utf8')).replace(/^--.*$/gm,'');
    await db.batch(sql.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  }
  await get('/api/connection');
  await get('/api/generations/' + crypto.randomUUID());
  await get('/api/video-duration?id=practice001');
  const unavailable = await get('/api/video-duration?id=practice002');
  assert.equal(unavailable.status, 422);
  assert.deepEqual(await unavailable.json(), {error:'source_unavailable'});
  await get('/auth/callback?code=private-name');
  assert.equal((await post('{}')).status,401);
  const start = async () => {
    const redirect = await get('/auth/openrouter/start');
    cookie = redirect.headers.get('set-cookie').split(';')[0];
    return new URL(redirect.headers.get('location')).searchParams.get('state');
  };
  await start();
  await get('/auth/callback');
  const state = await start();
  await get('/auth/callback?code=private-name&state=bad');
  const signedIn = await get('/auth/callback?code=private-name&state=' + state);
  cookie = signedIn.headers.get('set-cookie').split(';')[0];
  for (const invalid of ['{','{}']) assert.equal((await post(invalid)).status,400);
  const id = crypto.randomUUID();
  const submitted = await post(JSON.stringify({requestId:id,videoId:'practice001',mode:'preview',startSeconds:0}));
  assert.equal(submitted.status,202);
  assert.equal((await submitted.json()).diagnostics,undefined);
  const row = () => db.prepare('SELECT * FROM library_jobs WHERE id=?').bind(id).first();
  const saved = await row();
  assert.deepEqual(JSON.parse(saved.details).diagnostics,diagnostics);
  const {results} = await db.prepare('SELECT event,SUM(count) AS count,MIN(hour) AS hour FROM transcription_events GROUP BY event').all();
  assert.ok(results.every(r => r.hour % 3600000 === 0));
  assert.deepEqual(Object.fromEntries(results.map(r => [r.event,r.count])),{
    auth_session_missing:1,auth_start:2,auth_denied:1,auth_callback_error:1,auth_success:1,
    duration_runner_busy:1,duration_source_unavailable:1,submit_not_connected:1,submit_invalid:2,
  });

  const env = {LIBRARY:db,ARTIFACTS:{put:async () => ({size:5})},RUNNER_ORIGIN:'https://runner.example',RUNNER_SECRET:'fixture'};
  await observeJob(env,saved.owner,id,{status:'processing',diagnostics},{revision:0,resume:true});
  assert.equal(JSON.parse((await row()).details).diagnostics,undefined);
  await archivePending(env, async url => new URL(url).pathname.endsWith(saved.runner_id)
    ? Response.json({status:'ready',diagnostics:{phase:'complete',reason:'ok',detector:'private-name',unpriced:-1,knownUsd:'private-name'}})
    : new Response('asset'));
  const archived = await row();
  assert.deepEqual(JSON.parse(archived.details).diagnostics,{phase:'complete',reason:'ok'});
  assert.equal(JSON.parse(archived.archive_details).diagnostics,undefined);
  assert.equal((await (await get('/api/generations/' + id)).json()).diagnostics,undefined);
  assert.doesNotMatch(await (await get('/api/library')).text(), /diagnostics|private-name/);
  // A missing migration must leave existing responses untouched.
  await db.prepare('DROP TABLE transcription_events').run();
  assert.equal((await post('{}')).status,400);
});
