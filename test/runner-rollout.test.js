import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';

// Exercise the actual Worker and DO admission code with an instrumented guest.
const harness = `
import {runnerFetch, TranscriptionRunner} from './runner.js';
import release from './runner-release.generated.js';

async function retryCheckpoint() {
  const ready = {status:'ready',retryable:true,reviewCoverage:{reviewed:0,total:2}};
  let job = ready;
  let startRetry = false;
  let snapshots = 0;
  const state = new Map([
    ['job','same-job'], ['snapshot','previous'], ['checkpoint',JSON.stringify(['ready',null,ready.reviewCoverage])],
  ]);
  const storage = {
    get:async key => state.get(key),
    put:async (key,value) => {
      for (const [name,data] of Object.entries(typeof key === 'string' ? {[key]:value} : key)) state.set(name,data);
    },
    delete:async key => state.delete(key),
    setAlarm:async () => {}, deleteAlarm:async () => {},
  };
  const container = {
    running:true, setInactivityTimeout:async () => {},
    getTcpPort:() => ({fetch:async (url, options) => {
      if (new URL(url).pathname === '/health') return new Response('OK');
      if (options.method === 'POST' && startRetry) {
        job = {status:'queued'};
        startRetry = false;
      }
      return Response.json(job);
    }}),
    exec:async () => ({output:async () => ({exitCode:0,stdout:new TextEncoder().encode(release.RUNNER_SHA256)})}),
    snapshotContainer:async () => 'snapshot-' + (++snapshots),
  };
  const actor = new TranscriptionRunner({container,storage,blockConcurrencyWhile:fn=>fn()},{});
  const submit = async body => {
    const response = await actor.fetch(new Request('https://runner/jobs',{method:'POST',body:JSON.stringify({id:'same-job',...body})}));
    return (await response.json()).status;
  };
  const read = () => actor.fetch(new Request('https://runner/jobs/same-job'));

  await submit({});
  await actor.alarm();
  const afterDuplicate = snapshots;
  startRetry = true;
  const resumed = await submit({resumeReviews:true});
  const recoverySnapshot = state.get('snapshot');
  job = {...ready,diagnostics:{attempts:2}};
  await actor.alarm();
  const afterFastRetry = snapshots;
  await (await read()).json();
  await (await read()).json();
  await actor.alarm();
  const afterStatusReads = snapshots;

  startRetry = true;
  await submit({resumeReviews:true});
  await actor.alarm();
  const afterQueuedSnapshot = snapshots;
  await submit({resumeReviews:true});
  await actor.alarm();
  return Response.json({afterDuplicate,resumed,recoverySnapshot,afterFastRetry,afterStatusReads,afterQueuedSnapshot,
    afterActiveDuplicate:snapshots});
}

export default {async fetch(request) {
  const {kind, guest, registered, oldActor, snapshot} = await request.json();
  if (kind === 'retry-checkpoint') return retryCheckpoint();
  let actual = guest === 'current' ? release.RUNNER_SHA256 : 'old';
  const events = [];
  const container = {
    running:true, setInactivityTimeout() {}, images:{base:'base'},
    getTcpPort() {return {fetch:async address => {
      if (String(address).endsWith('/draft.json')) return new Response(null,{status:404});
      return new Response('OK');
    }};},
    async exec(args) {
      if (args[0] === 'python') {
        events.push('read-saved-draft');
        const data = {duration:1,events:[{id:0,time:0,notes:[{string:1,fret:0,pitch:64}]}],playbackAvailable:false};
        if (guest === 'seven' || guest === 'unlabeled') {
          data.events[0].notes = [{string:7,fret:0,pitch:35}];
          if (guest === 'seven') data.stringLabels = ['e','B','G','D','A','E','B'];
        }
        return {output:async () => ({stdout:new TextEncoder().encode(JSON.stringify(guest === 'pending' ? null : data)),exitCode:0})};
      }
      return {output:async () => ({stdout:new TextEncoder().encode(actual),exitCode:0})};
    },
    async destroy() {events.push('destroy');this.running=false;},
    start({env}) {events.push('start');this.running=true;actual=env.RUNNER_SHA256;},
  };
  const storage = {get:async key => ({job:registered && 'same-job',snapshot})[key]};
  const actor = new TranscriptionRunner({container,storage,blockConcurrencyWhile:fn=>fn()},{});
  if (kind === 'inspect-draft') {
    if (guest === 'stopped') container.running=false;
    const [first,second] = await Promise.all([actor.inspectRunningDraft(),actor.inspectRunningDraft()]);
    await actor.inspectRunningDraft();
    return Response.json({first,second,events});
  }
  const stub = {
    confirmFreshRelease:oldActor ? undefined : actor.confirmFreshRelease.bind(actor),
    fetch:async () => {events.push('forward');return new Response('served');},
  };
  const send = runnerFetch({RUNNERS:{getByName:() => stub}});
  const isPost = kind === 'new' || kind === 'resume';
  const addr = kind === 'metadata' ? '/video-duration/fixture0001' : isPost ? '/jobs' : '/jobs/same-job';
  const options = isPost ? {method:'POST',body:JSON.stringify({id:'same-job',resumeReviews:kind==='resume'})} : {};
  const response = await send('https://internal.example'+addr,options);
  return Response.json({status:response.status,events,verified:actual===release.RUNNER_SHA256});
}};
`;

