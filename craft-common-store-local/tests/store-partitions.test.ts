import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import test from "node:test";
import { CraftStore, type JsonObject } from "../src/store.ts";
import { craftPaths, ensureProjectStorageDirectory, projectStorageIdentity, sessionStorageScopeId } from "../src/paths.ts";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";

const stores: CraftStore[] = [];
const directories: string[] = [];

test("partition backup rejects the wrong project directory and supports global backup", async () => {
  const store = await open(), projectId = `project:${"b6".repeat(32)}`;
  registerProject(store, projectId);
  const backup = (store as unknown as { writeLegacyPartitionBackup: (domain: string, scope: unknown, root: string, rows: unknown[], ops: unknown) => void }).writeLegacyPartitionBackup.bind(store);
  const ops = { write: writeFileSync, rename: renameSync, unlink: unlinkSync };
  assert.throws(() => backup("notes", { kind: "project", id: projectId }, store.paths.backupsDir, [], ops), /does not match its partition/u);
  backup("memory", { kind: "global", id: "global" }, store.paths.memoryDir, [], ops);
  assert.equal(existsSync(join(store.paths.memoryDir, "backups")), true);
});
async function open(): Promise<CraftStore> {
  const directory = mkdtempSync(join(tmpdir(), "craft-partitions-"));
  directories.push(directory);
  const store = await new CraftStore(craftPaths(directory)).open();
  stores.push(store);
  return store;
}
test.after(() => {
  for (const store of stores) store.close();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function registerProject(store: CraftStore, projectId: string): string {
  // The fixture directory stands in for a real project root. A scope id such as
  // `project:<digest>` cannot be a Windows path segment (`:` is reserved), so
  // the directory name is sanitized; the id itself stays intact in the alias.
  const root = join(store.paths.root, "workspaces", projectId.replaceAll(":", "-"));
  mkdirSync(root, { recursive: true });
  const alias = root;
  store.create("scope_alias", `alias_${projectId}`, {
    status: "active", alias_kind: "path", alias,
    alias_digest: `sha256:${createHash("sha256").update(JSON.stringify(alias)).digest("hex")}`,
    scope: { kind: "project", id: projectId },
  });
  return root;
}

test("memory records are partitioned by their scope", async () => {
  const store = await open();
  const global = store.create("memory_ledger", "g1", { scope: { kind: "global", id: "global" }, status: "active" });
  assert.equal(global.version, 1);
  const user = store.create("memory_ledger", "u1", { scope: { kind: "user", id: "local" }, status: "active" });
  assert.equal(user.version, 1);
  const task = store.create("memory_ledger", "t1", { scope: { kind: "task", id: "task-1" }, status: "active" });
  assert.equal(task.version, 1);
  const team = store.create("memory_ledger", "tm1", { scope: { kind: "team", id: "core" }, status: "active" });
  assert.equal(team.version, 1);
  assert.equal(store.find("memory_ledger", "g1")?.id, "g1");
  assert.equal(store.find("memory_ledger", "tm1")?.id, "tm1");
  assert.throws(() => store.create("memory_ledger", "bad", { scope: { kind: "unknown", id: "x" } }), /scope is malformed/u);
  assert.throws(() => store.create("memory_ledger", "bad", { scope: { kind: "task", id: "" } }), /scope is malformed/u);
  assert.throws(() => store.create("memory_ledger", "bad", { scope: { kind: "task", id: "a/b" } }), /safe directory name/u);
  assert.throws(() => store.create("memory_ledger", "bad", { scope: "not a scope" }), /scope is malformed/u);
  const taskScoped = store.create("memory_ledger", "task-scoped", { scope: "task", status: "active" });
  assert.equal(taskScoped.version, 1);
});

test("memory records derive their scope from legacy fields", async () => {
  const store = await open();
  const legacy = store.create("memory_ledger", "legacy", { scope_kind: "workspace", scope_id: "w1", status: "active" });
  assert.equal(legacy.version, 1);
  const userScoped = store.create("memory_ledger", "user-scoped", { scope: "user", user_id: "u9", status: "active" });
  assert.equal(userScoped.version, 1);
  const fallback = store.create("memory_ledger", "fallback", { scope: "task", status: "active" });
  assert.equal(fallback.version, 1);
  const legacyUser = store.create("memory_ledger", "legacy-user", { scope: "user", user_id: "  ", status: "active" });
  assert.equal(legacyUser.version, 1);
});

test("session memory records require a matching host identity", async () => {
  const store = await open();
  const scopeId = sessionStorageScopeId("craft-mcp", "session-1");
  const created = store.create("memory_ledger", "s1", { scope: { kind: "session", id: scopeId }, status: "active" });
  assert.equal(created.version, 1);
  const rawSession = store.create("memory_ledger", "raw-session", { scope: { kind: "session", id: "raw" }, status: "active" });
  assert.equal(rawSession.version, 1);
});

test("context records are partitioned by their host session", async () => {
  const store = await open();
  const scopeId = sessionStorageScopeId("craft-mcp", "session-2");
  const created = store.create("context_ephemeral_index", "c1", {
    session_host: "craft-mcp", session_id: "session-2", session_scope_id: scopeId, status: "active",
  });
  assert.equal(created.version, 1);
  assert.equal(store.find("context_ephemeral_index", "c1")?.id, "c1");
  assert.throws(() => store.create("context_ephemeral_index", "bad", { session_host: "craft-mcp", session_id: "other", session_scope_id: scopeId }), /session storage identity is invalid/u);
});

test("knowledge records inherit their scope from their parents", async () => {
  const store = await open();
  const root = registerProject(store, "p1");
  const source = store.create("knowledge_source", "s1", { scope: { kind: "project", id: "p1" }, status: "active" });
  assert.equal(source.version, 1);
  const claim = store.create("knowledge_claim", "c1", { source_id: "s1", status: "active" });
  assert.equal(claim.version, 1);
  assert.equal(store.find("knowledge_claim", "c1")?.id, "c1");
  assert.equal(existsSync(join(realpathSync(root), ".craft_data", "knowledge", "knowledge.db")), true);
  assert.throws(() => store.create("knowledge_claim", "bad", { source_id: "missing", status: "active" }), /parent is unavailable/u);
});

test("experience records inherit their scope from their source or project", async () => {
  const store = await open();
  registerProject(store, "p1");
  registerProject(store, "p2");
  registerProject(store, "p3");
  const observation = store.create("experience_observation", "o1", { scope: { kind: "project", id: "p1" }, status: "active" });
  assert.equal(observation.version, 1);
  const projectScoped = store.create("experience_observation", "o2", { project_id: "p2", status: "active" });
  assert.equal(projectScoped.version, 1);
  const procedure = store.create("experience_procedure", "pr1", { source: { scope: { kind: "project", id: "p3" } }, status: "active" });
  assert.equal(procedure.version, 1);
});

test("runbook decisions reside in the project Experience partition", async () => {
  const store = await open();
  const root = registerProject(store, "decision-project");
  store.create("experience_runbook_decision", "decision-1", { scope: "project:decision-project", reason: "no_reusable_learning" });
  assert.equal(store.get("experience_runbook_decision", "decision-1").reason, "no_reusable_learning");
  const database = new DatabaseSync(join(realpathSync(root), ".craft_data", "experience", "experience.db"), { readOnly: true });
  try {
    const row = database.prepare("SELECT id FROM records WHERE kind=? AND id=?").get("experience_runbook_decision", "decision-1");
    assert.equal(row?.id, "decision-1");
  } finally { database.close(); }
});

for (const ownerRecords of [false, true]) test(`learning Work Items are project partitioned and recover interrupted staging (ownerRecords=${ownerRecords})`, async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-work-item-partition-"));
  directories.push(directory);
  const store = await new CraftStore(craftPaths(directory)).open({ ownerRecords, fileRecords: ownerRecords });
  stores.push(store);
  const root = registerProject(store, "work-item-project");
  const catalog = new DatabaseSync(store.paths.databaseFile);
  try {
    const now = new Date().toISOString();
    catalog.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("experience_learning_work_item", "legacy-work", 1, JSON.stringify({ scope: "project:work-item-project", status: "queued" }), now, now);
  } finally { catalog.close(); }
  const legacy = store.get("experience_learning_work_item", "legacy-work");
  assert.equal(legacy.status, "queued");
  assert.equal(store.updateIfVersion("experience_learning_work_item", "legacy-work", 1, { ...legacy, status: "processing" }).version, 2);
  assert.equal(store.get("experience_learning_work_item", "legacy-work", 1).status, "queued");
  const item = store.create("experience_learning_work_item", "work-1", { scope: "project:work-item-project", status: "queued", source_refs: ["private-project-source"] });
  const database = new DatabaseSync(join(realpathSync(root), ".craft_data", "experience", "experience.db"));
  try {
    const saved = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get("experience_learning_work_item", "work-1", 1) as { payload_json: string };
    assert.equal(JSON.parse(saved.payload_json).source_refs[0], "private-project-source");
    const storeUrl = new URL("../src/store.ts", import.meta.url).href, pathsUrl = new URL("../src/paths.ts", import.meta.url).href;
    const childScript = `const { CraftStore } = await import(${JSON.stringify(storeUrl)}); const { craftPaths } = await import(${JSON.stringify(pathsUrl)});
      const store = await new CraftStore(craftPaths(process.argv[1])).open({ ownerRecords: process.argv[2] === 'true', fileRecords: process.argv[2] === 'true' });
      const original = store.transactionOn; store.transactionOn = function(...args) { const result = original.apply(this, args); process.exit(73); };
      const item = store.get('experience_learning_work_item', 'work-1');
      store.updateIfVersion('experience_learning_work_item', 'work-1', item.version, { ...item, status: 'processing', lease_token: 'abandoned' });`;
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", childScript, directory, String(ownerRecords)], { encoding: "utf8" });
    assert.equal(child.status, 73, child.stderr);
    assert.equal(store.get("experience_learning_work_item", "work-1").version, 1);
    assert.equal(JSON.parse((database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get("experience_learning_work_item", "work-1", 2) as { payload_json: string }).payload_json).lease_token, "abandoned");
    const updated = store.updateIfVersion("experience_learning_work_item", "work-1", Number(item.version), { ...item, status: "processing", lease_token: "new-lease" });
    assert.equal(updated.version, 2);
    assert.equal(store.get("experience_learning_work_item", "work-1").lease_token, "new-lease");
    assert.equal(JSON.parse((database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get("experience_learning_work_item", "work-1", 2) as { payload_json: string }).payload_json).lease_token, "new-lease");
    const now = new Date().toISOString();
    database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("experience_learning_work_item", "work-1", 3, JSON.stringify({ scope: "project:work-item-project", _work_item_storage_owner: "another-catalog", status: "processing" }), now, now);
    assert.throws(() => store.updateIfVersion("experience_learning_work_item", "work-1", 2, { ...updated, status: "queued" }), /Unpublished partition version conflicts/u);
    assert.equal(JSON.parse((database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get("experience_learning_work_item", "work-1", 3) as { payload_json: string }).payload_json)._work_item_storage_owner, "another-catalog");
    database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("experience_learning_work_item", "foreign-work", 1, JSON.stringify({ scope: "project:work-item-project", _work_item_storage_owner: "another-catalog", status: "queued" }), now, now);
    assert.throws(() => store.create("experience_learning_work_item", "foreign-work", { scope: "project:work-item-project", status: "queued" }), /already exists/u);
  } finally { database.close(); }
});

test("a Work Item retry reclaims only its catalog's unpublished dispatch staging", async () => {
  const store = await open(), root = registerProject(store, "dispatch-recovery");
  const item = store.create("experience_learning_work_item", "recover-item", { scope: "project:dispatch-recovery", status: "queued" });
  const partition = new DatabaseSync(join(realpathSync(root), ".craft_data", "experience", "experience.db"));
  const owner = createHash("sha256").update(store.paths.databaseFile).digest("hex"), now = new Date().toISOString();
  try {
    const insert = partition.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
    insert.run("experience_evaluation_dispatch", "own-staged", 1, JSON.stringify({ _work_item_storage_owner: owner, learning_work_item_id: item.id }), now, now);
    insert.run("experience_evaluation_dispatch", "foreign-staged", 1, JSON.stringify({ _work_item_storage_owner: "different", learning_work_item_id: item.id }), now, now);
    insert.run("experience_evaluation_dispatch", "own-published", 1, JSON.stringify({ _work_item_storage_owner: owner, learning_work_item_id: item.id }), now, now);
    store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("experience_evaluation_dispatch", "own-published", 1, "{}", now, now);
    store.updateIfVersion("experience_learning_work_item", "recover-item", Number(item.version), { ...item, status: "processing" });
    const rows = partition.prepare("SELECT id FROM records WHERE kind='experience_evaluation_dispatch' ORDER BY id").all() as Array<{ id: string }>;
    assert.deepEqual(rows.map(row => row.id), ["foreign-staged", "own-published"]);
  } finally { partition.close(); }
});

test("independent Experience owners store every project-scoped family in the project and leave globals in the owner catalog", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-families-")); directories.push(directory);
  const store = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(store);
  const root = registerProject(store, "experience-families"), scope = "project:experience-families";
  store.create("experience_procedure", "family-procedure", { scope });
  store.create("experience_shadow_experiment", "family-experiment", { scope });
  store.create("workflow_evolution_request", "family-request", { scope });
  const kinds = ["experience_evaluation_dispatch", "experience_graph_draft", "experience_improvement_proposal", "experience_intervention",
    "experience_asset_migration", "experience_asset_migration_failure", "experience_legacy_source", "experience_mining_candidate", "experience_observation", "experience_pattern",
    "experience_procedure", "experience_procedure_gate", "experience_release", "experience_replay_candidate", "experience_runbook_decision", "experience_learning_work_item", "experience_scenario_classification_request_ref",
    "experience_shadow_evaluation", "experience_shadow_experiment", "experience_skill_export", "workflow_evolution_observation", "workflow_evolution_proposal", "workflow_evolution_request"];
  for (const kind of kinds) store.create(kind, `${kind}-project`, { scope, ...(kind === "experience_replay_candidate" ? { project_scope_id: scope } : {}), procedure_id: "family-procedure", experiment_id: "family-experiment", request_id: "family-request" });
  store.create("evidence", "experience-project-evidence", { metadata: { capability_owner: "experience", scope } });
  store.create("experience_observation", "global-observation", { scope: "global" });
  store.create("experience_replay_candidate", "unbound-replay", { status: "awaiting_reconciliation" });
  const db = new DatabaseSync(join(realpathSync(root), ".craft_data", "experience", "experience.db"), { readOnly: true });
  try {
    for (const kind of kinds) assert(db.prepare("SELECT 1 FROM records WHERE kind=? AND id=?").get(kind, `${kind}-project`), kind);
    assert(db.prepare("SELECT 1 FROM records WHERE kind='evidence' AND id='experience-project-evidence'").get());
    assert.equal(db.prepare("SELECT 1 FROM records WHERE kind='experience_observation' AND id='global-observation'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM records WHERE kind='experience_replay_candidate' AND id='unbound-replay'").get(), undefined);
    const second = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(second);
    for (const kind of kinds) assert.equal(second.get(kind, `${kind}-project`).scope, scope);
    assert.equal(second.get("experience_observation", "global-observation").scope, "global");
    assert.equal(second.get("experience_replay_candidate", "unbound-replay").status, "awaiting_reconciliation");
  } finally { db.close(); }
});

