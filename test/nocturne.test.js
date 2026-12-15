import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chordAccents, effects, glimmerPattern, glowFrame, nextGlow, noteEnergy, resolveGlow, soundingNotes } from '../public/nocturne/glow.js';
import {
  attackAt,
  hitColumn,
  layoutScore,
  lineAt,
  makeLines,
  mountTabGestures,
  scoreClock,
  scrubTime,
} from '../public/nocturne/navigation.js';
import test from 'node:test';
import { shootingStars } from '../public/nocturne/starlight.js';
import { createPixel } from '../public/nocturne/pixel.js';
import { crystalMotion } from '../public/nocturne/snowfall.js';
import { resolveTheme, themes, validateTheme } from '../public/nocturne/themes.js';

test('Nocturne settings offer note color and scrub sound and respect old theme links', () => {
  assert.equal(resolveTheme(null).id, 'nocturne');
  assert.equal(resolveTheme('unknown').id, 'nocturne');
  assert.equal(resolveTheme('studio').id, 'studio');
  const page = readFileSync(new URL('../public/nocturne/index.html', import.meta.url), 'utf8');
  assert.match(page, /<dialog id="settings" aria-labelledby="settings-title">/);
  assert.doesNotMatch(page, /id="(?:glows|effects)"|role="group" aria-label="Lighting"/);
  const choices = page.split('<fieldset id="colors">')[1].split('</fieldset>')[0];
  assert.match(choices, /<legend>Color<\/legend>/);
  assert.deepEqual([...choices.matchAll(/type="radio" name="color" value="(\w+)"( checked)? \/>([^<]+)/g)]
    .map(([, value, checked, label]) => [value, !!checked, label]),
    [['palette', true, 'Palette'], ['pink', false, 'Pink'], ['ice', false, 'Ice blue']]);
  assert.match(page, /role="switch" id="scrub-sound" checked/);
  assert.ok(page.includes('<h2 id="settings-title">Settings</h2>'));
  assert.ok(page.includes('Tap a note or swipe along the score'));
  assert.doesNotMatch(page, /id="(?:layout|theme|skin|density|motion|jump|passages|count)"/);
  const marks = readFileSync(new URL('../public/nocturne/lighting-marks.svg', import.meta.url), 'utf8');
  assert.ok(marks.includes(`viewBox="0 0 48 ${effects.length * 32}"`));
});

test('the lighting button cycles seven effects up top and volume sits opposite speed', () => {
  const page = readFileSync(new URL('../public/nocturne/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/nocturne/player.css', import.meta.url), 'utf8');
  const top = page.split('<div id="top">')[1].split('</div>')[0];
  assert.match(top, /<button id="lighting" /);
  assert.doesNotMatch(top, /id="sound"/);
  const row = page.split('<div id="row">')[1].split('</div>')[0];
  assert.deepEqual([...row.matchAll(/<button [^>]*?id="([a-z]+)"/g)].map(m => m[1]),
    ['rate', 'back', 'play', 'forward', 'sound']);
  assert.equal(nextGlow('opal'), 'bloom');
  assert.equal(nextGlow(null), 'bloom');
  for (const [i, effect] of effects.entries()) {
    assert.equal(nextGlow(effect), effects[(i + 1) % effects.length]);
    assert.ok(css.includes(`#lighting[value="${effect}"]`));
  }
});

test('the built-in Nocturne skins round-trip as seven-string theme files', () => {
  assert.equal(new Set(themes.map((theme) => theme.id)).size, themes.length);
  for (const theme of themes) assert.deepEqual(validateTheme(JSON.parse(JSON.stringify(theme))), theme);
});

test('skin imports cannot set styles, change playback, or omit a string', () => {
  for (const patch of [
    { css: 'body{}' },
    { src: 'video.mp4' },
    { title: 'url(foo)' },
    { glow: null },
    { hues: [0, 1, 2, 3, 4, 5] },
    { hues: [0, 1, 2, 3, 4, 5, 361] },
    { id: '../escape' },
    { background: 255 },
  ])
    assert.throws(() => validateTheme({ ...themes[0], ...patch }), /Invalid theme/);
});

function attack(time, strings, duration = 0.15) {
  return { time, notes: strings.map(string => ({ string, fret: 3, start: time, end: time + duration })) };
}

