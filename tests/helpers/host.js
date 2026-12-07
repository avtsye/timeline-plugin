'use strict';
// In-memory stand-in for the Otzaria plugin host, used to run the plugin's
// scripts under node:test. Storage values are JSON round-tripped, like the
// real bridge, so tests cannot accidentally share object references.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function createHost(options = {}) {
  const storage = new Map(Object.entries(clone(options.storage || {})));
  const files = new Map(Object.entries(options.files || {}));
  const handlers = new Map();
  const calls = [];
  const timers = new Map();
  let nextTimer = 1;
  let now = options.now || Date.UTC(2026, 11, 7, 10, 0, 0);
  const traffic = { calls: 0, bytes: 0 };
  const timerErrors = [];
  const state = {
    reader: options.reader || { openTabs: [], currentBookId: null, bookUid: null, currentIndex: 0 },
    workspace: options.workspace || { id: 'ws-1', name: 'Main' },
    searches: options.searches || [],
    permissions: options.permissions || ['app.run_on_startup', 'app.background_keep_alive'],
    failures: new Map()
  };

  const methods = {
    'storage.get': p => (storage.has(p.key) ? clone(storage.get(p.key)) : null),
    'storage.set': p => { storage.set(p.key, clone(p.value)); return true; },
    'storage.remove': p => { storage.delete(p.key); return true; },
    'storage.list': () => [...storage.keys()].sort(),
    'reader.getCurrentState': () => clone(state.reader),
    'workspace.getActive': () => clone(state.workspace),
    'history.listSearches': () => clone(state.searches),
    'app.getGrantedPermissions': () => ({ permissions: state.permissions.slice() }),
    'app.getLocale': () => ({ language: 'he' }),
    'app.registerShortcut': () => true,
    'notifications.showInApp': () => true,
    'fs.writeFile': p => { files.set(p.path, p.content); return true; },
    'fs.readFile': p => (files.has(p.path) ? { content: files.get(p.path) } : null),
    'fs.listDir': p => ({
      entries: [...files.keys()]
        .filter(f => f.startsWith(p.path + '/'))
        .map(f => ({ name: f.slice(p.path.length + 1), path: f, type: 'file' }))
    }),
    'fs.deleteEntry': p => { files.delete(p.path); return true; }
  };

  const Otzaria = {
    async call(method, params = {}) {
      calls.push({ method, params: clone(params) });
      const requestBytes = JSON.stringify(params).length;
      const failure = state.failures.get(method);
      if (failure) {
        if (failure.throws) throw new Error(failure.throws);
        return { success: false, data: null, error: failure.error || 'failed' };
      }
      const fn = methods[method];
      if (!fn) return { success: false, data: null, error: 'error.unknown_method: ' + method };
      const data = fn(params);
      traffic.calls++;
      traffic.bytes += requestBytes + (data == null ? 0 : JSON.stringify(data).length);
      return { success: data != null, data };
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    }
  };

  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };

  const context = {
    Otzaria,
    Date: FakeDate,
    console,
    setTimeout(fn, ms) { const id = nextTimer++; timers.set(id, { fn, at: now + (ms || 0), repeat: 0 }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = nextTimer++; timers.set(id, { fn, at: now + ms, repeat: ms }); return id; },
    clearInterval(id) { timers.delete(id); }
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);

  return {
    Otzaria,
    storage,
    files,
    calls,
    state,
    traffic,
    timerErrors,
    context,
    load(...relative) {
      for (const rel of relative) {
        const file = path.join(ROOT, rel);
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
      }
    },
    async emit(event, payload) {
      for (const fn of handlers.get(event) || []) await fn(payload);
    },
    listenerCount(event) { return (handlers.get(event) || []).length; },
    get now() { return now; },
    // Moves the clock and runs every timer that became due, in order.
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, t] = due;
        now = Math.max(now, t.at);
        if (t.repeat) t.at = now + t.repeat; else timers.delete(id);
        // Real timers do not wait for an async callback to finish.
        Promise.resolve().then(t.fn).catch(err => timerErrors.push(err));
        await settle();
      }
      now = target;
    },
    setNow(value) { now = value; },
    pendingTimers() { return timers.size; },
    resetTraffic() { traffic.calls = 0; traffic.bytes = 0; },
    countCalls(method) { return calls.filter(c => c.method === method).length; }
  };
}

// Lets queued promise chains inside the plugin run to completion.
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
}

module.exports = { createHost, settle };