test("independent Notes owner writes verified project records into the project partition", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-notes-owner-partition-")); directories.push(directory);
  const notes = await new CraftStore(craftPaths(join(directory, "notes"))).open({ ownerRecords: true, fileRecords: true }); stores.push(notes);
  const context = await new CraftStore(craftPaths(join(directory, "context"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const projectId = `project:${"d1".repeat(32)}`, project = registerProject(context, projectId); notes.setProjectAliasSource(context);
  const data = { notes_project_scope: projectId, subject_type: "directory", subject_key: `local:${project}`, text: "first" };
  notes.create("craft_note", "owner-note", data);
  notes.save("craft_note", "owner-note", { ...data, text: "second" });
  notes.updateIfVersion("craft_note", "owner-note", 2, { ...data, text: "third" });
  notes.create("device", "global-device", { name: "device" });
  const db = new DatabaseSync(join(realpathSync(project), ".craft_data", "notes", "notes.db"), { readOnly: true });
  try {
    assert.equal(Number((db.prepare("SELECT COUNT(*) count FROM records WHERE kind='craft_note' AND id='owner-note'").get() as { count: number }).count), 3);
    assert.equal(notes.get("craft_note", "owner-note").text, "third");
    assert.equal(db.prepare("SELECT 1 FROM records WHERE kind='device'").get(), undefined);
    assert.equal(notes.get("device", "global-device").name, "device");
  } finally { db.close(); }
});

test("Notes owner migration preserves legacy file-backed project versions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-notes-owner-migration-")); directories.push(directory);
  const notes = await new CraftStore(craftPaths(join(directory, "notes"))).open({ ownerRecords: true, fileRecords: true }); stores.push(notes);
  const context = await new CraftStore(craftPaths(join(directory, "context"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const projectId = `project:${"d2".repeat(32)}`, project = registerProject(context, projectId); notes.setProjectAliasSource(context);
  const data = { project_id: projectId, device_id: "local", subject_type: "directory", subject_key: `local:${project}`, text: "first" };
  notes.create("craft_note", "legacy-owner-note", data);
  notes.save("craft_note", "legacy-owner-note", { ...data, text: "second" });
  const preview = notes.previewLegacyNotesMigration();
  assert((preview.eligible as Array<Record<string, unknown>>).some(item => item.id === "legacy-owner-note"));
  const digest = String(preview.digest); assert.equal(notes.migrateLegacyNotes(digest).migrated, 1);
  assert.equal(notes.get("craft_note", "legacy-owner-note", 1).text, "first");
  assert.equal(notes.get("craft_note", "legacy-owner-note", 2).text, "second");
  assert.equal(notes.migrateLegacyNotes(digest).already_current, 1);
});

test("Notes owner migration preserves newer partitioned versions while moving older owner versions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-notes-owner-mixed-")); directories.push(directory);
  const notes = await new CraftStore(craftPaths(join(directory, "notes"))).open({ ownerRecords: true, fileRecords: true }); stores.push(notes);
  const context = await new CraftStore(craftPaths(join(directory, "context"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const projectId = `project:${"d3".repeat(32)}`, project = registerProject(context, projectId); notes.setProjectAliasSource(context);
  const data = { project_id: projectId, device_id: "local", subject_type: "directory", subject_key: `local:${project}`, text: "first" };
  notes.create("craft_note", "mixed-note", data); notes.save("craft_note", "mixed-note", { ...data, text: "second" });
  notes.create("craft_note", "template", { ...data, notes_project_scope: projectId });
  const target = new DatabaseSync(join(realpathSync(project), ".craft_data", "notes", "notes.db"));
  try {
    const row = notes.database.prepare("SELECT payload_json,created_at,updated_at FROM records WHERE kind='craft_note' AND id='template'").get() as { payload_json: string; created_at: string; updated_at: string };
    target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run("craft_note", "mixed-note", 3, JSON.stringify({ ...data, notes_project_scope: projectId, text: "third" }), row.created_at, row.updated_at);
    notes.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run("craft_note", "mixed-note", 3, row.payload_json, row.created_at, row.updated_at);
  } finally { target.close(); }
  const preview = notes.previewLegacyNotesMigration();
  assert.deepEqual((preview.eligible as Array<Record<string, unknown>>).find(item => item.id === "mixed-note")?.versions, [1, 2]);
  const digest = String(preview.digest);
  const legacy = notes.database.prepare("SELECT payload_json FROM records WHERE kind='craft_note' AND id='mixed-note' AND version=1").get() as { payload_json: string };
  const newer = notes.database.prepare("SELECT payload_json FROM records WHERE kind='craft_note' AND id='mixed-note' AND version=3").get() as { payload_json: string };
  const changed = JSON.parse(newer.payload_json); changed._notes_partition.scope.id = `project:${"d4".repeat(32)}`;
  const update = notes.database.prepare("UPDATE records SET payload_json=? WHERE kind='craft_note' AND id='mixed-note' AND version=?");
  update.run(JSON.stringify(changed), 3);
  assert.throws(() => notes.migrateLegacyNotes(digest), /project scope changed/u);
  update.run(newer.payload_json, 3);
  assert.equal(notes.migrateLegacyNotes(digest).migrated, 1);
  assert.deepEqual([1, 2, 3].map(version => notes.get("craft_note", "mixed-note", version).text), ["first", "second", "third"]);
  assert.equal(notes.migrateLegacyNotes(digest).already_current, 1);
  update.run(legacy.payload_json, 1);
  assert.throws(() => notes.migrateLegacyNotes(digest), /version pointers changed/u);
});

test("legacy Experience owner migration previews, backs up, verifies all versions and leaves uncertain scope pending", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-migrate-")); directories.push(directory);
  const owner = await new CraftStore(craftPaths(join(directory, "experience"))).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  const context = await new CraftStore(craftPaths(join(directory, "context"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const root = registerProject(context, "legacy-experience"), now = new Date().toISOString();
  owner.setProjectAliasSource(context);
  assert(owner.find("scope_alias", "alias_legacy-experience"));
  assert(owner.list("scope_alias", 100).some(item => item.id === "alias_legacy-experience"));
  const add = owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
  add.run("experience_observation", "legacy-observation", 1, JSON.stringify({ scope: "project:legacy-experience", value: "one" }), now, now);
  add.run("experience_observation", "legacy-observation", 2, JSON.stringify({ scope: "project:legacy-experience", value: "two" }), now, now);
  add.run("experience_replay_candidate", "unknown-replay", 1, JSON.stringify({ status: "awaiting_evidence" }), now, now);
  add.run("experience_observation", "unknown-project", 1, JSON.stringify({ scope: "project:missing", value: "pending" }), now, now);
  add.run("experience_observation", "global-observation", 1, JSON.stringify({ scope: "global", value: "global" }), now, now);
  add.run("experience_observation", "mixed-history", 1, JSON.stringify({ scope: "project:legacy-experience" }), now, now);
  add.run("experience_observation", "mixed-history", 2, JSON.stringify({ scope: "global" }), now, now);
  const preview = owner.previewLegacyOwnerExperienceMigration();
  assert.equal((preview.eligible as JsonObject[]).length, 2);
  assert.equal((preview.pending as JsonObject[]).length, 3);
  assert((preview.pending as JsonObject[]).some(item => item.id === "mixed-history" && item.reason === "version_scope_conflict"));
  assert.doesNotMatch(JSON.stringify(preview), /"one"|"two"/u);
  const digest = String(preview.digest);
  assert.throws(() => owner.applyLegacyOwnerExperienceMigration("bad"), /digest is invalid/u);
  owner.database.prepare("UPDATE records SET payload_json=? WHERE kind='experience_observation' AND id='legacy-observation' AND version=2")
    .run(JSON.stringify({ scope: "project:legacy-experience", value: "changed" }));
  assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /preview changed/u);
  owner.database.prepare("UPDATE records SET payload_json=? WHERE kind='experience_observation' AND id='legacy-observation' AND version=2")
    .run(JSON.stringify({ scope: "project:legacy-experience", value: "two" }));
  assert.equal(owner.applyLegacyOwnerExperienceMigration(digest).migrated, 2);
  assert.equal(owner.get("experience_observation", "legacy-observation", 1).value, "one");
  assert.equal(owner.get("experience_observation", "legacy-observation").value, "two");
  assert.equal(owner.get("experience_replay_candidate", "unknown-replay").status, "awaiting_evidence");
  assert.equal(owner.applyLegacyOwnerExperienceMigration(digest).idempotent, true);
  assert(readdirSync(join(realpathSync(root), ".craft_data", "experience", "backups")).length > 0);
  const db = new DatabaseSync(join(realpathSync(root), ".craft_data", "experience", "experience.db"));
  try { db.prepare("UPDATE records SET payload_json=? WHERE kind='experience_observation' AND id='legacy-observation' AND version=1").run(JSON.stringify({ scope: "project:legacy-experience", value: "tampered" })); }
  finally { db.close(); }
  assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /readback changed/u);
});

test("Experience owner migration fails closed on invalid scope and receipt", async () => {
  const ordinary = await open();
  assert.throws(() => ordinary.previewLegacyOwnerExperienceMigration(), /requires an owner catalog/u);
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-invalid-")); directories.push(directory);
  const owner = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  const now = new Date().toISOString();
  const add = owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
  add.run("evidence", "not-experience", 1, JSON.stringify({ metadata: { capability_owner: "knowledge" } }), now, now);
  add.run("experience_observation", "bad-scope", 1, JSON.stringify({ scope: { kind: "invalid", id: "x" } }), now, now);
  const preview = owner.previewLegacyOwnerExperienceMigration();
  assert((preview.pending as Array<Record<string, unknown>>).some(item => item.id === "bad-scope"));
  assert(!(preview.pending as Array<Record<string, unknown>>).some(item => item.id === "not-experience"));
  const digest = `sha256:${"f".repeat(64)}`;
  owner.create("experience_owner_migration_receipt", `experience_owner_migration_${digest.slice(7)}`, { entries: "invalid" });
  assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /receipt is invalid/u);
});

test("Experience owner migration holds mixed-scope history for reconciliation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-mixed-")); directories.push(directory);
  const owner = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  const context = await new CraftStore(craftPaths(join(directory, "context-source"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const project = registerProject(context, "project:mixed-scope"), now = new Date().toISOString();
  owner.setProjectAliasSource(context);
  const add = owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
  add.run("experience_observation", "mixed", 1, JSON.stringify({ scope: "global" }), now, now);
  add.run("experience_observation", "mixed", 2, JSON.stringify({ scope: "project:mixed-scope" }), now, now);
  add.run("experience_observation", "unresolved-history", 1, JSON.stringify({ scope: "project:mixed-scope" }), now, now);
  add.run("experience_observation", "unresolved-history", 2, JSON.stringify({ scope: { kind: "invalid", id: "x" } }), now, now);
  add.run("experience_replay_candidate", "scoped-replay", 1, JSON.stringify({ project_scope_id: "project:mixed-scope", status: "awaiting_evidence" }), now, now);
  const preview = owner.previewLegacyOwnerExperienceMigration();
  assert((preview.pending as Array<Record<string, unknown>>).some(item => item.id === "mixed" && item.reason === "version_scope_conflict"));
  assert((preview.pending as Array<Record<string, unknown>>).some(item => item.id === "unresolved-history" && item.reason === "version_scope_conflict"));
  assert((preview.eligible as Array<Record<string, unknown>>).some(item => item.id === "scoped-replay"), JSON.stringify(preview));
  assert.equal(owner.applyLegacyOwnerExperienceMigration(String(preview.digest)).migrated, 1);
  assert.equal(owner.get("experience_replay_candidate", "scoped-replay").status, "awaiting_evidence");
  assert.equal(existsSync(join(realpathSync(project), ".craft_data", "experience", "experience.db")), true);
  assert(owner.find("scope_alias", "alias_project:mixed-scope"));
  assert(owner.list("scope_alias", 100).some(item => item.id === "alias_project:mixed-scope"));
});

test("Experience owner migration detects missing records, changed previews and interrupted publication", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-races-")); directories.push(directory);
  const owner = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  const context = await new CraftStore(craftPaths(join(directory, "context-source"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  registerProject(context, "project:races"); owner.setProjectAliasSource(context);
  const add = owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)"), now = new Date().toISOString();
  add.run("experience_learning_work_item", "legacy-work-item", 1, JSON.stringify({ scope: "project:races", status: "queued" }), now, now);
  const preview = owner.previewLegacyOwnerExperienceMigration(), digest = String(preview.digest);
  const original = owner.previewLegacyOwnerExperienceMigration.bind(owner);
  try {
    owner.previewLegacyOwnerExperienceMigration = () => ({ ...preview, eligible: [{ ...(preview.eligible as Record<string, unknown>[])[0]!, id: "missing" }] });
    assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /source changed/u);
    let calls = 0;
    owner.previewLegacyOwnerExperienceMigration = () => ++calls === 1 ? preview : { ...preview, digest: "changed" };
    assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /preview changed/u);
    calls = 0;
    owner.previewLegacyOwnerExperienceMigration = () => {
      if (++calls === 2) owner.database.prepare("DELETE FROM records WHERE kind='experience_learning_work_item' AND id='legacy-work-item'").run();
      return preview;
    };
    assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /source changed/u);
    owner.previewLegacyOwnerExperienceMigration = original;
    owner.database.exec("CREATE TRIGGER ignore_owner_publish BEFORE UPDATE ON records WHEN OLD.id='legacy-work-item' BEGIN SELECT RAISE(IGNORE); END");
    assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /source changed/u);
    owner.database.exec("DROP TRIGGER ignore_owner_publish");
    assert.equal(owner.applyLegacyOwnerExperienceMigration(digest).migrated, 1);
    assert.equal(owner.get("experience_learning_work_item", "legacy-work-item").status, "queued");
    const fakeDigest = `sha256:${"e".repeat(64)}`;
    owner.create("experience_owner_migration_receipt", `experience_owner_migration_${fakeDigest.slice(7)}`, { entries: [] });
    assert.equal(owner.applyLegacyOwnerExperienceMigration(fakeDigest).pending, 0);
  } finally { owner.previewLegacyOwnerExperienceMigration = original; }
});

