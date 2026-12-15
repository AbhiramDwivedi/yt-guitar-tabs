import { mountExternalLinks, mountSheet } from './sheets.js';
import { mountDetails } from './details.js';
import { libraryEntries, mountPicker } from '../song-picker.js';
import { mountSave, savedEntries, sharedSong } from './shared.js';
import { updateSharePage } from '../share.js';
import { rememberPlayer } from './checkout.js';
import { loadPerformance, openingTime, songForId, songList, songURL } from './library.js';
import { bandHues, createBands } from './bands.js';
import { createStrings } from './strings.js';
import { drawChordLight } from './chord-light.js';
import { createOpalVelvet } from './opal-velvet.js';
import { createPixel } from './pixel.js';
import { createStarlight, starHues } from './starlight.js';
import { chordAccents, createGlowRenderer, glowFrame, nextGlow, noteEnergy, resolveGlow, soundingNotes, spotlightHues } from './glow.js';
import { attackAt, fretSize, hitColumn, layoutScore, lineAt, makeLines, mountTabGestures, scoreClock, slideColumns, spaceFrets } from './navigation.js';
import { createScrubFrames } from './scrub-frames.js';
import { createSnowfall, iceHues } from './snowfall.js';
import { createScrubAudio } from './scrub-audio.js';
import { resolveTheme, themes } from './themes.js';

const $ = (s) => document.querySelector(s);
const v = $('#film'),
  canvas = $('#notes'),
  ctx = canvas.getContext('2d'),
  seek = $('#seek'),
  view = $('#view');
const query = new URLSearchParams(location.search);
let effect = resolveGlow(query.get('glow'), query.get('song'));
const { drawGlow, drawGlimmers } = createGlowRenderer(ctx);
const drawStrings = createStrings(ctx);
let snow, pixel, stars, bands, opalVelvet;
let accents, slides;
let colorHue = null;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let pendingTime = null;
let stringCount = 6;
let frames, scrub;
let events = [];
let shared, spacing;
const scoreTime = time => spacing?.toScore(time) ?? time;
const mediaTime = time => spacing?.toMedia(time) ?? time;
let starts = [];
let openingPage = 0;
const targets = [];
let previewTime = null;
let previewFrame = 0;
let slider;
const currentTime = () => previewTime ?? pendingTime ?? v.currentTime;

const theme = resolveTheme(query.get('theme'));
const rows = 1;
let moving = !effect;
let singleStart = null;
let cinema = false;
let raf, clock, lastDrawn, pausedAt;
const clamp = (n, a, b) => Math.max(a, Math.min(n, b));
function timestamp(t) {
  return Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
}
function resize() {
  slides = null;
  cinema = getComputedStyle(view).getPropertyValue('--cinema').trim() === '1';
  const dpr = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
  canvas.width = Math.round(canvas.clientWidth * dpr);
  canvas.height = Math.round(canvas.clientHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}
function ink(h, l, a = 1) {
  return 'hsla(' + h + ',100%,' + l + '%,' + a + ')';
}
function disc(x, y, r, fill) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
}
// The orb is the only colored part of the score. A dark center keeps white numbers legible.
function orb(cx, cy, r, fret, h, strength) {
  ctx.save();
  ctx.translate(cx, cy);
  const light = Math.min(fret / 16, 1);
  const R = r * (1 + strength * 2.5);
  const bloom = ctx.createRadialGradient(0, 0, 0, 0, 0, R);
  bloom.addColorStop(0, ink(h, 65, 0.94));
  bloom.addColorStop(0.22, ink(h, 59, 0.58));
  bloom.addColorStop(0.47, ink(h, 56, 0.21));
  bloom.addColorStop(0.73, ink(h, 60, 0.06));
  bloom.addColorStop(1, ink(h, 60, 0));
  disc(0, 0, R, bloom);
  const core = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
  core.addColorStop(0, ink(h, 17 + light * 9));
  core.addColorStop(0.51, ink(h, 27 + light * 8));
  core.addColorStop(0.82, ink(h, 52 + light * 21));
  core.addColorStop(1, ink(h, 78 + light * 17));
  disc(0, 0, r, core);
  ctx.lineWidth = 0.8;
  ctx.strokeStyle = ink(h, 91, 0.83);
  ctx.stroke();
  ctx.restore();
}