// Eleven quarter-second attacks fit on a 2.5 second page.
const events = Array.from({ length: 88 }, (_, i) => attack(i / 4, i % 2 ? [1] : [1, 2, 3]));
events[12] = attack(3, [5], 1.5);
const chord = attack(5, [1, 2, 3, 4, 6], 0.45);
for (const note of chord.notes) if ([3, 4].includes(note.string)) note.end = 5.15;
events[20] = chord;
events[21] = attack(5.25, [6], 0.5);
events[22] = attack(5.5, [6]);
const starts = makeLines(events);
const openingPage = lineAt(starts, attackAt(events, 0.01));
const layout = (time, moving = true, rows = 2) =>
  layoutScore(events, starts, openingPage, time, rows, moving, 390);

test('a preview becomes the active row in place and the finished row alone advances', () => {
  const first = layout(0.01);
  const second = layout(2.75);
  const third = layout(5.5);
  assert.deepEqual(
    [first, second, third].map((l) => l.activeRow),
    [0, 1, 0],
  );
  assert.deepEqual(first.lines[1], second.lines[1]);
  assert.deepEqual(second.lines[0], third.lines[0]);
  assert.equal(second.lines[1][0].index, second.active);
  assert.equal(third.lines[0][0].index, third.active);
  assert.equal(layout(2.75, true, 1).activeRow, 0);
  const last = layout(events.at(-1).time);
  assert.deepEqual(last.lines[1 - last.activeRow], []);
});

test('resume spreads the initial clock jump over frames and rejoins the recording at all three speeds', () => {
  // Observed elapsed and media milliseconds after resuming in Chrome.
  for (const [rate, samples] of [
    [1, [[14, 83], [30, 96], [47, 96], [63, 96], [80, 103], [97, 104], [113, 123], [130, 142], [147, 160]]],
    [0.75, [[11, 85], [27, 85], [44, 93], [61, 93], [77, 93], [94, 98], [111, 98], [127, 107], [144, 123]]],
    [0.5, [[11, 59], [28, 59], [44, 66], [61, 66], [77, 66], [94, 66], [111, 71], [128, 79], [144, 89]]],
  ]) {
    const start = 125.75;
    const frameAt = scoreClock(start, 0);
    let previous = start;
    for (const [elapsed, media] of samples) {
      const actual = start + media / 1000;
      const score = frameAt(actual, elapsed, rate);
      assert.ok(score > previous && score - previous < 0.025);
      previous = score;
    }
    const now = samples.at(-1)[0];
    assert.ok(Math.abs(previous - start - samples.at(-1)[1] / 1000) < 0.02);
    for (let ms = now + 16; ms < 1500; ms += 16) {
      const media = start + ms * rate / 1000;
      const next = frameAt(media, ms, rate);
      assert.ok(next > previous && next - previous < 0.019);
      if (ms > 900) assert.ok(Math.abs(next - media) < 0.008);
      previous = next;
    }
  }
});

test('a delayed first paint does not spend the whole startup delay scrolling the score', () => {
  for (const rate of [1, 0.75, 0.5]) {
    const clock = scoreClock(12, 0, 12);
    // A busy main thread delivered two callbacks together. The second
    // refresh timestamp preceded the actual execution of the first.
    const first = clock(12.0715, 53.5, rate);
    assert.ok(first > 12 && first - 12 <= rate / 60 + 1e-9);
    assert.equal(clock(12.0722, 53.3, rate), first);
    const next = clock(12.0722, 68.9, rate);
    assert.ok(Math.abs(next - first - 0.0154 * rate) < 1e-9);
    let previous = next;
    for (let ms = 85; ms < 1000; ms += 16) {
      const media = 12 + ms * rate / 1000;
      const score = clock(media, ms, rate);
      assert.ok(score > previous && score - previous < 0.019 * rate);
      if (ms > 850) assert.ok(Math.abs(score - media) < 0.008);
      previous = score;
    }
  }
});

test('playing before the recording starts never makes the score move, stop and restart', () => {
  // The paused video and the last visible score frame can differ slightly.
  const clock = scoreClock(12, 0, 12.008);
  for (let ms = 16; ms < 200; ms += 16) assert.equal(clock(12.008, ms, 1), 12);
  const next = clock(12.024, 208, 1);
  assert.ok(next > 12 && next < 12.019);
});

