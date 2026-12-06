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
  lastBackup: 'timeline.last_backup.v1'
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

const api = {
  KEYS, MAX_SNAPSHOTS, ARCHIVE_PATH,
  hostClient, dayKey, mergeById, tabList, snapshotTabs,
  summarizeArchive, mergeDayMaps, archivePayload
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.TimelineCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
