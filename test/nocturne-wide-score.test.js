import assert from 'node:assert/strict';
import test from 'node:test';
import { fretSize, layoutScore, makeLines, scrubTime, spaceFrets } from '../public/nocturne/navigation.js';

test('Cinema caps the fret size and leaves space between adjacent strings', () => {
  for (const width of [649, 900, 1296, 1600]) {
    for (const height of [190, 270, 320]) {
      for (const strings of [6, 7]) {
        const step = height / (strings + 1.55);
        const size = fretSize(step, width, 1, true);
        assert.ok(size <= 26 && size <= step * 0.8 && size >= 17);
      }
    }
  }
  assert.equal(fretSize(40, 390, 1, false), 390 * 0.038);
});

test('a wider tab gains lookahead and stays under the pointer through a drag', () => {
  const events = Array.from({ length: 61 }, (_, i) => ({ time: i / 10 }));
  const starts = makeLines(events);
  for (const width of [390, 649, 1296, 1600]) {
    for (const moving of [false, true]) {
      const layout = time => layoutScore(events, starts, 0, time, 1, moving, width, moving ? time - 1 : null);
      const view = layout(1);
      const x = v => v.lines[0].find(p => p.index === 10).x;
      if (!moving && width >= 1296) {
        assert.ok(events[view.lines[0].at(-1).index].time >= 4.2);
        assert.equal(scrubTime(1, -262, width, 6), 2);
      }
      const after = layout(scrubTime(1, -40, width, 6, moving));
      assert.ok(Math.abs(x(after) - x(view) + 40) < 0.001);
    }
  }
});

test('dense repeated frets stay readable and land on the playhead at their original times', () => {
  const events = [0.004, 0.045, 0.100, 0.132, 0.162, 0.4].map((time, i) => ({
    time, notes: [{string: 1, fret: i % 2 ? 20 : 17}],
  }));
  events[2].notes.push({string: 2, fret: 12});
  const original = structuredClone(events);
  for (const [width, size] of [[320, 12], [390, 15], [1280, 26]]) {
    for (const moving of [false, true]) {
      const spacing = spaceFrets(events, width, size, moving);
      const starts = makeLines(spacing.events);
      const view = time => layoutScore(spacing.events, starts, 0, spacing.toScore(time), 1, moving, width);
      const { lines: [line] } = view(events[0].time);
      assert.ok(line.length >= 5);
      for (let i = 1; i < line.length; i++) {
        assert.ok(line[i].x - line[i - 1].x > 1.7 * size);
        const at = view(events[i].time);
        assert.equal(at.active, i);
        assert.equal(at.lines[0].find(note => note.index === i).x, at.head);
        const dx = line[0].x - line[i].x;
        const position = scrubTime(spacing.toScore(events[0].time), dx, width, spacing.toScore(1), moving);
        assert.ok(Math.abs(spacing.toMedia(position) - events[i].time) < 1e-9);
      }
      for (const time of [0, 0.082, 0.136, 0.42]) {
        assert.ok(Math.abs(spacing.toMedia(spacing.toScore(time)) - time) < 1e-9);
      }
    }
  }
  assert.deepEqual(events, original);
});

test('ordinary gaps and overlapping notes on different strings keep the original geometry', () => {
  const events = [0, 0.04, 0.4].map((time, i) => ({ time, notes: [{string: 1 + i % 2, fret: 17}] }));
  assert.equal(spaceFrets(events, 390, 15, false), null);
});