test('a stepped media clock keeps scrolling smoothly past the first 400 ms at every playback speed', () => {
  for (const rate of [1, 0.75, 0.5]) {
    const clock = scoreClock(3, 1000);
    let prev = 3;
    for (let i = 1; i < 240; i++) {
      const media = 3 + Math.floor(i / 4) * 4 * rate / 60;
      const next = clock(media, 1000 + i * 1000 / 60, rate);
      const advance = (next - prev) / rate;
      assert.ok(advance > 0.014 && advance < 0.019);
      assert.ok(Math.abs(next - media) < 0.065);
      prev = next;
    }
  }
});

test('a stalled clock holds, a long interruption resyncs, and a seek starts at the requested position', () => {
  const clock = scoreClock(33, 2000);
  for (let i = 1; i <= 30; i++) assert.ok(clock(33, 2000 + 16 * i, 1) <= 33.08);
  assert.equal(clock(36.5, 5500, 1), 36.5);
  const afterSeek = scoreClock(7, 10100);
  assert.equal(afterSeek(7, 10099, 1), 7);
  assert.ok(Math.abs(afterSeek(7.016, 10116, 1) - 7.016) < 0.0001);
});

test('each fret crosses the fixed head on its attack, with the same time scale in both views', () => {
  const scale = (390 * 0.824) / 2.5;
  for (const [index, event] of events.entries()) {
    const fixed = layout(event.time, false);
    assert.equal(fixed.active, index);
    assert.equal(fixed.lines[0].find((note) => note.index === index).x, fixed.head);
    const before = layout(event.time - 0.02, false);
    assert.ok(before.active < index);
    assert.ok(
      Math.abs(before.lines[0].find((note) => note.index === index).x - fixed.head - 0.02 * scale) < 1e-8,
    );
    const moving = layout(event.time);
    const row = moving.lines[moving.activeRow];
    const elapsed = event.time - events[row[0].index].time;
    assert.ok(Math.abs(row.find((note) => note.index === index).x - row[0].x - elapsed * scale) < 1e-8);
  }
});

test('taps distinguish close attacks by string and by row', () => {
  const hits = [
    { row: 0, x: 52, y: 12, time: 1 },
    { row: 0, x: 58, y: 76, time: 1.05 },
    { row: 1, x: 53, y: 170, time: 4 },
  ];
  assert.equal(hitColumn(hits, 53, 75, 390, 300, 2), 1.05);
  assert.equal(hitColumn(hits, 53, 170, 390, 300, 2), 4);
  assert.equal(hitColumn(hits, 300, 170, 390, 300, 2), null);
});

test('a tab drag follows horizontal displacement even when the finger drifts vertically', () => {
  const handlers = {},
    log = [];
  const canvas = {
    addEventListener(type, listener) {
      handlers[type] = listener;
    },
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 312.5 }),
  };
  mountTabGestures(canvas, {
    currentTime: () => 64,
    duration: 283,
    hitTest: () => 66.44,
    begin: () => log.push('start'),
    preview: (time) => log.push(time),
    finish: (time, cancelled) => log.push([time, cancelled]),
    tap: (time) => log.push(['tap', time]),
  });
  const send = (type, x, y = 50) =>
    handlers[type]({ type, clientX: x, clientY: y, isPrimary: true, button: 0, pointerId: 1 });
  send('pointerdown', 100);
  send('pointerup', 103);
  send('pointerdown', 100);
  send('pointermove', 102, 80);
  send('pointerup', 104, 88);
  send('pointerdown', 100);
  send('pointermove', 102, 94);
  send('pointermove', 203, 204);
  send('pointermove', 203, 12);
  send('pointerup', 306, 260);
  send('pointerdown', 150);
  send('pointermove', 47);
  send('pointercancel', 47);
  assert.deepEqual(log, [['tap', 66.44], 'start', 63, 62, [62, false], 'start', 65, [64, true]]);
  assert.equal(scrubTime(1, 300, 400, 283), 0);
  assert.equal(scrubTime(282, -300, 400, 283), 283);
});