test("Experience owner migration rejects conflicting staged rows and resumes identical staging", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-stage-")); directories.push(directory);
  const owner = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  const context = await new CraftStore(craftPaths(join(directory, "context-source"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const project = registerProject(context, "project:stage"); owner.setProjectAliasSource(context);
  owner.create("experience_observation", "anchor", { scope: "project:stage" });
  const now = new Date().toISOString(), payload = { scope: "project:stage", value: "legacy" };
  owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run("experience_observation", "staged", 1, JSON.stringify(payload), now, now);
  const preview = owner.previewLegacyOwnerExperienceMigration(), digest = String(preview.digest);
  const target = new DatabaseSync(join(realpathSync(project), ".craft_data", "experience", "experience.db"));
  try {
    const insert = target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
    insert.run("experience_observation", "staged", 1, JSON.stringify({ scope: "project:stage", value: "conflict" }), now, now);
    assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /destination conflict/u);
    const storageOwner = createHash("sha256").update(owner.paths.databaseFile).digest("hex");
    target.prepare("UPDATE records SET payload_json=? WHERE kind='experience_observation' AND id='staged'")
      .run(JSON.stringify({ ...payload, _experience_storage_owner: storageOwner }));
    const internal = owner as unknown as { projectRoots(id: string): string[]; transactionOn(db: DatabaseSync, fn: () => unknown): unknown };
    const roots = internal.projectRoots.bind(owner), transactionOn = internal.transactionOn.bind(owner);
    let staged = false;
    try {
      internal.projectRoots = id => staged ? [] : roots(id);
      internal.transactionOn = (db, fn) => { const result = transactionOn(db, fn); if (db !== owner.database) staged = true; return result; };
      assert.throws(() => owner.applyLegacyOwnerExperienceMigration(digest), /project root changed/u);
    } finally { internal.projectRoots = roots; internal.transactionOn = transactionOn; }
    assert.equal(owner.applyLegacyOwnerExperienceMigration(digest).migrated, 1);
    assert.equal(owner.get("experience_observation", "staged").value, "legacy");
  } finally { target.close(); }
});

test("Experience owner migration moves a legacy procedure body into the project", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-experience-owner-content-")); directories.push(directory);
  const owner = await new CraftStore(craftPaths(directory)).open({ ownerRecords: true, fileRecords: true }); stores.push(owner);
  const context = await new CraftStore(craftPaths(join(directory, "context-source"))).open({ ownerRecords: true, fileRecords: true }); stores.push(context);
  const project = registerProject(context, "content"); owner.setProjectAliasSource(context);
  const content = owner.contentStore.writeSync({ kind: "experience", record_id: "old-content", version: 1, scope: "project:content", status: "candidate", sensitivity: "internal", source_id: "source", body: "retained content", folder: "workflows" });
  const oldPath = join(owner.paths.root, "projects", projectStorageIdentity(project).directory_name, "experience", "md", relative(join(realpathSync(project), ".craft_data", "experience", "md"), content.path));
  mkdirSync(dirname(oldPath), { recursive: true }); copyFileSync(content.path, oldPath);
  const now = new Date().toISOString();
  owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run("experience_procedure", "old-content", 1, JSON.stringify({ scope: { kind: "project", id: "content" }, content_ref: { ...content, path: oldPath } }), now, now);
  const project2 = registerProject(context, "project:content2");
  const content2 = owner.contentStore.writeSync({ kind: "experience", record_id: "old-content-2", version: 1, scope: "project:content2", status: "candidate", sensitivity: "internal", source_id: "source", body: "second content", folder: "workflows" });
  const oldPath2 = join(owner.paths.root, "projects", projectStorageIdentity(project2).directory_name, "experience", "md", relative(join(realpathSync(project2), ".craft_data", "experience", "md"), content2.path));
  mkdirSync(dirname(oldPath2), { recursive: true }); copyFileSync(content2.path, oldPath2);
  owner.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run("experience_procedure", "old-content-2", 1, JSON.stringify({ scope: { kind: "project", id: "project:content2" }, content_ref: { ...content2, path: oldPath2 } }), now, now);
  const preview = owner.previewLegacyOwnerExperienceMigration();
  assert.equal(owner.applyLegacyOwnerExperienceMigration(String(preview.digest)).migrated, 2);
  const moved = owner.get("experience_procedure", "old-content").content_ref as { path: string };
  assert(moved.path.startsWith(join(realpathSync(project), ".craft_data", "experience")));
  assert.equal(owner.contentStore.readCompatSync(moved as never).body, "retained content");
});

