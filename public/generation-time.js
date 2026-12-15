// Wall time in seconds. The calibration set contains three hosted 15-second
// previews and three hosted 96–275-second tracks. Queueing before a job and
// uncached full-track downloads were not measured.
export function reviewBlocks(seconds) {
  return Math.ceil(seconds / 15);
}

export function stageTimes({seconds, preview, catalog, reviewEngine, fullSong = false}) {
  const previewScale = Math.min(1, seconds / 15);
  // Uncached previews took 20–26 s. For a new full track the low end
  // allows for fixed startup, the high end scales that observed rate.
  const prepare = preview ? [2, 30] : catalog ? [1, 3] : [20, Math.max(30, 26 * seconds / 15)];
  const notes = preview ? [15, 30] : [Math.max(15, seconds * .12), 30 + seconds * .17];
  // Demucs ran at about 0.3-0.45x real time on four CPU threads and 1.5x on two in offline checks.
  // The range allows for slower hosts and loading the model. Hosted runs were not measured.
  const separate = fullSong ? [5 + seconds * .3, 20 + seconds * 1.8] : [0, 0];
  const detect = [notes[0] + separate[0], notes[1] + separate[1]];
  const gemini = preview ? [Math.max(2, 45 * previewScale), Math.max(5, 75 * previewScale)]
    : [Math.max(2, 1.2 * seconds), Math.max(5, 2.6 * seconds)];

  const blocks = reviewBlocks(seconds);
  return {prepare, detect, review:reviewEngine === 'astra' ? [120 * blocks, 420 * blocks] : gemini};
}

export function totalTime(stages, primary) {
  const included = [stages.prepare, stages.detect];
  if (primary) included.push(stages.review);
  return included.reduce(([low, high], stage) => [low + stage[0], high + stage[1]], [0, 0]);
}

export function formatTime([low, high]) {
  if (high <= 0) return '0 sec';
  const [divisor, unit, increment] = high >= 7200 ? [3600, 'hr', .5]
    : high >= 120 ? [60, 'min', 1] : [1, 'sec', 1];
  if (low < divisor && divisor > 1) {
    const short = low >= 60 ? Math.floor(low / 60) + ' min' : Math.floor(low) + ' sec';
    return short + '–' + Math.ceil(high / divisor / increment) * increment + ' ' + unit;
  }
  const start = Math.floor(low / divisor / increment) * increment;
  const end = Math.ceil(high / divisor / increment) * increment;
  return (start !== end ? start + '–' : '') + end + ' ' + unit;
}
