import { taskHash, recordTrace } from '../src/trace.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

function isolatedEnv(root: string) {
  return { HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE };
}

test('doctor distinguishes shared hooks, duplicate plugins and mixed releases per host', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-conflicts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plugin = (name: string, version: string) => {
    const root = path.join(dir, name);
    for (const sub of ['.codex-plugin', 'bin', 'hooks']) fs.mkdirSync(path.join(root, sub), { recursive: true });
    fs.writeFileSync(path.join(root, '.codex-plugin/plugin.json'), JSON.stringify({ name, version }));
    fs.writeFileSync(path.join(root, 'hooks/codex-hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{}] } }));
    for (const file of ['a.mjs', 'b.mjs']) fs.writeFileSync(path.join(root, 'bin', file), '', { mode: 0o700 });
    return root;
  };
  const inspect = (...roots: string[]) => JSON.parse(execFileSync(process.execPath,
    [path.join(import.meta.dirname, '../doctor.mjs'), 'codex', ...roots], { cwd: dir, encoding: 'utf8', env: isolatedEnv(dir) }));
  const first = plugin('one', '1');
  const second = plugin('two', '1');
  for (const custom of [{ CRAFT_DATASEC_BLOCK_SHELL: '1' }, { CRAFT_SHELL_REWRITER: 'external' }, { CRAFT_SLIM: 'off' }]) {
    const result = JSON.parse(execFileSync(process.execPath,
      [path.join(import.meta.dirname, '../doctor.mjs'), 'codex', first], {
        cwd: dir, encoding: 'utf8', env: { ...isolatedEnv(dir), ...custom, SC_TASK_ID: 'sample' },
      }));
    assert.equal(result.slimRewriteDisabled, true);
    assert.equal(result.collaboration.signals.recall.source, 'unknown');
  }
  const paired = inspect(first, second);
  assert.equal(paired.sharedEvents[0].order, 'unknown');
  assert.deepEqual(paired.conflicts, []);
  const duplicate = inspect(first, first, second);
  assert.equal(duplicate.conflicts[0].issue, 'duplicate-plugin');
  assert.equal(duplicate.reports[0].status, 'degraded');
  assert.equal(duplicate.reports[2].status, 'configured');
  const mixed = inspect(first, plugin('three', '2'));
  assert.equal(mixed.conflicts[0].issue, 'mixed-versions');
  assert.equal(mixed.reports[1].status, 'degraded');
});

test('doctor separates local hook observations from host trust and enforcement', t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-runtime-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const root = path.join(fs.realpathSync(sandbox), 'repo');
  t.mock.method(os, 'tmpdir', () => sandbox);
  for (const sub of ['.codex-plugin', '.claude-plugin', 'hooks', 'bin', '.craft/tmp']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  for (const file of ['a.mjs', 'b.mjs']) fs.writeFileSync(path.join(root, 'bin', file), '', { mode: 0o700 });
  const plugin = (host: string, name: string, events: string[]) => {
    fs.writeFileSync(path.join(root, '.' + host + '-plugin/plugin.json'), JSON.stringify({ name, version: '1' }));
    fs.writeFileSync(path.join(root, host === 'codex' ? 'hooks/codex-hooks.json' : 'hooks/hooks.json'),
      JSON.stringify({ hooks: Object.fromEntries(events.map(event => [event, [{}]])) }));
  };
  const run = (host: string, trace = 'on', traceDir = root, task = '') => JSON.parse(execFileSync(process.execPath,
    [path.join(import.meta.dirname, '../doctor.mjs'), host, root], {
      cwd: root, encoding: 'utf8', env: { ...isolatedEnv(sandbox), CRAFT_TRACE_DIR: traceDir, CRAFT_TRACE: trace, SC_TASK_ID: task },
    })).reports[0];
  plugin('codex', 'craft-datasec', ['UserPromptSubmit', 'PreToolUse']);
  plugin('claude', 'craft-context', ['UserPromptSubmit']);
  const missing = run('codex');
  assert.equal(missing.runtime.source, 'no-match');
  assert.match(missing.runtime.nextStep, /未信任.*\/hooks/u);
  const at = new Date().toISOString();
  const base = {
    schema: 'craft.trace.v1',
    plugin: 'craft-datasec',
    host: 'codex',
    at,
    repo: path.basename(root),
    cmd: 'UserPromptSubmit',
    outcome: 'denied',
    metrics: { raw: 'privateMarker' },
  };
  const file = path.join(root, 'events-' + at.slice(0, 10) + '.jsonl');
  fs.writeFileSync(file, [
    base, { ...base, at: new Date(Date.now() - 10000).toISOString(), outcome: 'ok' }, { ...base, host: 'claude' }, { ...base, cmd: 'PreToolUse', repo: 'another' },
    { ...base, cmd: 'PreToolUse', outcome: 'privateMarker' }, { ...base, cmd: 'unconfigured' },
    { ...base, cmd: 'PreToolUse', at: new Date(0).toISOString() },
    { ...base, cmd: 'PreToolUse', at: new Date(Date.now() + 86400000).toISOString() },
    { ...base, cmd: 'PreToolUse', schema: 'unknown' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const result = run('codex');
  assert.equal(result.execution, 'unknown');
  assert.equal(result.trust, 'unknown');
  assert.equal(result.runtime.source, 'trace');
  assert.deepEqual(result.runtime.latest, [{ event: 'UserPromptSubmit', outcome: 'denied', at }]);
  assert.deepEqual(result.runtime.unobserved, ['PreToolUse']);
  assert.ok(!JSON.stringify(result).includes('privateMarker'));
  assert.equal(run('codex', 'off').runtime.source, 'disabled');
  const legacy = path.join(root, '.craft/tmp/trace-' + at.slice(0, 10) + '.jsonl');
  fs.writeFileSync(legacy, JSON.stringify({ ...base, plugin: 'craft-context', host: 'claude', cmd: 'hook-recall' }));
  const context = run('claude');
  assert.equal(context.runtime.latest[0].event, 'UserPromptSubmit');
  assert.match(context.runtime.nextStep, /Claude/u);
  fs.unlinkSync(legacy);
  const recorded = recordTrace({ repoRoot: root, plugin: 'craft-context', host: 'claude', cmd: 'hook-recall', outcome: 'ok', durationMs: 1 },
    { traceDir: file, env: {} });
  assert.equal(recorded.written, true);
  assert.equal(fs.existsSync(legacy), false);
  assert.deepEqual(run('claude').runtime.latest, [{ event: 'UserPromptSubmit', outcome: 'ok', at: recorded.event!.at }]);
  assert.equal(run('codex', 'on', root, 'target').runtime.source, 'no-match');
  const hash = taskHash(fs.realpathSync(root), 'target');
  fs.appendFileSync(file, JSON.stringify({ ...base, metrics: { task_hash: hash } }) + '\n');
  assert.equal(run('codex', 'on', root, 'other').runtime.source, 'no-match');
  assert.equal(run('codex', 'on', root, 'target').runtime.source, 'trace');
  fs.truncateSync(file, 5 * 1024 * 1024);
  fs.appendFileSync(file, '\n' + JSON.stringify(base));
  const partial = run('codex');
  assert.equal(partial.runtime.source, 'incomplete');
  assert.equal(partial.runtime.latest[0].at, at);
  assert.match(partial.runtime.limitation, /4 MiB/u);
  fs.writeFileSync(file, 'invalid');
  assert.equal(run('codex').runtime.source, 'incomplete');
  assert.equal(run('codex', 'on', file).runtime.source, 'incomplete');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(run('codex').runtime.source, 'incomplete');
  fs.mkdirSync(path.join(root, '.antigravity-plugin'));
  fs.copyFileSync(path.join(root, '.claude-plugin/plugin.json'), path.join(root, '.antigravity-plugin/plugin.json'));
  assert.equal(run('all').host, 'claude');
  plugin('claude', 'craft-usage', []);
  assert.equal(run('claude').runtime, undefined);
});

test('doctor handles host defaults, broken manifests and unusable hook binaries', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-entry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const hooks = path.join(root, 'hooks');
  const meta = path.join(root, '.codex-plugin');
  for (const dir of [bin, hooks, meta]) fs.mkdirSync(dir);
  const script = path.join(import.meta.dirname, '../doctor.mjs');
  fs.writeFileSync(path.join(bin, 'craft-doctor.mjs'), '', { mode: 0o755 });
  const run = (status: number, env: NodeJS.ProcessEnv, ...args: string[]) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...isolatedEnv(root), CRAFT_TRACE: 'off', ...env },
    });
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(result.stdout).reports[0];
  };
  assert.equal(run(0, {}).status, 'unsupported');
  assert.equal(run(1, { CLAUDE_PLUGIN_ROOT: root }, '', root).error, 'ENOENT');
  const env = { CODEX_HOME: root };
  const manifest = path.join(meta, 'plugin.json');
  fs.writeFileSync(manifest, '{');
  assert.equal(run(1, env, '', root).error, 'invalid manifest');
  const plugin = { name: 'craft-datasec', version: '1', hooks: '.\\hooks\\declared.json' };
  fs.writeFileSync(manifest, JSON.stringify({ ...plugin, hooks: '..\\outside.json' }));
  assert.equal(run(1, env, '', root).error, 'invalid manifest');
  fs.writeFileSync(manifest, JSON.stringify(plugin));
  assert.equal(run(1, env, '', root).error, 'ENOENT');
  const file = path.join(hooks, 'declared.json');
  fs.writeFileSync(file, JSON.stringify({ hooks: { PostToolUseFailure: [
    'bin/absent.mjs', { command: 'node "${PLUGIN_ROOT}\\bin\\absent.mjs"' },
  ] } }));
  const failed = run(1, env, '', root);
  assert.deepEqual(failed.missing, ['bin/absent.mjs']);
  assert.ok(failed.gaps.includes('failure-output-replacement'));
  fs.writeFileSync(manifest, JSON.stringify({ ...plugin, cli: [{ path: '.\\bin\\missing-cli.mjs' }] }));
  fs.writeFileSync(file, JSON.stringify({ hooks: { PostToolUseFailure: [{ command: 'node "${PLUGIN_ROOT}\\bin\\absent.mjs"' }] } }));
  assert.deepEqual(run(1, env, '', root).missing, ['bin/absent.mjs', 'bin/missing-cli.mjs']);
  fs.writeFileSync(manifest, JSON.stringify(plugin));
  // Windows ignores POSIX execute bits. A directory masquerading as a script is unusable everywhere.
  const absent = path.join(bin, 'absent.mjs');
  fs.mkdirSync(absent);
  const unusable = run(0, env, '', root);
  assert.deepEqual(unusable.inaccessible, ['absent.mjs']);
  assert.equal(unusable.status, 'degraded');
  fs.rmdirSync(absent);
  fs.symlinkSync(path.join(bin, 'missing-target'), absent, 'file');
  const broken = run(1, env, '', root);
  assert.deepEqual(broken.missing, ['bin/absent.mjs']);
  assert.deepEqual(broken.inaccessible, ['absent.mjs']);
  fs.unlinkSync(absent);
  fs.writeFileSync(absent, '', { mode: 0o600 });
  const regular = run(0, env, '', root);
  const requiresExecuteBit = process.platform !== 'win32';
  assert.equal(regular.inaccessible.includes('absent.mjs'), requiresExecuteBit);
  assert.equal(regular.inaccessible.length, Number(requiresExecuteBit));
});
