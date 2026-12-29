import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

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
const DAILY_SUMMARY_SCHEMA = 'craft.trace.daily-summary.v1';
const MAX_SUMMARY_BYTES = 262144;
const MAX_STREAM_TRACE_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 65536;

interface DailyTaskBucket {
  recall?: Counts;
  impact?: Counts;
  compression?: Counts;
  protection?: Counts;
  verification?: Counts;
  unknownExpansionCost?: boolean;
  incomplete?: boolean;
}

interface DailySummaryFile {
  schema: typeof DAILY_SUMMARY_SCHEMA;
  day: string;
  jsonlBytes: number;
  minAtMs?: number;
  maxAtMs?: number;
  tasks: Record<string, DailyTaskBucket>;
}

function read(file: string, limit: number) {
  if (!path.isAbsolute(file)) throw new Error('Absolute path required');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Unsupported file');
  return fs.readFileSync(file, 'utf8');
}

/** Stream JSONL lines in bounded 64KB chunks up to 32 MiB with UTF-8 StringDecoder so multibyte chars never corrupt. */
function forEachJsonlLine(file: string, onLine: (line: string) => void) {
  if (!path.isAbsolute(file)) throw new Error('Absolute path required');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_STREAM_TRACE_BYTES) throw new Error('Unsupported file');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    let offset = 0;
    while (offset < stat.size) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, stat.size - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
      const lines = chunk.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (line) onLine(line);
      }
    }
    carry += decoder.end();
    if (carry) onLine(carry);
  } finally {
    fs.closeSync(fd);
  }
}

function applyEventToBucket(bucket: DailyTaskBucket, event: { plugin?: string; cmd?: string; outcome?: string; metrics?: Record<string, unknown> }) {
  const m = event.metrics ?? {};
  const bump = (role: 'recall' | 'impact' | 'compression' | 'protection' | 'verification', metric: string, n: unknown) => {
    if (typeof n !== 'number' || !valid(n)) return;
    const map = bucket[role] ?? {};
    const next = (map[metric] ?? 0) + n;
    if (!valid(next)) {
      bucket.incomplete = true;
      return;
    }
    map[metric] = next;
    bucket[role] = map;
  };
  switch (event.plugin) {
    case 'craft-context':
      if (event.cmd === 'hook-recall') bump('recall', 'displayed', m.displayed_count);
      if (event.cmd === 'use') bump('recall', 'adoptions', Number(m.adopted === true));
      break;
    case 'craft-codebase':
      if (event.cmd === 'impact') {
        bump('impact', 'callers', m.callers);
        bump('impact', 'truncated', Number(m.truncated === true));
      }
      break;
    case 'craft-slim':
      if (event.cmd === 'expand') {
        bump('compression', 'expansions', 1);
        if (!bucket.unknownExpansionCost) {
          const map = bucket.compression!;
          const amount = m.expanded_chars;
          if (typeof amount === 'number' && valid(amount) && valid((map.expandedChars ?? 0) + amount)) {
            bump('compression', 'expandedChars', amount);
          } else {
            bucket.unknownExpansionCost = true;
            delete map.expandedChars;
          }
        }
      }
      bump('compression', 'rawChars', m.raw_chars);
      bump('compression', 'savedChars', m.saved_chars);
      break;
    case 'craft-datasec':
      bump('protection', 'denials', Number(event.outcome === 'denied'));
      bump('protection', 'stopRequests', Number(m.decision === 'stop_requested'));
      bump('protection', 'redactions', Number(m.decision === 'redacted'));
      break;
    case 'craft-super-code':
      if (event.cmd === 'verify') bump('verification', event.outcome === 'ok' ? 'passes' : 'failures', 1);
      break;
  }
}

