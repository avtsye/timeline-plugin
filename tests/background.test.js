'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHost, settle } = require('./helpers/host');

const EVENTS = 'timeline.events.v2';
const SNAPS = 'timeline.snapshots.v1';
const HEALTH = 'timeline.health.v1';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

async function bootBackground(options) {
  const host = createHost(options);
  host.load('timeline-core.js', 'background.js');
  await host.emit('plugin.boot', {});
  await settle();
  return host;
}

// Events as stored in the day keys, in day order.
function storedEvents(host) {
  const meta = host.storage.get('timeline.events.meta.v1');
  if (!meta) return [];
  return Object.keys(meta.days).sort().flatMap(day => host.storage.get('timeline.events.d.' + day) || []);
}

test('records a book change as an event', async () => {
  const host = await bootBackground();
  await host.emit('reader.current_book_changed', { currentBook: 'בראשית', currentBookId: 'b1' });
  await settle();
  const events = storedEvents(host);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'book');
  assert.equal(events[0].data.currentBookId, 'b1');
});

test('merges repeated activity in the same book within two minutes', async () => {
  const host = await bootBackground();
  await host.emit('reader.current_book_changed', { currentBook: 'בראשית', currentBookId: 'b1' });
  await settle();
  await host.advance(MIN);
  await host.emit('reader.current_book_changed', { currentBook: 'בראשית', currentBookId: 'b1' });
  await settle();
  const events = storedEvents(host);
  assert.equal(events.length, 1);
  assert.equal(events[0].count, 2);
  assert.equal(events[0].endTime - events[0].time, MIN);
});

test('starts a new session after thirty minutes of inactivity', async () => {
  const host = await bootBackground();
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  await host.advance(5 * MIN);
  await host.emit('reader.current_book_changed', { currentBook: 'ב', currentBookId: 'b' });
  await settle();
  await host.advance(31 * MIN);
  await host.emit('reader.current_book_changed', { currentBook: 'ג', currentBookId: 'c' });
  await settle();
  const [first, second, third] = storedEvents(host);
  assert.equal(first.sessionId, second.sessionId);
  assert.notEqual(second.sessionId, third.sessionId);
});

test('does not record while tracking is paused', async () => {
  const host = await bootBackground({ storage: { 'timeline.settings.v1': { paused: true } } });
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  assert.equal(storedEvents(host).length, 0);
});

test('retention archives expired events before removing them', async () => {
  const now = Date.UTC(2026, 11, 7, 10, 0, 0);
  const old = { id: 'e-old', time: now - 200 * DAY, endTime: now - 200 * DAY, type: 'book', sessionId: 's-old', count: 1, data: { currentBook: 'ישן', currentBookId: 'old' } };
  const fresh = { id: 'e-new', time: now - DAY, endTime: now - DAY, type: 'book', sessionId: 's-new', count: 1, data: { currentBook: 'חדש', currentBookId: 'new' } };
  const host = await bootBackground({ now, storage: { [EVENTS]: [old, fresh], 'timeline.settings.v1': { retentionDays: 180 } } });
  assert.deepEqual(storedEvents(host).map(e => e.id), ['e-new']);
  const archive = JSON.parse(host.files.get('backups/archive-summary.json'));
  const archivedDay = Object.values(archive.archivedDays)[0];
  assert.equal(archivedDay.events, 1);
  assert.deepEqual(archivedDay.topBooks, [['ישן', 1]]);
});

test('keeps at most maxEvents events', async () => {
  const now = Date.UTC(2026, 11, 7, 10, 0, 0);
  const many = Array.from({ length: 600 }, (_, i) => ({ id: 'e' + i, time: now - (600 - i) * 1000, endTime: now - (600 - i) * 1000, type: 'navigation', sessionId: 's', count: 1, data: { screen: 'x' + i } }));
  const host = await bootBackground({ now, storage: { [EVENTS]: many, 'timeline.settings.v1': { maxEvents: 500 } } });
  await host.emit('settings.changed', { key: 'theme', newValue: 'dark' });
  await settle();
  const events = storedEvents(host);
  assert.equal(events.length, 500);
  assert.equal(events[events.length - 1].type, 'setting');
});

