import assert from 'node:assert/strict';
import test from 'node:test';
import {plannedInput} from '../public/generation-plan.js';

// The connection module checks the current session when the page loads.
const elements = new Map();
const element = id => {
  if (!elements.has(id)) elements.set(id, new EventTarget());
  return elements.get(id);
};
globalThis.document = {getElementById:element};
globalThis.window = new EventTarget();
globalThis.location = new URL('https://example.test/?add=1');
const requests = [];
globalThis.fetch = async path => {
  requests.push(path);
  return Response.json({connected:false});
};
const {generationQuote, mountEstimate, allowanceFor, chooseGrant, fullTooLong, previewPastEnd}
  = await import('../public/generation-consent.js');
const input = (mode, startSeconds = 0, primary = true) =>
  plannedInput({videoId:'exampleLink', mode, startSeconds}, {primary});

test('Astra preview starts at the timestamp and charges per started segment', () => {
  assert.deepEqual(generationQuote(input('preview',90)), {
    span:'1:30–1:45', cost:'$0.55–$1.20', time:'2–8 min', seconds:15, error:'',
  });
  const short = generationQuote(input('preview',90), 94);
  assert.equal(short.span, '1:30–1:34');
  assert.equal(short.cost, '$0.55–$1.20');
  assert.equal(generationQuote(input('preview',90), 90).error, 'Past video end');
  assert.equal(generationQuote(input('preview',90), 89).cost, '');
  assert.equal(generationQuote(input('preview',90), 1201).seconds, 15);
  assert.deepEqual(allowanceFor(input('preview')), {projected:1.2,requested:1.25});
});

test('full tracks start at zero, support exactly 20 minutes and quote per minute if unknown', () => {
  assert.deepEqual(generationQuote(input('full'),274.978,true), {
    span:'0:00–4:35', cost:'$10.45–$22.80', time:'38 min–2.5 hr', seconds:274.978, error:'',
  });
  assert.equal(generationQuote(input('full'),1200).cost, '$44.00–$96.00');
  assert.equal(generationQuote(input('full'),1200.01).error, '20 min maximum');
  assert.equal(generationQuote(input('full'),1200.01).time, '');
  assert.deepEqual(generationQuote(input('full')), {
    span:'From 0:00', cost:'$2.20–$4.80/min', time:'', error:'', seconds:undefined,
  });
  assert.equal(generationQuote(input('preview',0,false)).time, '17–60 sec');
  assert.equal(generationQuote(input('full',0,false)).cost, '$0');
});

test('blank checkout shows sample estimates without fetching media and reflects the review choice', () => {
  const controller = new AbortController();
  let primary = true;
  const refresh = mountEstimate(controller.signal, () => { throw new Error('blank'); },
    () => 'preview', [], () => ({primary}));
  refresh();
  assert.equal(element('estimate-preview').textContent, '$0.55–$1.20');
  assert.equal(element('estimate-full').textContent, '$2.20–$4.80/min');
  assert.equal(element('signin-estimate').hidden, true);
  primary = false;
  refresh();
  assert.equal(element('estimate-preview').textContent, '$0');
  assert.equal(element('estimate-full').textContent, '$0');
  assert.deepEqual(requests, ['/api/connection']);
  controller.abort();
});

test('only a confirmed unavailable source marks the current cloud link invalid', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  let cloud = true;
  let videoId = 'blocked0001';
  let unavailable = false;
  let receiveResponse;
  const checked = () => new Promise(resolve => { receiveResponse = resolve; });
  t.mock.method(globalThis, 'fetch', async path => {
    const id = new URL(path, location).searchParams.get('id');
    const result = id === 'blocked0001'
      ? Response.json({error:'source_unavailable'}, {status:422})
      : Response.json({error:'duration_unavailable'}, {status:503});
    // Wait for the same JSON continuation the estimate uses before checking the UI.
    const read = result.json.bind(result);
    result.json = async () => {
      const data = await read();
      setImmediate(receiveResponse);
      return data;
    };
    if (result.status === 503) setImmediate(receiveResponse);
    return result;
  });
  const refresh = mountEstimate(controller.signal, mode => ({...input(mode),videoId}),
    () => 'full', [], () => ({primary:true}), () => cloud, value => { unavailable = value; });

  let response = checked();
  refresh();
  await response;
  assert.equal(unavailable, true);
  cloud = false;
  refresh();
  assert.equal(unavailable, false);
  cloud = true;
  videoId = 'unknown0001';
  response = checked();
  refresh();
  await response;
  assert.equal(unavailable, false);
  assert.equal(element('estimate-full').textContent, '$2.20–$4.80/min');
});

