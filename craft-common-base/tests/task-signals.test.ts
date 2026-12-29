import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { taskSignals, recordTrace, readTraces } from '../src/trace.ts';
import { collectSignals } from '../src/task-signals.ts';

test('task observations remain optional, workspace-bound and order independent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signals-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const traceDir = path.join(root, 'history');
  const options = { traceDir, env: { SC_TASK_ID: 'task' } };
  const now = Date.now();
  const read = (config = '{}') => collectSignals(root, 'task', [traceDir], config, now);
  const task = read().task_hash;
  assert.equal(taskSignals(root, 'task', { traceDir }).signals.usage.source, 'unknown');
  const events = [
    ['craft-context', 'hook-recall', { displayed_count: 3 }],
    ['craft-context', 'use', { adopted: true }],
    ['craft-context', 'feedback', {}],
    ['craft-codebase', 'impact', { callers: 2, truncated: false }],
    ['craft-codebase', 'symbol', {}],
    ['craft-slim', 'compress', { raw_chars: 250, saved_chars: 100 }],
    ['craft-slim', 'expand', { expanded_chars: 42 }],
    ['craft-datasec', 'PreToolUse', {}],
    ['craft-datasec', 'PostToolUse', { decision: 'redacted' }],
    ['craft-datasec', 'PostToolUseFailure', { decision: 'stop_requested' }],
    ['craft-super-code', 'verify', {}],
    ['craft-super-code', 'classify', {}],
    ['craft-usage', 'summary', {}],
  ] as const;
  for (const [plugin, cmd, metrics] of events) {
    recordTrace({ plugin,
      cmd,
      metrics,
      durationMs: 1,
      repoRoot: root,
      now: new Date(now),
      outcome: cmd === 'PreToolUse' ? 'denied' : 'ok' }, options);
  }
  const file = recordTrace({ plugin: 'craft-super-code',
    cmd: 'verify',
    durationMs: 2,
    repoRoot: root,
    now: new Date(now),
    outcome: 'fail' }, options).path!;
  const before = read();
  assert.equal(before.incomplete, false);
  assert.deepEqual(before.signals.verification.counts, { passes: 1, failures: 1 });
  assert.deepEqual(before.signals.protection.counts, { denials: 1, stopRequests: 1, redactions: 1 });
  assert.deepEqual(before.signals.compression.counts, { rawChars: 250, savedChars: 100, expansions: 1, expandedChars: 42 });
  assert.deepEqual(before.signals.recall.counts, { displayed: 3, adoptions: 1 });
  assert.equal(before.signals.impact.counts!.callers, 2);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, lines.reverse().join('\n') + '\n');
  assert.deepEqual(read(), before);
  assert.equal(taskSignals(root, 'other', options).signals.recall.source, 'unknown');
  assert.equal(taskSignals(root, 'task', { traceDir, env: { CRAFT_TRACE: 'off' } }).signals.impact.source, 'unknown');
  const usage = { matched: 1, tokens: { input_tokens: 45, output_tokens: null }, reworkTokens: { input_tokens: 2 } };
  assert.deepEqual(taskSignals(root, 'task', options, usage).signals.usage.counts, { matched: 1, inputTokens: 45, reworkInputTokens: 2 });
  assert.equal(taskSignals(root, 'task', options, { ...usage, matched: 0 }).signals.usage.source, 'unknown');
  assert.equal(taskSignals(root, 'task', options, { ...usage, matched: -1 }).signals.usage.source, 'unknown');
  const event = { schema: 'craft.trace.v1', at: new Date(now).toISOString(), plugin: 'craft-slim', metrics: { task_hash: task, raw_chars: Number.MAX_SAFE_INTEGER } };
  fs.appendFileSync(file, [event, { ...event, at: new Date(now + 1).toISOString() }, { ...event, schema: 'other' }, { ...event, metrics: null }].map(e => JSON.stringify(e)).join('\n'));
  assert.equal(read().incomplete, true);
  fs.writeFileSync(file, 'x'.repeat(1048577));
  assert.equal(read().incomplete, true);
});