const outlines = {
  opal: ['#090912', 0.24],
  velvet: ['#130409', 0.24],
  starlight: ['#070e21', 0.26],
  snowfall: ['#051c34', 0.26],
  glimmer: ['#050505b8', 0.22],
  default: ['#050505b8', 0.16],
};
function drawFret(fret, x, y, size, upcoming) {
  ctx.font = '500 ' + size + 'px Menlo,monospace';
  if (effect) {
    // A dark outline keeps the number legible through a bright flash.
    const [stroke, weight] = outlines[effect] ?? outlines.default;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = size * weight;
    ctx.lineJoin = 'round';
    ctx.strokeText(String(fret), x, y + 0.42);
  }
  ctx.fillStyle = '#fff';
  if (upcoming && effect === 'snowfall') ctx.fillStyle = '#c9edff';
  ctx.fillText(String(fret), x, y + 0.42);
}
const roseHues = [346, 327, 311, 337, 354, 321, 341];
function drawLights(t, layout, step, cy, size, w, rowHeight) {
  const { active, lightPositions: positions } = layout;
  let hues = effect && theme === themes[0] ? spotlightHues : theme.hues;
  if (effect === 'snowfall') hues = iceHues;
  if (effect === 'pixel') hues = roseHues;
  if (effect === 'starlight') hues = starHues;
  if (effect === 'bands') hues = bandHues;
  const hueFor = (note) => colorHue ?? hues[note.string - 1];
  const reduced = reducedMotion.matches || canvas.classList.contains('dragging');
  // A single radius per layout keeps the light round on one- and two-digit frets.
  const radius = Math.min(step * 0.47, size * 0.86);
  const useOpalVelvet = effect === 'opal' || effect === 'velvet';
  // In alternating rows the current column takes the place of the playhead.
  const column = moving && rows === 2 ? positions.find(({ index }) => index === active) : null;
  if (effect === 'bands') {
    bands ??= createBands(ctx);
    bands.draw(t, events, column ? { ...layout, head: column.x } : layout, cy, step, size, w, hueFor, reduced);
    return;
  }
  const sounding = soundingNotes(events, positions, active);
  let power = 0;
  for (const hit of sounding) {
    const { index, x, note } = hit;
    const start = events[index].time;
    const frame = glowFrame(Math.max(0, t - start), note.end - start, index === active, reduced);
    if (!frame) continue;
    // Keep quiet notes legible. Most of the dynamic range is in the surrounding light.
    const energy = noteEnergy(note);
    frame.level *= 0.7 + 0.3 * energy;
    if (x < 0) frame.level *= Math.max(0, 1 + x / (0.24 * w));
    hit.frame = frame;
    hit.strength = theme.glow * (0.38 + 1.13 * energy);
    power += frame.level * hit.strength;
  }
  if (effect === 'strings') {
    drawStrings(column?.x ?? layout.head, cy, radius, sounding, hueFor, accents);
    return;
  }
  if (useOpalVelvet) {
    opalVelvet ??= createOpalVelvet(ctx);
    opalVelvet.backdrop(effect, column?.x ?? layout.head, layout.activeRow * rowHeight, rowHeight, w,
      Math.min(1, power / 3));
  }
  if (!reduced && ['pixel', 'glimmer', 'spark', 'snowfall'].includes(effect)) {
    // Floating hearts finish independently of the next attack. Limit
    // overlap in fast passages and keep the other accents on the chord.
    let hearts = 0;
    for (let i = positions.length - 1; i >= 0; i--) {
      const { index, x } = positions[i];
      if (index > active) continue;
      const age = t - events[index].time;
      if (age >= (effect === 'pixel' ? 0.88 : 0.54)) break;
      const chord = accents.get(index);
      if (!chord || age < 0) continue;
      const { notes, impact } = chord;
      const ys = notes.map((note) => cy(note.string));
      if (effect === 'pixel') {
        const origin = moving ? Math.max(x, size * 5.5) : layout.head;
        pixel.chord(origin, ys, size, step, age, impact, colorHue ?? 333, events[index].time);
        if (++hearts === 2) break;
        continue;
      }
      drawChordLight(ctx, effect, x, ys, notes.map(hueFor), size, age, impact);
      break;
    }
  }
  for (const { index, x, note, frame, strength } of sounding) {
    if (!frame) continue;
    const event = events[index];
    const { string, fret } = note;
    const hue = hueFor(note);
    if (useOpalVelvet) {
      opalVelvet.hit(effect, x, cy(string), radius, frame, strength, colorHue);
    } else if (effect === 'pixel') {
      pixel.hit(x, cy(string), size, step, note, frame, strength, hue);
    } else if (effect === 'snowfall') {
      const r = Math.min(step * 0.48, size * 0.91);
      snow.hit(x, cy(string), r, hue, note, frame, strength);
    } else if (effect) {
      const lens = effect === 'starlight' ? 'glass' : effect;
      drawGlow(lens, x, cy(string), radius, hue, note, frame, strength, event.notes, rowHeight);
    } else {
      ctx.globalAlpha = frame.level;
      orb(x, cy(string), radius, fret, hue, strength);
      ctx.globalAlpha = 1;
    }
  }
  if (effect === 'glimmer' && !reduced) drawGlimmers(t, events, positions, cy, radius, hueFor);
}

