import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CRAFT_TRACE_SCHEMA,
  detectTraceHost,
  pruneOldTraces,
  readTraces,
  recordTrace,
  resolveTraceDirs,
} from "../src/trace.ts";

test("detectTraceHost resolves explicit, host-specific, and default cli hosts", () => {
  assert.equal(detectTraceHost({ CRAFT_TRACE_HOST: "antigravity" }), "antigravity");
  assert.equal(detectTraceHost({ CRAFT_TRACE_HOST: "claude" }), "claude");
  assert.equal(detectTraceHost({ CRAFT_TRACE_HOST: "codex" }), "codex");
  assert.equal(detectTraceHost({ CRAFT_TRACE_HOST: "cli" }), "cli");
  assert.equal(detectTraceHost({ CLAUDE_PLUGIN_ROOT: "/p" }), "claude");
  assert.equal(detectTraceHost({ CLAUDECODE: "1" }), "claude");
  assert.equal(detectTraceHost({ CODEX_SANDBOX: "1" }), "codex");
  assert.equal(detectTraceHost({ CODEX_THREAD_ID: "t1" }), "codex");
  assert.equal(detectTraceHost({ ANTIGRAVITY_DATA_DIR: "/a" }), "antigravity");
  assert.equal(detectTraceHost({ PLUGIN_DATA: "/d" }), "antigravity");
  assert.equal(detectTraceHost({}), "cli");
  assert.equal(typeof detectTraceHost(), "string");
});

test("resolveTraceDirs expands tilde and handles default/fallback dirs", () => {
  const withTilde = resolveTraceDirs({ traceDir: "~/.craft-traces-custom", repoRoot: "/tmp/demo-repo" });
  assert.equal(withTilde.primaryDir, path.join(os.homedir(), ".craft-traces-custom"));
  assert.equal(withTilde.fallbackDir, path.join(path.resolve("/tmp/demo-repo"), ".craft", "tmp"));

  const envDefault = resolveTraceDirs({ env: {} });
  assert.equal(envDefault.primaryDir, path.join(os.homedir(), ".craft-traces"));
  assert.equal(envDefault.fallbackDir, null);
  assert.ok(resolveTraceDirs().primaryDir.length > 0);
});