test('the single row moves pixel for pixel through page boundaries and stays put after release', () => {
  for (const moving of [true, false]) {
    const view = (time, start) => layoutScore(events, starts, openingPage, time, 1, moving, 390, start);
    const origin = 2.5;
    const before = view(origin);
    for (const dx of [-75, 80]) {
      const time = scrubTime(origin, dx, 390, 283);
      const after = view(time, moving ? before.singleStart + (time - origin) : null);
      assert.equal(time > origin, dx < 0);
      assert.ok(Math.abs(after.head - before.head) < 1e-8);
      const common = before.lines[0].filter((n) => after.lines[0].some((other) => other.index === n.index));
      assert.ok(common.length > 2);
      for (const note of common) {
        const shifted = after.lines[0].find((n) => n.index === note.index);
        assert.ok(Math.abs(shifted.x - note.x - dx) < 1e-8);
      }
      assert.deepEqual(view(time, after.singleStart).lines, after.lines);
      if (moving && dx < 0) {
        assert.ok(after.lines[0].some((n) => events[n.index].time === 2.75));
        const next = view(3.25, after.singleStart);
        assert.equal(next.lines[0][0].index, next.active);
      }
    }
  }
});

test('normal single-row playback always includes the attack, even on a page turn', () => {
  let start = null;
  for (const [index, event] of events.entries()) {
    const view = layoutScore(events, starts, openingPage, event.time, 1, true, 390, start);
    assert.ok(view.lines[0].some((n) => n.index === index));
    start = view.singleStart;
  }
});

