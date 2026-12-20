import test from 'node:test';
import assert from 'node:assert/strict';
import { decode, rows, count, token, resolveClaims } from '../advice.mjs';

test('bounded input and transitive contradictions', () => {
  const scope = { task: 'task', revision: 'head' };
  assert.deepEqual(decode(JSON.stringify(scope)), scope);
  for (const bad of ['x', '{}', ' '.repeat(1048577)]) assert.throws(() => decode(bad));
  for (const bad of ['a', Array(257)]) assert.throws(() => rows(bad));
  assert.throws(() => token(1));
  assert.throws(() => count(-1));
  assert.equal(count(0), 0);
  const fact = { id: 'a', kind: 'fact', revision: 'head', source: 'run' };
  const decision = { id: 'b', kind: 'decision', needs: ['a'] };
  const counter = { id: 'c', kind: 'counterexample', revision: 'head', source: 'log', ref: 'a' };
  const hypothesis = { id: 'd', kind: 'hypothesis' };
  const state = (...claims) => resolveClaims({ ...scope, claims }).map((c) => c.state);
  assert.deepEqual(state(decision, fact, hypothesis), ['supported', 'observed', 'open']);
  assert.deepEqual(state(decision, fact, counter), ['reconsider', 'refuted', 'observed']);
  assert.deepEqual(state(fact, { ...counter, revision: 'old' }), ['observed', 'stale']);
  assert.deepEqual(state({ ...decision, needs: [] }, { ...fact, source: undefined }), ['reconsider', 'stale']);
  assert.deepEqual(state({ ...fact, revision: 'old' }), ['stale']);
  for (const items of [[fact, fact], [decision], [counter], [{ ...fact, kind: 'ok' }],
    [{ ...decision, needs: ['b'] }]]) assert.throws(() => state(...items));
});
