import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function marker(sourceSessionId, targetSessionId, generation = 1) {
  return { version: 1, sourceSessionId, targetSessionId, generation, createdAt: generation * 1000 };
}

function row(id, options = {}) {
  return {
    id,
    retainedBy: { ...(options.retainedBy ?? {}) },
    projectionValues: options.marker ? { sessionAutoRebuild: options.marker } : {},
    ...(options.origin ? { origin: options.origin } : {}),
  };
}

/** Run the published lazy factory with real Client logic and no DOM surface. */
function createHarness({ rows = [], phase = 'ready', panel = null } = {}) {
  let snapshot = { phase, ids: rows.map(value => value.id), byId: Object.fromEntries(rows.map(value => [value.id, value])) };
  const subscribers = new Set();
  const pendingMicrotasks = [];
  const cleanups = [];
  const navigations = [];
  let loaded;
  let activePanelId = panel;
  let notificationCount = 0;
  let navigationDepth = 0;
  let maximumNavigationDepth = 0;
  let maximumPendingMicrotasks = 0;
  let navigationHook;

  function publish(next = snapshot) {
    snapshot = next;
    notificationCount += 1;
    for (const subscriber of [...subscribers]) subscriber();
  }

  function replaceRows(nextRows, nextPhase = snapshot.phase) {
    publish({
      ...snapshot,
      phase: nextPhase,
      ids: nextRows.map(value => value.id),
      byId: Object.fromEntries(nextRows.map(value => [value.id, value])),
    });
  }

  function setMainCount(id, count) {
    const existing = snapshot.byId[id];
    assert.ok(existing, `the navigation target ${id} must already be catalogued`);
    publish({
      ...snapshot,
      byId: {
        ...snapshot.byId,
        [id]: { ...existing, retainedBy: { ...existing.retainedBy, mainView: count } },
      },
    });
  }

  const ctx = {
    sessions: {
      list: {
        getSnapshot: () => snapshot,
        subscribe: listener => {
          subscribers.add(listener);
          return () => subscribers.delete(listener);
        },
      },
    },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId }) } },
    uiWorkspace: {
      openSession(id) {
        navigationDepth += 1;
        maximumNavigationDepth = Math.max(maximumNavigationDepth, navigationDepth);
        try {
          assert.equal(activePanelId, null, 'navigation must not take over a global panel');
          const previous = Object.values(snapshot.byId)
            .filter(value => (value.retainedBy.mainView ?? 0) > 0)
            .map(value => value.id);
          navigations.push(id);
          // Match the real owner: retain the new view before releasing the old one.
          // Each update notifies synchronously, including the transient overlap.
          setMainCount(id, (snapshot.byId[id].retainedBy.mainView ?? 0) + 1);
          for (const oldId of previous) {
            setMainCount(oldId, Math.max(0, (snapshot.byId[oldId].retainedBy.mainView ?? 0) - 1));
          }
          navigationHook?.(id);
        } finally {
          navigationDepth -= 1;
        }
      },
    },
    effect(factory) {
      const dispose = factory();
      assert.equal(typeof dispose, 'function');
      cleanups.push(dispose);
      return dispose;
    },
  };

  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: value => { loaded = value; } } },
    queueMicrotask: task => {
      pendingMicrotasks.push(task);
      maximumPendingMicrotasks = Math.max(maximumPendingMicrotasks, pendingMicrotasks.length);
    },
  }, { filename: 'client.js', timeout: 1000 });
  assert.equal(loaded?.id, '@local/dsh-session-auto-rebuild');
  const plugin = loaded.factory();
  assert.deepEqual(Array.from(plugin.inject), ['sessions', 'uiWorkspace', 'layout']);
  plugin.apply(ctx);

  function flush() {
    let executed = 0;
    while (pendingMicrotasks.length) {
      assert.ok(executed++ < 100, 'Client scheduling must settle without an infinite loop');
      pendingMicrotasks.shift()();
    }
  }

  return {
    flush,
    publish,
    replaceRows,
    navigations,
    setPanel(value) { activePanelId = value; },
    selectMain(id) {
      replaceRows(Object.values(snapshot.byId).map(value => ({
        ...value, retainedBy: { ...value.retainedBy, mainView: value.id === id ? 1 : 0 },
      })));
    },
    append(...values) { replaceRows([...Object.values(snapshot.byId), ...values]); },
    onNavigate(hook) { navigationHook = hook; },
    dispose() { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); },
    get subscriberCount() { return subscribers.size; },
    get pendingCount() { return pendingMicrotasks.length; },
    get notifications() { return notificationCount; },
    get maximumDepth() { return maximumNavigationDepth; },
    get maximumQueued() { return maximumPendingMicrotasks; },
  };
}

function primedHarness(extra = {}) {
  const harness = createHarness({ rows: [row('old', { retainedBy: { mainView: 1 } })], ...extra });
  harness.flush();
  return harness;
}

test('the first ready snapshot primes historical mappings without navigating', () => {
  const harness = createHarness({ rows: [
    row('old', { retainedBy: { mainView: 1 } }),
    row('new', { marker: marker('old', 'new') }),
  ] });
  harness.flush();
  harness.publish();
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.dispose();
});

test('a pending startup waits for ready and then primes its historical mappings', () => {
  const harness = createHarness({ phase: 'pending', rows: [row('old', { retainedBy: { mainView: 1 } })] });
  harness.flush();
  harness.replaceRows([
    row('old', { retainedBy: { mainView: 1 } }),
    row('new', { marker: marker('old', 'new') }),
  ], 'ready');
  harness.flush();
  harness.publish();
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.dispose();
});