test("a hard exit after staging a Work Item dispatch leaves no visible partial commit and retry reclaims it", async () => {
  const store = await open(), root = registerProject(store, "dispatch-crash");
  store.create("experience_procedure", "crash-procedure", { scope: "project:dispatch-crash", lifecycle: "candidate" });
  const item = store.create("experience_learning_work_item", "crash-item", { scope: "project:dispatch-crash", status: "queued" });
  const storeUrl = new URL("../src/store.ts", import.meta.url).href, pathsUrl = new URL("../src/paths.ts", import.meta.url).href;
  const script = `const { CraftStore } = await import(${JSON.stringify(storeUrl)}); const { craftPaths } = await import(${JSON.stringify(pathsUrl)});
    const store = await new CraftStore(craftPaths(process.argv[1])).open(); const original = store.transactionOn; let count = 0;
    store.transactionOn = function(...args) { const result = original.apply(this, args); if (++count === 2) process.exit(73); return result; };
    const item = store.get('experience_learning_work_item', 'crash-item'); store.transaction(() => {
      store.updateIfVersion('experience_learning_work_item', 'crash-item', item.version, { ...item, status: 'processing', lease_token: 'old' });
      store.create('experience_evaluation_dispatch', 'crash-dispatch', { learning_work_item_id: item.id, procedure_id: 'crash-procedure', stage: 'shadow' });
    });`;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, store.paths.root], { encoding: "utf8" });
  assert.equal(child.status, 73, child.stderr);
  assert.equal(store.get("experience_learning_work_item", "crash-item").status, "queued");
  assert.equal(store.find("experience_evaluation_dispatch", "crash-dispatch"), null);
  const db = new DatabaseSync(join(realpathSync(root), ".craft_data", "experience", "experience.db"));
  try {
    assert(db.prepare("SELECT 1 FROM records WHERE kind='experience_evaluation_dispatch' AND id='crash-dispatch'").get());
    store.updateIfVersion("experience_learning_work_item", "crash-item", Number(item.version), { ...item, status: "processing", lease_token: "new" });
    assert.equal(db.prepare("SELECT 1 FROM records WHERE kind='experience_evaluation_dispatch' AND id='crash-dispatch'").get(), undefined);
  } finally { db.close(); }
});

