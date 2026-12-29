/**
 * Unified lightweight local JSONL trace sink (`craft.trace.v1`) shared by all
 * Craft CLI plugins (`craft-codebase`, `craft-super-code`, `craft-context`,
 * `craft-datasec`, `craft-usage`).
 *
 * Privacy & reliability contract:
 *   - Zero network, zero daemon, zero external dependencies.
 *   - Never records raw source code, raw prompts, or raw secrets — only
 *     structured counts, enums, latencies, and rule/event labels.
 *   - Writes daily JSONL under `<CRAFT_DATA_DIR>/runtime/trace` (default
 *     `~/.craft_data/runtime/trace`). Fallback is repo-scoped in the system
 *     temp directory. Legacy repo traces are read-only. Always fails open.
 */
import { linkEvent } from './trace-link.ts';
import { collectSignals, taskHash, updateDailySummary, type UsageObservation } from './task-signals.ts';
import { createHash, randomUUID } from 'node:crypto';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export { taskHash };
export const CRAFT_TRACE_SCHEMA = "craft.trace.v1";
export const DEFAULT_TRACE_RETENTION_DAYS = 30;

export type TracePlugin =
  | 'craft-slim'
  | "craft-codebase"
  | "craft-super-code"
  | "craft-context"
  | "craft-datasec"
  | "craft-usage";

export type TraceHost = "claude" | "codex" | "antigravity" | "cli";

export type TraceOutcome =
  | "ok"
  | "fail"
  | "denied"
  | "asked"
  | "tripped"
  | "stale"
  | "duplicate"
  | "skipped"
  | "error";

export type TraceMetricValue = string | number | boolean | readonly string[];

export interface TraceEvent {
  readonly link?: ReturnType<typeof linkEvent>['link'];
  readonly eventId?: string;
  readonly schema: typeof CRAFT_TRACE_SCHEMA;
  readonly at: string;
  readonly plugin: TracePlugin;
  readonly cmd: string;
  readonly host: TraceHost;
  readonly repo: string;
  readonly duration_ms: number;
  readonly outcome: TraceOutcome;
  readonly metrics: Readonly<Record<string, TraceMetricValue>>;
}

export interface RecordTraceInput {
  readonly sessionId?: string;
  readonly taskId?: string | null;
  readonly plugin: TracePlugin;
  readonly cmd: string;
  readonly outcome: TraceOutcome;
  readonly durationMs: number;
  readonly host?: TraceHost;
  readonly repoRoot?: string;
  readonly metrics?: Readonly<Record<string, TraceMetricValue>>;
  readonly now?: Date;
}

export interface TraceOptions {
  readonly traceDir?: string;
  readonly repoRoot?: string;
  readonly env?: Record<string, string | undefined>;
  readonly retentionDays?: number;
}

export interface RecordTraceResult {
  readonly written: boolean;
  readonly path: string | null;
  readonly event: TraceEvent | null;
}

export function detectTraceHost(env: Record<string, string | undefined> = process.env): TraceHost {
  const explicit = String(env.CRAFT_TRACE_HOST ?? "").trim().toLowerCase();
  if (explicit === "claude" || explicit === "codex" || explicit === "antigravity" || explicit === "cli") {
    return explicit;
  }
  if (env.CLAUDE_PLUGIN_ROOT || env.CLAUDECODE) return "claude";
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID) return "codex";
  if (env.ANTIGRAVITY_DATA_DIR || env.PLUGIN_DATA) return "antigravity";
  return "cli";
}

export function resolveTraceDirs(options: TraceOptions = {}): { readonly primaryDir: string; readonly fallbackDir: string | null } {
  const env = options.env ?? process.env;
  const rawPrimary = options.traceDir?.trim() || env.CRAFT_TRACE_DIR?.trim() ||
    path.join(env.CRAFT_DATA_DIR?.trim() || path.join(os.homedir(), ".craft_data"), "runtime", "trace");
  const primaryDir = path.resolve(/^~[\\/]/u.test(rawPrimary) ? path.join(os.homedir(), rawPrimary.slice(2)) : rawPrimary);
  if (!options.repoRoot) return { primaryDir, fallbackDir: null };

  const repo = path.resolve(options.repoRoot);
  const scope = createHash('sha256').update(repo).digest('hex').slice(0, 12);
  const fallbackDir = path.resolve(os.tmpdir(), 'craft-data', 'runtime', 'trace', scope);
  const relative = path.relative(repo, fallbackDir);
  // TMPDIR can itself point inside the checkout.
  const outside = path.isAbsolute(relative) || relative.split(path.sep)[0] === '..';
  return { primaryDir, fallbackDir: outside ? fallbackDir : null };
}

/** Only the first directory uses events-*.jsonl. Never pass legacy paths to the writer. */
export function resolveTraceReadDirs(options: TraceOptions): string[] {
  const { primaryDir, fallbackDir } = resolveTraceDirs(options);
  const dirs = [primaryDir];
  if (fallbackDir) dirs.push(fallbackDir);
  if (options.repoRoot) dirs.push(path.resolve(options.repoRoot, '.craft', 'tmp'));
  return dirs;
}

function formatDayUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function pruneOldTraces(dir: string, retentionDays = DEFAULT_TRACE_RETENTION_DAYS, nowMs = Date.now()): number {
  const cutoffMs = nowMs - Math.max(1, retentionDays) * 86_400_000;
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = /^(?:(?:events|trace)-(\d{4}-\d{2}-\d{2})\.jsonl|summary-(\d{4}-\d{2}-\d{2})\.json)$/u.exec(name);
      if (!m) continue;
      const dayStr = m[1] || m[2];
      const fileMs = Date.parse(`${dayStr}T00:00:00.000Z`);
      if (fileMs < cutoffMs) {
        fs.rmSync(path.join(dir, name), { force: true });
        removed += 1;
      }
    }
  } catch {
    return removed;
  }
  return removed;
}

