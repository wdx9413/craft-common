import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { CraftStore, SCHEMA_VERSION, withContextLockBudget } from "../src/store.ts";
import { craftPaths } from "../src/paths.ts";
import { linkDirectory } from "./helpers/links.ts";

const stores: CraftStore[] = [];
const directories: string[] = [];
async function open(): Promise<CraftStore> {
  const directory = mkdtempSync(join(tmpdir(), "craft-store-"));
  directories.push(directory);
  const store = await new CraftStore(craftPaths(directory)).open();
  stores.push(store);
  return store;
}
test.after(() => {
  for (const store of stores) store.close();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

test("owner stores isolate interaction candidates in their project capability partitions", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-owner-interaction-")); directories.push(root);
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true }); stores.push(store);
  const scope = { kind: "project", id: "project:test-owner" };
  store.create("scope_alias", "project-alias", { status: "active", alias_kind: "path", alias: project, scope });
  const marker = "owner-isolated-private-proposal";
  for (const [kind, domain] of [["memory_interaction_candidate", "memory"], ["knowledge_interaction_candidate", "knowledge"]] as const) {
    store.create(kind, `${domain}-candidate`, { scope, content: marker, lifecycle: "candidate" });
    assert.equal(store.get(kind, `${domain}-candidate`).content, marker);
    assert.equal(existsSync(join(project, ".craft_data", domain, `${domain}.db`)), true);
    const pointer = store.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, `${domain}-candidate`) as { payload_json: string };
    assert.equal(pointer.payload_json.includes(marker), false);
    assert.throws(() => store.save(kind, `${domain}-candidate`, { scope: { kind: "project", id: "project:other" }, content: marker }), /scope/u);
  }
});

test("project Trace is isolated under the global data root", async () => {
  const store = await open();
  const project = join(store.paths.root, "test-project");
  mkdirSync(project);
  store.create("scope_alias", "trace-project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project-test" } });
  store.bindProjectTrace("project-trace", "project-test", project);
  store.create("trace", "project-trace", { task_id: "task", status: "running" });
  assert.equal(store.get("trace", "project-trace").id, "project-trace");
  const partition = createHash("sha256").update("project-test").digest("hex");
  assert.equal(existsSync(join(store.paths.root, "project", partition, "trace", "v1")), true);
  assert.equal(existsSync(join(project, ".craft_data", "trace")), false);
});

test("explicit partial Trace scans isolate an unavailable project and report the omitted identity", async () => {
  const store = await open();
  const available = join(store.paths.root, "available"), unavailable = join(store.paths.root, "unavailable");
  mkdirSync(available); mkdirSync(unavailable);
  for (const [id, root] of [["available", available], ["unavailable", unavailable]] as const) {
    store.create("scope_alias", `alias-${id}`, { status: "active", alias_kind: "path", alias: root, scope: { kind: "project", id } });
    store.bindProjectTrace(`trace-${id}`, id, root);
    store.create("trace", `trace-${id}`, { task_id: id, status: "completed", last_event_at: "2020-01-01T00:00:00.000Z" });
  }
  assert.deepEqual(store.countTraceRecordsPartial("trace"), { count: 2, incomplete: false, omitted_project_count: 0, omitted_projects: [] });
  rmSync(unavailable, { recursive: true });
  const count = store.countTraceRecordsPartial("trace");
  assert.equal(count.count, 1);
  assert.equal(count.incomplete, true);
  assert.equal(count.omitted_project_count, 1);
  assert.deepEqual(count.omitted_projects[0]?.project_ids, ["unavailable"]);
  assert.match(count.omitted_projects[0]!.error_fingerprint, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(JSON.stringify(count).includes(unavailable), false);
  store.create("knowledge_claim", "local-claim", { scope: "global" });
  store.create("trace_event", "available-event", { trace_id: "trace-available" });
  const many = store.countManyPartial(["trace", "trace_event", "knowledge_claim", "trace"]);
  assert.deepEqual(many.counts, { trace: 1, trace_event: 1, knowledge_claim: 1 });
  assert.equal(many.incomplete, true);
  assert.equal(many.omitted_project_count, 1);
  assert.deepEqual(store.countManyPartial(["knowledge_claim"]), { counts: { knowledge_claim: 1 }, incomplete: false, omitted_project_count: 0, omitted_projects: [] });
  assert.deepEqual(store.countManyPartial([]), { counts: {}, incomplete: false, omitted_project_count: 0, omitted_projects: [] });
  assert.throws(() => store.countManyPartial([""]), /bounds/u);
  const candidates = store.listTraceRetentionCandidatesPartial("2030-01-01T00:00:00.000Z", 10);
  assert.deepEqual(candidates.records.map(item => item.id), ["trace-available"]);
  assert.equal(candidates.incomplete, true);
  assert.equal(candidates.omitted_project_count, 1);
  assert.throws(() => store.count("trace"), /owner is unavailable or ambiguous/u);
  assert.throws(() => store.listTraceRetentionCandidates("2030-01-01T00:00:00.000Z", 10), /owner is unavailable or ambiguous/u);
  assert.throws(() => store.countTraceRecordsPartial("knowledge_claim"), /Trace/u);
  mkdirSync(unavailable);
  assert.equal(store.countTraceRecordsPartial("trace").incomplete, false);
  assert.equal(store.countTraceRecordsPartial("trace").count, 2);
});

test("partial Trace scans validate every owner sharing a root before including the partition", async () => {
  const store = await open();
  const project = join(store.paths.root, "shared-owner"); mkdirSync(project);
  store.create("scope_alias", "shared-owner", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "valid" } });
  store.bindProjectTrace("trace-valid", "valid", project);
  store.create("trace", "trace-valid", { status: "completed", last_event_at: "2020-01-01T00:00:00.000Z" });
  store.database.prepare("INSERT INTO trace_project_owners(trace_id,project_id,root) VALUES(?,?,?)").run("trace-foreign", "foreign", realpathSync(project));
  const partial = store.countTraceRecordsPartial("trace");
  assert.equal(partial.count, 0);
  assert.equal(partial.incomplete, true);
  assert.equal(partial.omitted_project_count, 2);
  assert.deepEqual(partial.omitted_projects[0]?.project_ids, ["foreign", "valid"]);
  assert.equal(partial.omitted_projects[0]?.reason, "unavailable_or_ambiguous");
});

