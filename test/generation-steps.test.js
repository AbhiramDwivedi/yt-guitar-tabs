import assert from 'node:assert/strict';
import test from 'node:test';
import {astraNotice, astraPaymentIssue, canRetryJob, generationRequestSignal, reviewProgress, stepStates} from '../public/generation-steps.js';

test('offers job retries only for explicitly zero secondary allowance', () => {
  assert.equal(canRetryJob({retryable:true,secondaryBudgetUsd:0}),true);
  assert.equal(canRetryJob({retryable:false,secondaryBudgetUsd:0}),false);
  for (const budget of [undefined,null,0.02,1,'0']) {
    assert.equal(canRetryJob({retryable:true,secondaryBudgetUsd:budget}),false);
  }
});

test('shows reported progress without marking optional or interrupted reviews complete', () => {
  const done = new Set();
  const states = (status, stage) => stepStates({status, stage}, done);
  assert.deepEqual(states('queued'), Array(4).fill('unconfirmed'));
  assert.equal(states('processing','Preparing the performance video')[0], 'current');
  assert.equal(states('processing','Detecting guitar notes with Basic Pitch')[1], 'current');
  assert.deepEqual(states('processing','Separating the guitar from the full song'),
    ['complete','current','unconfirmed','unconfirmed']);
  assert.deepEqual(states('processing','Gemini Decisions 1 · 13 of 479 note groups'),
    ['complete','complete','current','unconfirmed']);
  assert.deepEqual(states('failed'), ['complete','complete','unconfirmed','unconfirmed']);
  assert.deepEqual(states('processing','Preparing the score and downloads'),
    ['complete','complete','unconfirmed','current']);
});

test('retains counts for legacy reviews under fingerings with four steps', () => {
  const done = new Set();
  const stage = 'GLM 5.3 Flash · 2 of 8 second reviews';
  assert.deepEqual(reviewProgress(stage), {phase:'Finishing previous review', label:'Previous review',
    count:'2 of 8 reviews', done:2, total:8, metered:true});
  stepStates({status:'processing',stage:'Gemini Decisions 1 · 6 of 6 note groups'},done);
  assert.deepEqual(stepStates({status:'processing',stage},done), ['complete','complete','current','unconfirmed']);
  assert.equal(stepStates({status:'failed'},done)[2],'unconfirmed');
  stepStates({status:'processing',stage:'GLM 5.3 Flash · 8 of 8 second reviews'},done);
  assert.deepEqual(stepStates({status:'ready'},done), ['complete','complete','complete','current']);
});

test('shows only the single disabled review from admission through export', () => {
  for (const status of ['queued','processing','ready','failed']) {
    const job = {status,stage:'Preparing the score and downloads',secondaryBudgetUsd:0};
    const states = stepStates({...job,primaryReviewEnabled:false},new Set());
    assert.equal(states.length,4);
    assert.equal(states[2],'skipped');
    assert.equal(stepStates(job,new Set())[2],'unconfirmed');
  }
});

test('private job reads stop on navigation or deadline, including a pending body', async () => {
  const controller = new AbortController();
  const navigation = generationRequestSignal(controller.signal);
  controller.abort();
  assert.equal(navigation.aborted,true);
  const deadline = generationRequestSignal(undefined, 5);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(deadline.reason.name,'TimeoutError');
});

test('Astra reports progress in passes without changing legacy meters', () => {
  const processing = {status:'processing',stage:'Astra · 2 of 6 passes'};
  assert.deepEqual(reviewProgress(processing.stage), {
    phase:'Reviewing the tab', label:'GPT-6.3 Astra', count:'2 of 6 passes', done:2, total:6, metered:true,
  });
  assert.deepEqual(stepStates(processing,new Set()),['complete','complete','current','unconfirmed']);
});

test('ready Astra scores use saved pass coverage even when polling misses the last pass', () => {
  const done = new Set();
  const job = {reviewEngine:'astra', status:'processing', stage:'Astra · 3 of 4 passes'};
  assert.equal(stepStates(job, done)[2], 'current');
  assert.equal(stepStates({...job,stage:'Preparing the score and downloads'}, done)[2], 'unconfirmed');
  const ready = reviewCoverage => stepStates({...job,status:'ready',reviewCoverage}, done)[2];
  assert.equal(ready({reviewed:4,total:4}), 'complete');
  assert.equal(ready({reviewed:3,total:4}), 'incomplete');
  assert.equal(ready({reviewed:0,total:4}), 'incomplete');
  for (const invalid of [undefined, {}, {reviewed:0,total:0}, {reviewed:5,total:4}, {reviewed:-1,total:4}]) {
    assert.equal(ready(invalid), 'unconfirmed');
  }
});

test('primary coverage alone cannot confirm legacy second reviews or override audio-only mode', () => {
  const ready = {status:'ready',reviewCoverage:{reviewed:4,total:4}};
  assert.equal(stepStates(ready,new Set())[2], 'unconfirmed');
  assert.equal(stepStates({...ready,primaryReviewEnabled:false},new Set())[2], 'skipped');
});

test('archived 402 and estimate notices preserve the reason without claiming a specific balance', () => {
  const decline = 'OpenRouter declined the fingering review request (HTTP 402).';
  const estimate = 'OpenRouter declined the estimated cost of the review request.';
  assert.ok(astraNotice(decline, 0).startsWith('Your audio draft is ready. ' + decline));
  assert.ok(astraNotice(estimate, 1).startsWith('Your tab is saved. ' + estimate));
  assert.match(astraNotice(estimate, 1), /balance and the spending limit/);
  assert.equal(astraPaymentIssue(decline), 'unknown');
  const credits = 'OpenRouter reported insufficient account credit for the review.';
  assert.equal(astraPaymentIssue(credits), 'account_balance');
  assert.match(astraNotice(credits, 0), /Check your OpenRouter balance before resuming/);
  const key = 'OpenRouter reported a spending limit on the connected key.';
  assert.equal(astraPaymentIssue(key), 'key_limit');
  assert.match(astraNotice(key, 1), /Check the spending limit for this key before resuming/);
  assert.equal(astraNotice('OpenRouter rate-limited the fingering review.', 0), 'OpenRouter rate-limited the fingering review.');
  assert.doesNotMatch(astraNotice(undefined, 2), /balance/);
});