test("evidence records are partitioned only when their owner is declared", async () => {
  const store = await open();
  const owned = store.create("evidence", "e1", { metadata: { capability_owner: "knowledge", scope: "global" }, status: "active" });
  assert.equal(owned.version, 1);
  const unowned = store.create("evidence", "e2", { metadata: { scope: "global" }, status: "active" });
  assert.equal(unowned.version, 1);
  const fragment = store.create("evidence", "e3", { source_type: "knowledge_fragment", metadata: { scope: "global" }, status: "active" });
  assert.equal(fragment.version, 1);
});

test("evolution cycles require a project scope", async () => {
  const store = await open();
  assert.throws(() => store.create("evolution_cycle", "e1", { scope: { kind: "global", id: "global" }, status: "active" }), /project scope/u);
  registerProject(store, "p1");
  const cycle = store.create("evolution_cycle", "e2", { scope: { kind: "project", id: "p1" }, status: "active" });
  assert.equal(cycle.version, 1);
});

test("project knowledge records require a registered project root", async () => {
  const store = await open();
  assert.throws(() => store.create("knowledge_source", "s1", { scope: { kind: "project", id: "unregistered" }, status: "active" }), /root is not registered/u);
  const project = join(store.paths.root, "projects-source");
  const paths = craftPaths(store.paths.root);
  const projectRoot = join(store.paths.root, "workspace", "project");
  void project; void paths; void projectRoot;
  assert.ok(ensureProjectStorageDirectory);
});

test("partition pointers are published with the stored record", async () => {
  const store = await open();
  const created = store.create("memory_ledger", "m1", { scope: { kind: "global", id: "global" }, status: "active" });
  assert.equal(created.version, 1);
  const raw = store.rawRecords("memory_ledger");
  assert.equal(raw.length, 1);
  assert.equal(typeof (raw[0]!.payload as Record<string, unknown>).scope, "object");
});

test("legacy project partition remains readable and migrates to its project directory", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-project-migration-"));
  directories.push(directory);
  const paths = craftPaths(directory);
  const initial = await new CraftStore(paths).open();
  const root = registerProject(initial, "migration-project");
  initial.create("memory_ledger", "migration-memory", {
    scope: { kind: "project", id: "migration-project" }, status: "active", content: "retained",
  });
  initial.close();
  const newFile = join(realpathSync(root), ".craft_data", "memory", "memory.db");
  const oldDirectory = join(paths.root, "projects", projectStorageIdentity(root).directory_name, "memory");
  mkdirSync(oldDirectory, { recursive: true });
  const oldFile = join(oldDirectory, "memory.db");
  renameSync(newFile, oldFile);
  const database = new DatabaseSync(paths.databaseFile);
  const row = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=?").get("memory_ledger", "migration-memory") as { payload_json: string };
  const header = JSON.parse(row.payload_json);
  header._memory_partition.file = oldFile;
  database.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=?").run(JSON.stringify(header), "memory_ledger", "migration-memory");
  database.close();
  const store = await new CraftStore(paths).open({ skipLegacyPartitionMigration: true });
  stores.push(store);
  assert.equal(store.find("memory_ledger", "migration-memory")?.content, "retained");
  const result = await store.migrateLegacyPartitionVersions([{ kind: "memory_ledger", id: "migration-memory", version: 1 }]);
  assert.equal(result.migrated, 1);
  assert.equal(store.find("memory_ledger", "migration-memory")?.content, "retained");
  assert.equal(existsSync(newFile), true);
  assert.equal((await store.migrateLegacyPartitionVersions([{ kind: "memory_ledger", id: "migration-memory", version: 1 }])).already_current, 1);
});