test('only explicitly selected, fresh and correctly scoped numeric snapshots are accepted', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'summary.json');
  const now = Date.now();
  const read = (config: string) => collectSignals(root, 'task', [], config, now);
  const sample = { schema: 'craft.observation.v1', role: 'impact', task_hash: read('{}').task_hash, at: new Date(now).toISOString(), counts: { callers: 3 } };
  const select = (impact: unknown) => read(JSON.stringify({ impact }));
  const write = (values: object) => fs.writeFileSync(file, JSON.stringify({ ...sample, ...values }));
  write({ arbitrary: 'do-not-display' });
  assert.equal(select(false).signals.impact.source, 'disabled');
  assert.equal(select(file).signals.impact.source, 'external');
  assert.doesNotMatch(JSON.stringify(select(file)), /do-not-display/);
  for (const config of ['[]', 'null', '1', '{']) assert.equal(read(config).incomplete, true);
  for (const value of [true, root, 'relative']) assert.equal(select(value).signals.impact.source, 'unavailable');
  for (const invalid of [{ schema: 'future' }, { role: 'verification' }, { task_hash: 'other' },
    { at: new Date(now - 86400001).toISOString() }, { at: new Date(now + 1).toISOString() },
    ...[null, 1, {}, { callers: -1 }, { callers: '3' }, { allow: 1 }].map(counts => ({ counts }))]) {
    write(invalid);
    assert.equal(select(file).signals.impact.source, 'unavailable');
  }
  fs.writeFileSync(file, ' '.repeat(16385));
  assert.equal(select(file).signals.impact.source, 'unavailable');
  fs.unlinkSync(file);
  assert.equal(select(file).signals.impact.source, 'unavailable');
});

test('only an explicitly shared group joins task observations across working directories', (t) => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-group-'));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const options = { traceDir, env: { SC_TASK_ID: 'fix', CRAFT_TASK_GROUP: 'private-group' } };
  const event = recordTrace({ plugin: 'craft-slim',
    cmd: 'slim',
    repoRoot: '/a',
    outcome: 'ok',
    durationMs: 1,
    metrics: { task_hash: 'legacy', saved_chars: 83 } }, options);
  assert.doesNotMatch(JSON.stringify(event.event), /private-group/);
  const group = taskSignals('/b', 'fix', options);
  assert.equal(group.signals.compression.counts?.savedChars, 83);
  assert.equal(taskSignals('/b', 'other', options).signals.compression.source, 'unknown');
  assert.equal(taskSignals('/b', 'fix', { traceDir, env: {} }).signals.compression.source, 'unknown');
});

test('replayed events count once but simultaneous independent observations survive', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signals-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = new Date();
  const write = () => recordTrace({ plugin: 'craft-slim',
    cmd: 'expand',
    durationMs: 1,
    now,
    repoRoot: root,
    outcome: 'ok',
    metrics: { expanded_chars: 8 } },
  { traceDir: root, env: { SC_TASK_ID: 'task' } });
  const first = write();
  write();
  fs.appendFileSync(first.path!, JSON.stringify(first.event) + '\n');
  const read = () => collectSignals(root, 'task', [root], '{}', now.getTime());
  assert.deepEqual(read().signals.compression.counts, { expansions: 2, expandedChars: 16 });
  assert.equal(read().incomplete, false);
  fs.appendFileSync(first.path!, JSON.stringify({ ...first.event, metrics: { ...first.event!.metrics, expanded_chars: 55 } }) + '\n');
  assert.equal(read().incomplete, true);
  assert.equal(read().signals.compression.counts!.expandedChars, 16);
  assert.equal(readTraces({ traceDir: root }).length, 2);
  const legacy = JSON.stringify({ ...first.event, eventId: undefined });
  fs.appendFileSync(first.path!, legacy + '\n' + legacy + '\n');
  assert.equal(readTraces({ traceDir: root }).length, 4);
});

test('expansion measurements never report partial or unsafe totals', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'expand-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const n of [-1, Number.MAX_SAFE_INTEGER]) {
    const task = String(n);
    for (const value of [2, n, 3]) {
      recordTrace({ plugin: 'craft-slim',
        cmd: 'expand',
        durationMs: 1,
        repoRoot: root,
        outcome: 'ok',
        metrics: { expanded_chars: value } },
      { traceDir: root, env: { SC_TASK_ID: task } });
    }
    const read = (config: string) => collectSignals(root, task, [root], config, Date.now());
    assert.equal(read('{}').incomplete, true);
    assert.deepEqual(read('{}').signals.compression.counts, { expansions: 3 });
    assert.equal(read('{"compression":false}').incomplete, false);
  }
});