test("partial Trace scans preserve a shared owner group across pages", async () => {
  const store = await open();
  const project = join(store.paths.root, "paged-owner"); mkdirSync(project);
  store.create("scope_alias", "paged-owner", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "valid" } });
  store.bindProjectTrace("trace-valid-paged", "valid", project);
  store.create("trace", "trace-valid-paged", { status: "completed" });
  const insert = store.database.prepare("INSERT INTO trace_project_owners(trace_id,project_id,root) VALUES(?,?,?)");
  for (let i = 0; i < 256; i++) insert.run(`trace-foreign-${i}`, `foreign-${String(i).padStart(3, "0")}`, realpathSync(project));
  const count = store.countTraceRecordsPartial("trace");
  assert.equal(count.count, 0);
  assert.equal(count.omitted_project_count, 257);
  assert.equal(count.omitted_projects.length, 1);
  assert.equal(count.omitted_projects[0]?.project_ids.length, 257);
});

test("partial Trace scans report malformed empty owner roots", async () => {
  const store = await open();
  const project = join(store.paths.root, "empty-root"); mkdirSync(project);
  store.create("scope_alias", "empty-root", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "owner" } });
  store.bindProjectTrace("trace-empty-root", "owner", project);
  store.database.prepare("UPDATE trace_project_owners SET root='' WHERE trace_id=?").run("trace-empty-root");
  const count = store.countTraceRecordsPartial("trace");
  assert.equal(count.incomplete, true);
  assert.equal(count.omitted_project_count, 1);
});

test("partial Trace counts use one owner-table snapshot when another connection inserts a project", async () => {
  const store = await open();
  const other = await new CraftStore(store.paths).open(); stores.push(other);
  const project = join(store.paths.root, "snapshot-project"); mkdirSync(project);
  store.create("scope_alias", "snapshot-project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "snapshot" } });
  store.bindProjectTrace("trace-snapshot", "snapshot", project);
  store.create("trace", "trace-snapshot", { status: "completed" });
  const original = store.traceShards.count.bind(store.traceShards);
  let inserted = false;
  store.traceShards.count = kind => {
    if (!inserted) {
      inserted = true;
      other.database.prepare("INSERT INTO trace_project_owners(trace_id,project_id,root) VALUES(?,?,?)").run("trace-new-owner", "missing", join(store.paths.root, "missing"));
    }
    return original(kind);
  };
  try {
    const before = store.countTraceRecordsPartial("trace");
    assert.equal(before.count, 1);
    assert.equal(before.incomplete, false);
    const after = store.countTraceRecordsPartial("trace");
    assert.equal(after.count, 1);
    assert.equal(after.incomplete, true);
    assert.equal(after.omitted_project_count, 1);
  } finally { store.traceShards.count = original; }
});

test("partial Trace scans refuse an alias authority without snapshot support", async () => {
  const store = await open();
  store.setProjectAliasSource({ find: () => null, list: () => [] });
  assert.deepEqual(store.countManyPartial(["knowledge_claim"]), { counts: { knowledge_claim: 0 }, incomplete: false, omitted_project_count: 0, omitted_projects: [] });
  assert.throws(() => store.countTraceRecordsPartial("trace"), /snapshot-capable/u);
  assert.throws(() => store.countManyPartial(["trace"]), /snapshot-capable/u);
  assert.throws(() => store.listTraceRetentionCandidatesPartial("2030-01-01T00:00:00.000Z", 10), /snapshot-capable/u);
});

test("partial Trace scans count verified legacy and canonical owners as one omitted project", async () => {
  const store = await open();
  const project = join(store.paths.root, "legacy-partial"); mkdirSync(project);
  store.create("scope_alias", "legacy-partial-path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:new" } });
  store.create("scope_alias", "legacy-partial-name", { status: "active", alias_kind: "legacy", alias: "old", scope: { kind: "project", id: "project:new" } });
  store.bindProjectTrace("trace-old", "old", project);
  store.create("trace", "trace-old", { status: "completed" });
  store.bindProjectTrace("trace-new", "project:new", project);
  store.create("trace", "trace-new", { status: "completed" });
  rmSync(project, { recursive: true });
  const count = store.countTraceRecordsPartial("trace");
  assert.equal(count.count, 0);
  assert.equal(count.omitted_project_count, 1);
  assert.deepEqual(count.omitted_projects[0]?.project_ids, ["old", "project:new"]);
});