test('release admission repairs metadata and protects paid or already-running jobs', async t => {
  const files = ['runner.js','runner-release.generated.js','launch-runner.py','verify-runner-job.py','../runner/draft.py'];
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot:'.', compatibilityDate:'2026-12-09',
    modules:[
      {type:'ESModule',path:'worker/harness.js',contents:harness},
      {type:'ESModule',path:'worker/test-state.js',contents:'export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }'},
      ...await Promise.all(files.map(async file => {
        const source = await readFile('worker/'+file,'utf8');
        const contents = file === 'runner.js' ? source.replace("'cloudflare:workers'", "'./test-state.js'") : source;
        return {type:file.endsWith('.py') ? 'Text' : 'ESModule', path:'worker/'+file, contents};
      })),
    ],
  }));
  t.after(() => worker.dispose());
  async function check(input,status,events,verified) {
    const result = await worker.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify(input)});
    if (!result.ok) assert.fail((await result.text()).slice(0,1200));
    assert.deepEqual(await result.json(),{status,events,verified});
  }
  await check({kind:'metadata',guest:'old'},200,['destroy','start','forward'],true);
  await check({kind:'metadata',guest:'old',snapshot:true},503,[],false);
  await check({kind:'metadata',guest:'old',registered:true},503,[],false);
  await check({kind:'new',guest:'current'},200,['forward'],true);
  await check({kind:'new',guest:'old'},503,[],false);
  await check({kind:'new',guest:'old',oldActor:true},503,[],false);
  await check({kind:'new',guest:'old',registered:true},200,['forward'],false);
  await check({kind:'status',guest:'old',registered:true},200,['forward'],false);
  await check({kind:'resume',guest:'old',registered:true},200,['forward'],false);
  await t.test('a fast retry replaces its terminal snapshot at unchanged coverage', async () => {
    const retry = await worker.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({kind:'retry-checkpoint'})});
    if (!retry.ok) assert.fail((await retry.text()).slice(0,1200));
    assert.deepEqual(await retry.json(),{afterDuplicate:0,resumed:'queued',recoverySnapshot:'previous',afterFastRetry:1,
      afterStatusReads:1,afterQueuedSnapshot:2,afterActiveDuplicate:2});
  });
  for (const [guest,expected,events] of [
    ['old',{available:true,running:true,groups:1,notes:1,valid:true,playbackAvailable:false},['read-saved-draft']],
    ['seven',{available:true,running:true,groups:1,notes:1,valid:true,playbackAvailable:false},['read-saved-draft']],
    ['unlabeled',{available:true,running:true,groups:1,notes:1,valid:false,playbackAvailable:false},['read-saved-draft']],
    ['stopped',{available:false,running:false},[]],
    ['pending',{available:false,running:true,status:404},['read-saved-draft']],
  ]) {
    const response = await worker.dispatchFetch('https://test.example/',{method:'POST',
      body:JSON.stringify({kind:'inspect-draft',registered:true,guest})});
    assert.deepEqual(await response.json(),{first:expected,second:expected,events});
  }
});