test('consent keeps the estimate paired with its grant if duration changes', async () => {
  const controller = new AbortController();
  const dialog = element('signin-dialog');
  dialog.showModal = () => { dialog.open = true; };
  const refresh = mountEstimate(controller.signal, mode => input(mode), () => 'full');
  const grant = chooseGrant(input('full'), null, controller.signal, '/?add=1');
  assert.match(element('signin-grant').textContent, /duration is unknown.*\$5\.00/);
  mountEstimate(controller.signal, mode => input(mode), () => 'full', [{id:'exampleLink', durationSeconds:1201}]);
  refresh();
  assert.equal(element('signin-estimate-amount').textContent, '$2.20–$4.80/min');
  assert.equal(element('full-span').textContent, '20 min maximum');
  assert.equal(fullTooLong(input('full')), true);
  assert.equal(previewPastEnd(input('preview',1201)), true);
  dialog.open = false;
  dialog.dispatchEvent(new Event('close'));
  assert.equal(await grant, 'cancel');
  controller.abort();
});

test('renewal warnings follow the selected length and disappear for audio only', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  element('connection').querySelector = element;
  t.mock.method(globalThis, 'fetch', async () => Response.json({connected:true, remaining:2, limit:2}));
  const {refreshConnection} = await import('../public/connection.js');
  await refreshConnection();
  let selected = 'preview', primary = true;
  const refresh = mountEstimate(controller.signal, mode => input(mode,0,primary), () => selected,
    [{id:'exampleLink',durationSeconds:120}], () => ({primary}));
  assert.equal(element('remote-limit-note').hidden, true);
  selected = 'full';
  refresh();
  assert.equal(element('remote-limit-note').hidden, false);
  assert.doesNotMatch(element('remote-limit-note').textContent, /preview/);
  primary = false;
  refresh();
  assert.equal(element('remote-limit-note').hidden, true);
});

test('a connected checkout waits for explicit confirmation and restores the sign-in dialog', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const dialog = element('signin-dialog');
  const button = element('signin-confirm');
  const action = button.firstElementChild = {textContent:'Continue to'};
  const provider = button.lastElementChild = {textContent:'OpenRouter',hidden:false};
  t.after(() => {
    delete button.firstElementChild;
    delete button.lastElementChild;
  });
  dialog.showModal = () => { dialog.open = true; };
  for (const answer of ['cancel','continue']) {
    const decision = chooseGrant(input('preview'), 30, controller.signal, '/?add=1&action=preview', true);
    assert.equal(dialog.open, true);
    assert.equal(action.textContent, 'Start preview');
    assert.equal(provider.hidden, true);
    dialog.open = false;
    dialog.returnValue = answer;
    dialog.dispatchEvent(new Event('close'));
    assert.equal(await decision, answer === 'cancel' ? 'cancel' : 'existing');
    assert.equal(action.textContent, 'Continue to');
    assert.equal(provider.hidden, false);
  }
});

test('a newly available full-track price must be reviewed before spending from an existing grant', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const dialog = element('signin-dialog');
  dialog.showModal = () => { dialog.open = true; };
  const request = {...input('full'), videoId:'secondVideo'};
  const decision = chooseGrant(request, 30, controller.signal, '/?add=1&action=full', true);
  assert.match(element('signin-description').textContent, /per minute/);
  mountEstimate(controller.signal, () => request, () => 'full', [{id:request.videoId, durationSeconds:215.241}]);
  dialog.open = false;
  dialog.returnValue = 'continue';
  dialog.dispatchEvent(new Event('close'));
  await assert.rejects(decision, /updated full-track estimate/);
});

test('a declined Astra review asks for confirmation or offers a new key limit before retry', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const dialog = element('signin-dialog');
  dialog.showModal = () => { dialog.open = true; };
  for (const issue of ['unknown','key_limit']) {
    const grant = chooseGrant({...input('preview'),resumeReviews:true,paymentIssue:issue},
      2,controller.signal,'/?job=sample',true);
    assert.equal(dialog.open, true);
    assert.equal(element('signin-title').textContent,
      issue === 'key_limit' ? 'OpenRouter spending limit' : 'Resume Astra review?');
    dialog.open = false;
    dialog.returnValue = 'cancel';
    dialog.dispatchEvent(new Event('close'));
    assert.equal(await grant, 'cancel');
  }
});