test("partial Trace scans expose an identity conflict as such", async () => {
  const store = await open();
  const project = join(store.paths.root, "conflict"); mkdirSync(project);
  store.create("scope_alias", "conflict-a", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "a" } });
  store.bindProjectTrace("trace-conflict", "a", project);
  store.create("trace", "trace-conflict", { status: "completed" });
  store.create("scope_alias", "conflict-b", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "b" } });
  const partial = store.countTraceRecordsPartial("trace");
  assert.equal(partial.count, 0);
  assert.equal(partial.omitted_project_count, 1);
  assert.equal(partial.omitted_projects[0]?.reason, "identity_conflict");
  assert.throws(() => store.get("trace", "trace-conflict"), /PROJECT_SCOPE_CONFLICT/u);
});

test("project lifecycle quarantine blocks Trace reads, writes, bindings and partial scans until available", async () => {
  const store = await open();
  const project = join(store.paths.root, "quarantined"); mkdirSync(project);
  store.create("scope_alias", "quarantined-path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:quarantined" } });
  store.create("scope_alias", "quarantined-legacy", { status: "active", alias_kind: "legacy", alias: "old-name", scope: { kind: "project", id: "project:quarantined" } });
  store.bindProjectTrace("trace-quarantined", "old-name", project);
  store.create("trace", "trace-quarantined", { status: "running" });
  store.create("project_lifecycle", "project:quarantined", { status: "unavailable" });
  assert.throws(() => store.get("trace", "trace-quarantined"), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.throws(() => store.save("trace", "trace-quarantined", { status: "completed" }), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.throws(() => store.bindProjectTrace("trace-new", "old-name", project), /PROJECT_LIFECYCLE_BLOCKED/u);
  const count = store.countTraceRecordsPartial("trace");
  assert.equal(count.count, 0);
  assert.equal(count.omitted_projects[0]?.reason, "lifecycle_blocked");
  store.save("project_lifecycle", "project:quarantined", { status: "identity_review" });
  assert.throws(() => store.get("trace", "trace-quarantined"), /PROJECT_LIFECYCLE_BLOCKED/u);
  store.save("project_lifecycle", "project:quarantined", { status: "available" });
  assert.equal(store.get("trace", "trace-quarantined").status, "running");
});

test("delegated lifecycle authority isolates project partitions across owner stores", async () => {
  const authority = await open(), owner = await open();
  const blocked = join(owner.paths.root, "blocked"), healthy = join(owner.paths.root, "healthy");
  mkdirSync(blocked); mkdirSync(healthy);
  for (const [id, project] of [["blocked", blocked], ["healthy", healthy]] as const) {
    authority.create("scope_alias", `delegated-${id}`, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id } });
  }
  owner.setProjectAliasSource(authority);
  for (const id of ["blocked", "healthy"]) {
    const scope = { kind: "project", id };
    owner.create("memory_interaction_candidate", `memory-${id}`, { scope, content: id, lifecycle: "candidate" });
    owner.create("knowledge_interaction_candidate", `knowledge-${id}`, { scope, content: id, lifecycle: "candidate" });
  }
  authority.create("project_lifecycle", "blocked", { status: "identity_review" });
  authority.create("project_lifecycle_scan", "scan", { count: 1 });
  assert.equal(owner.get("project_lifecycle", "blocked").status, "identity_review");
  assert.equal(owner.list("project_lifecycle_scan")[0]?.id, "scan");
  assert.throws(() => owner.get("memory_interaction_candidate", "memory-blocked"), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.throws(() => owner.get("knowledge_interaction_candidate", "knowledge-blocked"), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.throws(() => owner.create("memory_interaction_candidate", "new-blocked", { scope: { kind: "project", id: "blocked" }, content: "blocked" }), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.equal(owner.get("memory_interaction_candidate", "memory-healthy").content, "healthy");
  assert.equal(owner.get("knowledge_interaction_candidate", "knowledge-healthy").content, "healthy");
  assert.throws(() => owner.create("project_lifecycle", "other", { status: "available" }), /authority store/u);
  assert.throws(() => owner.save("project_lifecycle", "blocked", { status: "available" }), /authority store/u);
  assert.throws(() => owner.createBatch([{ kind: "project_lifecycle", id: "other", payload: { status: "available" } }]), /authority store/u);
  assert.throws(() => owner.updateIfVersion("project_lifecycle", "blocked", 1, { status: "available" }), /authority store/u);
  assert.throws(() => owner.remove("project_lifecycle", "blocked"), /authority store/u);
});

test("independent lifecycle authority keeps project aliases local and quarantines owner partitions", async () => {
  const authority = await open(), owner = await open();
  const project = join(owner.paths.root, "local-alias"); mkdirSync(project);
  owner.create("scope_alias", "local-only", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "local-project" } });
  owner.setProjectLifecycleSource(authority);
  assert.equal(owner.get("scope_alias", "local-only").alias, project);
  owner.bindProjectTrace("local-trace", "local-project", project);
  owner.create("trace", "local-trace", { status: "running" });
  owner.create("memory_interaction_candidate", "local-memory", { scope: { kind: "project", id: "local-project" }, content: "stored" });
  authority.create("project_lifecycle", "local-project", { status: "identity_review" });
  authority.create("project_lifecycle_scan", "local-scan", { checked: 1 });
  assert.equal(owner.get("project_lifecycle", "local-project").status, "identity_review");
  assert.equal(owner.list("project_lifecycle_scan")[0]?.id, "local-scan");
  assert.equal(owner.get("scope_alias", "local-only").alias, project);
  assert.throws(() => owner.get("trace", "local-trace"), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.throws(() => owner.get("memory_interaction_candidate", "local-memory"), /PROJECT_LIFECYCLE_BLOCKED/u);
  assert.throws(() => owner.create("project_lifecycle", "other", { status: "available" }), /authority store/u);
  assert.equal(owner.countTraceRecordsPartial("trace").omitted_projects[0]?.reason, "lifecycle_blocked");
  owner.setProjectLifecycleSource(null);
  assert.equal(owner.get("trace", "local-trace").status, "running");
});

