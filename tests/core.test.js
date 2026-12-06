'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../timeline-core.js');

const DAY = 864e5;
// Noon UTC keeps the local day stable in every time zone the tests run in.
const day0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const ev = (id, time, extra = {}) => ({ id, time, endTime: time, type: 'book', sessionId: 's', count: 1, data: {}, ...extra });

test('groups events by local day, each day sorted by time', () => {
  const groups = Core.groupByDay([ev('b', day0 + DAY + 10), ev('a', day0), ev('c', day0 + DAY)]);
  assert.deepEqual([...groups.keys()], ['2026-12-01', '2026-12-02']);
  assert.deepEqual(groups.get('2026-12-02').map(e => e.id), ['c', 'b']);
});

test('deleteEvents removes only the listed ids', () => {
  const op = Core.newOp('deleteEvents', { ids: ['a'], days: ['2026-12-01'] }, day0 + 5);
  assert.deepEqual(Core.applyOpToEvents([ev('a', day0), ev('b', day0 + 1)], op).map(e => e.id), ['b']);
  assert.deepEqual(Core.opDays(op, ['2026-12-01', '2026-12-02']), ['2026-12-01']);
});

test('clearAll keeps events recorded after the request', () => {
  const op = Core.newOp('clearAll', {}, day0 + 100);
  const out = Core.applyOpToEvents([ev('a', day0), ev('late', day0 + 200)], op);
  assert.deepEqual(out.map(e => e.id), ['late']);
});

test('replaceAll swaps history up to the request time and keeps later events', () => {
  const op = Core.newOp('replaceAll', { events: [ev('r1', day0 - DAY), ev('r2', day0 + 1)], snaps: [{ id: 'sr', time: day0 - DAY }] }, day0 + 100);
  const out = Core.applyOpToEvents([ev('old', day0), ev('late', day0 + 200)], op);
  assert.deepEqual(out.map(e => e.id), ['r1', 'r2', 'late']);
  const day = Core.applyOpToEvents([ev('old', day0)], op, '2026-12-01');
  assert.deepEqual(day.map(e => e.id), ['r2']);
  assert.deepEqual(Core.applyOpToSnapshots([{ id: 's-old', time: day0 }, { id: 's-late', time: day0 + 300 }], op).map(s => s.id), ['sr', 's-late']);
});

test('importMerge is idempotent and imported events win on the same id', () => {
  const op = Core.newOp('importMerge', { events: [ev('a', day0, { count: 7 }), ev('n', day0 + 5)] }, day0 + 100);
  const once = Core.applyOpToEvents([ev('a', day0), ev('b', day0 + 1)], op);
  const twice = Core.applyOpToEvents(once, op);
  assert.deepEqual(twice, once);
  assert.deepEqual(once.map(e => e.id), ['a', 'b', 'n']);
  assert.equal(once[0].count, 7);
});

test('addSnapshot is idempotent and keeps the snapshot limit', () => {
  const many = Array.from({ length: Core.MAX_SNAPSHOTS }, (_, i) => ({ id: 's' + i, time: day0 + i }));
  const op = Core.newOp('addSnapshot', { snap: { id: 'new', time: day0 + 10000 } }, day0 + 10000);
  const once = Core.applyOpToSnapshots(many, op);
  assert.equal(once.length, Core.MAX_SNAPSHOTS);
  assert.equal(once[once.length - 1].id, 'new');
  assert.deepEqual(Core.applyOpToSnapshots(once, op), once);
});

test('applyLimits applies retention and the event cap', () => {
  const now = day0 + 400 * DAY;
  const events = Array.from({ length: 800 }, (_, i) => ev('e' + i, now - (800 - i) * DAY / 2));
  const out = Core.applyLimits(events, [], { maxEvents: 500, retentionDays: 180 }, now);
  assert.equal(out.events.length, 360);
  const capped = Core.applyLimits(events, [], { maxEvents: 500, retentionDays: 0 }, now);
  assert.equal(capped.events.length, 500);
  assert.equal(capped.events[499].id, 'e799');
});

test('the view applies pending requests in order', () => {
  const view = { events: [ev('a', day0), ev('b', day0 + 1)], snaps: [] };
  const ops = [
    Core.newOp('deleteEvents', { ids: ['a'], days: ['2026-12-01'] }, day0 + 2),
    Core.newOp('addSnapshot', { snap: { id: 'x', time: day0 + 3 } }, day0 + 3)
  ];
  const out = Core.applyOpsToView(view, ops);
  assert.deepEqual(out.events.map(e => e.id), ['b']);
  assert.deepEqual(out.snaps.map(s => s.id), ['x']);
});

test('meta totals count events across days', () => {
  const meta = Core.emptyMeta();
  meta.days['2026-12-01'] = { count: 3, rev: 1 };
  meta.days['2026-11-30'] = { count: 2, rev: 4 };
  assert.equal(Core.metaTotal(meta), 5);
  assert.deepEqual(Core.sortedDays(meta), ['2026-11-30', '2026-12-01']);
});
