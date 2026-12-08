import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../src/store.ts";
import { craftPaths } from "../src/paths.ts";
import { FILE_LINK_SKIP, FILE_LINKS, linkDirectory } from "./helpers/links.ts";

test("project and lifecycle fences share a cross-process authority lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-fence-"));
  const project = join(root, "project"); mkdirSync(project);
  const data = join(root, "data");
  const store = await new CraftStore(craftPaths(data)).open();
  try {
    store.create("scope_alias", "project-a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    const source = new URL("../src/store.ts", import.meta.url).href;
    const paths = new URL("../src/paths.ts", import.meta.url).href;
    const script = `import { CraftStore } from ${JSON.stringify(source)}; import { craftPaths } from ${JSON.stringify(paths)};
      const store = await new CraftStore(craftPaths(process.argv[1])).open();
      try {
        if (process.argv[2] === 'write') store.withProjectWriteFence('a', () => 'ok');
        else store.withProjectLifecycleFence('project:a', () => store.save('project_lifecycle','project:a',{status:'unavailable'}));
        process.stdout.write('acquired');
      } catch (error) { process.stdout.write(String(error.message)); } finally { store.close(); }`;
    store.withProjectWriteFence("a", () => {
      for (const kind of ["write", "lifecycle"]) {
        const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, data, kind], { encoding: "utf8" });
        assert.equal(child.status, 0, child.stderr);
        assert.match(child.stdout, /Project write fence is busy/u);
      }
    });
    store.withProjectLifecycleFence("project:a", () => store.save("project_lifecycle", "project:a", { status: "unavailable" }));
    assert.throws(() => store.withProjectWriteFence("a", () => undefined), /PROJECT_LIFECYCLE_BLOCKED/u);
    rmSync(project, { recursive: true });
    store.withProjectLifecycleFence("a", () => store.save("project_lifecycle", "project:a", { status: "identity_review" }));
    assert.equal(store.get("project_lifecycle", "project:a").status, "identity_review");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project writes fail closed when their lifecycle authority lacks fencing", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-fence-authority-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "project-a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    store.setProjectLifecycleSource({ find: () => null, list: () => [] });
    assert.throws(() => store.withProjectWriteFence("a", () => undefined), /does not support write fencing/u);
    assert.equal(store.find("scope_alias", "project-a")?.alias, project);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project writes check both legacy and canonical lifecycle identities", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-fence-legacy-status-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:new" } });
    store.create("scope_alias", "legacy", { status: "active", alias_kind: "legacy", alias: "old", scope: { kind: "project", id: "project:new" } });
    store.create("project_lifecycle", "project:new", { status: "identity_review" });
    let written = false;
    assert.throws(() => store.withProjectWriteFence("old", () => { written = true; }), /PROJECT_LIFECYCLE_BLOCKED/u);
    store.save("project_lifecycle", "project:new", { status: "available" });
    store.create("project_lifecycle", "project:old", { status: "unavailable" });
    assert.throws(() => store.withProjectWriteFence("old", () => { written = true; }), /PROJECT_LIFECYCLE_BLOCKED/u);
    assert.equal(written, false);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("unregistered canonical roots share the authority fence and reject conflicting aliases", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-root-fence-"));
  const project = join(root, "project"); mkdirSync(project);
  const data = join(root, "data");
  const store = await new CraftStore(craftPaths(data)).open();
  try {
    const source = new URL("../src/store.ts", import.meta.url).href;
    const paths = new URL("../src/paths.ts", import.meta.url).href;
    const script = `import { CraftStore } from ${JSON.stringify(source)}; import { craftPaths } from ${JSON.stringify(paths)};
      const store = await new CraftStore(craftPaths(process.argv[1])).open();
      try { store.withProjectRootWriteFence(process.argv[2], () => 'ok'); process.stdout.write('acquired'); }
      catch(error) { process.stdout.write(String(error.message)); } finally { store.close(); }`;
    store.withProjectRootWriteFence(project, () => {
      const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, data, project], { encoding: "utf8" });
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /Project write fence is busy/u);
    });
    const canonicalId = `project:${createHash("sha256").update(realpathSync(project)).digest("hex")}`;
    store.save("project_lifecycle", canonicalId, { status: "identity_review" });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /PROJECT_LIFECYCLE_BLOCKED/u);
    store.save("project_lifecycle", canonicalId, { status: "available" });
    store.create("scope_alias", "legacy", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:legacy" } });
    assert.equal(store.withProjectWriteFence("legacy", () => store.withProjectRootWriteFence(project, () => "ok")), "ok");
    store.create("scope_alias", "conflicting", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:other" } });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /PROJECT_SCOPE_CONFLICT/u);
    store.save("scope_alias", "legacy", { status: "revoked", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:legacy" } });
    store.save("scope_alias", "conflicting", { status: "revoked", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:other" } });
    store.create("scope_alias", "right", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: canonicalId } });
    assert.equal(store.withProjectRootWriteFence(project, () => "ok"), "ok");
    const other = join(root, "other"); mkdirSync(other);
    store.create("scope_alias", "other", { status: "active", alias_kind: "path", alias: other, scope: { kind: "project", id: canonicalId } });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /PROJECT_SCOPE_CONFLICT/u);
    rmSync(other, { recursive: true });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /unavailable or ambiguous/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project authority fence is reentrant, synchronous, and released after failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-fence-reentrant-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    assert.throws(() => store.withProjectLifecycleFence("", () => undefined), /identity is invalid/u);
    assert.equal(store.withProjectLifecycleFence("project:a", () => store.withProjectLifecycleFence("a", () => 42)), 42);
    assert.throws(() => store.withProjectLifecycleFence("a", () => ({ then() {} })), /synchronous operation/u);
    assert.throws(() => store.withProjectLifecycleFence("a", () => Promise.reject(new Error("async operation failed"))), /synchronous operation/u);
    assert.throws(() => store.withProjectLifecycleFence("a", () => {
      store.withProjectLifecycleFence("a", () => ({ then() {} }));
      return "ignored";
    }), /synchronous operation/u);
    assert.throws(() => store.withProjectLifecycleFence("a", () => { throw new Error("operation failed"); }), /operation failed/u);
    assert.equal(store.withProjectLifecycleFence("a", () => "released"), "released");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project catalog retirement and restore preserve exact central versions under the project fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-catalog-archive-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const projectId = `project:${createHash("sha256").update(realpathSync(project)).digest("hex")}`;
  try {
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: projectId } });
    store.create("claim", "claim-a", { scope: projectId, value: "central-index" });
    const raw = store.database.prepare("SELECT kind,id,version,created_at,updated_at,payload_json FROM records WHERE kind='claim' AND id='claim-a'").get() as {
      kind: string; id: string; version: number; created_at: string; updated_at: string; payload_json: string;
    };
    const row = { ...raw, payload_digest: `sha256:${createHash("sha256").update(raw.payload_json).digest("hex")}` };
    assert.deepEqual(store.retireProjectCatalogRecords(projectId, [row]), { retired: 1, idempotent: false });
    assert.equal(store.find("claim", "claim-a"), null);
    assert.deepEqual(store.restoreProjectCatalogRecords(projectId, [row]), { restored: 1, idempotent: false });
    assert.equal(store.find("claim", "claim-a")?.value, "central-index");
    assert.deepEqual(store.retireProjectCatalogRecords(projectId, [row]), { retired: 1, idempotent: false });
    assert.deepEqual(store.restoreProjectCatalogRecords(projectId, [row]), { restored: 1, idempotent: false });
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project authority changes stop status reads and project writes until the Host reconnects", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-authority-guard-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    let changed = false;
    store.setProjectAuthorityGuard(() => { if (changed) throw new Error("Project authority changed; restart"); });
    assert.equal(store.find("scope_alias", "a")?.alias, project);
    assert.equal(store.withProjectWriteFence("a", () => "ok"), "ok");
    changed = true;
    assert.throws(() => store.find("project_lifecycle", "a"), /authority changed; restart/u);
    assert.throws(() => store.list("project_lifecycle_scan"), /authority changed; restart/u);
    assert.throws(() => store.withProjectWriteFence("a", () => undefined), /authority changed; restart/u);
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /authority changed; restart/u);
    assert.throws(() => store.withProjectLifecycleFence("a", () => undefined), /authority changed; restart/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project fences reject missing, ambiguous, and invalid roots before invoking a write", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-fence-root-validation-"));
  const first = join(root, "first"), second = join(root, "second"), file = join(root, "file");
  mkdirSync(first); mkdirSync(second); writeFileSync(file, "not a directory");
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    let called = false;
    assert.throws(() => store.withProjectWriteFence("missing", () => { called = true; }), /root is not registered/u);
    assert.throws(() => store.withProjectRootWriteFence("relative", () => { called = true; }), /absolute path/u);
    assert.throws(() => store.withProjectRootWriteFence(file, () => { called = true; }), /must be a directory/u);
    for (const [name, alias] of [["first", first], ["second", second]]) {
      store.create("scope_alias", name, { status: "active", alias_kind: "path", alias, scope: { kind: "project", id: "project:ambiguous" } });
    }
    assert.throws(() => store.withProjectWriteFence("ambiguous", () => { called = true; }), /root is ambiguous/u);
    assert.equal(called, false);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project fence rechecks the registered root after acquiring its authority lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-fence-identity-drift-"));
  const first = join(root, "first"), second = join(root, "second"); mkdirSync(first); mkdirSync(second);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: first, scope: { kind: "project", id: "project:a" } });
    store.setProjectLifecycleSource({ find: () => null, list: () => [], withProjectFenceLock: <T>(_id: string, operation: () => T): T => {
      store.save("scope_alias", "a", { status: "active", alias_kind: "path", alias: second, scope: { kind: "project", id: "project:a" } });
      return operation();
    } });
    let called = false;
    assert.throws(() => store.withProjectWriteFence("a", () => { called = true; }), /identity changed during write/u);
    assert.equal(called, false);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("root fence rejects replaced directories and changed ownership while acquiring its lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-root-fence-drift-"));
  const project = join(root, "project"), replacement = join(root, "replacement"), old = join(root, "old");
  mkdirSync(project); mkdirSync(replacement);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    let called = false;
    store.setProjectLifecycleSource({ find: () => null, list: () => [], withProjectFenceLock: <T>(_id: string, operation: () => T): T => {
      renameSync(project, old); linkDirectory(replacement, project);
      return operation();
    } });
    assert.throws(() => store.withProjectRootWriteFence(project, () => { called = true; }), /root changed during write/u);
    assert.equal(called, false);
    unlinkSync(project); renameSync(old, project);
    store.setProjectLifecycleSource({ find: () => null, list: () => [], withProjectFenceLock: <T>(_id: string, operation: () => T): T => {
      store.create("scope_alias", "new-owner", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:legacy" } });
      return operation();
    } });
    assert.throws(() => store.withProjectRootWriteFence(project, () => { called = true; }), /identity changed during write/u);
    assert.equal(called, false);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project fence rejects linked lock locations and unverified alias digests", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "craft-fence-unsafe-"));
  const project = join(root, "project"), outside = join(root, "outside"); mkdirSync(project); mkdirSync(outside);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const lockDir = join(store.paths.runtimeDir, "project-write-fences");
    linkDirectory(outside, lockDir);
    assert.throws(() => store.withProjectLifecycleFence("a", () => undefined), /fence directory is unsafe/u);
    unlinkSync(lockDir); mkdirSync(lockDir);
    const lockFile = join(lockDir, `${createHash("sha256").update("a").digest("hex")}.db`);
    if (FILE_LINKS) {
      symlinkSync(join(outside, "target"), lockFile);
      assert.throws(() => store.withProjectLifecycleFence("a", () => undefined), /fence file is unsafe/u);
      unlinkSync(lockFile);
    } else {
      // The directory-link case above already ran; this machine cannot express
      // the file-link case, and saying so beats a silent pass.
      t.diagnostic(FILE_LINK_SKIP);
    }
    store.create("scope_alias", "bad", { status: "active", alias_kind: "path", alias: project, alias_digest: "sha256:incorrect", scope: { kind: "project", id: "project:a" } });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /identity cannot be verified/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("root fencing bounds aliases and rejects ambiguous or unavailable identities", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "craft-root-fence-bounds-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalList = store.list.bind(store);
  try {
    store.list = ((...args: Parameters<typeof store.list>) => args[0] === "scope_alias"
      ? Array.from({ length: 100_001 }, () => ({ status: "active", alias_kind: "path", alias: project }))
      : originalList(...args)) as typeof store.list;
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /exceeds the safe limit/u);
    store.list = originalList;
    store.create("scope_alias", "not-project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "workspace", id: "w" } });
    assert.equal(store.withProjectRootWriteFence(project, () => "unregistered"), "unregistered");
    store.setProjectLifecycleSource({ find: () => null, list: () => [] });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /does not support write fencing/u);
    assert.throws(() => store.withProjectLifecycleFence("a", () => undefined), /requires the project lifecycle authority store/u);
    store.setProjectLifecycleSource(null);
    store.create("scope_alias", "owner-a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    store.create("scope_alias", "owner-b", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:b" } });
    assert.throws(() => store.withProjectRootWriteFence(project, () => undefined), /bound to multiple scopes/u);
    const blockedParent = join(root, "blocked-parent"); mkdirSync(blockedParent, { recursive: true });
    if (process.platform === "win32") {
      // chmod 0 does not make a directory unreadable on Windows, so the identity
      // check this case exercises cannot be provoked here.
      t.diagnostic("chmod cannot make a directory unreadable on Windows");
    } else {
      const disappearing = join(blockedParent, "disappearing"); mkdirSync(disappearing, { recursive: true });
      const disappearingCanonical = realpathSync(disappearing);
      store.create("scope_alias", "disappearing-owner", { status: "active", alias_kind: "path", alias: disappearingCanonical,
        scope: { kind: "project", id: "project:disappearing" } });
      store.list = ((...args: Parameters<typeof store.list>) => {
        if (args[0] === "scope_alias") chmodSync(blockedParent, 0);
        return originalList(...args);
      }) as typeof store.list;
      assert.throws(() => store.withProjectRootWriteFence(disappearing, () => undefined), /identity cannot be verified/u);
    }
  } finally { store.list = originalList; chmodSync(join(root, "blocked-parent"), 0o700); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("partial Trace listing handles empty owner registries and roots with distinct partitions", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-trace-empty-owner-scan-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.database.exec("CREATE TABLE trace_project_owners(trace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root TEXT NOT NULL)");
    const empty = store.listTraceRecordsManyPartial(["trace_event"], 10);
    assert.equal(empty.incomplete, false);
    assert.deepEqual(empty.records.trace_event, []);
    store.create("scope_alias", "owner", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:a" } });
    store.bindProjectTrace("trace-a", "a", project); store.bindProjectTrace("trace-b", "project:a", project);
    store.create("trace", "trace-a", { task_id: "a", status: "running" });
    store.create("trace", "trace-b", { task_id: "b", status: "running" });
    const partial = store.listTraceRecordsManyPartial(["trace"], 10);
    assert.equal(partial.incomplete, false);
    assert.equal(partial.omitted_project_count, 0);
    assert.equal(partial.records.trace?.length, 2);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
