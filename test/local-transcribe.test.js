import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, new EventTarget());
  return elements.get(id);
}
globalThis.document = {getElementById:element, querySelector:element};
globalThis.window = new EventTarget();
globalThis.location = new URL('https://example.test/?add=1&from=nocturne');
globalThis.ResizeObserver = class { observe() {} };
element('connection').querySelector = element;
element('local-copy').querySelector = element;
element('local-dialog').showModal = () => {};
const skill = readFileSync('public/local/SKILL.md', 'utf8');
globalThis.fetch = async path => path === '/local/SKILL.md' ? new Response(skill) : Response.json({connected:false});
await import('../public/local-transcribe.js');

async function openSkill(url, full, review) {
  element('youtube-url').value = url;
  element('generate-full').checked = full;
  element('plan-primary').checked = review;
  element('local-open').dispatchEvent(new Event('click'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(element('local-copy').disabled, false);
  return element('local-instructions').value;
}

test('the agent gets only the validated ID, selected length and review flag', async () => {
  const url = 'https://youtu.be/-Kda3_abcA1?t=1m30s&ignored=unsafe';
  for (const full of [false,true]) {
    for (const review of [false,true]) {
      const copied = await openSkill(url, full, review);
      assert.doesNotMatch(copied, /VIDEO_ID|ignored=unsafe/);
      assert.match(copied, /https:\/\/youtu\.be\/-Kda3_abcA1/);
      const flags = (full ? '--full' : '--start 90') + (review ? ' --review' : '');
      assert.ok(copied.includes('prepare --output guitar-tab ' + flags + ' -- -Kda3_abcA1'));
    }
  }
});

test('a blank link leaves the source and preview timestamp for the agent', async () => {
  assert.equal(await openSkill('', false, true), skill);
  assert.match(await openSkill('', true, false), /prepare --output guitar-tab --full -- VIDEO_ID/);
});
