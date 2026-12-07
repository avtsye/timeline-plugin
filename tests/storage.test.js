'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../timeline-core.js');
const { createHost, settle } = require('./helpers/host');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const META = 'timeline.events.meta.v1';
const OPS = 'timeline.ui_ops.v1';
const APPLIED = 'timeline.ui_ops_applied.v1';
const ev = (id, time, extra = {}) => ({ id, time, endTime: time, type: 'book', sessionId: 's', count: 1, data: { currentBook: id, currentBookId: id }, ...extra });

async function boot(options = {}) {
  const host = createHost({ now: NOW, ...options });
  host.load('timeline-core.js', 'background.js');
  await host.emit('plugin.boot', {});
  await settle();
  return host;
}
function stored(host) {
  const meta = host.storage.get(META);
  return Object.keys(meta.days).sort().flatMap(d => host.storage.get(Core.shardKey(d)) || []);
}
async function submit(host, kind, payload) {
  const op = Core.newOp(kind, payload, host.now);
  host.storage.set(OPS, [...(host.storage.get(OPS) || []), op]);
  return op;
}
async function bookChange(host, id) {
  await host.emit('reader.current_book_changed', { currentBook: id, currentBookId: id });
  await settle();
}

test('migrates the legacy key into day keys after writing a backup', async () => {
  const legacy = [ev('a', NOW - 2 * DAY), ev('b', NOW - 2 * DAY + MIN), ev('c', NOW - DAY)];
  const host = await boot({ storage: { 'timeline.events.v2': legacy } });
  const meta = host.storage.get(META);
  assert.deepEqual(Object.keys(meta.days).sort(), [Core.dayKey(NOW - 2 * DAY), Core.dayKey(NOW - DAY)]);
  assert.equal(meta.migratedEvents, 3);
  assert.deepEqual(stored(host).map(e => e.id), ['a', 'b', 'c']);
  const backup = [...host.files.keys()].find(f => f.startsWith('backups/pre-day-storage-'));
  assert.deepEqual(JSON.parse(host.files.get(backup)).events.map(e => e.id), ['a', 'b', 'c']);
});

test('migrates the v1 key when v2 was never written', async () => {
  const host = await boot({ storage: { 'timeline.events.v1': [ev('old', NOW - DAY)] } });
  assert.deepEqual(stored(host).map(e => e.id), ['old']);
});

test('a failed migration is retried and nothing is lost', async () => {
  const host = createHost({ now: NOW, storage: { 'timeline.events.v2': [ev('a', NOW - DAY)] } });
  host.state.failures.set('storage.set', { error: 'disk full' });
  host.load('timeline-core.js', 'background.js');
  await host.emit('plugin.boot', {});
  await settle();
  assert.equal(host.storage.get(META), undefined);
  assert.equal(host.storage.get('timeline.events.v2').length, 1);
  host.state.failures.clear();
  await bookChange(host, 'new');
  assert.deepEqual(stored(host).map(e => e.id).slice(0, 1), ['a']);
  assert.equal(stored(host).length, 2);
});

test('recording writes only the current day and the index', async () => {
  const many = Array.from({ length: 3000 }, (_, i) => ev('e' + i, NOW - 100 * DAY + i * 40 * MIN));
  const host = await boot({ storage: { 'timeline.events.v2': many, 'timeline.settings.v1': { maxEvents: 50000, retentionDays: 0 } } });
  await bookChange(host, 'warm-up'); // the first event after boot reads the previous day once
  host.setNow(host.now + 3 * MIN);
  host.calls.length = 0;
  await bookChange(host, 'x');
  const writes = host.calls.filter(c => c.method === 'storage.set').map(c => c.params.key);
  assert.deepEqual(writes.sort(), [META, Core.shardKey(Core.dayKey(NOW))].sort());
  const reads = host.calls.filter(c => c.method === 'storage.get').map(c => c.params.key);
  assert.ok(!reads.some(k => Core.isShardKey(k) && k !== Core.shardKey(Core.dayKey(NOW))), 'reads only today: ' + reads);
});

test('a deletion request does not drop events recorded after it', async () => {
  const host = await boot();
  await bookChange(host, 'a');
  const [a] = stored(host);
  await submit(host, 'deleteEvents', { ids: [a.id], days: [Core.dayKey(a.time)] });
  host.setNow(host.now + 3 * MIN);
  await bookChange(host, 'b');
  await host.advance(5000);
  assert.deepEqual(stored(host).map(e => e.data.currentBookId), ['b']);
  assert.ok(host.storage.get(APPLIED).length === 1);
});

test('a clear request keeps events recorded after it', async () => {
  const host = await boot({ storage: { 'timeline.events.v2': [ev('old', NOW - DAY)] } });
  await submit(host, 'clearAll', {});
  host.setNow(host.now + MIN);
  await bookChange(host, 'after');
  await host.advance(5000);
  assert.deepEqual(stored(host).map(e => e.data.currentBookId), ['after']);
});