function appendJsonl(dir: string, filename: string, line: string, retentionDays: number, nowMs: number): string | null {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, filename);
    const isNewFile = !fs.existsSync(target);
    fs.appendFileSync(target, `${line}\n`, { encoding: "utf8", mode: 0o600 });
    if (isNewFile) pruneOldTraces(dir, retentionDays, nowMs);
    return target;
  } catch {
    return null;
  }
}

export function recordTrace(input: RecordTraceInput, options: TraceOptions = {}): RecordTraceResult {
  const env = options.env ?? process.env;
  if (String(env.CRAFT_TRACE ?? "").trim().toLowerCase() === "off") {
    return { written: false, path: null, event: null };
  }

  const now = input.now ?? new Date();
  const repoRoot = input.repoRoot ?? options.repoRoot;
  const eventId = randomUUID();
  const host = input.host ?? detectTraceHost(env);
  const event: TraceEvent = {
    eventId,
    schema: CRAFT_TRACE_SCHEMA,
    at: now.toISOString(),
    plugin: input.plugin,
    cmd: input.cmd,
    host,
    repo: repoRoot ? path.basename(path.resolve(repoRoot)) : "(unknown)",
    duration_ms: Math.max(0, Math.round(input.durationMs)),
    outcome: input.outcome,
    ...linkEvent(input, env, repoRoot, host, eventId),
  };

  const day = formatDayUtc(now);
  const envRetention = Number(env.CRAFT_TRACE_RETENTION_DAYS);
  const retentionDays = options.retentionDays ?? (Number.isFinite(envRetention) && envRetention > 0 ? envRetention : DEFAULT_TRACE_RETENTION_DAYS);
  const { primaryDir, fallbackDir } = resolveTraceDirs({ ...options, repoRoot });
  const line = JSON.stringify(event);
  const appendedBytes = Buffer.byteLength(`${line}\n`, "utf8");

  const primaryWritten = appendJsonl(primaryDir, `events-${day}.jsonl`, line, retentionDays, now.getTime());
  if (primaryWritten) {
    try { updateDailySummary(primaryDir, day, primaryWritten, event, appendedBytes); } catch { /* fail open */ }
    return { written: true, path: primaryWritten, event };
  }

  if (fallbackDir) {
    const fallbackWritten = appendJsonl(fallbackDir, `trace-${day}.jsonl`, line, retentionDays, now.getTime());
    if (fallbackWritten) {
      try { updateDailySummary(fallbackDir, day, fallbackWritten, event, appendedBytes); } catch { /* fail open */ }
      return { written: true, path: fallbackWritten, event };
    }
  }

  return { written: false, path: null, event };
}

export interface ReadTracesOptions extends TraceOptions {
  readonly diagnostics?: { malformed:number; duplicates:number; unavailable:number };
  readonly days?: number;
  readonly plugin?: TracePlugin | "all";
  readonly nowMs?: number;
}

export function readTraces(options: ReadTracesOptions = {}): TraceEvent[] {
  const days = Math.max(1, options.days ?? 7);
  const nowMs = options.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - days * 86_400_000).toISOString();
  const diagnostics = options.diagnostics;
  const dirs = new Set(resolveTraceReadDirs(options));
  const events: TraceEvent[] = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((name) => /^(?:events|trace)-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)).sort();
    } catch (err) {
      if (diagnostics && (err as NodeJS.ErrnoException).code !== 'ENOENT') diagnostics.unavailable++;
      continue;
    }
    for (const file of files) {
      let raw: string;
      try {
        const source = path.join(dir,file);
        if (!fs.lstatSync(source).isFile()) throw Error('Not a file');
        raw = fs.readFileSync(source, "utf8");
      } catch {
        if (diagnostics) diagnostics.unavailable++;
        continue;
      }
      for (const line of raw.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as TraceEvent;
          if (parsed.schema !== CRAFT_TRACE_SCHEMA) continue;
          if (!parsed.metrics || typeof parsed.metrics !== 'object' || typeof parsed.at !== 'string' ||
              !Number.isFinite(Date.parse(parsed.at)) || !Number.isFinite(parsed.duration_ms) || parsed.duration_ms < 0)
            throw Error('Invalid trace');
          if (parsed.at < sinceIso || Date.parse(parsed.at)>nowMs) continue;
          if (options.plugin && options.plugin !== "all" && parsed.plugin !== options.plugin) continue;
          if (typeof parsed.eventId === 'string') {
            const key = JSON.stringify([parsed.plugin, parsed.eventId]);
            if (seen.has(key)) {
              if (diagnostics) diagnostics.duplicates++;
              continue;
            }
            seen.add(key);
          }
          events.push(parsed);
        } catch {
          if (diagnostics) diagnostics.malformed++;
        }
      }
    }
  }

  events.sort((a, b) => a.at.localeCompare(b.at));
  return events;
}

export function taskSignals(root: string, taskId: string, options: TraceOptions & { recentExpansionsOnly?: boolean } = {}, usage?: UsageObservation) {
  const env = options.env ?? process.env;
  const dirs = String(env.CRAFT_TRACE).trim().toLowerCase() === 'off' ? [] : resolveTraceReadDirs({ ...options, repoRoot: root });
  return collectSignals(root, taskId, dirs, env.CRAFT_TASK_PROVIDERS ?? '{}', Date.now(), usage, env.CRAFT_TASK_GROUP, options.recentExpansionsOnly);
}
