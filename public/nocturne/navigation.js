// Paged rows reserve space for the glow at either end. Scrolling rows
// use the same time scale and run uninterrupted to the canvas edges.
const lineSeconds = 2.5;
const inset = 0.088;
// A wider scrolling score reveals more music. The old moving playhead
// still uses the full page width. Dragging must use the same scale.
function pixelsPerSecond(width, moving) {
  const scale = width * (1 - 2 * inset) / lineSeconds;
  return moving ? scale : Math.min(262, scale);
}

// Media time can jump by a buffer on resume or arrive in chunks on mobile.
// Advance with the display refresh and gently correct against the recording.
// A real seek resets the clock explicitly. Never coast through a stalled video.
export function scoreClock(time, now, pausedAt) {
  let stamp = now;
  let first = true;
  return (media, frame, rate) => {
    const elapsed = (frame - stamp) / 1000;
    if (elapsed <= 0) return time;
    stamp = frame;
    // "playing" can precede the first audio sample. Don't animate up to
    // the stall limit and freeze while the recording is still starting.
    if (first && media === pausedAt) return time;
    // A delayed first paint gets one frame of motion. The media clock
    // often jumps a buffer ahead and holds, so let that pulse settle
    // before using it to speed up or slow down the score.
    const step = (first ? Math.min(elapsed, 1 / 60) : elapsed) * rate;
    const settling = first || frame - now < 80;
    first = false;
    const error = media - (time + step);
    if (elapsed > 0.25 || (!settling && Math.abs(error) > 0.25)) {
      time = media;
      return time;
    }
    // Ignore small timestamp jitter. Correct at most 12% per frame and
    // allow up to 80 ms between samples before holding for fresh audio.
    const correction = settling || Math.abs(error) < 0.006 ? 0
      : Math.sign(error) * Math.min(step * 0.12, Math.abs(error) * step * 5);
    const next = Math.min(time + step + correction, media + 0.08 * rate);
    time = Math.max(time, next);
    return time;
  };
}

export function fretSize(step, width, rows, cinema) {
  return cinema ? Math.min(26, step * 0.8) : Math.min(step * 0.97, width * (rows === 1 ? 0.038 : 0.036));
}

// Fast runs can crowd consecutive double-digit frets. Stretch just
// the crowded intervals, keeping notes in a chord together. Interpolate
// both ways so the playhead and finger drags use the same printed scale.
export function spaceFrets(events, width, size, moving) {
  const unit = size / pixelsPerSecond(width, moving);
  const edges = new Map();
  let extra = 0;
  const halfWidth = note => unit * ((note.fret >= 10 ? 0.94 : 0.58) + (note.natural_harmonic ? 0.75 : 0));
  const printed = events.map(event => {
    let time = event.time + extra;
    for (const note of event.notes) {
      if (edges.has(note.string)) time = Math.max(time, edges.get(note.string) + halfWidth(note));
    }
    for (const note of event.notes) edges.set(note.string, time + halfWidth(note));
    extra = time - event.time;
    return { ...event, time };
  });
  if (!extra) return null;

  function convert(time, from, to) {
    const i = positionAt(from, time, event => event.time);
    if (i < 0) return time;
    const elapsed = time - from[i].time;
    if (i === from.length - 1) return to[i].time + elapsed;
    return to[i].time + elapsed * (to[i + 1].time - to[i].time) / (from[i + 1].time - from[i].time);
  }
  return {
    events: printed,
    toScore: time => convert(time, events, printed),
    toMedia: time => convert(time, printed, events),
  };
}

export function makeLines(events) {
  const starts = [];
  for (const [index, event] of events.entries()) {
    if (!index || event.time - events[starts.at(-1)].time > lineSeconds) starts.push(index);
  }
  return starts;
}