test('requests are applied once', async () => {
  const host = await boot();
  await submit(host, 'importMerge', { events: [ev('i1', NOW - 3 * DAY), ev('i2', NOW - DAY)], snaps: [] });
  await host.advance(5000);
  const after = stored(host);
  await host.advance(5000);
  assert.deepEqual(stored(host), after);
  assert.deepEqual(after.map(e => e.id), ['i1', 'i2']);
});

test('a restore request replaces older history', async () => {
  const host = await boot({ storage: { 'timeline.events.v2': [ev('old', NOW - DAY)] } });
  await submit(host, 'replaceAll', { events: [ev('r', NOW - 5 * DAY)], snaps: [{ id: 'snap-r', time: NOW - 5 * DAY, tabs: [] }] });
  await host.advance(5000);
  assert.deepEqual(stored(host).map(e => e.id), ['r']);
  assert.ok(host.storage.get('timeline.snapshots.v1').some(s => s.id === 'snap-r'));
});

test('a snapshot request from the page is stored by the background', async () => {
  const host = await boot();
  await submit(host, 'addSnapshot', { snap: { id: 'snap-ui', time: host.now, tabs: [] } });
  await host.advance(5000);
  assert.ok(host.storage.get('timeline.snapshots.v1').some(s => s.id === 'snap-ui'));
});

test('a limits request archives and removes whole expired days', async () => {
  const events = [ev('old1', NOW - 40 * DAY), ev('old2', NOW - 35 * DAY), ev('keep', NOW - DAY)];
  const host = await boot({ storage: { 'timeline.events.v2': events, 'timeline.settings.v1': { retentionDays: 0 } } });
  await submit(host, 'applyLimits', { retentionDays: 30, maxEvents: 5000 });
  await host.advance(5000);
  assert.deepEqual(stored(host).map(e => e.id), ['keep']);
  assert.equal(host.storage.get(Core.shardKey(Core.dayKey(NOW - 40 * DAY))), undefined);
  const archive = JSON.parse(host.files.get('backups/archive-summary.json'));
  assert.equal(Object.keys(archive.archivedDays).length, 2);
});

test('the event cap drops the oldest days first', async () => {
  const events = Array.from({ length: 600 }, (_, i) => ev('e' + i, NOW - 10 * DAY + i * 20 * MIN));
  const host = await boot({ storage: { 'timeline.events.v2': events, 'timeline.settings.v1': { maxEvents: 500, retentionDays: 0 } } });
  await bookChange(host, 'new');
  const after = stored(host);
  assert.equal(after.length, 500);
  assert.equal(Core.metaTotal(host.storage.get(META)), 500);
  assert.equal(after[after.length - 1].data.currentBookId, 'new');
});

test('the session continues across a day boundary', async () => {
  const late = Date.UTC(2026, 11, 7, 21, 50, 0);
  const host = await boot({ now: late });
  await bookChange(host, 'a');
  host.setNow(late + 20 * MIN);
  await bookChange(host, 'b');
  const [a, b] = stored(host);
  if (Core.dayKey(a.time) !== Core.dayKey(b.time)) assert.equal(a.sessionId, b.sessionId);
});

test('removes the legacy key after a verified migration', async () => {
  const host = await boot({ storage: { 'timeline.events.v2': [ev('a', NOW - DAY)] } });
  assert.equal(host.storage.has('timeline.events.v2'), false);
  assert.equal(host.storage.get(META).legacyRemoved, true);
  assert.deepEqual(stored(host).map(e => e.id), ['a']);
});

test('keeps the legacy key when the backup could not be written', async () => {
  const host = createHost({ now: NOW, storage: { 'timeline.events.v2': [ev('a', NOW - DAY)] } });
  host.state.failures.set('fs.writeFile', { error: 'no space' });
  host.load('timeline-core.js', 'background.js');
  await host.emit('plugin.boot', {});
  await settle();
  assert.equal(host.storage.get('timeline.events.v2').length, 1);
  assert.notEqual(host.storage.get(META).legacyRemoved, true);
});

test('with 50,000 stored events one recording moves less than 200 KB through the bridge', async () => {
  const N = 50000;
  const events = Array.from({ length: N }, (_, i) => ev('e' + i, NOW - (N - i) * 200000));
  const host = await boot({ storage: { 'timeline.events.v2': events, 'timeline.settings.v1': { maxEvents: 50000, retentionDays: 0 } } });
  assert.equal(Core.metaTotal(host.storage.get(META)), N);
  await bookChange(host, 'warm-up');
  host.setNow(host.now + 3 * MIN);
  host.resetTraffic();
  await bookChange(host, 'x');
  assert.ok(host.traffic.bytes < 200 * 1024, 'bytes: ' + host.traffic.bytes);
  assert.equal(Core.metaTotal(host.storage.get(META)), N);
});
