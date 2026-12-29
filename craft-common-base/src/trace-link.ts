import { createHash } from 'node:crypto';
import path from 'node:path';
import { taskHash } from './task-signals.ts';
import type { RecordTraceInput, TraceOptions } from './trace.ts';

const opaque = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const id = (value: unknown, size: number) => typeof value === 'string' && value.length === size && /^[0-9a-f]+$/u.test(value);

// A telemetry link never grants task ownership, permission to write or access to another session.
export function linkEvent(input: RecordTraceInput, env: NonNullable<TraceOptions['env']>, root: string | undefined,
  host: string, event: string) {
  const metrics = { ...input.metrics };
  const scope = root && opaque('scope',path.resolve(root)).slice(0,24);
  const session = input.sessionId || env.SC_SESSION_ID || (host === 'codex' && env.CODEX_THREAD_ID);
  const sessionKey = session && scope ? opaque('session',scope,host,session).slice(0,24) : undefined;
  const mismatch = host==='codex' && env.CODEX_THREAD_ID && session!==env.CODEX_THREAD_ID;
  const conflict = Boolean(mismatch || (input.sessionId && env.SC_SESSION_ID && input.sessionId !== env.SC_SESSION_ID));
  const explicit = input.taskId === null ? undefined : input.taskId || env.SC_TASK_ID;
  const local = root && explicit ? taskHash(root,explicit) : undefined;
  const existing = metrics.task_hash;
  if (input.taskId === null || conflict) delete metrics.task_hash;
  else if (local && (!id(existing,24) || existing === local || input.taskId))
    metrics.task_hash = taskHash(root!,explicit!,env.CRAFT_TASK_GROUP);
  const task = id(metrics.task_hash,24) ? metrics.task_hash : undefined;
  const run = task && env.CRAFT_RUN_ID ? opaque('run',task,env.CRAFT_RUN_ID).slice(0,24) : undefined;
  const parent = env.CRAFT_TRACEPARENT?.match(/^00-((?!0{32})[a-f0-9]{32})-((?!0{16})[a-f0-9]{16})-[a-f0-9]{2}$/u);
  const linked = task && !conflict && (!env.SC_TASK_ID || !root ||
    task === taskHash(root,env.SC_TASK_ID,env.CRAFT_TASK_GROUP));
  const link = {
    scope, session:sessionKey, run:linked ? run : undefined,
    traceId:linked && parent ? parent[1] : opaque('trace',task,linked && run || event).slice(0,32),
    spanId:opaque('span',event).slice(0,16),
    parentSpanId:linked && parent ? parent[2] : undefined,
    goal:linked && env.CRAFT_GOAL_ID ? opaque('goal',env.CRAFT_GOAL_ID).slice(0,24) : undefined,
    environment:linked && id(env.CRAFT_ENV_DIGEST,64) ? env.CRAFT_ENV_DIGEST : undefined,
    binding:conflict ? 'conflict' : task ? 'task' : sessionKey ? 'session' : 'unbound',
  };
  for (const key of Object.keys(link) as (keyof typeof link)[]) {
    if (link[key] === undefined) Reflect.deleteProperty(link,key);
  }
  return {metrics,link};
}