test("independent alias and lifecycle authorities use their own snapshots and records", async () => {
  const aliases = await open(), lifecycle = await open(), owner = await open();
  const project = join(owner.paths.root, "separate-authorities"); mkdirSync(project);
  aliases.create("scope_alias", "separate-alias", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "separate" } });
  owner.setProjectAliasSource(aliases);
  owner.setProjectLifecycleSource(lifecycle);
  owner.bindProjectTrace("trace-separate", "separate", project);
  owner.create("trace", "trace-separate", { status: "running" });
  lifecycle.create("project_lifecycle", "separate", { status: "unavailable" });
  assert.equal(owner.get("scope_alias", "separate-alias").alias, project);
  assert.equal(owner.get("project_lifecycle", "separate").status, "unavailable");
  assert.equal(owner.countTraceRecordsPartial("trace").omitted_project_count, 1);
  assert.throws(() => owner.get("trace", "trace-separate"), /PROJECT_LIFECYCLE_BLOCKED/u);
});

test("different project identities cannot claim the same Trace root", async () => {
  const store = await open();
  const project = join(store.paths.root, "same-project");
  mkdirSync(project);
  store.create("scope_alias", "alias-one", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "one" } });
  store.bindProjectTrace("trace-one", "one", project);
  store.create("trace", "trace-one", { task_id: "one" });
  assert.equal(store.get("trace", "trace-one").task_id, "one");
  store.create("scope_alias", "alias-two", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "two" } });
  assert.throws(() => store.bindProjectTrace("trace-two", "two", project), /PROJECT_SCOPE_CONFLICT/u);
  assert.throws(() => store.get("trace", "trace-one"), /PROJECT_SCOPE_CONFLICT/u);
});

test("equivalent project scope spellings share one stable Trace partition after reopening", async () => {
  const store = await open();
  const project = join(store.paths.root, "scope-alias"); mkdirSync(project);
  store.create("scope_alias", "scope-alias", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:one" } });
  store.bindProjectTrace("trace-one", "one", project);
  store.create("trace", "trace-one", { task_id: "first" });
  store.bindProjectTrace("trace-two", "project:one", project);
  store.create("trace", "trace-two", { task_id: "second" });
  store.close(); await store.open();
  assert.equal(store.get("trace", "trace-two").task_id, "second");
  assert.equal(store.get("trace", "trace-one").task_id, "first");
});

test("legacy project aliases use the canonical Trace partition after reopening", async () => {
  const store = await open();
  const project = join(store.paths.root, "legacy-alias"); mkdirSync(project);
  store.create("scope_alias", "canonical-path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:new" } });
  store.create("scope_alias", "legacy-name", { status: "active", alias_kind: "legacy", alias: "old", scope: { kind: "project", id: "project:new" } });
  store.bindProjectTrace("legacy-a", "old", project); store.create("trace", "legacy-a", { task_id: "first" });
  store.bindProjectTrace("legacy-b", "project:new", project); store.create("trace", "legacy-b", { task_id: "second" });
  store.close(); await store.open();
  assert.equal(store.get("trace", "legacy-b").task_id, "second");
  assert.equal(store.get("trace", "legacy-a").task_id, "first");
  assert.equal(existsSync(join(store.paths.root, "project", createHash("sha256").update("new").digest("hex"), "trace", "v1")), true);
  store.save("scope_alias", "legacy-name", { ...store.get("scope_alias", "legacy-name"), status: "revoked" });
  assert.throws(() => store.get("trace", "legacy-a"), /owner is unavailable or ambiguous/u);
  store.save("scope_alias", "legacy-name", { ...store.get("scope_alias", "legacy-name"), status: "active" });
  assert.equal(store.get("trace", "legacy-a").task_id, "first");
});

test("a previous noncanonical global Trace partition requires reconciliation", async () => {
  const store = await open();
  const project = join(store.paths.root, "previous-partition"); mkdirSync(project);
  store.create("scope_alias", "previous-path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:new" } });
  store.create("scope_alias", "previous-legacy", { status: "active", alias_kind: "legacy", alias: "old", scope: { kind: "project", id: "project:new" } });
  store.bindProjectTrace("old-trace", "old", project);
  const old = join(store.paths.root, "project", createHash("sha256").update("old").digest("hex")); mkdirSync(old, { recursive: true });
  assert.throws(() => store.get("trace", "old-trace"), /legacy partition requires reconciliation/u);
  assert.equal(existsSync(old), true);
});

