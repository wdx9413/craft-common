import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { projectIdentity } from '../src/identity.ts';

test('Git paths allow CRLF separators and reject embedded newlines', t => {
  const dir = mkdtempSync(join(tmpdir(), 'identity-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Windows cannot create a directory containing LF. Exercise the Git output boundary directly.
  const git = t.mock.method(childProcess, 'execFileSync', () => `${dir}/line\nbreak/.git\n${dir}/line\nbreak\n`);
  syncBuiltinESMExports();
  t.after(() => { git.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(projectIdentity(dir).gitVerified, false);
  git.mock.mockImplementation(() => `${dir}\r\n${dir}\r\n`);
  assert.equal(projectIdentity(dir).gitVerified, true);
});

test('shared git database, separate clones and explicit project binding', t => {
  const dir = mkdtempSync(tmpdir() + '/identity-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', 'a');
  git('-C', 'a', '-c', 'user.name=test', '-c', 'user.email=test@invalid', 'commit', '--allow-empty', '-m', 'start');
  git('-C', 'a', 'worktree', 'add', '--detach', '../b');
  git('clone', 'a', 'c');
  const a = projectIdentity(dir + '/a');
  const b = projectIdentity(dir + '/b');
  assert.ok(a.gitVerified);
  assert.equal(projectIdentity(dir).gitVerified, false);
  assert.equal(a.projectId, b.projectId);
  assert.notEqual(a.worktreeId, b.worktreeId);
  const c = projectIdentity(dir + '/c');
  assert.notEqual(a.projectId, c.projectId);
  renameSync(dir + '/c', dir + '/moved');
  assert.deepEqual(projectIdentity(dir + '/moved'), c);
  assert.equal(projectIdentity(dir + '/a', 'group').projectId, projectIdentity(dir + '/moved', 'group').projectId);
  assert.equal(projectIdentity(dir).repositoryId, projectIdentity(dir).projectId);
  assert.throws(() => projectIdentity(dir, ' '));
});