function drawSlides(positions, cy, size) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.beginPath();
  for (const { index, x } of positions) {
    const column = slides.get(index);
    if (!column) continue;
    for (const { string, direction, center } of column.marks) {
      const y = cy(string);
      ctx.moveTo(x + center - size * 0.19, y + direction * size * 0.29);
      ctx.lineTo(x + center + size * 0.19, y - direction * size * 0.29);
    }
  }
  ctx.strokeStyle = '#08080ce0';
  ctx.lineWidth = size * 0.24;
  ctx.stroke();
  ctx.strokeStyle = effect === 'snowfall' ? '#c9edff' : '#ffffffeb';
  ctx.lineWidth = Math.max(1.25, size * 0.105);
  ctx.stroke();
  ctx.restore();
}

function score(t, w, H) {
  const rowHeight = H / rows,
    step = rowHeight / (stringCount + (rows === 1 ? 1.55 : 1.15)),
    sz = fretSize(step, w, rows, cinema);
  if (!slides) {
    if (shared) {
      spacing = spaceFrets(events, w, sz, moving);
      starts = makeLines(spacing?.events ?? events);
      singleStart = null;
    }
    slides = slideColumns(spacing?.events ?? events, w, sz, moving);
  }
  const layout = layoutScore(spacing?.events ?? events, starts, openingPage, scoreTime(t), rows, moving, w, singleStart, slides);
  singleStart = layout.singleStart;
  const { active, activeRow, lines, lightPositions, left, right, head } = layout;
  const showHead = !moving || (rows === 1 && canvas.classList.contains('dragging'));
  targets.length = 0;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const winter = effect === 'snowfall';
  if (effect === 'pixel') pixel ??= createPixel(ctx, events, accents, stringCount);
  const pixelScale = effect === 'pixel' ? ctx.getTransform().a : 1;
  const still = reducedMotion.matches || canvas.classList.contains('dragging');
  if (winter) {
    snow ??= createSnowfall(ctx);
    snow.sky(still ? 0 : t, w, H);
  }
  if (effect === 'starlight') {
    stars ??= createStarlight(ctx, events);
    stars.draw(t, w, H, still);
  }
  for (let row = 0; row < rows; row++) {
    const playingLine = row === activeRow;
    const mid = (row + 0.5) * rowHeight;
    const cy = (s) => mid + (s - (stringCount + 1) / 2) * step;
    for (let s = 1; s <= stringCount; s++) {
      const y = cy(s);
      const gray = theme.strings * (playingLine ? 1 : 0.8);
      ctx.fillStyle = winter ? 'rgba(168,218,255,' + gray / 255 + ')' : grayBackground(gray);
      ctx.fillRect(0, y - 0.35, w, 0.7);
    }
    ctx.save();
    if (playingLine && showHead && head >= left && head < right) {
      const g = ctx.createLinearGradient(0, cy(1) - step, 0, cy(stringCount) + step);
      g.addColorStop(0, '#fff0');
      g.addColorStop(0.16, '#ffffffe0');
      g.addColorStop(0.85, '#ffffffa6');
      g.addColorStop(1, '#fff0');
      ctx.fillStyle = g;
      ctx.fillRect(head - 0.63, cy(1) - step, 1.26, (stringCount + 1) * step);
      if (winter) snow.line(head, cy(1), step, stringCount);
      if (effect === 'pixel') pixel.line(head, cy(1), step, stringCount);
    }
    // Draw lit strings first to leave clean gaps under the digits.
    if (playingLine && effect === 'strings') drawLights(t, layout, step, cy, sz, w, rowHeight);
    const positions = lines[row];
    if (effect === 'starlight') stars.cues(t, positions, cy(1) - 0.69 * step, step, still);
    for (const { index, x } of positions) {
      for (const { string, fret, natural_harmonic } of events[index].notes) {
        const y = cy(string);
        targets.push({ row, x, y, time: events[index].time });
        const width = sz * ((fret >= 10 ? 1.34 : 0.81) + (natural_harmonic ? 1.2 : 0));
        ctx.fillStyle = effect === 'starlight' ? '#0b1125' : grayBackground(theme.background);
        ctx.fillRect(x - width * 0.5, y - 0.65, width, 1.55);
        if (showHead && playingLine && Math.abs(x - head) < width * 0.5 + 1) {
          ctx.fillRect(x - width * 0.5, y - sz * 0.48, width, sz * 0.96);
        }
      }
    }
    if (playingLine && effect !== 'strings') drawLights(t, layout, step, cy, sz, w, rowHeight);
    if (playingLine && effect === 'pixel' && !still) {
      pixel.cheer(t, layout, moving, cy(1), step, pixelScale);
    }
    if (slides.size) drawSlides(positions, cy, sz);
    for (const { index, x } of positions) {
      if (!moving) ctx.globalAlpha = clamp(Math.min(x - left, right - x) / (0.037 * w), 0, 1);
      for (const note of events[index].notes) {
        const y = cy(note.string);
        const label = note.natural_harmonic ? `<${note.fret}>` : note.fret;
        if (effect === 'pixel') pixel.fret(label, x, y, sz, step, pixelScale);
        else drawFret(label, x, y, sz, index > active);
      }
    }
    ctx.restore();
  }
}
function draw(t = clock ? lastDrawn : currentTime()) {
  lastDrawn = t;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!slider?.started) seek.value = t;
  seek.style.setProperty('--pct', (100 * t) / +seek.max + '%');
  if ($('#now').textContent !== timestamp(t)) $('#now').textContent = timestamp(t);
  if (!w || !h) return;
  ctx.clearRect(0, 0, w, h);
  if (events.length) score(t, w, h);
}
function stopClock() {
  cancelAnimationFrame(raf);
  clock = null;
}
function tick(frame) {
  if (!clock || v.paused || v.seeking) return stopClock();
  const t = Math.min(+seek.max, clock(v.currentTime, frame, v.playbackRate));
  if (t !== lastDrawn) draw(t);
  raf = requestAnimationFrame(tick);
}
function startClock() {
  if (clock || v.paused || v.seeking || pendingTime !== null || previewTime !== null) return;
  // Anchor to the frame the listener saw while paused. Starting the clock
  // on "playing" excludes the time the browser spent buffering.
  clock = scoreClock(lastDrawn ?? v.currentTime, performance.now(), pausedAt);
  pausedAt = undefined;
  // A backlogged refresh can be stamped well before this callback runs.
  // Use the actual start of the first paint, then follow display refreshes.
  raf = requestAnimationFrame(() => tick(performance.now()));
}
function toggle() {
  if (!events.length) return;
  if (!v.paused) {
    v.pause();
    return;
  }
  pausedAt = v.currentTime;
  v.play().catch((e) => {
    if (e.name === 'AbortError') return;
    $('#alert').textContent = 'Tap the performance to start audio.';
    $('#alert').hidden = false;
  });
}
function updatePlaying() {
  $('#gesture-hint').hidden = !v.paused || !$('#enable-scrub').hidden;
  $('#play use').setAttribute('href', v.paused ? '#triangle' : '#pause');
  $('#play').setAttribute('aria-label', v.paused ? 'Play' : 'Pause');
}
// The finger is the clock during a drag. Never issue video seeks from the
// pointermove stream, and draw at most once per screen refresh.
function previewAt(time) {
  previewTime = time;
  scrub.move(time);
  if (previewFrame) return;
  previewFrame = requestAnimationFrame(() => {
    previewFrame = 0;
    draw();
    frames.preview(previewTime, !!slider);
  });
}
function seekTo(time) {
  stopClock();
  pausedAt = undefined;
  cancelAnimationFrame(previewFrame);
  previewFrame = 0;
  previewTime = null;
  frames.finish();
  pendingTime = time;
  if (v.readyState >= 1) {
    // A redundant seek to zero clears the poster in WebKit before the first frame is visible.
    if (time !== 0 || v.currentTime !== 0) v.currentTime = time;
    pendingTime = null;
    if (!v.seeking) frames.reveal();
  }
  draw();
  if (v.readyState >= 3) startClock();
}
function jump(seconds) {
  if (!events.length) return;
  const time = clamp(currentTime() + seconds, 0, Number(seek.max));
  singleStart = null;
  openingPage = lineAt(starts, attackAt(events, time));
  seekTo(time);
}
function scrubPrompt(needTap) {
  $('#enable-scrub').hidden = !needTap;
  updatePlaying();
}
for (const type of ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown']) {
  view.addEventListener(type, () => scrub?.unlock(), { passive: true });
}
v.addEventListener('volumechange', () => {
  if (v.muted || !v.volume) {
    scrub?.end();
    $('#enable-scrub').hidden = true;
    updatePlaying();
  } else scrub?.unlock();
});
window.addEventListener('pagehide', () => scrub?.end());
let resumeAfterDrag = false;
let dragStart;
mountTabGestures(canvas, {
  currentTime: () => scoreTime(currentTime()),
  get duration() { return scoreTime(Number(seek.max)); },
  get moving() { return moving; },
  hitTest: (x, y) => hitColumn(targets, x, y, canvas.clientWidth, canvas.clientHeight, rows),
  begin(origin) {
    dragStart = singleStart;
    if (dragStart !== null && dragStart > origin) dragStart = origin;
    resumeAfterDrag = !v.paused;
    v.pause();
    canvas.classList.add('dragging');
    scrub.begin(mediaTime(origin));
  },
  preview(time, offset) {
    if (dragStart !== null) singleStart = dragStart + offset;
    previewAt(mediaTime(time));
  },
  finish(position, cancelled) {
    const time = mediaTime(position);
    scrub.end();
    canvas.classList.remove('dragging');
    if (cancelled) singleStart = dragStart;
    seekTo(time);
    if (resumeAfterDrag && v.paused && time < Number(seek.max)) toggle();
  },
  tap(time) {
    seekTo(time);
  },
});