test('takes a snapshot of open tabs at boot', async () => {
  const host = await bootBackground({ reader: { openTabs: [{ id: 't1', bookId: 'b1', book: 'בראשית' }], currentBookId: 'b1', bookUid: 'u1', currentIndex: 3 } });
  const snaps = host.storage.get(SNAPS);
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].tabs[0].bookId, 'b1');
  assert.equal(snaps[0].active.index, 3);
  assert.ok(host.storage.get(HEALTH).lastSnapshotAt);
});

test('keeps recording after a recording task fails', async () => {
  const host = await bootBackground();
  const broken = { get currentBook() { throw new Error('malformed payload'); } };
  await host.emit('reader.current_book_changed', broken);
  await settle();
  const health = host.storage.get(HEALTH);
  assert.equal(health.lastRecordError, 'malformed payload');
  assert.equal(health.lastRecordErrorType, 'book');
  await host.emit('reader.current_book_changed', { currentBook: 'בראשית', currentBookId: 'b1' });
  await settle();
  assert.equal(storedEvents(host).length, 1);
});

test('persists the open tool tabs only when they change', async () => {
  const host = await bootBackground();
  const writes = () => host.calls.filter(c => c.method === 'storage.set' && c.params.key === 'timeline.tool_state.v1').length;
  const afterBoot = writes();
  await host.advance(60 * 1000);
  assert.equal(writes(), afterBoot);
  host.state.reader = { openTabs: [{ id: 't1', toolId: 'other-plugin' }] };
  await host.advance(5 * 1000);
  assert.equal(writes(), afterBoot + 1);
  assert.deepEqual(host.storage.get('timeline.tool_state.v1').open, ['other-plugin|']);
});

test('polling never runs two rounds at the same time', async () => {
  const host = await bootBackground();
  let inFlight = 0, maxInFlight = 0;
  const original = host.Otzaria.call;
  host.Otzaria.call = async (method, params) => {
    if (method !== 'reader.getCurrentState') return original(method, params);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    return original(method, params);
  };
  await host.advance(30 * 1000);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(maxInFlight, 1);
  assert.equal(host.pendingTimers(), 1);
});

test('a failed polling round is reported and polling continues', async () => {
  const host = await bootBackground();
  const original = host.Otzaria.call;
  host.Otzaria.call = async (method, params) => (method === 'reader.getCurrentState'
    ? { success: true, data: { get openTabs() { throw new Error('host failure'); } } }
    : original(method, params));
  await host.advance(5 * 1000);
  host.Otzaria.call = original;
  assert.equal(host.storage.get(HEALTH).lastRecordErrorType, 'poll');
  assert.deepEqual(host.timerErrors, []);
  host.state.reader = { openTabs: [{ id: 't1', toolId: 'other-plugin' }] };
  await host.advance(5 * 1000);
  assert.deepEqual(host.storage.get('timeline.tool_state.v1').open, ['other-plugin|']);
});

test('writes the health record in batches, not once per event', async () => {
  const host = await bootBackground();
  const healthWrites = () => host.calls.filter(c => c.method === 'storage.set' && c.params.key === HEALTH).length;
  const before = healthWrites();
  for (let i = 0; i < 10; i++) {
    await host.emit('reader.current_book_changed', { currentBook: 'ספר ' + i, currentBookId: 'b' + i });
    await settle();
  }
  assert.equal(healthWrites(), before);
  await host.advance(5 * 1000);
  assert.equal(healthWrites(), before + 1);
  assert.equal(host.storage.get(HEALTH).lastEventType, 'book');
});

test('recording an event does not read the snapshot list', async () => {
  const host = await bootBackground();
  const snapReads = () => host.calls.filter(c => c.method === 'storage.get' && c.params.key === SNAPS).length;
  const before = snapReads();
  for (let i = 0; i < 5; i++) {
    await host.emit('reader.current_ref_changed', { currentBookId: 'b1', currentRef: 'פרק ' + i });
    await settle();
  }
  assert.equal(snapReads(), before);
});

