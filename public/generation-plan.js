export function reviewSelection(input = {}) {
  return {primary:input.primaryReviewEnabled !== false, fullSong:input.audioSource === 'mix'};
}

export function plannedInput({videoId, startSeconds, mode}, selection) {
  // Explicitly disable second reviews even when a saved draft came from an older form.
  return {videoId, startSeconds, mode, primaryReviewEnabled:selection.primary, ...(selection.primary ? {reviewEngine:'astra'} : {}), secondaryReviewMode:'full', secondaryBudgetUsd:0,
    // A full song is separated into stems first and the guitar stem is transcribed.
    ...(selection.fullSong ? {audioSource:'mix'} : {})};
}

export function samePlannedRequest(signature, input) {
  try {
    const saved = JSON.parse(signature);
    return saved.videoId === input.videoId && saved.mode === input.mode && saved.startSeconds === input.startSeconds &&
      reviewSelection(saved).primary === input.primaryReviewEnabled &&
      (saved.audioSource ?? null) === (input.audioSource ?? null) &&
      (!input.primaryReviewEnabled || (saved.reviewEngine || 'gemini') === (input.reviewEngine || 'gemini'));
  } catch { return false; }
}