/** Maintain an O(1) daily summary sidecar alongside daily JSONL trace partitions. */
export function updateDailySummary(
  dir: string,
  dayStr: string,
  jsonlPath: string,
  event: { at?: string; plugin: string; cmd: string; outcome: string; metrics?: Record<string, unknown> },
  appendedBytes: number,
) {
  const th = typeof event.metrics?.task_hash === 'string' ? event.metrics.task_hash : '';
  const summaryPath = path.join(dir, `summary-${dayStr}.json`);
  const jsonlStat = fs.lstatSync(jsonlPath);
  const invalidate = () => {
    try { fs.rmSync(summaryPath, { force: true }); } catch { /* ignore */ }
  };
  let data: DailySummaryFile;
  if (fs.existsSync(summaryPath)) {
    try {
      const parsed = JSON.parse(read(summaryPath, MAX_SUMMARY_BYTES)) as DailySummaryFile;
      if (
        parsed.schema === DAILY_SUMMARY_SCHEMA
        && parsed.day === dayStr
        && parsed.tasks && typeof parsed.tasks === 'object'
        && jsonlStat.size === parsed.jsonlBytes + appendedBytes
      ) {
        data = parsed;
      } else {
        // Concurrent write or external edit detected: remove stale sidecar so reader streams JSONL faithfully.
        invalidate();
        return;
      }
    } catch {
      invalidate();
      return;
    }
  } else {
    // Only create a fresh sidecar when this is strictly the first line in the JSONL file.
    if (jsonlStat.size !== appendedBytes) return;
    data = { schema: DAILY_SUMMARY_SCHEMA, day: dayStr, jsonlBytes: 0, tasks: {} };
  }
  const atMs = event.at ? Date.parse(event.at) : NaN;
  if (Number.isFinite(atMs)) {
    data.minAtMs = data.minAtMs === undefined ? atMs : Math.min(data.minAtMs, atMs);
    data.maxAtMs = data.maxAtMs === undefined ? atMs : Math.max(data.maxAtMs, atMs);
  }
  if (th) {
    const bucket: DailyTaskBucket = data.tasks[th] ?? {};
    applyEventToBucket(bucket, event);
    if (Object.keys(bucket).length > 0) data.tasks[th] = bucket;
  }
  data.jsonlBytes = jsonlStat.size;
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) > MAX_SUMMARY_BYTES) {
    invalidate();
    return;
  }
  const tmp = `${summaryPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, summaryPath);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function tryReadDailySummary(dir: string, date: string, jsonlFile: string, task: string, now: number, windowMs: number): DailyTaskBucket | null {
  const summaryFile = path.join(dir, `summary-${date}.json`);
  if (!fs.existsSync(summaryFile) || !fs.existsSync(jsonlFile)) return null;
  try {
    const parsed = JSON.parse(read(summaryFile, MAX_SUMMARY_BYTES)) as DailySummaryFile;
    if (parsed.schema !== DAILY_SUMMARY_SCHEMA || parsed.day !== date || !parsed.tasks || typeof parsed.tasks !== 'object') return null;
    const stat = fs.lstatSync(jsonlFile);
    if (!stat.isFile() || stat.size !== parsed.jsonlBytes) return null;
    if (parsed.minAtMs !== undefined && parsed.maxAtMs !== undefined) {
      if (now - parsed.maxAtMs < 0 || now - parsed.minAtMs > windowMs) return null;
    }
    return parsed.tasks[task] ?? {};
  } catch {
    return null;
  }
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
  // Only inspect the existing daily partitions. Prefer O(1) daily summary sidecars
  // when intact; fall back to bounded chunked streaming of JSONL (no 1 MiB crash).
  for (const [index, dir] of dirs.entries()) {
    for (let i = 0; i <= summary.windowDays; i++) {
      const date = new Date(now - i * day).toISOString().slice(0, 10);
      const file = path.join(dir, (index ? 'trace-' : 'events-') + date + '.jsonl');
      if (!recentExpansionsOnly) {
        const fastBucket = tryReadDailySummary(dir, date, file, task, now, summary.windowDays * day);
        if (fastBucket !== null) {
          if (fastBucket.incomplete) summary.incomplete = true;
          if (fastBucket.unknownExpansionCost) {
            unknownExpansionCost = true;
            if (!Object.hasOwn(config, 'compression')) summary.incomplete = true;
          }
          for (const role of ['recall', 'impact', 'compression', 'protection', 'verification'] as const) {
            const entries = fastBucket[role];
            if (!entries) continue;
            for (const [metric, n] of Object.entries(entries)) {
              if (role === 'compression' && metric === 'expandedChars' && unknownExpansionCost) continue;
              try {
                add(role, metric, n);
              } catch {
                if (role === 'compression' && metric === 'expandedChars') {
                  unknownExpansionCost = true;
                  summary.incomplete = true;
                  if (signals.compression.counts) delete signals.compression.counts.expandedChars;
                } else {
                  summary.incomplete = true;
                }
              }
            }
          }
          if (unknownExpansionCost && signals.compression.counts) delete signals.compression.counts.expandedChars;
          continue;
        }
      }
      if (!fs.existsSync(file)) continue;
      try {
        forEachJsonlLine(file, (line) => {
          if (!line) return;
          try {
            const event = JSON.parse(line);
            const m = event.metrics;
            const age = now - Date.parse(event.at);
            if (event.schema !== 'craft.trace.v1' || m?.task_hash !== task || !(age >= 0 && age <= summary.windowDays * day)) return;
            // Old writers have no ID. Preserve their simultaneous observations.
            if (typeof event.eventId === 'string') {
              const key = JSON.stringify([event.plugin, event.eventId]);
              const previous = seen.get(key);
              if (previous !== undefined) {
                if (previous !== line) summary.incomplete = true;
                return;
              }
              seen.set(key, line);
            }
            if (recentExpansionsOnly) {
              if (event.plugin === 'craft-context' && event.cmd === 'hook-recall' && m.expansion_advice === true) {
                add('compression', 'advised', 1);
              }
              if (event.plugin !== 'craft-slim' || event.cmd !== 'expand' || event.outcome !== 'ok'
                  || typeof event.eventId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(event.eventId)
                  || !valid(m.expanded_chars) || m.expanded_chars === 0) return;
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
        });
      } catch { summary.incomplete = true; }
    }
  }
  if (Object.values(signals).some(signal => signal.source === 'unavailable')) summary.incomplete = true;
  return summary;
}