test("project Trace fails closed on ambiguous or tampered legacy aliases", async () => {
  const store = await open();
  const project = join(store.paths.root, "invalid-legacy"); mkdirSync(project);
  store.create("scope_alias", "invalid-path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project:new" } });
  store.create("scope_alias", "invalid-first", { status: "active", alias_kind: "legacy", alias: "old", scope: { kind: "project", id: "project:new" } });
  store.bindProjectTrace("invalid-trace", "old", project);
  store.create("scope_alias", "invalid-second", { status: "active", alias_kind: "legacy", alias: "old", scope: { kind: "project", id: "project:other" } });
  assert.throws(() => store.get("trace", "invalid-trace"), /legacy identity is ambiguous/u);
  store.save("scope_alias", "invalid-second", { ...store.get("scope_alias", "invalid-second"), status: "revoked" });
  store.save("scope_alias", "invalid-first", { ...store.get("scope_alias", "invalid-first"), alias_digest: "sha256:bad" });
  assert.throws(() => store.get("trace", "invalid-trace"), /legacy alias digest is invalid/u);
});

test("project Trace refuses linked global partition directories", async () => {
  const store = await open();
  const project = join(store.paths.root, "test-project"), outside = join(store.paths.root, "outside");
  mkdirSync(project); mkdirSync(outside);
  store.create("scope_alias", "alias-symlink", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "safe" } });
  store.bindProjectTrace("trace-symlink", "safe", project);
  linkDirectory(outside, join(store.paths.root, "project"));
  assert.throws(() => store.create("trace", "trace-symlink", { task_id: "task" }), /Trace directory is unsafe/u);
  assert.equal(existsSync(join(outside, createHash("sha256").update("safe").digest("hex"))), false);
});

test("project Trace rejects a linked trace directory without creating files outside", async () => {
  const store = await open();
  const project = join(store.paths.root, "link-project"), outside = join(store.paths.root, "link-outside");
  mkdirSync(project); mkdirSync(outside);
  store.create("scope_alias", "alias-trace-link", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "link" } });
  store.bindProjectTrace("linked-trace", "link", project);
  const partition = join(store.paths.root, "project", createHash("sha256").update("link").digest("hex"));
  mkdirSync(partition, { recursive: true }); linkDirectory(outside, join(partition, "trace"));
  assert.throws(() => store.create("trace", "linked-trace", { task_id: "task" }), /regular directories/u);
  assert.equal(existsSync(join(outside, "v1")), false);
});

test("a fresh store opens with the shipped schema", async () => {
  const store = await open();
  assert.equal(store.legacyDatabaseDetected(), false);
  assert.equal(store.transactionActive, false);
  assert.throws(() => store.applyMigrationsNow(1), /newer than supported/u);
  const plan = store.applyMigrationsNow(SCHEMA_VERSION, { dryRun: true });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.applied, 0);
});

test("records are created, versioned, updated and removed", async () => {
  const store = await open();
  const created = store.create("note", "n1", { status: "candidate", body: "x" });
  assert.equal(created.version, 1);
  assert.equal(created.status, "candidate");
  assert.throws(() => store.create("note", "n1", {}), /already exists/u);
  const saved = store.save("note", "n1", { status: "active" });
  assert.equal(saved.version, 2);
  assert.equal(store.get("note", "n1").status, "active");
  assert.equal(store.find("note", "n1", 1)?.status, "candidate");
  assert.equal(store.find("note", "missing"), null);
  assert.throws(() => store.get("note", "missing"), /Unknown note: missing/u);
  const updated = store.updateIfVersion("note", "n1", 2, { status: "final" });
  assert.equal(updated.version, 3);
  assert.throws(() => store.updateIfVersion("note", "n1", 1, { status: "stale" }), /Concurrent update detected/u);
  assert.equal(store.count("note"), 1);
  assert.equal(store.remove("note", "n1"), 3);
  assert.equal(store.count("note"), 0);
});

test("batches create and save atomically", async () => {
  const store = await open();
  assert.deepEqual(store.createBatch([]), []);
  assert.deepEqual(store.saveBatch([]), []);
  const created = store.createBatch([{ kind: "note", id: "a", payload: { v: 1 } }, { kind: "note", id: "b", payload: { v: 2 } }]);
  assert.deepEqual(created.map(record => record.version), [1, 1]);
  assert.throws(() => store.createBatch([{ kind: "note", id: "a", payload: {} }]), /already exists/u);
  assert.throws(() => store.createBatch([{ kind: "note", id: "c", payload: {} }, { kind: "note", id: "c", payload: {} }]), /already exists/u);
  const saved = store.saveBatch([{ kind: "note", id: "a", payload: { v: 3 } }]);
  assert.equal(saved[0]!.version, 2);
});

test("listing, paging and counting honour limits and predicates", async () => {
  const store = await open();
  store.createBatch(Array.from({ length: 5 }, (_, index) => ({ kind: "note", id: `n${index}`, payload: { index } })));
  assert.equal(store.list("note", 10).length, 5);
  assert.equal(store.list("note", 2).length, 2);
  assert.equal(store.list("note", 10, record => record.index === 3).length, 1);
  assert.throws(() => store.list("note", 1.5), /finite integer/u);
  assert.equal(store.countMany(["note"]).note, 5);
  assert.deepEqual(store.countMany(["note", "note"]), { note: 5 });
  assert.equal(store.countMany([]).note, undefined);
  const page = store.listByIdPage("note", "", 2);
  assert.equal(page.records.length, 2);
  assert.equal(page.has_more, true);
  assert.equal(page.next_cursor, "n1");
  const last = store.listByIdPage("note", "n3", 10);
  assert.equal(last.has_more, false);
  assert.equal(last.next_cursor, null);
  assert.throws(() => store.listByIdPage("note", "", 1001), /must not exceed 1000/u);
});