v.onplay = () => {
  if (events.length) $('#alert').hidden = true;
  updatePlaying();
};
v.onplaying = startClock;
v.onwaiting = v.onseeking = stopClock;
v.onpause = () => {
  if (!v.paused) return;
  // The last animation callback can observe paused and stop before this event.
  const hold = !v.ended && Math.abs(lastDrawn - v.currentTime) < 0.1;
  stopClock();
  updatePlaying();
  if (!hold) draw();
};
function warmNearby() {
  if (frames && v.paused && !v.seeking && previewTime === null && !navigator.connection?.saveData) {
    frames.warm(currentTime());
    frames.prepareSlider();
  }
}
// Cancel native selection without canceling pointer events, range input or pinch zoom.
view.addEventListener('selectstart', event => {
  if (!event.target.closest?.('dialog, a, textarea, [contenteditable]')) event.preventDefault();
});
canvas.addEventListener('pointerdown', () => frames.warm(currentTime()));
v.addEventListener('pause', warmNearby);
v.onseeked = () => {
  if (v.seeking || previewTime !== null) return;
  frames.reveal();
  warmNearby();
  draw();
  if (v.readyState >= 3) startClock();
};
v.onloadeddata = () => {
  if (!navigator.connection?.saveData) scrub.prepare();
  draw();
};
v.onerror = () => {
  $('#alert').textContent = 'The recording could not load. Reload to try again.';
  $('#alert').hidden = false;
};
$('#movie').onclick = $('#play').onclick = toggle;
$('#movie').onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggle();
  }
};
mountSheet($('#prefs'), $('#settings'));
mountExternalLinks(view, $('#confirm-link'));
const colorPreference = 'nocturne.color';
const colors = $('#colors');
function applyColor(input) {
  input.checked = true;
  colorHue = input.value === 'pink' ? 332 : input.value === 'ice' ? 203 : null;
}
try {
  const saved = localStorage.getItem(colorPreference);
  const option = [...colors.elements].find(input => input.value === saved);
  if (option) applyColor(option);
} catch {}
colors.onchange = ({ target }) => {
  applyColor(target);
  try { localStorage.setItem(colorPreference, target.value); } catch {}
  draw();
};
const scrubSound = $('#scrub-sound');
const scrubPreference = 'nocturne.scrubSound';
try { scrubSound.checked = localStorage.getItem(scrubPreference) !== 'off'; } catch {}
scrubSound.onchange = () => {
  const enabled = scrubSound.checked;
  try { localStorage.setItem(scrubPreference, enabled ? 'on' : 'off'); } catch {}
  scrub?.setEnabled(enabled);
  if (enabled) {
    scrub?.unlock();
    scrub?.prepare();
  }
};
$('#sound').onclick = () => {
  v.muted = !v.muted;
  $('#sound').setAttribute('aria-pressed', v.muted);
  $('#sound').setAttribute('aria-label', v.muted ? 'Unmute audio' : 'Mute audio');
};
$('#back').onclick = () => jump(-3);
$('#forward').onclick = () => jump(3);
$('#rate').onclick = () => {
  v.playbackRate = { 1: 0.75, 0.75: 0.5, 0.5: 1 }[v.playbackRate] || 1;
  $('#rate').textContent = v.playbackRate + '×';
};
// Let the native range control keep its own hit testing and keyboard behavior.
seek.onpointerdown = (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  frames.prepareSlider();
  slider = { id: event.pointerId, origin: currentTime(), playing: !v.paused };
};
seek.oninput = () => {
  const time = +seek.value;
  if (slider && !slider.started) {
    slider.started = true;
    v.pause();
    scrub.begin(slider.origin);
  }
  singleStart = null;
  openingPage = lineAt(starts, attackAt(events, time));
  if (slider) previewAt(time);
  else seekTo(time);
};
function releaseSlider(event) {
  if (!slider || (event.pointerId != null && slider.id !== event.pointerId)) return;
  const { started, playing, origin } = slider;
  slider = null;
  if (!started) return;
  scrub.end();
  const cancelled = event.type === 'pointercancel';
  const time = cancelled ? origin : +seek.value;
  seekTo(time);
  if (playing && v.paused && time < +seek.max) toggle();
}
window.addEventListener('pointerup', releaseSlider);
window.addEventListener('pointercancel', releaseSlider);
window.addEventListener('blur', releaseSlider);
if (!document.fullscreenEnabled) $('#enlarge').hidden = true;
$('#enlarge').onclick = () =>
  document.fullscreenElement ? document.exitFullscreen() : $('#phone').requestFullscreen();
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.target.closest?.('dialog') || !$('#song-list').hidden || e.target === seek) return;
  if (e.key === ' ' && !e.target.matches('button')) {
    e.preventDefault();
    toggle();
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    jump(e.key === 'ArrowLeft' ? -3 : 3);
  }
});
function metadataReady() {
  if (v.videoWidth && v.videoHeight) view.style.setProperty('--ratio', v.videoWidth / v.videoHeight);
  if (pendingTime !== null && previewTime === null) seekTo(pendingTime);
}
v.onloadedmetadata = metadataReady;
function grayBackground(value) {
  return 'rgb(' + value + ' ' + value + ' ' + value + ')';
}
function mountLighting() {
  const button = $('#lighting');
  const label = name => name[0].toUpperCase() + name.slice(1);
  function apply(name) {
    effect = name;
    slides = null;
    moving = !effect; // Retain the playhead behavior of old Original links.
    const current = effect ?? 'original';
    view.dataset.glow = current;
    button.value = current;
    button.title = label(current) + ' lighting. Switch to ' + label(nextGlow(effect));
    button.setAttribute('aria-label', button.title);
  }
  button.onclick = () => {
    apply(nextGlow(effect));
    const url = new URL(location.href);
    url.searchParams.set('glow', effect);
    history.replaceState(null, '', url);
    if (!reducedMotion.matches) {
      button.animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }],
        { duration: 210, easing: 'ease-out' });
    }
    draw();
  };
  apply(effect);
  return apply;
}
const applyLighting = mountLighting();
reducedMotion.addEventListener('change', () => draw());
view.dataset.title = theme.title;
view.style.setProperty('--paper', grayBackground(theme.background));
view.style.setProperty('--film-filter', theme.contrast === 1 ? 'none' : `contrast(${theme.contrast})`);
new ResizeObserver(resize).observe(canvas);