export function positionAt(values, time, key) {
  let lo = 0,
    hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(values[mid]) <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export function attackAt(events, time) {
  return positionAt(events, time + 0.0005, (event) => event.time);
}

export function lineAt(starts, index) {
  return Math.max(
    0,
    positionAt(starts, index, (start) => start),
  );
}

// A slide is an explicit link to the next fret on the same string. Find
// the destination before laying out the viewport so a drag cannot change
// which notes are joined. Leave the landing on its exact time and reserve
// just enough space to read a quick grace chord and its diagonal strokes.
export function slideColumns(events, width, size, moving) {
  const columns = new Map();
  const next = new Map();
  const scale = pixelsPerSecond(width, moving);
  for (let i = events.length - 1; i >= 0; i--) {
    const marks = [];
    let offset = 0;
    for (const note of events[i].notes) {
      const { string, fret, slide_to_fret: to } = note;
      const target = next.get(string);
      next.set(string, { index: i, fret });
      if (!(to > 0 && fret > 0 && to !== fret && target?.fret === to)) continue;
      const j = target.index;
      const distance = (events[j].time - events[i].time) * scale + (columns.get(j)?.offset ?? 0);
      const fromEdge = size * (fret >= 10 ? 0.68 : 0.4);
      const toEdge = size * (to >= 10 ? 0.68 : 0.4);
      offset = Math.min(offset, distance - fromEdge - toEdge - size * 0.72);
      marks.push({ string, direction: Math.sign(to - fret), center: (distance + fromEdge - toEdge) / 2 });
    }
    if (!marks.length) continue;
    for (const mark of marks) mark.center -= offset / 2;
    columns.set(i, { marks, offset });
  }
  return columns;
}

export function layoutScore(events, starts, openingPage, time, rows, moving, width, singleStart = null, slides = null) {
  const active = attackAt(events, time);
  const current = lineAt(starts, active);
  const activeRow = moving && rows === 2 ? Math.abs(current - openingPage) % 2 : 0;
  const left = 0,
    right = width,
    padding = width * inset;
  const scale = pixelsPerSecond(width, moving);
  const single = moving && rows === 1;
  // After a drag, keep the exact window under the finger on release. Turn
  // the page only when the next attack would fall outside that window.
  const onset = events[active]?.time;
  if (!single) singleStart = null;
  else if (singleStart === null || time + 0.0005 < singleStart)
    singleStart = events[starts[current]]?.time ?? 0;
  else if (onset > singleStart + lineSeconds) singleStart = onset;
  const head = single ? left + padding + (time - singleStart) * scale : width * 0.352;
  const lines = [];
  const trails = [];
  for (let row = 0; row < rows; row++) {
    // The preview stays in its physical row when it becomes the playing line.
    const page = current + (row === activeRow ? 0 : 1);
    const originX = moving ? left + padding : head - row * (right - left);
    const originTime = single ? singleStart : moving ? events[starts[page]]?.time : time;
    const paged = moving && !single;
    // Follow ringing notes beyond the left edge of the canvas.
    // Keep those lights separate from the visible frets and tap targets.
    const lightEdge = !moving && row === activeRow ? -0.24 * width : left;
    const start = paged
      ? (starts[page] ?? events.length)
      : Math.max(0, attackAt(events, originTime + (lightEdge - originX) / scale));
    const end = paged ? (starts[page + 1] ?? events.length) : events.length;
    const notes = [];
    for (let index = start; index < end; index++) {
      const x = originX + (events[index].time - originTime) * scale + (slides?.get(index)?.offset ?? 0);
      if (x >= right || (single && events[index].time - singleStart > lineSeconds)) break;
      if (x >= left && (!single || events[index].time >= singleStart - 0.0005)) notes.push({ index, x });
      if (x < left && x >= lightEdge) trails.push({ index, x });
    }
    lines.push(notes);
  }
  const lightPositions = trails.length ? trails.concat(lines[activeRow]) : lines[activeRow];
  return { active, activeRow, lines, lightPositions, left, right, head, singleStart };
}

export function hitColumn(targets, x, y, width, height, rows) {
  const row = Math.floor((y / height) * rows);
  let closest = null;
  let distance = Infinity;
  for (const target of targets) {
    if (target.row !== row) continue;
    const dx = Math.abs(target.x - x);
    if (dx > Math.max(14, width * 0.042)) continue;
    // Closely spaced notes on different strings can be just a few pixels apart.
    const d = dx + Math.min(12, Math.abs(target.y - y) * 0.5);
    if (d < distance) {
      closest = target.time;
      distance = d;
    }
  }
  return closest;
}

// Match the printed time scale. Pulling the tab left reveals later notes,
// and the song slider remains available for longer jumps.
export function scrubTime(origin, dx, width, duration, moving = false) {
  return Math.max(0, Math.min(duration, origin - dx / pixelsPerSecond(width, moving)));
}

export function mountTabGestures(canvas, options) {
  const { currentTime, hitTest, begin, preview, finish, tap } = options;
  let gesture;
  canvas.addEventListener('pointerdown', (event) => {
    if (gesture || !event.isPrimary || event.button !== 0) return;
    const bounds = canvas.getBoundingClientRect();
    gesture = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      width: bounds.width,
      origin: currentTime(),
      // Songs load and change after the canvas listeners are installed.
      duration: options.duration,
      moving: options.moving,
      target: hitTest(event.clientX - bounds.left, event.clientY - bounds.top),
      dragging: false,
    };
    canvas.setPointerCapture(gesture.id);
  });

  function move(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    const dx = event.clientX - gesture.x;
    if (!gesture.dragging) {
      // Vertical drift can disqualify a tap, but never cancels a scrub.
      if (Math.abs(event.clientY - gesture.y) >= 6) gesture.target = null;
      if (Math.abs(dx) < 6) return;
      gesture.dragging = true;
      begin(gesture.origin);
    }
    const time = scrubTime(gesture.origin, dx, gesture.width, gesture.duration, gesture.moving);
    if (time !== gesture.time) {
      gesture.time = time;
      preview(time, time - gesture.origin);
    }
  }

  function end(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    const cancelled = event.type !== 'pointerup';
    if (!cancelled) move(event);
    const result = gesture;
    gesture = null;
    if (result.dragging) finish(cancelled ? result.origin : result.time, cancelled);
    else if (!cancelled && result.target !== null) tap(result.target);
  }

  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('lostpointercapture', end);
}