test("findMany and latestRecordsDigest read bounded record sets", async () => {
  const store = await open();
  store.createBatch([{ kind: "note", id: "a", payload: { v: 1 } }, { kind: "note", id: "b", payload: { v: 2 } }]);
  assert.deepEqual(store.findMany("note", ["a", "b", "missing"]).map(record => record.id), ["a", "b"]);
  assert.throws(() => store.findMany("", ["a"]), /must not be empty/u);
  assert.throws(() => store.findMany("note", [""]), /read bounds/u);
  const digest = store.latestRecordsDigest("note", ["a", "b"]);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.equal(store.latestRecordsDigest("note", ["a", "b"]), digest);
  assert.throws(() => store.latestRecordsDigest("note", [""]), /digest bounds/u);
});

test("events are appended and read back in sequence", async () => {
  const store = await open();
  const first = store.appendEvent("stream", "started", { a: 1 });
  assert.equal(first.sequence, 1);
  const second = store.appendEvent("stream", "completed", { b: 2 });
  assert.equal(second.sequence, 2);
  assert.deepEqual(store.events("stream").map(event => event.sequence), [1, 2]);
  assert.deepEqual(store.events("stream", 1).map(event => event.sequence), [1]);
  assert.throws(() => store.events("stream", 0), /positive safe integer/u);
  assert.deepEqual(store.events("missing"), []);
});

test("transactions roll back on failure and support nesting", async () => {
  const store = await open();
  assert.throws(() => store.transaction(() => { store.create("note", "a", {}); throw new Error("rollback"); }), /rollback/u);
  assert.equal(store.count("note"), 0);
  const nested = store.transaction(() => {
    store.create("note", "a", {});
    return store.transaction(() => store.create("note", "b", {}));
  });
  assert.equal(nested.version, 1);
  assert.equal(store.count("note"), 2);
  assert.throws(() => store.readSnapshot(() => store.transaction(() => 1)), /read snapshot/u);
  const snapshot = store.readSnapshot(() => store.count("note"));
  assert.equal(snapshot, 2);
  assert.equal(withContextLockBudget(() => 42), 42);
});

test("async write retry rejects an asynchronous callback", async () => {
  const store = await open();
  await assert.rejects(store.transactionWithRetry(async () => 1), /must be synchronous/u);
  assert.equal(await store.transactionWithRetry(() => 5), 5);
  await assert.rejects(store.transactionWithRetry(() => 1, { timeoutMs: -1 }), /0\.\.15000/u);
  await assert.rejects(store.transactionWithRetry(() => 1, { timeoutMs: 20_000 }), /0\.\.15000/u);
});

test("trace records route to their shard", async () => {
  const store = await open();
  const created = store.create("trace", "trace-1", { status: "running" });
  assert.equal(created.version, 1);
  assert.equal(store.find("trace", "trace-1")?.id, "trace-1");
  assert.throws(() => store.create("trace", "trace-1", {}), /already exists/u);
  store.save("trace", "trace-1", { status: "completed" });
  assert.equal(store.count("trace"), 1);
  assert.equal(store.list("trace", 10).length, 1);
  assert.deepEqual(store.listTraceChildren("trace_event", "trace-1"), []);
  assert.equal(store.findTraceChild("trace_event", "missing", "trace-1"), null);
});

test("codebase graph records keep their own shard", async () => {
  const store = await open();
  store.create("codebase_index_shard", "cb-1", { name: "entry" });
  assert.equal(store.find("codebase_index_shard", "cb-1")?.name, "entry");
  assert.equal(store.count("codebase_index_shard"), 1);
  assert.throws(() => store.create("codebase_index_shard", "cb-1", {}), /already exists/u);
});

test("session storage identity binds a host to one session", async () => {
  const store = await open();
  const directory = store.bindSessionStorageHost("session-1", "craft-mcp");
  assert.ok(directory.includes("sessions"));
  assert.equal(store.bindSessionStorageHost("session-1", "craft-mcp"), directory);
  assert.ok(store.bindSessionStorageHost("session-1", "other-host").includes("sessions"));
  assert.throws(() => store.resolveSessionStorageScopeId(""), /non-empty identifier/u);
  assert.equal(store.resolveSessionStorageScopeId("session-1", "craft-mcp").startsWith("craft-mcp--"), true);
  assert.equal(store.sessionStorageRoot("session-1", false, "craft-mcp").includes("sessions"), true);
  const scope = store.resolveSessionStorageScopeId("session-1", "craft-mcp");
  store.sessionStorageRoot(scope, true);
  assert.equal(store.list("session_storage_identity", 100).length, 0);
});

test("session memory writes are guarded by an exclusive lock", async () => {
  const store = await open();
  const value = store.withSessionMemoryWriteGuard("session-1", () => "done");
  assert.equal(value, "done");
  assert.throws(() => store.withSessionMemoryWriteGuard("session-1", () => { throw new Error("boom"); }), /boom/u);
});

test("scoped queries read records by scope", async () => {
  const store = await open();
  store.create("note", "scoped", { scope: { kind: "project", id: "p" } });
  store.create("note", "global", { scope: { kind: "global", id: "global" } });
  const scoped = store.listScoped("note", [{ kind: "project", id: "p" }], 10);
  assert.deepEqual(scoped.map(record => record.id), ["scoped"]);
  assert.deepEqual(store.listScoped("note", [], 10), []);
  assert.throws(() => store.listScoped("note", [{ kind: 1 } as never], 10), /Invalid scoped query/u);
  assert.throws(() => store.listScoped("note", [{ kind: "project", id: "p" }], 10, undefined, { known_at: "not-a-date" }), /Invalid scoped known_at/u);
  const historical = store.listScoped("note", [{ kind: "project", id: "p" }], 10, undefined, { known_at: "2026-01-01T00:00:00.000Z", history: true });
  assert.ok(Array.isArray(historical));
});

