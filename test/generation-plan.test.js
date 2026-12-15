import test from 'node:test';
import assert from 'node:assert/strict';
import {plannedInput, reviewSelection, samePlannedRequest} from '../public/generation-plan.js';

const source = {videoId:'abcdefghijk', startSeconds:0, mode:'full'};

test('fresh requests and saved choices after OAuth allow only the primary video review', () => {
  for (const primary of [true,false]) {
    for (const legacy of [{}, {secondary:true, cap:'1.70', mode:'sampled'}]) {
      assert.deepEqual(plannedInput(source, {primary,...legacy}), {
        ...source,primaryReviewEnabled:primary,...(primary ? {reviewEngine:'astra'} : {}),secondaryReviewMode:'full',secondaryBudgetUsd:0,
      });
    }
  }
});

test('retries match the review engine without reusing legacy paid IDs for Astra', () => {
  for (const previous of [source, {...source,secondaryReviewMode:'sampled',secondaryBudgetUsd:.08},
    {...source,primaryReviewEnabled:false,secondaryBudgetUsd:0}]) {
    const signature = JSON.stringify(previous);
    const choices = reviewSelection(previous);
    const input = plannedInput(previous, choices);
    assert.equal(input.secondaryBudgetUsd,0);
    assert.equal(samePlannedRequest(signature,input),!choices.primary);
    if (choices.primary) assert.equal(samePlannedRequest(signature,{...input,reviewEngine:undefined}),true);
    assert.equal(samePlannedRequest(JSON.stringify(input),input),true);
    for (const changed of [{videoId:'newlink1234'}, {mode:'preview'}, {startSeconds:2},
      {primaryReviewEnabled:!choices.primary}]) {
      assert.equal(samePlannedRequest(signature,{...input,...changed}),false);
    }
    assert.equal(samePlannedRequest('invalid',input),false);
  }
});

test('a full song asks the runner to separate the guitar and counts as a different request', () => {
  for (const primary of [true,false]) {
    const input = plannedInput(source, {primary, fullSong:true});
    assert.equal(input.audioSource,'mix');
    assert.deepEqual(reviewSelection(input),{primary, fullSong:true});
    assert.equal(samePlannedRequest(JSON.stringify(input),input),true);
    const solo = plannedInput(source, {primary, fullSong:false});
    assert.equal('audioSource' in solo,false);
    assert.equal(samePlannedRequest(JSON.stringify(solo),input),false);
    assert.equal(samePlannedRequest(JSON.stringify(input),solo),false);
  }
});
