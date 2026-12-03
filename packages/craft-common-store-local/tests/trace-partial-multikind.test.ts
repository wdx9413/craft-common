import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../src/store.ts";
import { craftPaths } from "../src/paths.ts";

test("multi-kind partial Trace reads report an unavailable owner and preserve strict reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-trace-partial-many-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const projectId of ["active", "removed"]) {
      const project = join(root, projectId); mkdirSync(project);
      store.create("scope_alias", projectId, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: projectId } });
      store.bindProjectTrace(`${projectId}-trace`, projectId, project);
      store.create("trace", `${projectId}-trace`, { task_id: projectId, status: "running" });
      store.create("trace_event", `${projectId}-event`, { trace_id: `${projectId}-trace`, event_kind: "action" });
    }
    store.create("trace", "global-trace", { task_id: "global", status: "running" });
    store.create("trace_event", "global-event", { trace_id: "global-trace", event_kind: "action" });
    const time = "2020-01-01T00:00:00.000Z";
    store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("trace", "legacy-central", 1, JSON.stringify({ task_id: "legacy", status: "completed" }), time, time);
    const complete = store.listTraceRecordsManyPartial(["trace", "trace_event", "trace"], 20);
    assert.equal(complete.incomplete, false);
    assert.equal(complete.omitted_project_count, 0);
    assert.deepEqual(complete.records.trace, store.list("trace", 20));
    assert.deepEqual(complete.records.trace_event, store.list("trace_event", 20));
    assert.deepEqual(complete.possibly_truncated, { trace: false, trace_event: false });
    const bounded = store.listTraceRecordsManyPartial(["trace", "trace_event"], 1);
    assert.deepEqual(bounded.possibly_truncated, { trace: true, trace_event: true });
    assert.equal(bounded.records.trace.length, 1);
    assert.deepEqual(bounded.records.trace, store.list("trace", 1));
    assert.deepEqual(bounded.records.trace_event, store.list("trace_event", 1));
    rmSync(join(root, "removed"), { recursive: true });
    const partial = store.listTraceRecordsManyPartial(["trace", "trace_event"], 20);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.omitted_project_count, 1);
    assert.deepEqual(new Set(partial.records.trace.map(item => item.id)), new Set(["active-trace", "global-trace", "legacy-central"]));
    assert.deepEqual(new Set(partial.records.trace_event.map(item => item.id)), new Set(["active-event", "global-event"]));
    assert.equal(partial.omitted_projects.length, 1);
    assert.deepEqual(Object.keys(partial.omitted_projects[0]!).sort(), ["error_fingerprint", "reason"]);
    assert.match(partial.omitted_projects[0]!.error_fingerprint, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(JSON.stringify(partial.omitted_projects).includes(root), false);
    assert.equal(JSON.stringify(partial.omitted_projects).includes("removed"), false);
    assert.throws(() => store.list("trace", 20), /unavailable or ambiguous/u);
    assert.throws(() => store.list("trace_event", 20), /unavailable or ambiguous/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("partial Trace APIs handle empty owners and mixed graph counts within their bounds", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-trace-partial-empty-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    assert.deepEqual(store.listTraceRecordsManyPartial([], 10), {
      records: {}, possibly_truncated: {}, incomplete: false, omitted_project_count: 0, omitted_projects: [],
    });
    assert.throws(() => store.listTraceRecordsManyPartial(["trace", "unsupported"], 10), /Trace record kinds/u);
    assert.throws(() => store.listTraceRecordsManyPartial(["trace"], 0), /limit/u);
    const emptyCount = store.countManyPartial(["task"]);
    assert.equal(emptyCount.incomplete, false);
    assert.deepEqual(emptyCount.counts, { task: 0 });
    store.create("codebase_index_shard", "graph-record", { project_id: "p", content_digest: "sha256:graph" });
    const graphCount = store.countManyPartial(["trace_event", "codebase_index_shard"]);
    assert.equal(graphCount.incomplete, false);
    assert.equal(graphCount.counts.codebase_index_shard, 1);
    assert.equal(graphCount.counts.trace_event, 0);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("multi-kind partial Trace reads bound and validate their inputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-trace-partial-many-input-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    assert.deepEqual(store.listTraceRecordsManyPartial([], 1), { records: {}, possibly_truncated: {}, incomplete: false, omitted_project_count: 0, omitted_projects: [] });
    assert.throws(() => store.listTraceRecordsManyPartial(["knowledge_claim"], 1), /Trace record kinds/u);
    assert.throws(() => store.listTraceRecordsManyPartial(Array(33).fill("trace"), 1), /Trace record kinds/u);
    for (const limit of [0, -1, 1.5, 1001]) assert.throws(() => store.listTraceRecordsManyPartial(["trace"], limit), /between 1 and 1000/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("bounded partial Trace reads preserve strict legacy tie ordering", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-trace-partial-many-ties-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const insert = store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
    const time = "2020-01-01T00:00:00.000Z";
    for (const id of ["legacy-z", "legacy-a"]) insert.run("trace", id, 1, JSON.stringify({ task_id: id, status: "completed" }), time, time);
    const strict = store.list("trace", 1);
    assert.equal(strict[0]?.id, "legacy-a");
    const partial = store.listTraceRecordsManyPartial(["trace"], 1);
    assert.deepEqual(partial.records.trace, strict);
    assert.equal(partial.possibly_truncated.trace, true);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