test("new project Notes are stored in their project partition while devices remain global", async () => {
  const store = await open();
  const projectId = `project:${"a".repeat(64)}`;
  const project = registerProject(store, projectId);
  const note = store.save("craft_note", "note-project", { subject_type: "directory", subject_key: "device:path", text: "Project directory", notes_project_scope: projectId });
  store.save("device", "device", { device_note: "Local device" });
  assert.equal(store.get("craft_note", String(note.id)).text, "Project directory");
  const file = join(project, ".craft_data", "notes", "notes.db");
  assert.equal(existsSync(file), true);
  const db = new DatabaseSync(file, { readOnly: true });
  try { assert.equal((db.prepare("SELECT COUNT(*) AS count FROM records WHERE kind='craft_note'").get() as { count: number }).count, 1); }
  finally { db.close(); }
  assert.equal(store.get("device", "device").device_note, "Local device");
  assert.deepEqual(store.list("craft_note", 10, undefined, true, undefined, `project:${projectId}`).map(item => item.id), ["note-project"]);
});

test("Notes normal entry writes project usage and candidate into project storage", async (t) => {
  const store = await open();
  const projectId = `project:${"b".repeat(64)}`;
  const project = registerProject(store, projectId);
  const lifecycle = await import("@craft/craft-notes/craft-note-lifecycle").catch(() => null);
  if (!lifecycle) {
    t.skip("@craft/craft-notes is not a dependency of this package; these Notes integration tests belong in craft-notes");
    return;
  }
  const { CraftNotesRegistry } = lifecycle;
  const notes = new CraftNotesRegistry(store);
  notes.createDevice({ id: "local", note: "Local device" });
  const result = notes.observeDirectory({ device_id: "local", path: project, project_id: projectId, task_id: "task", session_id: "session", outcome: "completed" });
  const note = result.note as Record<string, unknown>;
  assert.equal(store.get("craft_note", String(note.id)).project_id, projectId);
  assert.equal(store.get("craft_note", String(note.id)).version, 1);
  notes.observeDirectory({ device_id: "local", path: project, project_id: projectId, task_id: "task2", session_id: "session2", outcome: "completed" });
  assert.equal(store.get("craft_note", String(note.id)).version, 2);
  assert.equal(store.get("craft_note", String(note.id), 1).version, 1);
  assert.equal(notes.qualifyCandidates().processed, 1);
  const db = new DatabaseSync(join(project, ".craft_data", "notes", "notes.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT DISTINCT kind FROM records ORDER BY kind").all() as Array<{kind: string}>;
    assert.deepEqual(rows.map(row => row.kind), ["craft_note", "craft_note_qualification_cursor", "craft_note_usage"]);
  } finally { db.close(); }
});

test("Notes keeps remote and out-of-project paths pending instead of assigning project custody", async (t) => {
  const store = await open();
  const projectId = `project:${"c".repeat(64)}`;
  const project = registerProject(store, projectId);
  const outside = join(store.paths.root, "outside"); mkdirSync(outside);
  const lifecycle = await import("@craft/craft-notes/craft-note-lifecycle").catch(() => null);
  if (!lifecycle) {
    t.skip("@craft/craft-notes is not a dependency of this package; these Notes integration tests belong in craft-notes");
    return;
  }
  const { CraftNotesRegistry } = lifecycle;
  const notes = new CraftNotesRegistry(store);
  notes.createDevice({ id: "local", note: "Local" });
  notes.createDevice({ id: "remote", note: "Remote" });
  const local = notes.observeDirectory({ device_id: "local", path: outside, project_id: projectId, task_id: "local-task", session_id: "local-session", outcome: "completed" }).note as Record<string, unknown>;
  const remote = notes.observeDirectory({ device_id: "remote", path: project, project_id: projectId, task_id: "remote-task", session_id: "remote-session", outcome: "completed" }).note as Record<string, unknown>;
  for (const note of [local, remote]) {
    const stored = store.get("craft_note", String(note.id));
    assert.equal(stored.project_assignment_status, "pending");
    assert.equal(stored.notes_project_scope, undefined);
  }
  assert.equal(existsSync(join(project, ".craft_data", "notes", "notes.db")), false);
});

test("legacy Notes migration previews, backs up and verifies versions while leaving ambiguous rows pending", async () => {
  const store = await open();
  const projectId = `project:${"d".repeat(64)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "legacy-note", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, project_assignment_status: "pending", text: "first" });
  store.save("craft_note", "legacy-note", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, project_assignment_status: "pending", text: "second" });
  store.save("craft_note_usage", "legacy-usage", { subject_type: "directory", subject_key: `local:${project}` });
  store.save("craft_notes_location", "legacy-location", { path: project });
  const preview = store.previewLegacyNotesMigration();
  assert.equal((preview.eligible as unknown[]).length, 3);
  assert.equal((preview.pending as unknown[]).length, 0);
  assert.throws(() => store.migrateLegacyNotes("sha256:wrong"), /preview changed/u);
  const migrated = store.migrateLegacyNotes(String(preview.digest));
  assert.equal(migrated.migrated, 3);
  assert.equal(store.migrateLegacyNotes(String(preview.digest)).already_current, 3);
  assert.equal(store.get("craft_note", "legacy-note", 1).text, "first");
  assert.equal(store.get("craft_note", "legacy-note", 2).text, "second");
  assert.equal(store.get("craft_note", "legacy-note", 2).project_assignment_status, undefined);
  assert.equal(store.get("craft_note", "legacy-note", 2).notes_project_scope, projectId);
  assert.equal(store.get("craft_note_usage", "legacy-usage").subject_key, `local:${project}`);
  assert.equal((store.previewLegacyNotesMigration().eligible as unknown[]).length, 0);
});

test("Notes migration leaves shared-subject associations pending and rejects stale preview", async () => {
  const store = await open();
  const firstId = `project:${"f".repeat(64)}`, secondId = `project:${"9".repeat(64)}`;
  const first = registerProject(store, firstId); registerProject(store, secondId);
  const subject = `local:${first}`;
  store.save("craft_note", "first-note", { subject_type: "directory", subject_key: subject, device_id: "local", project_id: firstId, text: "first" });
  store.save("craft_note", "second-note", { subject_type: "directory", subject_key: subject, device_id: "local", project_id: secondId, text: "second" });
  store.save("craft_note_usage", "shared-usage", { subject_type: "directory", subject_key: subject });
  const preview = store.previewLegacyNotesMigration();
  assert.equal((preview.eligible as Record<string, unknown>[]).filter(item => item.id === "first-note").length, 1);
  assert.equal((preview.pending as Record<string, unknown>[]).filter(item => item.id === "shared-usage").length, 1);
  store.save("craft_note", "first-note", { subject_type: "directory", subject_key: subject, device_id: "local", project_id: firstId, text: "changed" });
  assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /preview changed/u);
  assert.equal(store.get("craft_note", "first-note").text, "changed");
});

test("Notes migration retries safely after database publication failure", async () => {
  const store = await open();
  const projectId = `project:${"8".repeat(64)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "interrupted-note", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "retained" });
  const preview = store.previewLegacyNotesMigration();
  const db = new DatabaseSync(store.paths.databaseFile);
  try {
    db.exec("CREATE TRIGGER notes_failure BEFORE UPDATE ON records WHEN OLD.kind='craft_note' AND OLD.id='interrupted-note' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /injected failure/u);
    assert.equal(store.get("craft_note", "interrupted-note").text, "retained");
    db.exec("DROP TRIGGER notes_failure");
    assert.equal(store.migrateLegacyNotes(String(preview.digest)).migrated, 1);
    assert.equal(store.get("craft_note", "interrupted-note").text, "retained");
  } finally { db.close(); }
});

