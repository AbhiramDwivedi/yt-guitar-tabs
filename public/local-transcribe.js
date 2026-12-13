import {checkDuration, youtubeInput} from './generations.js';
import {formatClock} from './transport.js';

const byId = id => document.getElementById(id);
const dialog = byId('local-dialog');
const instructions = byId('local-instructions');
const copy = byId('local-copy');
const copyLabel = copy.querySelector('span');
const status = byId('local-status');
const urlInput = byId('youtube-url');
const command = 'prepare --output guitar-tab --review -- VIDEO_ID';
let template;

async function loadSkill() {
  const response = await fetch('/local/SKILL.md', {credentials:'omit'});
  if (!response.ok) throw new Error();
  const markdown = await response.text();
  if (!markdown.includes(command)) throw new Error();
  return markdown;
}

byId('local-open').addEventListener('click', async () => {
  const full = byId('generate-full').checked;
  const review = byId('plan-primary').checked;
  let input;
  if (urlInput.value.trim()) {
    try {
      input = youtubeInput(urlInput.value, full ? 'full' : 'preview');
      checkDuration(input);
    } catch (error) {
      byId('checkout-error').textContent = error.message;
      urlInput.setAttribute('aria-invalid', 'true');
      urlInput.focus();
      return;
    }
  }
  const start = input?.startSeconds ?? 0;
  const link = input ? '' : ' along with your YouTube link';
  byId('local-help').textContent = 'Paste the free SKILL.md into your coding agent' + link + '.';
  byId('local-length').textContent = full ? 'Full track' : '15 sec preview' + (input ? ' from ' + formatClock(start) : '');
  byId('local-review').textContent = review
    ? 'Your agent checks the video using its current model and plan.'
    : 'Your agent creates an audio-only draft and skips video review.';
  instructions.hidden = true;
  copyLabel.textContent = 'Copy skill';
  copy.disabled = true;
  status.textContent = 'Loading skill…';
  dialog.showModal();
  try {
    template ??= loadSkill();
    const markdown = await template;
    const length = full ? ' --full' : input ? ' --start ' + start : '';
    const prepare = 'prepare --output guitar-tab' + length + (review ? ' --review' : '') + ' -- VIDEO_ID';
    instructions.value = markdown.replace(command, prepare).replaceAll('VIDEO_ID', input?.videoId ?? 'VIDEO_ID');
    status.textContent = '';
    copy.disabled = false;
  } catch {
    template = undefined;
    status.textContent = 'Could not load the skill. Reopen to retry or use the SKILL.md link.';
  }
});
byId('local-close').addEventListener('click', () => dialog.close());
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(instructions.value);
    copyLabel.textContent = 'Copied';
    instructions.hidden = true;
    status.textContent = '';
  } catch {
    instructions.hidden = false;
    instructions.focus();
    instructions.select();
    status.textContent = 'Use your device’s copy command for the selected skill.';
  }
});