test("recordTrace writes primary JSONL, prunes old files, respects CRAFT_TRACE=off, falls back on unwritable primary, and reads filtered traces", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "craft-trace-test-"));
  const primary = path.join(tmp, "primary");
  const repo = path.join(tmp, "repo-a");
  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  try {
    // Seed an expired file and an unrelated file to exercise pruning
    fs.writeFileSync(path.join(primary, "events-2020-01-01.jsonl"), "{}\n", "utf8");
    fs.writeFileSync(path.join(primary, "notes.txt"), "keep", "utf8");

    // Disabled via env
    const off = recordTrace(
      { plugin: "craft-codebase", cmd: "outline", outcome: "ok", durationMs: 5 },
      { traceDir: primary, env: { CRAFT_TRACE: "off" } },
    );
    assert.equal(off.written, false);
    assert.equal(off.event, null);

    // Primary write + automatic pruning on new daily file creation
    const now = new Date("2026-12-17T04:00:00.000Z");
    const r1 = recordTrace(
      { plugin: "craft-codebase", cmd: "impact", outcome: "ok", durationMs: 12.6, repoRoot: repo, metrics: { callers: 7 }, now },
      { traceDir: primary, env: { CRAFT_TRACE_RETENTION_DAYS: "14" } },
    );
    assert.equal(r1.written, true);
    assert.equal(r1.event?.schema, CRAFT_TRACE_SCHEMA);
    assert.equal(r1.event?.repo, "repo-a");
    assert.equal(r1.event?.duration_ms, 13);
    assert.equal(fs.existsSync(path.join(primary, "events-2020-01-01.jsonl")), false);
    assert.equal(fs.existsSync(path.join(primary, "notes.txt")), true);

    // Second write to same daily file (non-new branch) + default repo="(unknown)" + default metrics
    const r2 = recordTrace(
      { plugin: "craft-context", cmd: "search", outcome: "ok", durationMs: -2, now: new Date("2026-12-17T04:05:00.000Z") },
      { traceDir: primary, env: {} },
    );
    assert.equal(r2.written, true);
    assert.equal(r2.event?.repo, "(unknown)");
    assert.equal(r2.event?.duration_ms, 0);

    // Unwritable primary (file blocking mkdir) triggers fallback to repo/.craft/tmp
    const blockingFile = path.join(tmp, "not-a-dir");
    fs.writeFileSync(blockingFile, "block", "utf8");
    const rFallback = recordTrace(
      { plugin: "craft-super-code", cmd: "verify", outcome: "fail", durationMs: 88, repoRoot: repo, host: "antigravity", now: new Date("2026-12-17T04:10:00.000Z") },
      { traceDir: path.join(blockingFile, "nested"), repoRoot: repo, env: {} },
    );
    assert.equal(rFallback.written, true);
    assert.match(rFallback.path!, /\.craft\/tmp\/trace-2026-12-17\.jsonl$/);

    // Both primary and fallback unwritable -> fails open without throwing
    const rFailOpen = recordTrace(
      { plugin: "craft-datasec", cmd: "PreToolUse", outcome: "denied", durationMs: 2, now },
      { traceDir: path.join(blockingFile, "a"), repoRoot: path.join(blockingFile, "b"), env: {} },
    );
    assert.equal(rFailOpen.written, false);
    assert.equal(rFailOpen.path, null);

    // No fallback configured + primary unwritable -> fails open
    const rNoFallback = recordTrace(
      { plugin: "craft-datasec", cmd: "Stop", outcome: "ok", durationMs: 1, now },
      { traceDir: path.join(blockingFile, "c"), env: {} },
    );
    assert.equal(rNoFallback.written, false);

    // Inject malformed, wrong-schema, empty, and stale lines into primary file + unreadable file entry
    fs.appendFileSync(
      path.join(primary, "events-2026-12-17.jsonl"),
      "\n{broken-json\n{\"schema\":\"other\",\"at\":\"2026-12-17T04:00:00.000Z\"}\n{\"schema\":\"craft.trace.v1\",\"at\":\"2020-01-01T00:00:00.000Z\",\"plugin\":\"craft-context\"}\n",
      "utf8",
    );
    fs.mkdirSync(path.join(primary, "events-2026-12-16.jsonl")); // directory with jsonl name exercises readFileSync catch

    const allEvents = readTraces({ traceDir: primary, repoRoot: repo, days: 7, nowMs: now.getTime() + 3_600_000 });
    assert.equal(allEvents.length, 3);
    assert.deepEqual(allEvents.map((e) => e.plugin), ["craft-codebase", "craft-context", "craft-super-code"]);

    const filtered = readTraces({ traceDir: primary, repoRoot: repo, days: 7, plugin: "craft-codebase", nowMs: now.getTime() + 3_600_000 });
    assert.equal(filtered.length, 1);

    // Missing directory + same-dir dedup + explicit retentionDays + default options
    assert.deepEqual(readTraces({ traceDir: path.join(tmp, "missing"), days: 7 }), []);
    assert.equal(readTraces({ traceDir: primary, days: 7, plugin: "all", nowMs: now.getTime() + 3_600_000 }).length, 2);
    assert.equal(readTraces({ traceDir: path.join(repo, ".craft", "tmp"), repoRoot: repo, days: 7, nowMs: now.getTime() + 3_600_000 }).length, 1);
    assert.equal(Array.isArray(readTraces()), true);
    assert.equal(recordTrace({ plugin: "craft-usage", cmd: "summary", outcome: "ok", durationMs: 1 }, { traceDir: primary, retentionDays: 7, env: {} }).written, true);
    assert.equal(recordTrace({ plugin: "craft-usage", cmd: "summary", outcome: "ok", durationMs: 1 }).event?.plugin, "craft-usage");
    assert.equal(pruneOldTraces(path.join(tmp, "missing")), 0);
    assert.equal(pruneOldTraces(primary, 30, now.getTime()), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shared task fingerprints are root-bound, opaque and preserve explicit attribution', t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-scope-'));
  t.after(() => fs.rmSync(traceDir, { recursive: true }));
  const record = (repoRoot: string, metrics = {}) => recordTrace({
    repoRoot, plugin: 'craft-slim', cmd: 'expand', outcome: 'ok', durationMs: 3, metrics,
  }, { traceDir, env: { SC_TASK_ID: 'fixture-id' } }).event!.metrics.task_hash;
  assert.match(String(record('A')), /^[a-f0-9]{24}$/);
  assert.notEqual(record('A'), record('B'));
  assert.equal(record('A', { task_hash: 'a'.repeat(24) }), 'a'.repeat(24));
  assert.ok(!JSON.stringify(readTraces({ traceDir })).includes('fixture-id'));
});