test('Nocturne fills the video pane with the same natural colors during playback and seeking', () => {
  const css = readFileSync(new URL('../public/nocturne/player.css', import.meta.url), 'utf8');
  assert.equal(themes.find(({ id }) => id === 'nocturne').contrast, 1);
  assert.match(css, /#film,\s*#scrub-frame\s*\{[^}]*object-fit:\s*cover\s*;/);
  assert.doesNotMatch(css, /grayscale\(/);
});

test('the tab and playback bar reserve one-finger touches for seeking and still permit pinch zoom', () => {
  const css = readFileSync(new URL('../public/nocturne/player.css', import.meta.url), 'utf8');
  assert.match(css, /#notes,\s*#seek\s*\{[^}]*touch-action:\s*pinch-zoom\s*;/);
});

test('Spotlight reacts on the attack, settles while held, and leaves no light after release', () => {
  assert.equal(glowFrame(-0.01, 0.6, true, false), null);
  const attack = glowFrame(0, 0.6, true, false);
  const held = glowFrame(0.24, 0.6, true, false);
  assert.equal(attack.level, 1);
  assert.ok(attack.level > held.level);
  assert.ok(attack.travel < held.travel);
  assert.ok(glowFrame(0.64, 0.6, true, false).level < held.level);
  assert.equal(glowFrame(0.7, 0.6, true, false), null);
  assert.deepEqual(glowFrame(0, 0.6, true, false), attack);
});

test('each string holds briefly then eases out independently of later attacks', () => {
  for (const duration of [0.18, 0.6, 1.6, 3.376]) {
    const lifetime = Math.max(0.13, duration) + 0.08;
    const levelAt = (age) => {
      const frame = glowFrame(age, duration, true, false);
      assert.deepEqual(glowFrame(age, duration, false, false), frame);
      return frame.level;
    };
    assert.equal(levelAt(0), 1);
    assert.equal(levelAt(0.015), 1);
    let previous = 1;
    for (const fraction of [0.2, 0.25, 0.5, 0.75, 0.9, 0.99]) {
      const level = levelAt(fraction * lifetime);
      assert.ok(level > 0 && level < previous);
      if (fraction === 0.5) assert.ok(level < 0.5);
      previous = level;
    }
    assert.equal(glowFrame(lifetime, duration, false, false), null);
  }
});

test('fixed mode shows frets to the left edge and keeps the light moving past it', () => {
  const attack = events.findIndex((event) => event.time === 3);
  for (const time of [3.9, 4.16]) {
    const view = layout(time, false, 1);
    assert.equal(view.left, 0);
    assert.equal(view.right, 390);
    assert.equal(view.head, 390 * 0.352);
    assert.ok(view.lines[0].every(({ x }) => x >= 0 && x < 390));
    assert.equal(view.lines[0].some(({ index }) => index === attack), time === 3.9);
    const light = soundingNotes(events, view.lightPositions, view.active)
      .find(({ index, note }) => index === attack && note.string === 5);
    assert.ok(light && light.note.end > time);
    assert.ok(time === 3.9 ? light.x >= 0 && light.x < 0.087 * 390 : light.x < 0);
  }
});

test('older strings fade until release and reduced motion stays steady', () => {
  const tail = glowFrame(0.08, 1, false, false);
  assert.ok(tail.level > 0 && tail.level < 1);
  assert.ok(glowFrame(0.95, 1, false, false).level < tail.level);
  assert.equal(glowFrame(1.1, 1, false, false), null);
  assert.deepEqual(glowFrame(0.08, 1, false, true), glowFrame(0.8, 1, false, true));
  assert.deepEqual(glowFrame(0, 1, true, true), glowFrame(0.5, 1, true, true));
  assert.equal(glowFrame(1.01, 1, true, true), null);
});

test('all grouped notes of the five-string chord light together and release independently', () => {
  const lit = (age) => chord.notes.filter((note) => glowFrame(age, note.end - chord.time, true, false));
  assert.equal(lit(0).length, 5);
  assert.deepEqual(
    lit(0.31).map((note) => note.string),
    [1, 2, 6],
  );
});

test('a sustained chord still glows under the bass but a re-plucked string never lights twice', () => {
  const notesAt = (t) => {
    const view = layout(t, false, 1);
    return soundingNotes(events, view.lines[0], view.active)
      .filter(({ index, note }) => {
        const attack = events[index].time;
        return glowFrame(t - attack, note.end - attack, index === view.active, false);
      });
  };
  const chord = notesAt(5.31);
  assert.deepEqual(chord.map(({ note }) => note.string).sort(), [1, 2, 6]);
  assert.equal(chord.filter(({ note }) => note.string === 6).length, 1);
  assert.deepEqual(notesAt(5.55).map(({ note }) => note.string), [6]);
  const overlap = [{ notes: [{ string: 1 }, { string: 2 }] }, { notes: [{ string: 1 }] }];
  const notes = soundingNotes(overlap, [{ index: 0 }, { index: 1 }], 1);
  assert.deepEqual(notes.map(({ index, note }) => [index, note.string]), [[0, 2], [1, 1]]);
});

test('the lighting picker starts on Glimmer and hidden effects still open by direct link', () => {
  for (const name of ['halo', 'glass', 'spark', 'bands', 'opal']) assert.equal(resolveGlow(name), name);
  assert.equal(resolveGlow('echo', 'practice001'), 'strings');
  assert.equal(resolveGlow('original'), null);
  assert.equal(resolveGlow(null), 'glimmer');
  assert.equal(resolveGlow('bad-name'), 'glimmer');
  assert.equal(resolveGlow('christmas'), 'glimmer');
  for (const effect of effects) assert.equal(resolveGlow(effect), effect);
  assert.deepEqual(effects, [
    'bloom', 'glimmer', 'strings', 'snowfall', 'starlight', 'pixel', 'velvet',
  ]);
});

test('Glimmer repeats each pluck’s pattern but varies it across attacks and strings', () => {
  const note = { start: 1.25, string: 2, fret: 5 };
  const pattern = glimmerPattern(note);
  assert.deepEqual(glimmerPattern({ ...note }), pattern);
  assert.notDeepEqual(glimmerPattern({ ...note, start: 1.5 }), pattern);
  assert.notDeepEqual(glimmerPattern({ ...note, string: 3 }), pattern);
});

test('Spark and Glimmer vary their bursts per pluck and visit while keeping seeks repeatable', () => {
  const plucks = Array.from({ length: 48 }, (_, i) => ({ string: 3, fret: 5, start: i / 4, dynamics: 85 }));
  const patterns = plucks.map((note) => glimmerPattern(note, [note], 500));
  const first = plucks[0];
  assert.deepEqual(glimmerPattern(first, [first], 500), patterns[0]);
  assert.notDeepEqual(glimmerPattern(first, [first], 700), patterns[0]);
  assert.ok(new Set(patterns.map((p) => p.flecks.length)).size > 6);
  assert.ok(new Set(patterns.map(p => p.flecks[0].fade)).size > 40);
  assert.ok(patterns.some((p) => p.side === 1) && patterns.some((p) => p.side === -1));
});

test('measured dynamics take precedence over MIDI velocity and drive the strength of each burst', () => {
  const note = { start: 1, string: 2, fret: 5, velocity: 88 };
  const quiet = { ...note, dynamics: 0 };
  const loud = { ...note, dynamics: 100 };
  assert.equal(noteEnergy(quiet), 0);
  assert.equal(noteEnergy(loud), 1);
  assert.ok(noteEnergy(note) > 0 && noteEnergy(note) < 1);
  const soft = glimmerPattern(quiet), strong = glimmerPattern(loud);
  assert.ok(strong.flecks.length > soft.flecks.length);
  assert.ok(strong.flecks[0].reach > soft.flecks[0].reach);
});

test('Glimmer sweeps up the played strings without changing their shared attack', () => {
  const { notes } = chord;
  const bassFirst = [...notes].sort((a, b) => b.string - a.string);
  const delays = bassFirst.map((note) => glimmerPattern(note, notes).delay);
  assert.equal(delays[0], 0);
  assert.ok(delays.every((delay, i) => !i || delay > delays[i - 1]));
  assert.ok(delays.at(-1) < 0.16);
  assert.ok(glowFrame(0, 1, true, true).reduced);
});

test('Snowfall spins each crystal independently without changing motion on a seek', () => {
  const notes = events.flatMap((event) => event.notes).slice(0, 42);
  const motions = notes.map((note) => crystalMotion(note, 2026));
  assert.ok(motions.some((m) => m.turn < 0) && motions.some((m) => m.turn > 0));
  assert.ok(motions.every((m) => Math.abs(m.turn) < Math.PI / 3 && m.duration > 0.25));
  assert.ok(new Set(motions.map((m) => m.duration)).size > 35);
  assert.deepEqual(crystalMotion({ ...notes[0] }, 2026), motions[0]);
});

test('Glimmer adds more sparkles as plucks get louder and leaves soft notes clear', () => {
  for (let i = 0; i < 48; i++) {
    const at = (dynamics) => glimmerPattern({ string: 1, fret: 7, start: i / 3, dynamics });
    assert.equal(at(64).glimmerCount, 0);
    assert.ok(at(72).glimmerCount <= 1);
    assert.ok(at(86).glimmerCount > at(72).glimmerCount);
    assert.ok(at(100).glimmerCount > at(86).glimmerCount);
    assert.ok(at(100).glimmerCount <= at(100).flecks.length);
    assert.ok(at(35).sparkCount > 0);
  }
});

test('a rolled chord blooms once when its final string sounds, without moving individual attacks', () => {
  const accents = chordAccents([attack(1, [6]), attack(1.03, [5]), attack(1.06, [4]), chord]);
  assert.deepEqual([...accents.keys()], [2, 3]);
  const roll = accents.get(2);
  assert.deepEqual(roll.notes.map((n) => n.string), [4, 5, 6]);
  assert.deepEqual(roll.notes.map((n) => n.start), [1.06, 1.03, 1]);
  const full = accents.get(3);
  assert.equal(full.notes.length, 5);
  assert.ok(full.impact > roll.impact);
});

test('a chord accent reacts to the recording and never counts one string twice', () => {
  const accent = (dynamics) => chordAccents([
    { time: 0, notes: [{ string: 1, dynamics }, { string: 2, dynamics }] },
    { time: 0.04, notes: [{ string: 2, dynamics }, { string: 4, dynamics }] },
  ]).get(1);
  assert.equal(accent(20).notes.length, 3);
  assert.ok(accent(95).impact > accent(20).impact);
});

test('Starlight marks two-note accents and every three-string chord, including quiet repeats', () => {
  const attack = (time, dynamics, strings) => ({
    time, notes: strings.map((string) => ({ string, start: time, dynamics })),
  });
  const passage = [
    attack(0.2, 100, [1]),
    attack(1, 100, [2, 3]),
    attack(1.8, 40, [3, 4, 5]),
    attack(2.8, 68, [1, 2, 5]),
    attack(3.4, 50, [3, 4]),
    attack(3.44, 50, [5, 6]),
    attack(4.2, 90, [1, 2, 3]),
    attack(4.9, 67, [1, 2, 3]),
    attack(8.1, 100, [2]),
    attack(8.4, 42, [2, 3, 5]),
  ];
  const paths = shootingStars(passage, 89);
  assert.deepEqual(paths.map(({ time, index }) => [time, index]), [
    [1, 1], [1.8, 2], [2.8, 3], [3.44, 5], [4.2, 6], [4.9, 7], [8.4, 9],
  ]);
  // The soft four-string strum should be subtler than the louder trio.
  for (const key of ['scale', 'brightness', 'tail']) {
    assert.ok(paths[3][key] < paths[2][key]);
    assert.ok(paths[2][key] < paths[4][key]);
  }
  assert.deepEqual(paths, shootingStars(passage, 89));
  const cues = flights => flights.map(({ time, index, scale, brightness, tail }) => [time, index, scale, brightness, tail]);
  const replay = shootingStars(passage, 93);
  assert.deepEqual(cues(paths), cues(replay));
  assert.notDeepEqual(paths.map(p => p.startY), replay.map(p => p.startY));
});

test('shooting stars vary their directions, heights and slopes while crossing the score', () => {
  const paths = shootingStars(events, 131);
  assert.ok(new Set(paths.map(p => p.startY.toFixed(2))).size > 10);
  assert.ok(new Set(paths.map(p => (p.endY - p.startY).toFixed(2))).size > 10);
  for (const [i, p] of paths.entries()) {
    assert.ok(p.inset > 0 && p.inset < 0.2);
    assert.ok(p.startY > 0 && p.endY < 1 && p.endY - p.startY >= 0.239);
    if (i > 1) assert.ok(paths[i - 2].fromLeft !== p.fromLeft || paths[i - 1].fromLeft !== p.fromLeft);
  }
});

test('the Starlight cue meets the playhead on the chord, never on a solo pluck', () => {
  const flights = shootingStars(events);
  const chords = chordAccents(events);
  assert.ok(flights.some(({ time }) => time === 2));
  assert.ok(flights.some(({ time }) => time === 5));
  assert.ok(!flights.some(({ time }) => time === 5.25));
  for (const { time, index } of flights) {
    assert.ok(chords.get(index).notes.length >= 2);
    const before = layout(time - 0.5, false, 1);
    const hit = layout(time, false, 1);
    assert.ok(before.lines[0].find(note => note.index === index).x > before.head);
    assert.equal(hit.lines[0].find(note => note.index === index).x, hit.head);
  }
});

test('Pixel caches distinct block digits and keeps fret sizes stable as they scroll', t => {
  globalThis.document = {
    createElement() {
      const blocks = [];
      return { blocks, getContext: () => ({ fillRect: (...block) => blocks.push(block) }) };
    },
  };
  t.after(() => { delete globalThis.document; });
  const draws = [];
  const pixel = createPixel({
    save() {}, restore() {},
    drawImage(tile, x, y, w, h) {
      assert.equal(this.imageSmoothingEnabled, false);
      draws.push({ tile, x, y, w, h });
    },
  });
  const draw = (value, x, scale) => {
    pixel.fret(value, x, 54.25, 14.82, 36, scale);
    return draws.pop();
  };
  const glyphs = Array.from({ length: 10 }, (_, i) => draw(i, 100, 2));
  assert.equal(new Set(glyphs.map(g => JSON.stringify(g.tile.blocks))).size, 10);
  for (const scale of [2, 3]) {
    const first = draw(12, 196.23, scale);
    const hit = draw(12, 137.28, scale);
    const harmonic = draw('<12>', 137.28, scale);
    assert.equal(harmonic.h, hit.h);
    assert.ok(harmonic.tile.blocks.length > hit.tile.blocks.length);
    assert.equal(first.tile, hit.tile);
    assert.equal(first.w, hit.w);
    assert.equal(first.h, hit.h);
    assert.equal(hit.h, draw(1, 137.28, scale).h);
    for (const n of [hit.x, hit.y, hit.w, hit.h]) assert.ok(Math.abs(n * scale - Math.round(n * scale)) < 1e-6);
  }
});