test('recent expansion advice requires unique successful local receipts within 24 hours', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'advice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { traceDir: root, env: { SC_TASK_ID: 'case' }, recentExpansionsOnly: true };
  const write = (now: Date, outcome: 'fail' | 'ok', amount: number) => recordTrace({
    plugin: 'craft-slim',
    cmd: 'expand',
    durationMs: 1,
    repoRoot: root,
    metrics: { expanded_chars: amount },
    outcome,
    now,
  }, options);
  const receipt = write(new Date(), 'ok', 12);
  write(new Date(Date.now() - 86400001), 'ok', 11);
  write(new Date(), 'fail', 25);
  write(new Date(), 'ok', 0);
  write(new Date(), 'ok', -1);
  fs.appendFileSync(receipt.path!, JSON.stringify(receipt.event) + '\n');
  fs.appendFileSync(receipt.path!, JSON.stringify({ ...receipt.event, eventId: undefined }) + '\n');
  fs.appendFileSync(receipt.path!, JSON.stringify({ ...receipt.event, eventId: 'invalid' }) + '\n');
  recordTrace({ plugin: 'craft-context',
    cmd: 'hook-recall',
    durationMs: 1,
    repoRoot: root,
    metrics: { expansion_advice: true },
    outcome: 'ok' }, options);
  const read = () => taskSignals(root, 'case', options);
  assert.equal(read().windowDays, 1);
  const env = { ...options.env, CRAFT_TASK_PROVIDERS: '{"compression":false}' };
  assert.equal(taskSignals(root, 'case', { ...options, env }).signals.compression.source, 'disabled');
  assert.deepEqual(read().signals.compression.counts, { expansions: 1, expandedChars: 12, advised: 1 });
  write(new Date(), 'ok', 18);
  assert.equal(read().signals.compression.counts!.expandedChars, 30);
  fs.appendFileSync(receipt.path!, JSON.stringify({ ...receipt.event, outcome: 'fail' }) + '\n');
  assert.equal(read().incomplete, true);
  assert.equal(taskSignals(root, 'case', { ...options, recentExpansionsOnly: false }).windowDays, 7);
});

test('daily summary sidecar enables O(1) reads and >1 MiB JSONL files stream without throwing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-signals-large-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const traceDir = path.join(root, 'trace');
  const now = new Date('2026-12-29T12:00:00.000Z');
  const options = { traceDir, env: { SC_TASK_ID: 'big-task' } };
  recordTrace({ plugin: 'craft-super-code', cmd: 'verify', outcome: 'ok', durationMs: 5, repoRoot: root, now }, options);
  recordTrace({ plugin: 'craft-context', cmd: 'hook-recall', outcome: 'ok', durationMs: 2, repoRoot: root, metrics: { displayed_count: 3 }, now }, options);
  const summaryFile = path.join(traceDir, 'summary-2026-12-29.json');
  assert.equal(fs.existsSync(summaryFile), true);
  const fast = collectSignals(root, 'big-task', [traceDir], '{}', now.getTime());
  assert.equal(fast.incomplete, false);
  assert.deepEqual(fast.signals.verification, { source: 'trace', counts: { passes: 1 } });
  assert.deepEqual(fast.signals.recall, { source: 'trace', counts: { displayed: 3 } });

  // Grow JSONL beyond the legacy 1 MiB cap without updating sidecar -> must stream cleanly without incomplete/throw
  const jsonlFile = path.join(traceDir, 'events-2026-12-29.jsonl');
  const filler = JSON.stringify({ schema: 'craft.trace.v1', at: now.toISOString(), plugin: 'craft-usage', cmd: 'noop', host: 'cli', repo: 'r', duration_ms: 0, outcome: 'ok', metrics: { pad: 'x'.repeat(2000) } }) + '\n';
  fs.appendFileSync(jsonlFile, filler.repeat(600)); // > 1.2 MiB
  assert.ok(fs.statSync(jsonlFile).size > 1048576);
  const streamed = collectSignals(root, 'big-task', [traceDir], '{}', now.getTime());
  assert.equal(streamed.incomplete, false);
  assert.deepEqual(streamed.signals.verification, { source: 'trace', counts: { passes: 1 } });
  assert.deepEqual(streamed.signals.recall, { source: 'trace', counts: { displayed: 3 } });
});
