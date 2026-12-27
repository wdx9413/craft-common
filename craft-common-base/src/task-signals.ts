import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Observations are never authority for gates, authorization, or billing.
const fields = {
  recall: ['displayed', 'adoptions'],
  impact: ['callers', 'truncated'],
  compression: ['rawChars', 'savedChars', 'expansions', 'expandedChars'],
  protection: ['denials', 'stopRequests', 'redactions'],
  verification: ['passes', 'failures'],
  usage: ['matched', 'inputTokens', 'outputTokens', 'reworkInputTokens'],
};
type Role = keyof typeof fields;
type Counts = Record<string, number>;
type Result = { source: 'trace' | 'local' | 'external' | 'unknown' | 'disabled' | 'unavailable'; counts?: Counts };
const day = 86400000;
const valid = (value: number) => Number.isSafeInteger(value) && value >= 0;

function read(file: string, limit: number) {
  if (!path.isAbsolute(file)) throw new Error('Absolute path required');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Unsupported file');
  return fs.readFileSync(file, 'utf8');
}

function replacement(file: unknown, role: Role, task: string, now: number): Result {
  if (file === false) return { source: 'disabled' };
  try {
    if (typeof file !== 'string') throw new Error('Invalid provider');
    const data = JSON.parse(read(file, 16384));
    const age = now - Date.parse(data.at);
    if (data.schema !== 'craft.observation.v1' || data.role !== role || data.task_hash !== task ||
      !(age >= 0 && age <= day) || !data.counts || typeof data.counts !== 'object') throw new Error('Invalid snapshot');
    const entries = Object.entries<number>(data.counts);
    if (!entries.length || entries.some(([key, n]) => !fields[role].includes(key) || !valid(n))) throw new Error('Invalid counts');
    return { source: 'external', counts: Object.fromEntries(entries) };
  } catch {
    return { source: 'unavailable' };
  }
}

export interface UsageObservation {
  matched: number;
  tokens: { input_tokens: number | null; output_tokens: number | null };
  reworkTokens: { input_tokens: number | null };
}

export function taskHash(root: string, taskId: string, group?: string) {
  const scope = group?.trim() ? ['group', group, taskId] : [path.resolve(root), taskId];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 24);
}

export function collectSignals(root: string, taskId: string, dirs: string[], providers: string, now: number, usage?: UsageObservation, group?: string, recentExpansionsOnly = false) {
  const task = taskHash(root, taskId, group);
  const seen = new Map<string, string>();
  const signals: Record<string, Result> = {};
  const summary = { task_hash: task, advisory: true, windowDays: recentExpansionsOnly ? 1 : 7, incomplete: false, signals };
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(providers);
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid selection');
  } catch {
    config = Object.fromEntries(Object.keys(fields).map(key => [key, null]));
    summary.incomplete = true;
  }
  for (const role of Object.keys(fields) as Role[]) {
    if (recentExpansionsOnly && Object.hasOwn(config, role)) {
      signals[role] = { source: 'disabled' };
      continue;
    }
    signals[role] = Object.hasOwn(config, role) ? replacement(config[role], role, task, now) : { source: 'unknown' };
  }
  if (signals.usage.source === 'unknown' && usage && valid(usage.matched) && usage.matched > 0) {
    const values = { matched: usage.matched,
      inputTokens: usage.tokens?.input_tokens,
      outputTokens: usage.tokens?.output_tokens,
      reworkInputTokens: usage.reworkTokens?.input_tokens };
    const counts = Object.fromEntries(Object.entries(values).filter(([, n]) => typeof n === 'number' && valid(n))) as Counts;
    signals.usage = { source: 'local', counts };
  }
  let unknownExpansionCost = false;
  function add(role: Role, metric: string, n: number) {
    if (Object.hasOwn(config, role) || !valid(n)) return;
    const counts = signals[role].counts ?? {};
    const next = (counts[metric] ?? 0) + n;
    if (!valid(next)) throw new Error('Overflow');
    counts[metric] = next;
    signals[role] = { source: 'trace', counts };
  }
  // Only inspect the existing daily partitions. No plugin discovery or dynamic loading.
  for (const [index, dir] of dirs.entries()) {
    for (let i = 0; i <= summary.windowDays; i++) {
      const date = new Date(now - i * day).toISOString().slice(0, 10);
      const file = path.join(dir, (index ? 'trace-' : 'events-') + date + '.jsonl');
      if (!fs.existsSync(file)) continue;
      try {
        for (const line of read(file, 1048576).split('\n')) {
          if (!line) continue;
          try {
            const event = JSON.parse(line);
            const m = event.metrics;
            const age = now - Date.parse(event.at);
            if (event.schema !== 'craft.trace.v1' || m?.task_hash !== task || !(age >= 0 && age <= summary.windowDays * day)) continue;
            // Old writers have no ID. Preserve their simultaneous observations.
            if (typeof event.eventId === 'string') {
              const key = JSON.stringify([event.plugin, event.eventId]);
              const previous = seen.get(key);
              if (previous !== undefined) {
                if (previous !== line) summary.incomplete = true;
                continue;
              }
              seen.set(key, line);
            }
            if (recentExpansionsOnly) {
              if (event.plugin === 'craft-context' && event.cmd === 'hook-recall' && m.expansion_advice === true) {
                add('compression', 'advised', 1);
              }
              if (event.plugin !== 'craft-slim' || event.cmd !== 'expand' || event.outcome !== 'ok'
                  || typeof event.eventId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(event.eventId)
                  || !valid(m.expanded_chars) || m.expanded_chars === 0) continue;
            }
            switch (event.plugin) {
              case 'craft-context':
                if (event.cmd === 'hook-recall') add('recall', 'displayed', m.displayed_count);
                if (event.cmd === 'use') add('recall', 'adoptions', Number(m.adopted === true));
                break;
              case 'craft-codebase':
                if (event.cmd === 'impact') {
                  add('impact', 'callers', m.callers);
                  add('impact', 'truncated', Number(m.truncated === true));
                }
                break;
              case 'craft-slim':
                if (event.cmd === 'expand') {
                  add('compression', 'expansions', 1);
                  if (!Object.hasOwn(config, 'compression') && !unknownExpansionCost) {
                    const counts = signals.compression.counts!;
                    const amount = m.expanded_chars;
                    if (valid(amount) && valid((counts.expandedChars ?? 0) + amount)) {
                      add('compression', 'expandedChars', amount);
                    } else {
                      unknownExpansionCost = true;
                      summary.incomplete = true;
                      delete counts.expandedChars;
                    }
                  }
                }
                add('compression', 'rawChars', m.raw_chars);
                add('compression', 'savedChars', m.saved_chars);
                break;
              case 'craft-datasec':
                add('protection', 'denials', Number(event.outcome === 'denied'));
                add('protection', 'stopRequests', Number(m.decision === 'stop_requested'));
                add('protection', 'redactions', Number(m.decision === 'redacted'));
                break;
              case 'craft-super-code':
                if (event.cmd === 'verify') add('verification', event.outcome === 'ok' ? 'passes' : 'failures', 1);
                break;
            }
          } catch { summary.incomplete = true; }
        }
      } catch { summary.incomplete = true; }
    }
  }
  if (Object.values(signals).some(signal => signal.source === 'unavailable')) summary.incomplete = true;
  return summary;
}
