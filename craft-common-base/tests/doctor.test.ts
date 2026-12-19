import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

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
    [path.join(import.meta.dirname, '../doctor.mjs'), 'codex', ...roots], { encoding: 'utf8' }));
  const first = plugin('one', '1');
  const second = plugin('two', '1');
  for (const custom of [{ CRAFT_DATASEC_BLOCK_SHELL: '1' }, { CRAFT_SHELL_REWRITER: 'external' }, { CRAFT_SLIM: 'off' }]) {
    const result = JSON.parse(execFileSync(process.execPath,
      [path.join(import.meta.dirname, '../doctor.mjs'), 'codex', first], {
        encoding: 'utf8', env: { ...custom, HOME: dir, SC_TASK_ID: 'sample' },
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