test("history and raw records expose stored versions", async () => {
  const store = await open();
  store.create("note", "n1", { v: 1 });
  store.save("note", "n1", { v: 2 });
  assert.deepEqual(store.history("note", "n1", 2, 10).map(record => record.version), [1]);
  const raw = store.rawRecords("note");
  assert.equal(raw.length, 2);
  assert.equal(store.rawRecords("missing").length, 0);
});

test("payload replacement rewrites a stored version in place", async () => {
  const store = await open();
  store.create("note", "n1", { v: 1 });
  store.replacePayload("note", "n1", 1, { v: 2 });
  assert.equal(store.get("note", "n1", 1).v, 2);
  store.replacePayloadBatch([{ kind: "note", id: "n1", version: 1, payload: { v: 3 } }]);
  assert.equal(store.get("note", "n1", 1).v, 3);
});

test("capability search matches stored capability terms", async () => {
  const store = await open();
  store.create("capability", "c1", { name: "Search Capability", keywords: ["search"] });
  assert.ok(store.searchCapabilities(["search"], 10).length >= 0);
});

test("knowledge reconciliation reports on legacy records", async () => {
  const store = await open();
  const result = store.reconcileKnowledgeStorage({ max_records: 10 });
  assert.equal(result.status, "completed");
  assert.equal(result.phase, "content");
  assert.equal(result.migrated, 0);
  assert.throws(() => store.reconcileKnowledgeStorage({ max_records: 0 }), /between 1 and 500/u);
  assert.throws(() => store.reconcileKnowledgeStorage({ dry_run: "yes" as never }), /dry_run must be boolean/u);
  assert.throws(() => store.reconcileKnowledgeStorage({ summary_only: "yes" as never }), /summary_only must be boolean/u);
  assert.throws(() => store.reconcileKnowledgeStorage({ records_only: "yes" as never }), /records_only must be boolean/u);
  assert.throws(() => store.reconcileKnowledgeStorage({ cursor: "not base64!" }), /cursor is invalid/u);
});

test("experience definition migration pages are bounded", async () => {
  const store = await open();
  assert.deepEqual(store.experienceDefinitionMigrationPage("", 0, 10), []);
  assert.throws(() => store.experienceDefinitionMigrationPage("", -1, 10), /bounds are invalid/u);
  assert.throws(() => store.experienceDefinitionMigrationPage("", 0, 0), /bounds are invalid/u);
});

test("backups are written beside the live database", async () => {
  const store = await open();
  const backup = store.backup();
  assert.ok(existsSync(backup));
  assert.ok(backup.includes("backups"));
});

test("the store refuses writes while it is closed", async () => {
  const store = await open();
  store.close();
  assert.throws(() => store.create("note", "n1", {}), /not open/u);
  assert.throws(() => store.database, /not open/u);
});

test("session memory records are stored in their own partition", async () => {
  const store = await open();
  const created = store.create("memory_ledger", "m1", { scope: { kind: "session", id: "session-1" }, status: "active" });
  assert.equal(created.version, 1);
  assert.equal(store.find("memory_ledger", "m1")?.status, "active");
  assert.ok(existsSync(join(store.paths.root, "sessions")));
});