function credit(song) {
  if (!song.preview) return song.artist;
  const start = song.sourceStart;
  return song.artist + ' · ' + timestamp(start) + '–' + timestamp(start + song.durationSeconds) + ' preview';
}

const updateDetails = mountDetails(v);

function playPerformance(song, data, params) {
  const playing = !v.paused;
  const speed = v.playbackRate;
  v.pause();
  stopClock();
  cancelAnimationFrame(previewFrame);
  previewFrame = 0;
  slider = previewTime = singleStart = null;
  resumeAfterDrag = false;
  frames?.dispose();
  scrub?.dispose();
  frames = createScrubFrames($('#scrub-frame'), data.config);
  scrub = createScrubAudio(v, scrubPrompt, data.config);
  scrub.setEnabled(scrubSound.checked);
  scrubPrompt(false);

  events = data.events;
  shared = !!song.share;
  spacing = null;
  slides = null;
  stringCount = data.strings;
  pendingTime = openingTime(song, events, params, location.pathname.startsWith('/nocturne/'));
  starts = makeLines(events);
  openingPage = lineAt(starts, attackAt(events, pendingTime));
  accents = chordAccents(events);
  pixel = null;
  stars = null; // Starlight caches the attacks of the current arrangement.
  targets.length = 0;

  view.dataset.song = song.id;
  updateDetails(song);
  // Keep the chevron with the final word when the title wraps.
  const lastWord = song.title.lastIndexOf(' ') + 1;
  const end = document.createElement('span');
  end.textContent = song.title.slice(lastWord);
  $('#track').replaceChildren(song.title.slice(0, lastWord), end);
  $('#artist').textContent = credit(song);
  $('#song').dataset.length = song.title.length > 25 ? 'long' : song.title.length > 17 ? 'medium' : 'short';
  $('#song').setAttribute('aria-label', 'Choose song, ' + song.title + ', ' + credit(song));
  document.title = song.title + ' · YouTube to Guitar Tabs';
  canvas.setAttribute('aria-label', 'Synchronized ' + (stringCount === 7 ? 'seven' : 'six') + '-string guitar tablature');
  seek.max = song.durationSeconds;
  $('#duration').textContent = timestamp(Math.round(song.durationSeconds));
  $('#lighting').disabled = false;
  $('#transport').inert = canvas.inert = false;
  $('#alert').hidden = true;
  v.setAttribute('aria-label', song.title + ' performed by ' + song.artist);
  view.style.setProperty('--ratio', data.config.width / data.config.height);
  v.poster = song.poster;
  v.defaultPlaybackRate = speed;
  v.src = song.video;
  v.load();
  v.playbackRate = speed;
  draw();
  if (playing) toggle();
}