test('takes a new snapshot once fifteen minutes have passed', async () => {
  const host = await bootBackground();
  await host.advance(16 * MIN);
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  assert.equal(host.storage.get(SNAPS).length, 2);
});

test('recording an event does not touch backups or retention', async () => {
  const host = await bootBackground();
  host.calls.length = 0;
  await host.advance(31 * MIN);
  host.calls.length = 0;
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  const touched = host.calls.filter(c => c.method.startsWith('fs.') || (c.method === 'storage.get' && c.params.key === 'timeline.last_backup.v1'));
  assert.deepEqual(touched, []);
});

test('backups still run from the idle loop', async () => {
  const host = await bootBackground();
  const backups = () => [...host.files.keys()].filter(f => /^backups\/backup-\d+\.json$/.test(f)).length;
  const first = backups();
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  await host.advance(31 * MIN);
  assert.equal(backups(), first, 'not before six hours');
  await host.advance(6 * 60 * MIN);
  assert.equal(backups(), first + 1);
});

test('no backup is taken when nothing changed since the previous one', async () => {
  const host = await bootBackground();
  const backups = () => [...host.files.keys()].filter(f => /^backups\/backup-\d+\.json$/.test(f)).length;
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  await host.advance(6 * 60 * MIN + MIN);
  const taken = backups();
  host.storage.set('timeline.last_backup.v1', { at: 0, rev: host.storage.get('timeline.events.meta.v1').rev });
  await host.emit('settings.changed', { key: 'isDarkMode', newValue: true });
  await settle();
  host.storage.set('timeline.last_backup.v1', { at: 0, rev: host.storage.get('timeline.events.meta.v1').rev });
  await host.advance(MIN);
  assert.equal(backups(), taken);
});

test('an idle background writes no backups', async () => {
  const host = await bootBackground();
  const backups = () => [...host.files.keys()].filter(f => /^backups\/backup-\d+\.json$/.test(f)).length;
  const first = backups();
  await host.advance(3 * 60 * MIN);
  assert.equal(backups(), first);
});

test('tolerates a malformed list of open tabs', async () => {
  const host = await bootBackground({ reader: { openTabs: [null, 'x', { id: 't1', bookId: 'b1' }], currentBookId: 'b1' } });
  assert.deepEqual(host.storage.get(SNAPS)[0].tabs.map(t => t.id), ['t1']);
  host.state.reader = { openTabs: { not: 'a list' } };
  await host.advance(5 * 1000);
  assert.equal((host.storage.get(HEALTH) || {}).lastRecordError, undefined);
});

test('stores structured data without a display label', async () => {
  const host = await bootBackground();
  await host.emit('settings.changed', { key: 'isDarkMode', newValue: true });
  await settle();
  const [event] = storedEvents(host);
  assert.equal(event.label, undefined);
  assert.deepEqual(event.data, { key: 'isDarkMode', newValue: true });
});

test('pause until restart applies to the run it was set in', async () => {
  const host = await bootBackground({ storage: { 'timeline.settings.v1': { pauseUntilRestart: true, pauseBootId: 'b-previous-run' } } });
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await settle();
  assert.equal(storedEvents(host).length, 1, 'a pause from an earlier run has ended');
  const { bootId } = host.storage.get('timeline.runtime.v1');
  host.storage.set('timeline.settings.v1', { pauseUntilRestart: true, pauseBootId: bootId });
  await host.advance(3 * MIN);
  await host.emit('reader.current_book_changed', { currentBook: 'ב', currentBookId: 'b' });
  await settle();
  assert.equal(storedEvents(host).length, 1, 'paused for this run');
});

test('the background page never writes the settings', async () => {
  const host = await bootBackground({ storage: { 'timeline.settings.v1': { pauseUntilRestart: true } } });
  await host.emit('reader.current_book_changed', { currentBook: 'א', currentBookId: 'a' });
  await host.advance(10 * MIN);
  assert.equal(host.calls.filter(c => c.method === 'storage.set' && c.params.key === 'timeline.settings.v1').length, 0);
});