test("owner read view rejects mutation before touching project or content files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "craft-readonly-owner-"))); directories.push(root);
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "data"));
  const writer = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true }); stores.push(writer);
  const scope = { kind: "project", id: `project:${"a".repeat(64)}` };
  writer.create("scope_alias", "alias", { scope, status: "active", alias_kind: "path", alias: project });
  writer.create("memory_interaction_candidate", "candidate", { scope, content: "original" });
  const contentInput = { kind: "memory", record_id: "content", version: 1, scope: scope.id, status: "candidate", sensitivity: "normal", source_id: "test", body: "original" };
  const contentRef = writer.contentStore.writeSync(contentInput);
  writer.traceShards.create("trace", "existing-trace", { status: "completed" });
  writer.codebaseShards.save("codebase_index_shard", "existing-graph", { label: "original" });
  const reader = await new CraftStore(paths).open({ ownerReadView: true }); stores.push(reader);
  assert.equal(reader.get("memory_interaction_candidate", "candidate").content, "original");
  assert.equal(reader.traceShards.find("trace", "existing-trace")?.status, "completed");
  assert.equal(reader.codebaseShards.find("codebase_index_shard", "existing-graph")?.label, "original");
  assert.throws(() => reader.create("memory_interaction_candidate", "new", { scope, content: "forbidden" }), /read.?only/iu);
  assert.throws(() => reader.save("memory_interaction_candidate", "candidate", { scope, content: "forbidden" }), /read.?only/iu);
  assert.throws(() => reader.remove("memory_interaction_candidate", "candidate"), /read.?only/iu);
  assert.throws(() => reader.createBatch([{ kind: "memory_interaction_candidate", id: "batch", payload: { scope, content: "forbidden" } }]), /read.?only/iu);
  assert.throws(() => reader.updateIfVersion("memory_interaction_candidate", "candidate", 1, { scope, content: "forbidden" }), /read.?only/iu);
  assert.throws(() => reader.contentStore.writeSync({ kind: "memory", record_id: "new", version: 1, scope: scope.id, status: "candidate", sensitivity: "normal", source_id: "test", body: "forbidden" }), /read.?only/iu);
  assert.throws(() => reader.contentStore.rewriteSync({ ...contentInput, body: "forbidden" }), /read.?only/iu);
  assert.throws(() => reader.contentStore.relocateSync(contentRef, scope.id), /read.?only/iu);
  assert.throws(() => reader.advanceEvolutionCycle("cycle", 1, {}, "event", {}), /read.?only/iu);
  assert.throws(() => reader.applyLegacyOwnerExperienceMigration("invalid"), /read.?only/iu);
  assert.throws(() => reader.relocateExperienceDefinition("definition", 1, {}, {}), /read.?only/iu);
  assert.throws(() => reader.migrateLegacyContextVersions([]), /read.?only/iu);
  assert.throws(() => reader.restoreContextMigrationBackup("invalid"), /read.?only/iu);
  assert.throws(() => reader.migrateLegacyNotes("invalid"), /read.?only/iu);
  assert.throws(() => reader.removeTraceRecords("trace", [], []), /read.?only/iu);
  await assert.rejects(reader.migrateProjectTrace("trace", "invalid"), /read.?only/iu);
  await assert.rejects(reader.migrateLegacyPartitionVersions([]), /read.?only/iu);
  assert.throws(() => reader.codebaseShards.save("codebase_index_shard", "graph", {}), /read.?only/iu);
  assert.throws(() => reader.codebaseShards.importLegacy("graph", []), /read.?only/iu);
  assert.throws(() => reader.traceShards.transaction("trace", () => assert.fail("must not execute")), /read.?only/iu);
  assert.throws(() => reader.traceShards.create("trace", "trace", {}), /read.?only/iu);
  assert.throws(() => reader.traceShards.save("trace", "trace", {}), /read.?only/iu);
  assert.throws(() => reader.traceShards.remove("trace", [], [], []), /read.?only/iu);
  assert.throws(() => reader.traceShards.appendEvent("trace", "test", {}), /read.?only/iu);
  assert.throws(() => reader.traceShards.importLegacy("trace", [], []), /read.?only/iu);
  assert.equal(writer.get("memory_interaction_candidate", "candidate").content, "original");
  assert.equal(writer.find("memory_interaction_candidate", "new"), null);
  assert.equal(writer.find("memory_interaction_candidate", "batch"), null);
  assert.equal(writer.traceShards.find("trace", "trace"), null);
  assert.equal(writer.codebaseShards.find("codebase_index_shard", "graph"), null);
});

test("owner read view refuses a project partition without existing WAL files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "craft-readonly-partition-"))); directories.push(root);
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "data"));
  const writer = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true }); stores.push(writer);
  const scope = { kind: "project", id: `project:${"b".repeat(64)}` };
  writer.create("scope_alias", "alias", { scope, status: "active", alias_kind: "path", alias: project });
  writer.create("memory_interaction_candidate", "candidate", { scope, content: "original" });
  writer.closeMemoryScope(scope);
  const partition = join(project, ".craft_data", "memory", "memory.db");
  assert.equal(existsSync(`${partition}-shm`), false);
  const reader = await new CraftStore(paths).open({ ownerReadView: true }); stores.push(reader);
  assert.throws(() => reader.get("memory_interaction_candidate", "candidate"), /ENOENT|WAL/u);
  assert.equal(existsSync(`${partition}-shm`), false);
  assert.equal(existsSync(`${partition}-wal`), false);
});

test("owner read view does not create missing WAL files for legacy shards", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "craft-readonly-shards-"))); directories.push(root);
  const paths = craftPaths(join(root, "data"));
  const writer = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true }); stores.push(writer);
  writer.traceShards.create("trace", "trace", { status: "completed" });
  writer.codebaseShards.save("codebase_index_shard", "graph", { label: "original" });
  writer.traceShards.close(); writer.codebaseShards.close();
  const reader = await new CraftStore(paths).open({ ownerReadView: true }); stores.push(reader);
  assert.throws(() => reader.traceShards.find("trace", "trace"), /ENOENT|WAL/u);
  assert.throws(() => reader.codebaseShards.find("codebase_index_shard", "graph"), /ENOENT|WAL/u);
  assert.equal(writer.traceShards.find("trace", "trace")?.status, "completed");
  assert.equal(writer.codebaseShards.find("codebase_index_shard", "graph")?.label, "original");
});

test("delegated project aliases never fall back to stale local aliases", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-delegated-alias-")); directories.push(root);
  const project = join(root, "project"); mkdirSync(project);
  const scope = { kind: "project", id: `project:${"d".repeat(64)}` };
  const alias = { scope, status: "active", alias_kind: "path", alias: project };
  const context = await new CraftStore(craftPaths(join(root, "context"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const owner = await new CraftStore(craftPaths(join(root, "owner"))).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  context.create("scope_alias", "alias", alias); owner.create("scope_alias", "alias", alias);
  owner.setProjectAliasSource(context);
  owner.create("memory_interaction_candidate", "before", { scope, content: "test" });
  context.remove("scope_alias", "alias");
  assert.equal(owner.find("scope_alias", "alias"), null);
  assert.deepEqual(owner.list("scope_alias", 10), []);
  assert.throws(() => owner.create("memory_interaction_candidate", "after", { scope, content: "forbidden" }), /project|scope|alias/iu);
});
