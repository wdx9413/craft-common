import assert from 'node:assert/strict';
import test from 'node:test';
import { eventPlan, eventScope } from '../event-plan.mjs';

test('selects one eligible provider per role and respects denial and budget', () => {
  const a = { role: 'impact', id: 'index', cost: 3, quality: 2 };
  const b = { ...a, id: 'scan', cost: 1, quality: 1 };
  const route = (extra = {}) => eventPlan({ event: 'edit',
    approved: true,
    offers: [b, a, { ...a, id: 'slow', cost: 4 }],
    ...extra });
  assert.deepEqual(route().selected, ['index']);
  assert.deepEqual(route({ limited: true }).selected, ['scan']);
  assert.deepEqual(route({ offers: [a, b] }).selected, ['index']);
  assert.deepEqual(route({ offers: [a, { ...a, id: 'alt' }] }).selected, ['alt']);
  assert.deepEqual(route({ offers: [a, { ...a, id: 'cheap', cost: 1 }] }).selected, ['cheap']);
  assert.deepEqual(route({ event: 'compact' }).selected, []);
  assert.deepEqual(route({ event: 'branch' }).selected, []);
  assert.deepEqual(route({ approved: false }).selected, []);
  assert.deepEqual(route({ blocked: true }).selected, []);
  assert.deepEqual(route({ event: 'failure', limited: true }).selected, ['index']);
  for (const source of ['disabled', 'unavailable', 'external']) {
    assert.deepEqual(route({ signals: { impact: { source } } }).selected, []);
  }
  assert.deepEqual(route({ signals: { impact: { source: 'trace' } } }).selected, ['index']);
  assert.deepEqual(route({ offers: [a, { ...a, id: 'more', quality: 3 }] }).selected, ['more']);
  assert.deepEqual(route({ limited: true, offers: [a, { ...b, cost: 3 }] }).selected, ['index']);
  assert.deepEqual(route({ event: 'delivery',
    offers: [
      { ...a, role: 'usage', id: 'usage' }, a, { ...a, role: 'recall', id: 'recall' },
    ] }).selected, ['recall', 'index', 'usage']);
  assert.throws(() => route({ event: '__proto__' }));
  assert.throws(() => route({ event: ['edit'] }));
  for (const invalid of [a, { ...b, role: 'execute' }, { ...b, cost: -1 }, { ...b, quality: 10 }]) {
    assert.throws(() => route({ offers: [a, invalid] }));
  }
});

test('one event owns one lazy result per operation and cannot run unselected suppliers', () => {
  const options = { event: 'prompt',
    approved: true,
    offers: [
      { role: 'impact', id: 'graph', cost: 1, quality: 1 },
    ] };
  let calls = 0;
  const get = () => ++calls;
  const work = eventScope(options);
  assert.equal(work.read('graph', get), 1);
  assert.equal(work.read('graph', get), 1);
  assert.equal(work.read('other', get), undefined);
  assert.equal(eventScope(options).read('graph', get), 2);
});
