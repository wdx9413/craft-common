import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CraftStore } from "../src/store.ts";
import { craftPaths } from "../src/paths.ts";

function competingFence(data: string, projectId: string): string {
  const source = new URL("../src/store.ts", import.meta.url).href;
  const paths = new URL("../src/paths.ts", import.meta.url).href;
  const script = `import { CraftStore } from ${JSON.stringify(source)}; import { craftPaths } from ${JSON.stringify(paths)};
    const store = await new CraftStore(craftPaths(process.argv[1])).open();
    try { store.withProjectLifecycleFence(process.argv[2], () => undefined); process.stdout.write('acquired'); }
    catch (error) { process.stdout.write(String(error.message)); } finally { store.close(); }`;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, data, projectId], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test("a project write inside an outer transaction retains its fence through commit and rollback", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-transaction-"));
  const project = join(root, "project"), data = join(root, "data"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(data)).open();
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    const payload = { scope: { kind: "project", id: "a" }, status: "active" };
    store.transaction(() => {
      store.create("memory_candidate", "committed", payload);
      assert.match(competingFence(data, "a"), /fence is busy/u);
    });
    assert.equal(competingFence(data, "a"), "acquired");
    assert.throws(() => store.transaction(() => {
      store.create("memory_candidate", "rolled-back", payload);
      assert.match(competingFence(data, "a"), /fence is busy/u);
      throw new Error("abort");
    }), /abort/u);
    assert.equal(competingFence(data, "a"), "acquired");
    assert.equal(store.find("memory_candidate", "rolled-back"), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a savepoint rollback does not release its project fence before the outer transaction ends", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-savepoint-"));
  const project = join(root, "project"), data = join(root, "data"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(data)).open();
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    store.transaction(() => {
      assert.throws(() => store.transaction(() => {
        store.create("memory_candidate", "nested", { scope: { kind: "project", id: "a" }, status: "active" });
        throw new Error("nested abort");
      }), /nested abort/u);
      assert.match(competingFence(data, "a"), /fence is busy/u);
    });
    assert.equal(competingFence(data, "a"), "acquired");
    assert.equal(store.find("memory_candidate", "nested"), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("nested owner transactions share only their common authority fence until the outer commit", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-transaction-"));
  const project = join(root, "project"), authorityPath = join(root, "context"); mkdirSync(project);
  const authority = await new CraftStore(craftPaths(authorityPath)).open();
  const first = await new CraftStore(craftPaths(join(root, "first"))).open();
  const second = await new CraftStore(craftPaths(join(root, "second"))).open();
  try {
    authority.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    first.setProjectAliasSource(authority); second.setProjectAliasSource(authority);
    const payload = { scope: { kind: "project", id: "a" }, status: "active" };
    first.transaction(() => {
      first.create("memory_candidate", "first", payload);
      second.transaction(() => second.create("memory_candidate", "second", payload));
      assert.match(competingFence(authorityPath, "a"), /fence is busy/u);
      assert.throws(() => authority.close(), /transaction or project fence is active/u);
      assert.throws(() => first.close(), /transaction or project fence is active/u);
    });
    assert.equal(competingFence(authorityPath, "a"), "acquired");
    assert.equal(first.get("memory_candidate", "first").status, "active");
    assert.equal(second.get("memory_candidate", "second").status, "active");
  } finally { second.close(); first.close(); authority.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a later asynchronous callback cannot reuse a completed transaction fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-fence-context-"));
  const project = join(root, "project"), data = join(root, "data"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(data)).open();
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    let complete!: () => void;
    let observed = "";
    const later = new Promise<void>(resolve => { complete = resolve; });
    store.transaction(() => {
      store.create("memory_candidate", "first", { scope: { kind: "project", id: "a" }, status: "active" });
      queueMicrotask(() => {
        try { observed = store.withProjectWriteFence("a", () => "acquired"); }
        catch (error) { observed = String(error); }
        finally { complete(); }
      });
    });
    await later;
    assert.equal(observed, "acquired");
    assert.equal(competingFence(data, "a"), "acquired");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("competing multi-project transactions fail immediately and roll back before releasing their fences", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-transaction-order-"));
  const data = join(root, "data");
  const store = await new CraftStore(craftPaths(data)).open();
  const other = await new CraftStore(craftPaths(data)).open();
  try {
    for (const id of ["a", "b"]) {
      const project = join(root, id); mkdirSync(project);
      store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: `project:${id}` } });
    }
    other.withProjectLifecycleFence("b", () => {
      assert.throws(() => store.transaction(() => {
        store.create("memory_candidate", "first", { scope: { kind: "project", id: "a" }, status: "active" });
        store.create("memory_candidate", "second", { scope: { kind: "project", id: "b" }, status: "active" });
      }), /Project write fence is busy/u);
      assert.equal(competingFence(data, "a"), "acquired");
      assert.equal(store.find("memory_candidate", "first"), null);
    });
  } finally { other.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("partition retirement failure releases the project fence after the committed operation", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-retirement-fence-"));
  const project = join(root, "project"), data = join(root, "data"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(data)).open();
  let partition: DatabaseSync | undefined;
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    const payload = { scope: { kind: "project", id: "a" }, status: "active" };
    store.create("memory_candidate", "old", payload);
    partition = new DatabaseSync(join(project, ".craft_data", "memory", "memory.db"));
    partition.exec("CREATE TRIGGER fail_retirement BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'retirement blocked'); END");
    assert.throws(() => store.transaction(() => {
      store.create("memory_candidate", "new", payload);
      store.remove("memory_candidate", "old");
      assert.match(competingFence(data, "a"), /fence is busy/u);
    }), /partition retirement remains pending/u);
    assert.equal(competingFence(data, "a"), "acquired");
    assert.equal(store.get("memory_candidate", "new").status, "active");
  } finally { partition?.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("all fences are released and the original error is retained if one lock release fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-release-failure-"));
  const data = join(root, "data");
  const store = await new CraftStore(craftPaths(data)).open();
  const originalExec = DatabaseSync.prototype.exec;
  try {
    for (const id of ["a", "b"]) {
      const project = join(root, id); mkdirSync(project);
      store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: `project:${id}` } });
    }
    const target = `${createHash("sha256").update("b").digest("hex")}.db`;
    assert.throws(() => store.transaction(() => {
      for (const id of ["a", "b"]) store.create("memory_candidate", id, { scope: { kind: "project", id }, status: "active" });
      DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
        const row = this.prepare("PRAGMA database_list").get() as { file?: string };
        if (sql === "ROLLBACK" && row.file?.endsWith(target)) throw new Error("injected fence release failure");
        return originalExec.call(this, sql);
      };
      throw new Error("original transaction failure");
    }), (error: unknown) => {
      assert(error instanceof AggregateError);
      assert.match(String(error.errors[0]), /original transaction failure/u);
      assert.match(String(error.errors[1]), /injected fence release failure/u);
      return true;
    });
    DatabaseSync.prototype.exec = originalExec;
    assert.equal(competingFence(data, "a"), "acquired");
    assert.equal(competingFence(data, "b"), "acquired");
  } finally { DatabaseSync.prototype.exec = originalExec; store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a transaction rejects a Promise before committing", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-async-transaction-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    assert.throws(() => store.transaction(() => {
      store.create("fixture", "uncommitted", {});
      return Promise.resolve("late");
    }), /synchronous operation/u);
    assert.equal(store.find("fixture", "uncommitted"), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project Trace mutations retain their authority fence until the surrounding transaction completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-trace-transaction-"));
  const project = join(root, "project"), data = join(root, "data"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(data)).open();
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    store.bindProjectTrace("trace", "a", project);
    store.create("trace", "trace", { task_id: "task", status: "running" });
    store.transaction(() => {
      store.save("trace", "trace", { task_id: "task", status: "completed" });
      store.appendEvent("trace:trace", "action", { outcome: "done" });
      assert.match(competingFence(data, "a"), /fence is busy/u);
    });
    assert.equal(competingFence(data, "a"), "acquired");
    assert.equal(store.get("trace", "trace").status, "completed");
    assert.throws(() => store.traceTransaction("trace", () => {
      store.save("trace", "trace", { task_id: "task", status: "running" });
      assert.match(competingFence(data, "a"), /fence is busy/u);
      throw new Error("trace abort");
    }), /trace abort/u);
    assert.equal(store.get("trace", "trace").status, "completed");
    assert.equal(competingFence(data, "a"), "acquired");
    assert.throws(() => store.traceTransaction("trace", () => Promise.resolve("late")), /synchronous operation/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
