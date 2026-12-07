// Shared by the background page and the timeline page: storage keys, the
// host client, and pure helpers for dates, snapshots and the summary archive.
(function (root) {
'use strict';

const KEYS = {
  events: 'timeline.events.v2',
  legacyEvents: 'timeline.events.v1',
  legacyMigrationDone: 'timeline.legacy_migration_completed.v1',
  snapshots: 'timeline.snapshots.v1',
  settings: 'timeline.settings.v1',
  health: 'timeline.health.v1',
  toolState: 'timeline.tool_state.v1',
  lastBackup: 'timeline.last_backup.v1',
  // Day storage: one key per local day, plus a small index written with it.
  eventsMeta: 'timeline.events.meta.v1',
  dayPrefix: 'timeline.events.d.',
  // Change requests from the timeline page, and the ids the background page applied.
  uiOps: 'timeline.ui_ops.v1',
  uiOpsApplied: 'timeline.ui_ops_applied.v1',
  runtime: 'timeline.runtime.v1'
};

const MAX_SNAPSHOTS = 300;
const ARCHIVE_PATH = 'backups/archive-summary.json';

function hostClient(host) {
  const call = async (method, params = {}) => {
    try { return await host.call(method, params); } catch (error) { return { success: false, data: null, error }; }
  };
  const get = async (key, fallback) => {
    const r = await call('storage.get', { key });
    return r && r.success && r.data != null ? r.data : fallback;
  };
  const set = (key, value) => call('storage.set', { key, value });
  const remove = key => call('storage.remove', { key });
  return { call, get, set, remove };
}

// Local calendar day of a timestamp, as YYYY-MM-DD.
function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function mergeById(a, b) {
  const m = new Map();
  [...(a || []), ...(b || [])].forEach(x => {
    if (!x) return;
    const k = x.id || JSON.stringify([x.time, x.type, x.sessionId, x.label]);
    m.set(k, x);
  });
  return [...m.values()].sort((x, y) => (x.time || 0) - (y.time || 0));
}

const tabList = state => (Array.isArray(state && state.openTabs) ? state.openTabs.filter(t => t && typeof t === 'object') : []);

// The fields of an open tab that a snapshot keeps.
function snapshotTabs(state) {
  return tabList(state).map(t => ({
    id: t.id, toolId: t.toolId, isSelf: t.isSelf, type: t.type, source: t.source,
    bookId: t.bookId, bookUid: t.bookUid, book: t.book, index: t.index, currentRef: t.currentRef
  }));
}

function summarizeArchive(events, snaps) {
  const days = {};
  for (const e of Array.isArray(events) ? events : []) {
    const key = dayKey(e.time || 0);
    if (!days[key]) days[key] = { events: 0, sessions: {}, types: {}, books: {}, plugins: {} };
    const x = days[key];
    x.events++;
    if (e.sessionId) x.sessions[e.sessionId] = 1;
    x.types[e.type] = (x.types[e.type] || 0) + 1;
    const data = e.data || {}, book = data.currentBook || data.book || data.currentBookId || data.bookId, plugin = data.toolId;
    if (book && (e.type === 'book' || e.type === 'ref')) x.books[book] = (x.books[book] || 0) + 1;
    if (plugin && e.type === 'plugin') x.plugins[plugin] = (x.plugins[plugin] || 0) + 1;
  }
  return {
    schemaVersion: 1, updatedAt: new Date().toISOString(),
    totals: { events: Array.isArray(events) ? events.length : 0, snapshots: Array.isArray(snaps) ? snaps.length : 0, days: Object.keys(days).length },
    days: Object.fromEntries(Object.entries(days).map(([k, v]) => [k, {
      events: v.events, sessions: Object.keys(v.sessions).length, types: v.types,
      topBooks: Object.entries(v.books).sort((a, b) => b[1] - a[1]).slice(0, 10),
      topPlugins: Object.entries(v.plugins).sort((a, b) => b[1] - a[1]).slice(0, 10)
    }]))
  };
}

function mergeDayMaps(baseDays, incomingDays) {
  const out = { ...baseDays };
  for (const [day, x] of Object.entries(incomingDays || {})) {
    if (!out[day]) { out[day] = { ...x }; continue; }
    const prev = out[day], types = { ...(prev.types || {}) };
    for (const [k, v] of Object.entries(x.types || {})) types[k] = (types[k] || 0) + Number(v || 0);
    const bookCounts = {};
    for (const [k, v] of [...(prev.topBooks || []), ...(x.topBooks || [])]) bookCounts[k] = (bookCounts[k] || 0) + Number(v || 0);
    const pluginCounts = {};
    for (const [k, v] of [...(prev.topPlugins || []), ...(x.topPlugins || [])]) pluginCounts[k] = (pluginCounts[k] || 0) + Number(v || 0);
    out[day] = {
      events: Number(prev.events || 0) + Number(x.events || 0),
      sessions: Number(prev.sessions || 0) + Number(x.sessions || 0),
      types,
      topBooks: Object.entries(bookCounts).sort((a, b) => b[1] - a[1]).slice(0, 10),
      topPlugins: Object.entries(pluginCounts).sort((a, b) => b[1] - a[1]).slice(0, 10)
    };
  }
  return out;
}

function archivePayload(archivedDays, currentSummary) {
  const currentDays = (currentSummary && currentSummary.days) || {}, days = mergeDayMaps(archivedDays, currentDays), vals = Object.values(days);
  return {
    schemaVersion: 3, updatedAt: new Date().toISOString(), archivedDays, days,
    totals: {
      events: vals.reduce((n, x) => n + Number(x.events || 0), 0),
      days: Object.keys(days).length,
      snapshots: Number((currentSummary && currentSummary.totals && currentSummary.totals.snapshots) || 0)
    }
  };
}

// --- Day storage ---------------------------------------------------------
//
// Every key has exactly one writer. The background page writes the day keys,
// the index (meta), the snapshots and the applied-request list. The timeline
// page writes only its change requests. A request carries its creation time
// and is idempotent, so applying it before or after a concurrent recording
// gives the same result and no write overwrites another writer's data.

const shardKey = day => KEYS.dayPrefix + day;
const isShardKey = key => typeof key === 'string' && key.startsWith(KEYS.dayPrefix);

function emptyMeta() {
  return { schemaVersion: 1, rev: 0, snapsRev: 0, days: {} };
}

function metaTotal(meta) {
  let n = 0;
  for (const d of Object.values((meta && meta.days) || {})) n += Number(d.count || 0);
  return n;
}

const sortedDays = meta => Object.keys((meta && meta.days) || {}).sort();

// Events grouped by local day, each group sorted by time.
function groupByDay(events) {
  const groups = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || !Number.isFinite(Number(e.time))) continue;
    const day = dayKey(Number(e.time));
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(e);
  }
  for (const list of groups.values()) list.sort((a, b) => a.time - b.time);
  return new Map([...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

function newOp(kind, payload, now) {
  return Object.assign({ id: 'op-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 8), kind, at: now }, payload || {});
}

// Days whose stored events a request changes. existingDays are the days in storage.
function opDays(op, existingDays) {
  const days = new Set();
  const payloadDays = list => { for (const day of groupByDay(list).keys()) days.add(day); };
  switch (op.kind) {
    case 'deleteEvents': for (const d of op.days || []) days.add(d); break;
    case 'importMerge': payloadDays(op.events); break;
    case 'replaceAll': for (const d of existingDays) days.add(d); payloadDays(op.events); break;
    case 'clearAll': for (const d of existingDays) days.add(d); break;
    default: break;
  }
  return [...days].sort();
}

// Applies a request to a list of events. With day set, the list holds that
// day's events only and only the payload events of that day are merged in.
function applyOpToEvents(list, op, day) {
  const inDay = e => !day || dayKey(Number(e.time)) === day;
  const payload = () => (Array.isArray(op.events) ? op.events.filter(e => e && Number.isFinite(Number(e.time)) && inDay(e)) : []);
  switch (op.kind) {
    case 'deleteEvents': { const ids = new Set(op.ids || []); return list.filter(e => !ids.has(e.id)); }
    case 'clearAll': return list.filter(e => Number(e.time) > op.at);
    case 'replaceAll': return mergeById(payload(), list.filter(e => Number(e.time) > op.at));
    case 'importMerge': return mergeById(list, payload());
    default: return list;
  }
}

function applyOpToSnapshots(snaps, op) {
  let out = snaps;
  switch (op.kind) {
    case 'addSnapshot': if (op.snap && !snaps.some(s => s.id === op.snap.id)) out = [...snaps, op.snap].sort((a, b) => a.time - b.time); break;
    case 'clearAll': out = snaps.filter(s => Number(s.time) > op.at); break;
    case 'replaceAll': out = mergeById(op.snaps || [], snaps.filter(s => Number(s.time) > op.at)); break;
    case 'importMerge': out = mergeById(snaps, op.snaps || []); break;
    default: break;
  }
  return out.length > MAX_SNAPSHOTS ? out.slice(out.length - MAX_SNAPSHOTS) : out;
}

// Retention and the event cap, on time-sorted lists.
function applyLimits(events, snaps, limits, now) {
  const max = clampMaxEvents(limits.maxEvents);
  const days = Number(limits.retentionDays);
  let ev = events, sn = snaps;
  if (Number.isFinite(days) && days > 0) {
    const cutoff = now - days * 86400000;
    ev = ev.filter(e => Number(e.time || 0) >= cutoff);
    sn = sn.filter(s => Number(s.time || 0) >= cutoff);
  }
  if (ev.length > max) ev = ev.slice(ev.length - max);
  return { events: ev, snaps: sn };
}

const clampMaxEvents = v => Math.max(500, Math.min(50000, Number(v) || 5000));

// The timeline page's view: stored history with its pending requests applied.
function applyOpsToView(view, ops) {
  let events = view.events, snaps = view.snaps;
  for (const op of ops || []) {
    if (op.kind === 'applyLimits') ({ events, snaps } = applyLimits(events, snaps, op, op.at));
    else { events = applyOpToEvents(events, op, null); snaps = applyOpToSnapshots(snaps, op); }
  }
  return { events, snaps };
}

const api = {
  KEYS, MAX_SNAPSHOTS, ARCHIVE_PATH,
  hostClient, dayKey, mergeById, tabList, snapshotTabs,
  summarizeArchive, mergeDayMaps, archivePayload,
  shardKey, isShardKey, emptyMeta, metaTotal, sortedDays, groupByDay, newOp, opDays,
  applyOpToEvents, applyOpToSnapshots, applyLimits, clampMaxEvents, applyOpsToView
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.TimelineCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