test('a new mapping from the active source opens its target exactly once', () => {
  const harness = primedHarness();
  harness.append(row('new', { marker: marker('old', 'new') }));
  harness.publish();
  harness.publish();
  assert.deepEqual(harness.navigations, [], 'the subscription must schedule instead of navigate inline');
  harness.flush();
  harness.publish();
  harness.flush();
  assert.deepEqual(harness.navigations, ['new']);
  assert.equal(harness.maximumQueued, 1);
  harness.dispose();
});

test('reopening the source does not replay a consumed mapping', () => {
  const harness = primedHarness();
  harness.append(row('new', { marker: marker('old', 'new') }));
  harness.flush();
  harness.selectMain('old');
  harness.flush();
  harness.publish();
  harness.flush();
  assert.deepEqual(harness.navigations, ['new']);
  harness.dispose();
});

test('a tab viewing another session consumes the mapping without changing selection', () => {
  const harness = primedHarness({ rows: [row('old'), row('other', { retainedBy: { mainView: 1 } })] });
  harness.append(row('new', { marker: marker('old', 'new') }));
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.selectMain('old');
  harness.flush();
  assert.deepEqual(harness.navigations, [], 'later source selection must not cause a delayed takeover');
  harness.dispose();
});

test('two Client instances make independent navigation decisions for the same Host update', () => {
  const sourceTab = primedHarness();
  const otherTab = primedHarness({ rows: [row('old'), row('other', { retainedBy: { mainView: 1 } })] });
  for (const harness of [sourceTab, otherTab]) {
    harness.append(row('new', { marker: marker('old', 'new') }));
    harness.flush();
  }
  assert.deepEqual(sourceTab.navigations, ['new']);
  assert.deepEqual(otherTab.navigations, []);
  sourceTab.dispose();
  otherTab.dispose();
});

test('a global settings panel keeps focus and its mapping is not replayed on return', () => {
  const harness = primedHarness({ panel: 'settings' });
  harness.append(row('new', { marker: marker('old', 'new') }));
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.setPanel(null);
  harness.publish();
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.dispose();
});

test('a source retained only for a background operation does not count as the main view', () => {
  const harness = primedHarness({ rows: [row('old', { retainedBy: { workspaceOperation: 1 } })] });
  harness.append(row('new', { marker: marker('old', 'new') }));
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.dispose();
});

test('a fork with an inherited marker for another target is ignored', () => {
  const harness = primedHarness();
  harness.append(row('fork', { marker: marker('old', 'new') }));
  harness.flush();
  assert.deepEqual(harness.navigations, []);
  harness.append(row('new', { marker: marker('old', 'new') }));
  harness.flush();
  assert.deepEqual(harness.navigations, ['new']);
  harness.dispose();
});

test('disposal cancels already queued reconciliation and removes the subscription', () => {
  const harness = primedHarness();
  harness.append(row('new', { marker: marker('old', 'new') }));
  assert.equal(harness.pendingCount, 1);
  harness.dispose();
  assert.equal(harness.subscriberCount, 0);
  harness.flush();
  harness.publish();
  assert.equal(harness.pendingCount, 0);
  assert.deepEqual(harness.navigations, []);
});

test('unloading before the startup microtask prevents work and subsequent updates', () => {
  const harness = createHarness();
  harness.dispose();
  harness.flush();
  harness.replaceRows([
    row('old', { retainedBy: { mainView: 1 } }),
    row('new', { marker: marker('old', 'new') }),
  ]);
  harness.flush();
  assert.equal(harness.subscriberCount, 0);
  assert.deepEqual(harness.navigations, []);
});

test('synchronous retain and release notifications never reenter openSession', () => {
  const harness = primedHarness();
  harness.append(row('new', { marker: marker('old', 'new') }));
  const before = harness.notifications;
  harness.flush();
  assert.ok(harness.notifications >= before + 2, 'both retention transitions should notify synchronously');
  assert.equal(harness.maximumDepth, 1);
  assert.equal(harness.maximumQueued, 1);
  assert.deepEqual(harness.navigations, ['new']);
  harness.dispose();
});

test('a coalesced old to new to newer chain opens only the latest reachable target', () => {
  const harness = primedHarness();
  harness.append(
    row('new', { marker: marker('old', 'new', 1) }),
    row('newer', { marker: marker('new', 'newer', 2) }),
  );
  harness.flush();
  assert.deepEqual(harness.navigations, ['newer']);
  harness.dispose();
});

test('a coalesced chain resolves correctly when catalog order is reversed', () => {
  const harness = primedHarness();
  harness.append(
    row('newer', { marker: marker('new', 'newer', 2) }),
    row('new', { marker: marker('old', 'new', 1) }),
  );
  harness.flush();
  assert.deepEqual(harness.navigations, ['newer']);
  harness.dispose();
});

test('rapid continuations arriving in separate updates keep moving to the latest target', () => {
  const harness = primedHarness();
  harness.append(row('new', { marker: marker('old', 'new', 1) }));
  harness.flush();
  harness.append(row('newer', { marker: marker('new', 'newer', 2) }));
  harness.flush();
  assert.deepEqual(harness.navigations, ['new', 'newer']);
  assert.equal(harness.maximumDepth, 1);
  harness.dispose();
});

test('a next continuation arriving during synchronous navigation is handled after it settles', () => {
  const harness = primedHarness();
  harness.onNavigate(id => {
    if (id === 'new') harness.append(row('newer', { marker: marker('new', 'newer', 2) }));
  });
  harness.append(row('new', { marker: marker('old', 'new', 1) }));
  harness.flush();
  assert.deepEqual(harness.navigations, ['new', 'newer']);
  assert.equal(harness.maximumDepth, 1);
  harness.dispose();
});