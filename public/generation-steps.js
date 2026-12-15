export function canRetryJob(job) {
  return job?.retryable === true && job.secondaryBudgetUsd === 0;
}

// Older jobs can finish a review that is no longer offered on new transcriptions.
export function reviewProgress(stage) {
  const match = /^(Gemini Decisions? 1|GLM[ -]5\.3 Flash|Astra) · (\d+) of (\d+) (?:note groups|second reviews|passes)$/.exec(stage);
  if (!match) return null;
  const legacy = match[1].startsWith('GLM');
  const astra = match[1] === 'Astra';
  const done = Number(match[2]), total = Number(match[3]);
  return {phase:legacy ? 'Finishing previous review' : astra ? 'Reviewing the tab' : 'Checking fingerings',
    label:legacy ? 'Previous review' : astra ? 'GPT-6.3 Astra' : 'Gemini Decisions 1',
    count:done + ' of ' + total + (legacy ? ' reviews' : astra ? ' passes' : ' note groups'),
    done, total, metered:total > 0 && done <= total};
}

export function generationStep(job) {
  const stage = String(job.stage || '');
  if (job.status === 'ready') return {index:3};
  if (job.status !== 'processing') return {};
  if (stage.includes('score and downloads')) return {index:3};
  const review = reviewProgress(stage);
  if (review) return {index:2, complete:review.metered && review.done === review.total};
  if (stage.startsWith('Detecting guitar notes') || stage.startsWith('Separating the guitar')) return {index:1};
  if (stage.includes('performance video')) return {index:0};
  return {};
}

export function stepStates(job, completed) {
  const {index, complete} = generationStep(job);
  if (index >= 1) completed.add(0);
  if (index >= 2) completed.add(1);
  if (index === 2 && !complete) completed.delete(index);
  if (complete) completed.add(index);
  // Astra checkpoints precede each call. The final saved pass count arrives
  // with the playable score, including when a review stopped early.
  let reviewState;
  if (job.status === 'ready' && job.reviewEngine === 'astra') {
    const {reviewed, total} = job.reviewCoverage || {};
    if (Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(reviewed) && reviewed >= 0 && reviewed <= total) {
      reviewState = reviewed === total ? 'complete' : 'incomplete';
    }
  }
  return Array.from({length:4}, (_, i) => {
    if (i === 2 && job.primaryReviewEnabled === false) return 'skipped';
    if (i === 2 && reviewState) return reviewState;
    return i === index ? 'current' : completed.has(i) ? 'complete' : 'unconfirmed';
  });
}

// The same deadline covers response headers and body consumption.
export function generationRequestSignal(signal, timeoutMs = 15000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

// Archived reviews preserve the runner's fixed, user-facing notices.
export function astraPaymentIssue(notice) {
  if (typeof notice !== 'string') return null;
  const message = notice.trim();
  if (message.startsWith('OpenRouter reported a spending limit')) return 'key_limit';
  if (message.startsWith('OpenRouter reported insufficient account credit')) return 'account_balance';
  if (/^OpenRouter (declined .+\(HTTP 402\)|declined the estimated cost|reported insufficient credit)/.test(message)) {
    return 'unknown';
  }
  return null;
}

export function astraNotice(notice, reviewed) {
  const message = typeof notice === 'string' ? notice.trim() : '';
  const issue = astraPaymentIssue(message);
  if (issue) {
    const saved = reviewed === 0 ? 'Your audio draft is ready.' : 'Your tab is saved.';
    const check = issue === 'key_limit' ? 'Check the spending limit for this key before resuming.'
      : issue === 'account_balance' ? 'Check your OpenRouter balance before resuming.'
      : 'Check your OpenRouter balance and the spending limit for this key before resuming.';
    return saved + ' ' + message + ' ' + check;
  }
  return message || (reviewed > 0 ? 'Astra’s corrections are applied to the tab and downloads.'
    : 'Astra review has not completed a pass yet.');
}
