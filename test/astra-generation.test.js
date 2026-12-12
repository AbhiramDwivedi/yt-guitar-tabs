import test from 'node:test';
import assert from 'node:assert/strict';
import {generation} from '../worker/generation.js';

const input = {requestId:crypto.randomUUID(),videoId:'practice004',mode:'preview',startSeconds:149,
  reviewEngine:'astra',primaryReviewEnabled:true,secondaryBudgetUsd:0,secondaryReviewMode:'full'};

function submit(body, options) {
  return generation(new Request('https://site.example/api/generations', {method:'POST',body:JSON.stringify(body)}),
    {route:{method:'POST'},runnerOrigin:'https://runner.example',runnerSecret:'fixture',...options});
}

test('Astra is pinned to the same runner for submissions and explicit retries', async () => {
  let stored;
  const submissions = [];
  const options = {
    reserve:async (id,spec) => stored ??= spec,
    get:async () => stored,
    openKey:async () => 'grant-fixture',
    fetchImpl:async (url, {body,headers}) => {
      assert.equal(url,'https://runner.example/jobs');
      assert.equal(headers.Authorization,'Bearer fixture');
      submissions.push(JSON.parse(body));
      return Response.json({status:'queued'});
    },
  };
  for (const attempt of [input,{...input,resumeReviews:true}]) {
    const response = await submit(attempt,options);
    assert.equal(response.status,202);
    const job = await response.json();
    assert.equal(job.reviewEngine,'astra');
    assert.equal(job.id,input.requestId);
    assert.equal(job.apiKey,undefined);
    assert.equal(job.runnerId,undefined);
  }
  assert.equal(submissions.length,2);
  const [first,retry] = submissions;
  assert.equal(first.id,stored.runnerId);
  assert.equal(first.reviewEngine,'astra');
  assert.equal(first.apiKey,'grant-fixture');
  assert.equal(first.startSeconds,149);
  assert.deepEqual(retry,{...first,resumeReviews:true});
  assert.equal((await submit({...input,reviewEngine:undefined}, options)).status,409);
  assert.equal((await submit({...input,resumeReviews:true}, {...options,canSpend:false})).status,401);
  assert.equal(submissions.length,2);
});

test('invalid review choices and missing spend authorization never start Astra', async () => {
  const options = {canSpend:false,get:async () => null,
    reserve:() => assert.fail('invalid request reserved a job'),openKey:() => assert.fail('opened a grant')};
  assert.equal((await submit(input,options)).status,401);
  for (const invalid of [{reviewEngine:'other'},{primaryReviewEnabled:false},{primaryReviewEnabled:undefined},{secondaryBudgetUsd:1}]) {
    assert.equal((await submit({...input,...invalid},options)).status,400);
  }
});

test('a full song is forwarded to the runner only with a current review path', async () => {
  let stored;
  const submissions = [];
  const options = {reserve:async (id,spec) => stored ??= spec, get:async () => stored, openKey:async () => 'grant-fixture',
    fetchImpl:async (url,{body}) => { submissions.push(JSON.parse(body)); return Response.json({status:'queued'}); }};
  const song = {...input,requestId:crypto.randomUUID(),audioSource:'mix'};
  const response = await submit(song,options);
  assert.equal(response.status,202);
  assert.equal((await response.json()).audioSource,'mix');
  assert.equal(stored.audioSource,'mix');
  assert.equal(submissions[0].audioSource,'mix');
  assert.equal((await submit({...song,audioSource:undefined},options)).status,409);
  const rejected = {canSpend:true,get:async () => null,reserve:() => assert.fail('reserved an invalid full song'),
    openKey:() => assert.fail('opened a grant')};
  for (const invalid of [{audioSource:'stems'},{audioSource:'mix',reviewEngine:undefined}]) {
    assert.equal((await submit({...song,...invalid},rejected)).status,400);
  }
});