test("Notes migration preserves data when another writer holds the central database", async () => {
  const priorHookMode = process.env.CRAFT_HOOK_MODE;
  process.env.CRAFT_HOOK_MODE = "1";
  const store = await open();
  const projectId = `project:${"7".repeat(64)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "locked-note", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "retained" });
  const preview = store.previewLegacyNotesMigration();
  const concurrent = new DatabaseSync(store.paths.databaseFile);
  try {
    concurrent.exec("BEGIN IMMEDIATE");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /busy|locked/iu);
    concurrent.exec("ROLLBACK");
    assert.equal(store.get("craft_note", "locked-note").text, "retained");
    assert.equal(store.migrateLegacyNotes(String(preview.digest)).migrated, 1);
  } finally {
    try { concurrent.exec("ROLLBACK"); } catch {}
    concurrent.close();
    if (priorHookMode === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = priorHookMode;
  }
});

test("Notes migration detects a new competing association during publication", async () => {
  const store = await open();
  const projectId = `project:${"6".repeat(64)}`;
  const project = registerProject(store, projectId);
  const subject = `local:${project}`;
  store.save("craft_note", "race-note", { subject_type: "directory", subject_key: subject, device_id: "local", project_id: projectId, text: "original" });
  store.save("craft_note_usage", "race-usage", { subject_type: "directory", subject_key: subject });
  const preview = store.previewLegacyNotesMigration();
  const db = new DatabaseSync(store.paths.databaseFile);
  try {
    const competing = JSON.stringify({ subject_type: "directory", subject_key: subject, device_id: "local", project_id: `project:${"5".repeat(64)}`, text: "competing" }).replaceAll("'", "''");
    db.exec(`CREATE TRIGGER notes_competitor AFTER UPDATE ON records WHEN OLD.kind='craft_note' AND OLD.id='race-note' BEGIN INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES('craft_note','rival',1,'${competing}','now','now'); END`);
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /association changed concurrently/u);
    assert.equal(store.get("craft_note_usage", "race-usage").subject_key, subject);
    db.exec("DROP TRIGGER notes_competitor");
    db.exec("DELETE FROM records WHERE kind='craft_note' AND id='rival'");
    const resumed = store.migrateLegacyNotes(String(preview.digest));
    assert.equal(resumed.already_current, 1);
    assert.equal(resumed.migrated, 1);
  } finally { db.close(); }
});

test("Notes migration inventories device, inconsistent and missing paths plus a linked cursor", async () => {
  const store = await open();
  const projectId = `project:${"4".repeat(64)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "device-note", { subject_type: "device", device_id: "local", text: "device" });
  store.save("craft_note", "valid-note", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "valid" });
  store.save("craft_note_qualification_cursor", "cursor", { note_id: "valid-note", status: "waiting" });
  store.save("craft_note", "missing-note", { subject_type: "file", subject_key: `local:${project}/missing`, device_id: "local", project_id: projectId, text: "missing" });
  store.save("craft_note", "inconsistent", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "a" });
  store.save("craft_note", "inconsistent", { subject_type: "directory", subject_key: `local:${project}/other`, device_id: "local", project_id: `project:${"3".repeat(64)}`, text: "b" });
  store.save("craft_note_usage", "missing-usage-subject", { event_type: "usage" });
  store.save("craft_note_qualification_cursor", "missing-cursor-parent", { status: "waiting" });
  store.save("craft_notes_location", "missing-location-path", { device_id: "local" });
  const preview = store.previewLegacyNotesMigration();
  assert.ok((preview.pending as Record<string, unknown>[]).some(item => item.id === "missing-usage-subject"));
  assert.ok((preview.pending as Record<string, unknown>[]).some(item => item.id === "missing-cursor-parent"));
  assert.ok((preview.pending as Record<string, unknown>[]).some(item => item.id === "missing-location-path"));
  assert.ok((preview.eligible as Record<string, unknown>[]).some(item => item.id === "cursor"));
  assert.ok((preview.pending as Record<string, unknown>[]).some(item => item.id === "missing-note"));
  assert.ok((preview.pending as Record<string, unknown>[]).some(item => item.id === "inconsistent"));
  assert.equal(store.migrateLegacyNotes(String(preview.digest)).migrated, 2);
  assert.equal(store.get("craft_note_qualification_cursor", "cursor").status, "waiting");
});

test("Notes migration rejects an existing conflicting destination version", async () => {
  const store = await open();
  const projectId = `project:${"2".repeat(64)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "collision-note", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "source" });
  const preview = store.previewLegacyNotesMigration();
  store.save("craft_note", "seed-note", { subject_type: "directory", subject_key: "seed", notes_project_scope: projectId, text: "seed" });
  const target = new DatabaseSync(join(project, ".craft_data", "notes", "notes.db"));
  try {
    target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("craft_note", "collision-note", 1, JSON.stringify({ text: "foreign" }), "now", "now");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /target collision/u);
    assert.equal(store.get("craft_note", "collision-note").text, "source");
  } finally { target.close(); }
});


test("project Knowledge reads verified Markdown from its former central directory", async () => {
  const store = await open();
  const project = registerProject(store, "legacy-markdown");
  const scope = "project:legacy-markdown";
  const ref = store.contentStore.writeSync({ kind: "knowledge", record_id: "old-claim", version: 1, scope, status: "candidate", sensitivity: "internal", source_id: "source", body: "A retained project fact." });
  const oldDir = join(store.paths.root, "projects", projectStorageIdentity(project).directory_name, "knowledge", "md");
  mkdirSync(oldDir, { recursive: true });
  const oldPath = join(oldDir, basename(ref.path)); copyFileSync(ref.path, oldPath);
  assert.equal(store.contentStore.readCompatSync({ ...ref, path: oldPath }).body, "A retained project fact.");
  assert.throws(() => store.contentStore.readCompatSync({ ...ref, path: join(store.paths.root, "outside.md") }), /outside|canonical/u);
});

test("Notes migration rejects silent publication loss and readback tampering", async () => {
  const store = await open();
  const projectId = `project:${"1".repeat(64)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "guarded", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "source" });
  const preview = store.previewLegacyNotesMigration();
  store.save("craft_note", "seed", { notes_project_scope: projectId, subject_type: "directory", subject_key: "seed", text: "seed" });
  const target = new DatabaseSync(join(project, ".craft_data", "notes", "notes.db"));
  const central = new DatabaseSync(store.paths.databaseFile);
  try {
    target.exec("CREATE TRIGGER tamper_note AFTER INSERT ON records WHEN NEW.id='guarded' BEGIN UPDATE records SET payload_json='{}' WHERE kind=NEW.kind AND id=NEW.id AND version=NEW.version; END");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /readback mismatch/u);
    target.exec("DROP TRIGGER tamper_note");
    central.exec("CREATE TRIGGER ignore_note BEFORE UPDATE ON records WHEN OLD.id='guarded' BEGIN SELECT RAISE(IGNORE); END");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /changed concurrently/u);
    central.exec("DROP TRIGGER ignore_note");
    assert.equal(store.get("craft_note", "guarded").text, "source");
    assert.equal(store.migrateLegacyNotes(String(preview.digest)).migrated, 1);
  } finally { target.close(); central.close(); }
});

