import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { hostname } from 'node:os';

export interface ProjectIdentity {
  gitVerified: boolean;
  projectId: string;
  repositoryId: string;
  worktreeId: string;
  deviceId: string;
}
export interface TaskIdentity { taskId: string; sessionId?: string; host?: string; project?: ProjectIdentity }
export interface Evidence {
  source: string;
  observedAt: string;
  revision?: string;
  coverage?: { observed: number; total: number };
  redactedRef?: string;
  invalidatedBy?: string[];
}
export interface Observation {
  schema: 'craft.observation.v1';
  task: TaskIdentity;
  status: 'success' | 'failure' | 'unknown' | 'missing';
  reason?: string;
  evidence?: Evidence[];
}
export interface ContextReference { id: string; revision: string; scope: string; adoptedBy?: TaskIdentity }
export interface Outcome {
  observation: Observation;
  accepted?: boolean;
  rework?: boolean;
  feedback?: ContextReference[];
}
export interface CapabilityStatus { name: string; health: 'available' | 'degraded' | 'missing'; supports: string[]; reason?: string }

function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Local filesystem identity survives renames. Copies and device changes require rebinding.
export function projectIdentity(root: string, binding?: string): ProjectIdentity {
  if (binding !== undefined && !binding.trim()) throw Error('Empty project binding');
  const deviceId = digest(hostname(), process.platform, process.arch);
  function identify(directory: string) {
    const stat = statSync(directory, { bigint: true });
    return digest(deviceId, String(stat.dev), String(stat.ino), String(stat.birthtimeNs));
  }
  let gitVerified = false;
  let repository = root;
  let worktree = root;
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const paths = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'],
      { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).slice(0, -1).split('\n');
    if (paths.length !== 2) throw Error('Ambiguous Git paths');
    [repository, worktree] = paths;
    gitVerified = true;
  } catch {
    // Outside Git or unavailable metadata: isolate by this directory.
  }
  const repositoryId = identify(repository);
  return { gitVerified, deviceId, repositoryId, worktreeId: identify(worktree), projectId: gitVerified && binding ? digest(deviceId, binding) : repositoryId };
}
