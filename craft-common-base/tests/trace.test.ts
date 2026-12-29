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
  taskSignals,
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
  assert.equal(path.dirname(withTilde.fallbackDir!), path.join(os.tmpdir(), "craft-data", "runtime", "trace"));
  assert.notEqual(withTilde.fallbackDir, resolveTraceDirs({ repoRoot: "/tmp/other/demo-repo" }).fallbackDir);

  const env = { CRAFT_DATA_DIR: "~/data", CRAFT_TRACE_DIR: "~/custom" };
  assert.equal(resolveTraceDirs({ env, traceDir: "~/explicit" }).primaryDir, path.join(os.homedir(), "explicit"));
  assert.equal(resolveTraceDirs({ env }).primaryDir, path.join(os.homedir(), "custom"));
  assert.equal(resolveTraceDirs({ env: { ...env, CRAFT_TRACE_DIR: " " } }).primaryDir, path.join(os.homedir(), "data", "runtime", "trace"));
  const envDefault = resolveTraceDirs({ env: {} });
  assert.equal(envDefault.primaryDir, path.join(os.homedir(), ".craft_data", "runtime", "trace"));
  assert.equal(envDefault.fallbackDir, null);
  assert.ok(resolveTraceDirs().primaryDir.length > 0);
});

test("recordTrace writes primary JSONL, prunes old files, respects CRAFT_TRACE=off, falls back on unwritable primary, and reads filtered traces", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "craft-trace-test-"));
  t.mock.method(os, "tmpdir", () => tmp);
  t.mock.method(os, "homedir", () => tmp);
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; });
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

    // Block mkdir without relying on POSIX permission bits.
    const blockingFile = path.join(tmp, "not-a-dir");
    fs.writeFileSync(blockingFile, "block", "utf8");
    const rFallback = recordTrace(
      { plugin: "craft-super-code", cmd: "verify", outcome: "fail", durationMs: 88, repoRoot: repo, host: "antigravity", now: new Date("2026-12-17T04:10:00.000Z") },
      { traceDir: path.join(blockingFile, "nested"), env: {} },
    );
    const fallback = resolveTraceDirs({ repoRoot: repo }).fallbackDir!;
    assert.equal(rFallback.written, true);
    assert.equal(fs.existsSync(path.join(repo, ".craft")), false);
    assert.equal(rFallback.path, path.join(fallback, "trace-2026-12-17.jsonl"));
    assert.deepEqual(JSON.parse(fs.readFileSync(rFallback.path, "utf8")), rFallback.event);

    // Both primary and fallback unwritable -> fails open without throwing
    const otherRepo = path.join(tmp, "repo-b");
    fs.writeFileSync(resolveTraceDirs({ repoRoot: otherRepo }).fallbackDir!, "block");
    const rFailOpen = recordTrace(
      { plugin: "craft-datasec", cmd: "PreToolUse", outcome: "denied", durationMs: 2, now },
      { traceDir: path.join(blockingFile, "a"), repoRoot: otherRepo, env: {} },
    );
    assert.equal(rFailOpen.written, false);
    assert.equal(rFailOpen.path, null);

    // No fallback configured + primary unwritable -> fails open
    const rNoFallback = recordTrace(
      { plugin: "craft-datasec", cmd: "Stop", outcome: "ok", durationMs: 1, now },
      { traceDir: path.join(blockingFile, "c"), env: {} },
    );
    assert.equal(rNoFallback.written, false);
    // A system temporary directory inside the checkout is not a safe fallback.
    assert.equal(recordTrace({ plugin: "craft-datasec", cmd: "Stop", outcome: "ok", durationMs: 1, now },
      { traceDir: blockingFile, repoRoot: tmp }).written, false);
    assert.equal(fs.existsSync(path.join(tmp, ".craft")), false);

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
    assert.equal(readTraces({ traceDir: fallback, repoRoot: repo, days: 7, nowMs: now.getTime() + 3_600_000 }).length, 1);
    assert.equal(recordTrace({ plugin: "craft-usage", cmd: "summary", outcome: "ok", durationMs: 1 }, { traceDir: primary, retentionDays: 7, env: {} }).written, true);
    const defaultWrite = recordTrace({ plugin: "craft-usage", cmd: "summary", outcome: "ok", durationMs: 1 });
    assert.equal(defaultWrite.event?.plugin, "craft-usage");
    assert.equal(path.dirname(defaultWrite.path!), path.join(tmp, ".craft_data", "runtime", "trace"));
    assert.deepEqual(readTraces(), [defaultWrite.event]);
    assert.equal(pruneOldTraces(path.join(tmp, "missing")), 0);
    assert.equal(pruneOldTraces(primary, 30, now.getTime()), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('task signals and trace reads include isolated fallback and read-only repo history', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-history-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => tmp);
  const repoRoot = path.join(tmp, 'repo');
  const legacy = path.join(repoRoot, '.craft', 'tmp');
  fs.mkdirSync(legacy, { recursive: true });
  const traceDir = path.join(tmp, 'blocked');
  fs.writeFileSync(traceDir, 'block');
  const options = { traceDir, repoRoot, env: { SC_TASK_ID: 'job' } };
  const input = { plugin: 'craft-super-code', cmd: 'verify', outcome: 'ok', durationMs: 1 } as const;
  const first = recordTrace(input, options);
  const name = path.basename(first.path!);
  const old = { ...first.event, eventId: 'old', outcome: 'fail' };
  fs.writeFileSync(path.join(legacy, name), JSON.stringify(old));
  const second = recordTrace(input, options);
  assert.equal(fs.readFileSync(path.join(legacy, name), 'utf8'), JSON.stringify(old));
  assert.deepEqual(taskSignals(repoRoot, 'job', options).signals.verification.counts, { passes: 2, failures: 1 });
  assert.deepEqual(new Set(readTraces(options).map(row => row.eventId)), new Set([first.event?.eventId, second.event?.eventId, 'old']));
  assert.deepEqual(readTraces({ ...options, repoRoot: path.join(tmp, 'other') }), []);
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

test('links isolate task, session and run and keep ambient credentials out of traces', t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(),'scope-'));
  t.after(()=>fs.rmSync(traceDir,{recursive:true}));
  const env = {SC_TASK_ID:'private-task',SC_SESSION_ID:'private-session',CRAFT_RUN_ID:'private-run',
    CRAFT_GOAL_ID:'private-goal',CRAFT_ENV_DIGEST:'f'.repeat(64)};
  const input = {plugin:'craft-context',cmd:'use',durationMs:2,outcome:'ok',repoRoot:traceDir} as const;
  const a = recordTrace(input,{traceDir,env});
  const b = recordTrace({...input,host:'claude'},{traceDir,env});
  assert.equal(a.event!.link!.traceId,b.event!.link!.traceId);
  assert.notEqual(a.event!.link!.session,b.event!.link!.session);
  assert.notEqual(a.event!.link!.spanId,b.event!.link!.spanId);
  assert.equal(a.event!.link!.environment,env.CRAFT_ENV_DIGEST);
  assert.doesNotMatch(JSON.stringify(a.event),/private-/);
  const run = recordTrace(input,{traceDir,env:{...env,CRAFT_RUN_ID:'new'}});
  assert.notEqual(run.event!.link!.run,a.event!.link!.run);
  const session = recordTrace({...input,taskId:null},{traceDir,env}).event!;
  assert.equal(session.link!.binding,'session');
  assert.equal(session.metrics.task_hash,undefined);
  const conflict = recordTrace({...input,sessionId:'another'},{traceDir,env}).event!;
  assert.equal(conflict.link!.binding,'conflict');
  assert.equal(conflict.metrics.task_hash,undefined);
  const codex = recordTrace({...input,sessionId:'other'}, {traceDir,env:{SC_TASK_ID:'t',CODEX_THREAD_ID:'native'}});
  assert.equal(codex.event!.link!.binding,'conflict');
  assert.equal(codex.event!.metrics.task_hash,undefined);
  const parent = '00-'+'1'.repeat(32)+'-'+'2'.repeat(16)+'-01';
  assert.equal(recordTrace(input,{traceDir,env:{...env,CRAFT_TRACEPARENT:parent}}).event!.link!.parentSpanId,'2'.repeat(16));
  fs.appendFileSync(a.path!, JSON.stringify(a.event)+'\ninvalid\n'+JSON.stringify({...a.event,at:1})+'\n');
  fs.symlinkSync(a.path!,path.join(traceDir,'trace-2020-01-01.jsonl'));
  const diagnostics={duplicates:0,unavailable:0,malformed:0};
  assert.equal(readTraces({traceDir,diagnostics}).length,7);
  assert.deepEqual(diagnostics,{duplicates:1,unavailable:1,malformed:2});
});