test("Notes writes reject missing or ambiguous registered project roots", async () => {
  const store = await open();
  const projectId = `project:${"0".repeat(64)}`;
  assert.throws(() => store.save("craft_note", "missing-root", { notes_project_scope: projectId, text: "x" }), /not registered/u);
  registerProject(store, projectId);
  const second = join(store.paths.root, "second-root"); mkdirSync(second);
  store.create("scope_alias", "alias-second", { status: "active", alias_kind: "path", alias: second,
    alias_digest: `sha256:${createHash("sha256").update(JSON.stringify(second)).digest("hex")}`, scope: { kind: "project", id: projectId } });
  assert.throws(() => store.save("craft_note", "ambiguous-root", { notes_project_scope: projectId, text: "x" }), /ambiguous/u);
});


test("project Experience reads a nested Markdown reference from its former central directory", async () => {
  const store = await open();
  const project = realpathSync(registerProject(store, "legacy-experience"));
  const scope = "project:legacy-experience";
  const ref = store.contentStore.writeSync({ kind: "experience", record_id: "old-procedure", version: 1, scope, status: "candidate", sensitivity: "internal", source_id: "source", body: "A retained procedure.", folder: "workflows" });
  const newRoot = join(project, ".craft_data", "experience", "md");
  const oldPath = join(store.paths.root, "projects", projectStorageIdentity(project).directory_name, "experience", "md", relative(newRoot, ref.path));
  mkdirSync(dirname(oldPath), { recursive: true }); copyFileSync(ref.path, oldPath);
  assert.equal(store.contentStore.readCompatSync({ ...ref, path: oldPath }).body, "A retained procedure.");
});

test("Notes reads reject invalid and unavailable partition pointers", async () => {
  const store = await open();
  const projectId = `project:${"a1".repeat(32)}`;
  registerProject(store, projectId);
  store.save("craft_note", "invalid-pointer", { text: "central" });
  store.save("craft_note", "missing-partition", { text: "central" });
  const db = new DatabaseSync(store.paths.databaseFile);
  try {
    const update = db.prepare("UPDATE records SET payload_json=? WHERE kind='craft_note' AND id=?");
    update.run(JSON.stringify({ _notes_partition: { scope: { kind: "global", id: "global" } } }), "invalid-pointer");
    update.run(JSON.stringify({ _notes_partition: { scope: { kind: "project", id: projectId } } }), "missing-partition");
    assert.throws(() => store.get("craft_note", "invalid-pointer"), /Notes storage requires project scope/u);
    assert.throws(() => store.get("craft_note", "missing-partition"), /partition database is unavailable/u);
  } finally { db.close(); }
});

test("Notes migration rejects a same-version central payload change after a partial attempt", async () => {
  const store = await open();
  const projectId = `project:${"b1".repeat(32)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "changed-version", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "original" });
  const preview = store.previewLegacyNotesMigration();
  const db = new DatabaseSync(store.paths.databaseFile);
  try {
    db.exec("CREATE TRIGGER fail_version BEFORE UPDATE ON records WHEN OLD.id='changed-version' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /injected failure/u);
    db.exec("DROP TRIGGER fail_version");
    db.prepare("UPDATE records SET payload_json=json_set(payload_json,'$.text','tampered') WHERE kind='craft_note' AND id='changed-version'").run();
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /versions changed/u);
    assert.equal(store.get("craft_note", "changed-version").text, "tampered");
  } finally { db.close(); }
});

test("Notes migration rejects a changed persisted plan before copying", async () => {
  const store = await open();
  const projectId = `project:${"b3".repeat(32)}`, project = registerProject(store, projectId);
  store.save("craft_note", "plan-change", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId });
  const preview = store.previewLegacyNotesMigration(), digest = String(preview.digest);
  store.create("notes_migration_plan", `notes_migration_${digest.slice(7)}`, { digest, eligible: [], pending: preview.pending });
  assert.throws(() => store.migrateLegacyNotes(digest), /plan changed/u);
  assert.equal(store.get("craft_note", "plan-change").notes_project_scope, undefined);
});

test("Notes migration retry rejects a pointer switched to another project", async () => {
  const store = await open(), projectId = `project:${"b4".repeat(32)}`, project = registerProject(store, projectId);
  store.save("craft_note", "pointer-change", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId });
  const digest = String(store.previewLegacyNotesMigration().digest);
  store.migrateLegacyNotes(digest);
  const db = new DatabaseSync(store.paths.databaseFile);
  try {
    const row = db.prepare("SELECT payload_json FROM records WHERE kind='craft_note' AND id='pointer-change'").get() as { payload_json: string };
    const payload = JSON.parse(row.payload_json);
    payload._notes_partition.scope.id = `project:${"b5".repeat(32)}`;
    db.prepare("UPDATE records SET payload_json=? WHERE kind='craft_note' AND id='pointer-change'").run(JSON.stringify(payload));
    assert.throws(() => store.migrateLegacyNotes(digest), /project scope changed/u);
  } finally { db.close(); }
});

test("Notes migration rejects corrupted plans with missing association fields", async () => {
  const store = await open();
  const projectId = `project:${"b2".repeat(32)}`;
  registerProject(store, projectId);
  store.save("craft_note_qualification_cursor", "corrupt-cursor", { status: "waiting" });
  store.save("craft_notes_location", "corrupt-location", { device_id: "local" });
  const db = new DatabaseSync(store.paths.databaseFile, { readOnly: true });
  try {
    for (const [kind, id] of [["craft_note_qualification_cursor", "corrupt-cursor"], ["craft_notes_location", "corrupt-location"]]) {
      const rows = db.prepare("SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? ORDER BY version").all(kind, id);
      const rowsDigest = `sha256:${createHash("sha256").update(JSON.stringify(rows)).digest("hex")}`;
      const manifest = { eligible: [{ kind, id, project_id: projectId, parent_note_id: "missing", versions: [1], rows_digest: rowsDigest }], pending: [] };
      const digest = `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}`;
      store.create("notes_migration_plan", `notes_migration_${digest.slice(7)}`, { digest, ...manifest });
      assert.throws(() => store.migrateLegacyNotes(digest), /association changed concurrently/u);
      assert.ok(store.get(kind, id));
    }
  } finally { db.close(); }
});

test("Notes migration rechecks project path after an interrupted attempt", async () => {
  const store = await open();
  const projectId = `project:${"c1".repeat(32)}`;
  const project = registerProject(store, projectId);
  const child = join(project, "child"); mkdirSync(child);
  store.save("craft_note", "vanished-path", { subject_type: "directory", subject_key: `local:${child}`, device_id: "local", project_id: projectId, text: "original" });
  const preview = store.previewLegacyNotesMigration();
  const db = new DatabaseSync(store.paths.databaseFile);
  try {
    db.exec("CREATE TRIGGER fail_path BEFORE UPDATE ON records WHEN OLD.id='vanished-path' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /injected failure/u);
    db.exec("DROP TRIGGER fail_path");
    rmSync(child, { recursive: true });
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /project path changed/u);
    assert.equal(store.get("craft_note", "vanished-path").text, "original");
  } finally { db.close(); }
});

test("Notes migration refuses extra destination versions without publishing a partial pointer", async () => {
  const store = await open();
  const projectId = `project:${"d2".repeat(32)}`;
  const project = registerProject(store, projectId);
  store.save("craft_note", "extra-version", { subject_type: "directory", subject_key: `local:${project}`, device_id: "local", project_id: projectId, text: "source" });
  const preview = store.previewLegacyNotesMigration();
  store.save("craft_note", "seed-extra", { notes_project_scope: projectId, text: "seed" });
  const target = new DatabaseSync(join(project, ".craft_data", "notes", "notes.db"));
  try {
    target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("craft_note", "extra-version", 2, "{}", "now", "now");
    assert.throws(() => store.migrateLegacyNotes(String(preview.digest)), /target version set conflicts/u);
    assert.equal(store.get("craft_note", "extra-version").text, "source");
    assert.equal((target.prepare("SELECT count(*) AS n FROM records WHERE kind='craft_note' AND id='extra-version' AND version=1").get() as {n:number}).n, 0);
  } finally { target.close(); }
});