async function mountLibrary() {
  const response = await fetch('/data/songs.json');
  if (!response.ok) throw new Error('Missing catalog');
  const catalog = await response.json();
  const songs = songList(catalog);
  let request, current;
  const add = { value: '/?add=1', title: 'Transcribe your own', detail: 'YouTube', divider: true };
  const performances = songs.map(song => ({
    value: song.id, title: song.title, detail: credit(song), poster: song.poster, glow: resolveGlow(null, song.id),
  }));
  let personal = [];
  let revision = 0;
  const selectShare = mountSave($('#save-share'), $('#save-status'), () => {
    personal = [];
    if (!$('#song-list').hidden) refreshLibrary();
  });
  async function refreshLibrary() {
    const turn = ++revision;
    const [saved, jobs] = await Promise.all([savedEntries().catch(() => []), libraryEntries().catch(() => [])]);
    const entries = [...saved, ...jobs];
    if (turn !== revision || $('#song-list').hidden) return;
    if (!personal.length && !entries.length) return;
    personal = entries;
    picker.refresh();
    // End may have focused checkout before private rows arrived above it.
    $('#song-list button:focus-visible')?.scrollIntoView({ block: 'nearest' });
  }
  const picker = mountPicker($('#song'), $('#song-list'),
    () => [...performances, ...personal, add],
    id => {
      if (id === add.value || id.startsWith('/?job=')) {
        request?.abort();
        v.pause();
        if (current) rememberPlayer(current, currentTime(), effect ?? 'original', query.get('theme'));
        location.assign(id + '&from=nocturne');
        return;
      }
      if (id.startsWith('/?share=')) id = new URL(id, location.href).searchParams.get('share');
      if (id === current) {
        request?.abort();
        view.setAttribute('aria-busy', 'false');
        return;
      }
      open(songURL(location.href, id), true);
    }, 'page', refreshLibrary, 0.8);
  // Private entries must be fetched again when returning from checkout.
  window.addEventListener('pagehide', () => {
    revision++;
    personal = [];
    picker.close();
    $('#song-list').replaceChildren();
  });
  $('#song').disabled = false;

  // Keep the current performance usable until the next tab is ready. A late
  // network response must never replace a more recent song choice.
  async function open(url, push) {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const id = url.searchParams.get('song');
    const shares = url.searchParams.getAll('share');
    let song;
    view.setAttribute('aria-busy', 'true');
    try {
      if (shares.length > 1) throw new Error('Ambiguous share');
      song = shares.length ? await sharedSong(shares[0], signal) : songForId(songs, id);
      const data = await loadPerformance(song, signal);
      if (signal.aborted) return;
      if (push) history.pushState(null, '', url);
      updateSharePage(url, catalog, song);
      const params = new URLSearchParams(location.search);
      applyLighting(resolveGlow(params.get('glow'), song.id));
      playPerformance(song, data, params);
      current = song.id;
      selectShare(song.share);
      picker.setCurrent(song.share ? '/?share=' + song.share : current);
    } catch (error) {
      if (signal.aborted) return;
      $('#alert').textContent = shares.length ? 'This shared tab is unavailable. Choose another song.'
        : 'Could not load ' + song.title + '. Choose a song to try again.';
      $('#alert').hidden = false;
    } finally {
      if (!signal.aborted) view.setAttribute('aria-busy', 'false');
    }
  }
  window.addEventListener('popstate', () => {
    picker.close();
    open(new URL(location.href), false);
  });
  // Some older sign-in links return directly to the public player.
  const url = new URL(location.href);
  const notice = query.get('connection');
  const library = query.get('library') === '1';
  if (library || query.has('connection')) {
    for (const key of ['connection', 'action', 'library']) url.searchParams.delete(key);
    history.replaceState(null, '', url);
  }
  await open(url, false);
  if (notice === 'denied' || notice === 'error') {
    if (current) {
      $('#alert').textContent = notice === 'denied' ? 'OpenRouter authorization was canceled.' : 'Could not connect to OpenRouter. Try connecting again.';
      $('#alert').hidden = false;
    }
  } else if (library) picker.open();
}
mountLibrary().catch(() => {
  $('#alert').textContent = 'Could not load the song list. Reload to try again.';
  $('#alert').hidden = false;
});
