import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { AsyncLocalStorage } from "node:async_hooks";
import { applyMigrations, backupDatabase } from "./store-migrations.ts";
import { canonicalCandidatePath, craftPaths, ensureLayout, ensureProjectStorageDirectory, existingProjectStorageDirectory, projectStorageDirectory, projectStorageIdentity,
  ensureSessionStorageDirectory, ensureSessionStorageDirectoryForScopeId, isLegacySafeSessionId, parseSessionStorageScopeId, sessionStorageDirectory,
  sessionStorageDirectoryForScopeId, sessionStorageScopeId, type CraftPaths } from "./paths.ts";
import { MarkdownContentStore, type ContentKind, type ContentRef } from "./content-store.ts";
import { TraceShardStore, TRACE_SHARDED_KINDS } from "./trace-shards.ts";
import { CodebaseShardStore, CODEBASE_GRAPH_KINDS } from "./codebase-shards.ts";
import { RecordFileStore, recordMetadata } from "./record-files.ts";
import { sqliteBusyTimeoutMs } from "./sqlite-busy-timeout.ts";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { SCHEMA_VERSION } from "./store-schema.ts";
export { SCHEMA_VERSION } from "./store-schema.ts";
export type JsonObject = Record<string, unknown>;
export type TracePartitionOmission = { project_ids: string[]; reason: "unavailable_or_ambiguous" | "identity_conflict" | "lifecycle_blocked" | "partition_read_failed"; error_fingerprint: string };
export type PartialTraceResult<T> = { incomplete: boolean; omitted_project_count: number; omitted_projects: TracePartitionOmission[] } & T;
type ProjectAuthoritySource = Pick<CraftStore, "list" | "find"> & Partial<Pick<CraftStore, "readSnapshot" | "withProjectFenceLock">>;
const contextLockBudget = new AsyncLocalStorage<number>();
const PROJECT_LIFECYCLE_KINDS = new Set(["project_lifecycle", "project_lifecycle_scan"]);
type ProjectFenceContext = { active: boolean; leases: Map<string, () => void> };
const projectFenceTransaction = new AsyncLocalStorage<ProjectFenceContext>();

function withProjectFenceTransaction<T>(operation: () => T): T {
  const current = projectFenceTransaction.getStore();
  if (current?.active) return operation();
  const context: ProjectFenceContext = { active: true, leases: new Map() };
  return projectFenceTransaction.run(context, () => {
    let result: T | undefined, failure: unknown, failed = false;
    try { result = operation(); } catch (error) { failure = error; failed = true; }
    context.active = false;
    const releaseFailures: unknown[] = [];
    for (const release of [...context.leases.values()].reverse()) {
      try { release(); } catch (error) { releaseFailures.push(error); }
    }
    context.leases.clear();
    if (releaseFailures.length) throw new AggregateError(failed ? [failure, ...releaseFailures] : releaseFailures, "Project fence release failed");
    if (failed) throw failure;
    return result as T;
  });
}

function synchronousProjectFenceResult<T>(result: T): T {
  if (result && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") {
    if (result instanceof Promise) void result.catch(() => undefined);
    throw new Error("Project write fence requires a synchronous operation");
  }
  return result;
}

function projectTracePartition(projectId: string): string {
  const stableId = projectId.startsWith("project:") ? projectId.slice("project:".length) : projectId;
  if (!stableId) throw new Error("Project Trace identity is invalid");
  return createHash("sha256").update(stableId).digest("hex");
}

/** Bound only primary writer acquisition for latency-sensitive Context calls. */
export function withContextLockBudget<T>(operation: () => T): T {
  return contextLockBudget.run(250, operation);
}
export type SaveEntry = { kind: string; id: string; payload: JsonObject; version?: number };
export type RawRecord = { kind: string; id: string; version: number; payload: JsonObject; created_at: string; updated_at: string };
export type ProjectCatalogSnapshotRow = { kind: string; id: string; version: number; created_at: string; updated_at: string; payload_json: string; payload_digest: string };

function projectCatalogPayloadMatches(raw: string, projectId: string, kind?: string, id?: string): boolean {
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return false; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (kind === "project_identity" && id === projectId) {
    const identity = payload.canonical_scope;
    return Boolean(identity && typeof identity === "object" && !Array.isArray(identity)
      && (identity as Record<string, unknown>).kind === "project"
      && ((identity as Record<string, unknown>).id === projectId || (identity as Record<string, unknown>).id === projectId.slice("project:".length)));
  }
  const scopes: Array<{ kind: string; id: string }> = [];
  const add = (value: unknown): boolean => {
    if (typeof value === "string") {
      const split = value.indexOf(":"); if (split <= 0) return false;
      scopes.push({ kind: value.slice(0, split), id: value.slice(split + 1) }); return true;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const item = value as Record<string, unknown>;
    if (typeof item.kind !== "string" || typeof item.id !== "string" || !item.kind || !item.id) return false;
    scopes.push({ kind: item.kind, id: item.id }); return true;
  };
  if (payload.scope != null && !add(payload.scope)) return false;
  if (payload.scope_kind != null || payload.scope_id != null) if (!add({ kind: payload.scope_kind, id: payload.scope_id })) return false;
  for (const key of ["project_scope_id", "project_id"]) if (payload[key] != null && !add({ kind: "project", id: payload[key] })) return false;
  if (payload.metadata != null) {
    if (!payload.metadata || typeof payload.metadata !== "object" || Array.isArray(payload.metadata)) return false;
    const metadata = payload.metadata as Record<string, unknown>;
    if (metadata.scope != null && !add(metadata.scope)) return false;
    if (metadata.project_scope_id != null && !add({ kind: "project", id: metadata.project_scope_id })) return false;
  }
  for (const domain of ["knowledge", "memory", "experience", "notes", "context", "evolution"]) {
    const pointer = payload[`_${domain}_partition`];
    if (pointer == null) continue;
    if (!pointer || typeof pointer !== "object" || Array.isArray(pointer) || !add((pointer as Record<string, unknown>).scope)) return false;
  }
  if (!scopes.length || scopes.some(scope => scope.kind !== "project" || scope.id !== projectId && scope.id !== projectId.slice("project:".length))) return false;
  return true;
}
type RecordScope = { kind: string; id: string };

function scopedListFilter(scope: string): { sql: string; parameters: string[] } {
  const selected: RecordScope[] = scope === "global"
    ? [{ kind: "global", id: "global" }, { kind: "global", id: "" }, { kind: "user", id: "local" }]
    : (() => {
      const separator = scope.indexOf(":");
      const kind = scope.slice(0, separator), id = scope.slice(separator + 1);
      if (separator < 1 || !/^[a-z][a-z0-9_-]*$/u.test(kind) || !id.trim()) throw new Error("scope must be global or kind:id");
      return [{ kind, id }];
    })();
  const clauses: string[] = [];
  const parameters: string[] = [];
  const domains = ["memory", "experience", "knowledge", "evolution", "context", "notes"];
  for (const candidate of selected) {
    for (const domain of domains) {
      clauses.push(`(json_extract(r.payload_json,'$._${domain}_partition.scope.kind')=? AND json_extract(r.payload_json,'$._${domain}_partition.scope.id')=?)`);
      parameters.push(candidate.kind, candidate.id);
    }
    clauses.push("(json_extract(r.payload_json,'$.scope.kind')=? AND json_extract(r.payload_json,'$.scope.id')=?)");
    parameters.push(candidate.kind, candidate.id);
    clauses.push("(json_extract(r.payload_json,'$.knowledge_binding.scope.kind')=? AND json_extract(r.payload_json,'$.knowledge_binding.scope.id')=?)");
    parameters.push(candidate.kind, candidate.id);
    const alias = candidate.kind === "global" ? "global" : `${candidate.kind}:${candidate.id}`;
    clauses.push("json_extract(r.payload_json,'$.scope')=?");
    parameters.push(alias);
    clauses.push("json_extract(r.payload_json,'$.knowledge_binding.scope')=?");
    parameters.push(alias);
    // Older task records carry the generic `task` scope label and a separate
    // task_id. Keep the SQL filter narrow to that exact task before hydration.
    if (candidate.kind === "task") {
      clauses.push("(json_extract(r.payload_json,'$.scope')='task' AND json_extract(r.payload_json,'$.task_id')=?)");
      parameters.push(candidate.id);
    }
  }
  return { sql: clauses.join(" OR "), parameters };
}
const RESERVED_FIELDS = new Set(["id", "version", "created_at", "updated_at", "_craft_logical_record_id"]);
// Scope aliases are strings; canonicalJson(string) is exactly JSON.stringify(string).
function scopeAliasDigest(alias: string): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(alias)).digest("hex")}`;
}
// Project identity has a fixed primitive shape; serialize in canonical key order
// without making the storage layer depend on the higher-level digest module.
function projectIdentityDigest(canonical: JsonObject, projectKind: unknown, remoteDigest: unknown): string | null {
  if (Object.keys(canonical).length !== 2 || typeof canonical.id !== "string" || canonical.kind !== "project"
    || typeof projectKind !== "string" || !(remoteDigest === null || typeof remoteDigest === "string")) return null;
  const serialized = `{"canonical":{"id":${JSON.stringify(canonical.id)},"kind":"project"},"project_kind":${JSON.stringify(projectKind)},"remote_digest":${JSON.stringify(remoteDigest)}}`;
  return `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
}
const CONTENT_REFERENCE_RECORD_KINDS = [
  "knowledge_claim", "knowledge_fragment", "wiki_page",
  "memory_ledger", "episodic_memory", "semantic_memory",
  "experience_procedure",
] as const;
const MEMORY_PARTITIONED_KINDS = new Set([
  "memory_item", "episodic_memory", "semantic_memory", "memory_ledger", "memory_candidate", "memory_interaction_candidate", "memory_interaction_revoked_anchor", "memory_observation",
  "memory_confirmation", "memory_observation_intent", "memory_policy", "memory_compat_binding", "memory_consolidation", "memory_usage_signal",
  "memory_maintenance_candidate", "memory_maintenance_run", "memory_maintenance_request", "memory_learning_cycle", "memory_session_archive",
]);
const EXPERIENCE_PARTITIONED_KINDS = new Set([
  "experience_evaluation_dispatch", "experience_graph_draft", "experience_improvement_proposal", "experience_intervention",
  "experience_asset_migration", "experience_asset_migration_failure", "experience_legacy_source", "experience_mining_candidate", "experience_observation", "experience_pattern",
  "experience_procedure", "experience_procedure_gate", "experience_release", "experience_replay_candidate", "experience_runbook_decision", "experience_learning_work_item", "experience_scenario_classification_request_ref", "experience_terminal_trace_retry",
  "experience_insight_processed",
  "experience_shadow_evaluation", "experience_shadow_experiment", "experience_skill_export",
  "workflow_evolution_observation", "workflow_evolution_proposal", "workflow_evolution_request",
]);
const EVOLUTION_PARTITIONED_KINDS = new Set(["evolution_cycle"]);
const INTERACTION_CANDIDATE_KINDS = new Set(["memory_interaction_candidate", "knowledge_interaction_candidate", "memory_interaction_revoked_anchor", "knowledge_interaction_revoked_anchor"]);
type PartitionDomain = "memory" | "experience" | "knowledge" | "evolution" | "context" | "notes";
const PARTITION_LABELS: Record<PartitionDomain, string> = { memory: "Memory", experience: "Experience", knowledge: "Knowledge", evolution: "Evolution", context: "Context", notes: "Notes" };
type MemoryScope = { kind: "global" | "user" | "project" | "workspace" | "task" | "session" | "team" | "organization" | "legacy"; id: string };
type MigrationBackupFileOps = { write: typeof writeFileSync; rename: typeof renameSync; unlink: typeof unlinkSync };
type ContentMigrationSnapshot = { path: string; digest: string; markdown: string };
type PartitionRow = { file: string; kind: string; id: string; version: number; logicalId?: string };

export function assertRegularSessionMemoryDirectories(dataRoot = join("/tmp", ".craft_data")): void {
  const memoryRoot = join(dataRoot, "memory");
  for (const directory of [dataRoot, memoryRoot]) {
    try { const stat = lstatSync(directory); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Session Memory path must use regular directories"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function payloadOnly(payload: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !RESERVED_FIELDS.has(key)));
}

function validLimit(limit: number): number {
  if (!Number.isFinite(limit) || !Number.isInteger(limit)) {
    throw new Error("limit must be a finite integer");
  }
  return Math.max(1, limit);
}

function blockedSummary(blocked: JsonObject[], summaryOnly: boolean): JsonObject {
  const reasons: Record<string, number> = {};
  for (const item of blocked) {
    const reason = String(item.reason);
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return summaryOnly ? { blocked: [], blocked_count: blocked.length, blocked_reasons: reasons }
    : { blocked, blocked_count: blocked.length };
}

function knowledgeMigrationFailureKind(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /database is locked|SQLITE_BUSY/u.test(message) ? "write_lock"
    : /Content reference path is outside the canonical directory/u.test(message) ? "content_path_out_of_scope"
    : /collision/u.test(message) ? "version_collision"
    : /no such file|ENOENT/u.test(message) ? "source_missing"
    : /Project Knowledge storage root is not registered/u.test(message) ? "project_root_missing"
    : /Project Knowledge storage root is ambiguous/u.test(message) ? "project_root_ambiguous"
    : /scope/u.test(message) ? "scope_validation"
    : /content|digest|manifest/u.test(message) ? "content_validation"
    : "other";
}

function blockedFailureKinds(blocked: JsonObject[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of blocked) if (typeof item.failure_kind === "string") {
    result[item.failure_kind] = (result[item.failure_kind] ?? 0) + 1;
  }
  return result;
}

function blockedFailurePhases(blocked: JsonObject[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of blocked) if (typeof item.failure_phase === "string") {
    result[item.failure_phase] = (result[item.failure_phase] ?? 0) + 1;
  }
  return result;
}

function storedSchemaVersion(database: DatabaseSync): number {
  try {
    const row = database.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value?: string } | undefined;
    return Number(row?.value ?? 0);
  } catch {
    return 0;
  }
}

function tableExists(database: DatabaseSync, name: string): boolean {
  return database.prepare("SELECT 1 present FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name) !== undefined;
}

function storageFailure(error: unknown, database: DatabaseSync, role: string, phase: string, waitedMs?: number): unknown {
  if (!error || typeof error !== "object") return error;
  const value = error as { code?: unknown; errcode?: unknown; message?: unknown; stage?: unknown; safeDetails?: unknown };
  const busy = value.code === "ERR_SQLITE_ERROR" && [5, 6].includes(Number(value.errcode))
    || /database (?:is )?(?:locked|busy)|sqlite_busy|sqlite_locked/iu.test(String(value.message ?? ""));
  if (!busy) return error;
  let busyTimeoutMs: number | null = null;
  try { busyTimeoutMs = Number(database.prepare("PRAGMA busy_timeout").get()!.timeout); } catch { /* Keep the diagnostic content-free if SQLite is already unusable. */ }
  Object.assign(value, {
    stage: typeof value.stage === "string" ? value.stage : "storage_lock",
    safeDetails: { ...(value.safeDetails && typeof value.safeDetails === "object" ? value.safeDetails as Record<string, unknown>
      : { database_role: role, phase, busy_timeout_ms: busyTimeoutMs, retryable: true }),
    ...(waitedMs === undefined ? {} : { waited_ms: waitedMs }) },
  });
  return error;
}

function ensureJournalMode(database: DatabaseSync): void {
  const current = String((database.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase();
  if (current !== "wal") database.exec("PRAGMA journal_mode=WAL;");
}

async function ensureJournalModeWithRetry(database: DatabaseSync, role: "primary" | "index"): Promise<void> {
  let delayMs = 10;
  for (let attempt = 0; ; attempt++) {
    try { ensureJournalMode(database); return; }
    catch (error) {
      const failure = storageFailure(error, database, role, "journal_mode") as { safeDetails?: { retryable?: boolean } };
      if (failure.safeDetails?.retryable !== true || attempt >= 7) throw failure;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 80);
    }
  }
}

/** Current databases need only read checks; reserve a writer lock for real initialization or repair. */
function ensureCurrentSchema(database: DatabaseSync): void {
  if (!tableExists(database, "meta")) { applyMigrations(database); return; }
  const row = database.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value?: string } | undefined;
  const version = Number(row?.value ?? 0);
  const hasAppliedAt = version < 2 || (database.prepare("PRAGMA table_info(meta)").all() as Array<{ name: string }>).some(column => column.name === "applied_at");
  if (version !== SCHEMA_VERSION || !hasAppliedAt) applyMigrations(database);
}

export class CraftStore {
  readonly paths: CraftPaths;
  readonly contentStore: MarkdownContentStore;
  #database: DatabaseSync | null = null;
  #recordFiles: RecordFileStore | null = null;
  #ownerRecords = false;
  #ownerReadView = false;
  private assertOwnerWritable(): void { if (this.#ownerReadView) throw new Error("Read-only owner view"); }
  private assertLifecycleAuthority(kind: string): void {
    if (PROJECT_LIFECYCLE_KINDS.has(kind) && this.projectLifecycleSource()) throw new Error("Project lifecycle writes require the project lifecycle authority store");
  }
  #projectAliasSource: ProjectAuthoritySource | null = null;
  #projectLifecycleSource: ProjectAuthoritySource | null = null;
  #projectAuthorityGuard: (() => void) | null = null;
  #projectFenceHeld = new Set<string>();
  #transactionDepth = 0;
  #learningMutationDepth = 0;
  #learningPathRepair: { scopeId: string; root: string } | null = null;
  #readSnapshotDepth = 0;
  #memoryDatabases = new Map<string, DatabaseSync>();
  #memoryReadDatabases = new Map<string, DatabaseSync>();
  #pendingMemoryRows: PartitionRow[] = [];
  #pendingMemoryDeletes: PartitionRow[] = [];
  readonly traceShards: TraceShardStore;
  #projectTraceShards = new Map<string, TraceShardStore>();
  #traceMigrationVerifier?: (traceId: string, expectedManifest: string) => Promise<JsonObject>;
  readonly codebaseShards: CodebaseShardStore;

  constructor(paths = craftPaths()) {
    this.paths = paths;
    this.traceShards = new TraceShardStore(paths.root);
    this.codebaseShards = new CodebaseShardStore(paths.root);
    this.contentStore = new MarkdownContentStore(paths);
    this.contentStore.setSessionMemoryDirectoryResolver((sessionId, writing) => {
      if (writing) this.assertSessionMemoryWritable(sessionId);
      return join(this.sessionStorageRoot(sessionId, writing), "memory", "md");
    });
    this.contentStore.setSessionMemoryWriteGuard((sessionId, operation) => this.withSessionMemoryWriteGuard(sessionId, operation));
    this.contentStore.setProjectKnowledgeDirectoryResolver((scope, options) => {
      const roots = this.projectRoots(scope.slice("project:".length));
      if (roots.length !== 1) return null;
      const legacy = this.legacyProjectContentDirectory(roots[0]!, "knowledge", options.reference_path, options.create === true);
      if (legacy) return legacy;
      return this.projectDomainDirectory(roots[0]!, "knowledge", options.create === true, ["md"]);
    });
    this.contentStore.setProjectExperienceDirectoryResolver((scope, options) => {
      const roots = this.projectRoots(scope.slice("project:".length));
      if (roots.length !== 1) return null;
      const legacy = this.legacyProjectContentDirectory(roots[0]!, "experience", options.reference_path, options.create === true);
      if (legacy) return legacy;
      return this.projectDomainDirectory(roots[0]!, "experience", options.create === true, ["md"]);
    });
    this.contentStore.setProjectMemoryDirectoryResolver((scope, options) => {
      const projectId = scope.slice("project:".length);
      if (!projectId) return null;
      const roots = this.projectRoots(projectId);
      const preferred = options.project_root && roots.includes(realpathSync(options.project_root)) ? realpathSync(options.project_root) : undefined;
      const root = preferred ?? (roots.length === 1 ? roots[0] : undefined);
      if (!root) return null;
      const legacy = this.legacyProjectContentDirectory(root, "memory", options.reference_path, options.create === true);
      return legacy ?? this.projectMemoryDirectory(root, ["md"], options.create === true);
    });
  }

  get ownerRecords(): boolean { return this.#ownerRecords; }
  setProjectAliasSource(source: ProjectAuthoritySource | null): void { this.#projectAliasSource = source; }
  setProjectLifecycleSource(source: ProjectAuthoritySource | null): void { this.#projectLifecycleSource = source; }
  setProjectAuthorityGuard(guard: (() => void) | null): void { this.#projectAuthorityGuard = guard; }
  private projectLifecycleSource(): ProjectAuthoritySource | null { return this.#projectLifecycleSource ?? this.#projectAliasSource; }

  /** Cooperating project writers must hold this lock through the complete write. */
  withProjectWriteFence<T>(projectId: string, operation: () => T): T {
    const identity: { canonicalId?: string } = {};
    const roots = this.projectRoots(projectId, identity);
    if (!roots.length) throw new Error("Project storage root is not registered");
    if (roots.length !== 1) throw new Error("Project storage root is ambiguous");
    // projectRoots always assigns canonicalId when its identity accumulator is supplied.
    const canonical = identity.canonicalId!;
    const authority = this.projectLifecycleSource();
    const acquire = authority?.withProjectFenceLock?.bind(authority) ?? (!authority ? this.withProjectFenceLock.bind(this) : null);
    if (!acquire) throw new Error("Project lifecycle authority does not support write fencing");
    return acquire(canonical, () => {
      const current: { canonicalId?: string } = {};
      const currentRoots = this.projectRoots(projectId, current);
      if (current.canonicalId !== canonical || currentRoots.length !== 1 || currentRoots[0] !== roots[0]) throw new Error("Project identity changed during write; retry");
      return operation();
    }) as T;
  }

  /** Fence a Host-verified project root without creating a project registration. */
  withProjectRootWriteFence<T>(projectRoot: string, operation: () => T): T {
    this.#projectAuthorityGuard?.();
    if (typeof projectRoot !== "string" || !isAbsolute(projectRoot)) throw new Error("Project root must be an absolute path");
    const canonicalRoot = realpathSync(projectRoot);
    if (!statSync(canonicalRoot).isDirectory()) throw new Error("Project root must be a directory");
    const pathId = createHash("sha256").update(canonicalRoot).digest("hex");
    const identityForRoot = (): string => {
      const aliases = this.#projectAliasSource ?? this;
      const records = aliases.list("scope_alias", 100_001, alias => alias.status === "active" && alias.alias_kind === "path" && typeof alias.alias === "string", false);
      if (records.length > 100_000) throw new Error("Project root identity registry exceeds the safe limit");
      const ids = new Set<string>();
      for (const alias of records) {
        const scope = alias.scope as JsonObject | undefined;
        if (scope?.kind !== "project" || typeof scope.id !== "string") continue;
        let root: string;
        try { root = realpathSync(String(alias.alias)); }
        catch (error) {
          if (resolve(String(alias.alias)) === canonicalRoot) throw new Error("Project root identity cannot be verified", { cause: error });
          continue;
        }
        if (root !== canonicalRoot) continue;
        if (alias.alias_digest !== undefined && alias.alias_digest !== scopeAliasDigest(String(alias.alias))) throw new Error("Project root identity cannot be verified");
        const identity: { canonicalId?: string } = {};
        const roots = this.projectRoots(scope.id, identity);
        if (roots.length !== 1 || roots[0] !== canonicalRoot || !identity.canonicalId) throw new Error("PROJECT_SCOPE_CONFLICT: project root identity is ambiguous");
        ids.add(identity.canonicalId);
      }
      // projectRoots already rejects aliases that bind this path to multiple scopes.
      return ids.values().next().value ?? pathId;
    };
    this.assertProjectLifecycle(pathId);
    const id = identityForRoot();
    const authority = this.projectLifecycleSource();
    const acquire = authority?.withProjectFenceLock?.bind(authority) ?? (!authority ? this.withProjectFenceLock.bind(this) : null);
    if (!acquire) throw new Error("Project lifecycle authority does not support write fencing");
    return acquire(id, () => {
      if (realpathSync(projectRoot) !== canonicalRoot || !statSync(canonicalRoot).isDirectory()) throw new Error("Project root changed during write; retry");
      this.assertProjectLifecycle(pathId);
      if (identityForRoot() !== id) throw new Error("Project root identity changed during write; retry");
      return operation();
    }) as T;
  }

  /** Lock primitive on the lifecycle authority. It does not prove that legacy writers have stopped. */
  withProjectFenceLock<T>(projectId: string, operation: () => T): T {
    return this.withProjectLifecycleFence(projectId, () => { this.assertProjectLifecycle(projectId); return operation(); });
  }

  /** Serialize authority transitions even when the project root is inaccessible. */
  withProjectLifecycleFence<T>(projectId: string, operation: () => T): T {
    this.assertOwnerWritable();
    this.#projectAuthorityGuard?.();
    if (this.projectLifecycleSource()) throw new Error("Project fence requires the project lifecycle authority store");
    const id = projectId.startsWith("project:") ? projectId.slice("project:".length) : projectId;
    if (!id || typeof operation !== "function") throw new Error("Project fence identity is invalid");
    if (this.#projectFenceHeld.has(id)) return synchronousProjectFenceResult(operation());
    const directory = join(this.paths.runtimeDir, "project-write-fences");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const directoryStat = lstatSync(directory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) throw new Error("Project fence directory is unsafe");
    const file = join(directory, `${createHash("sha256").update(id).digest("hex")}.db`);
    const context = projectFenceTransaction.getStore();
    const leaseKey = join(realpathSync(directory), `${createHash("sha256").update(id).digest("hex")}.db`);
    if (context?.active && context.leases.has(leaseKey)) return synchronousProjectFenceResult(operation());
    const fileStat = lstatSync(file, { throwIfNoEntry: false });
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) throw new Error("Project fence file is unsafe");
    const database = new DatabaseSync(file);
    let retained = false;
    try {
      database.exec("PRAGMA busy_timeout=0");
      try { database.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if (error instanceof Error && /busy|locked/iu.test(error.message)) throw new Error("Project write fence is busy; retry", { cause: error });
        throw error;
      }
      this.#projectFenceHeld.add(id);
      if (context?.active) {
        retained = true;
        context.leases.set(leaseKey, () => {
          try { database.exec("ROLLBACK"); } finally { this.#projectFenceHeld.delete(id); database.close(); }
        });
        return synchronousProjectFenceResult(operation());
      }
      try {
        const result = synchronousProjectFenceResult(operation());
        database.exec("COMMIT");
        return result;
      } catch (error) { database.exec("ROLLBACK"); throw error; }
      finally { this.#projectFenceHeld.delete(id); }
    } finally { if (!retained) database.close(); }
  }
  findScopeAliasAuthority(id: string): JsonObject | null {
    return this.#projectAliasSource ? this.#projectAliasSource.find("scope_alias", id, undefined, false) : this.find("scope_alias", id, undefined, false);
  }

  async open(options: { skipLegacyPartitionMigration?: boolean; fileRecords?: boolean; ownerRecords?: boolean; ownerReadView?: boolean } = {}): Promise<this> {
    if (this.#database) return this;
    if (options.ownerReadView) {
      const directory = resolve(dirname(this.paths.databaseFile));
      const rootDirectory = parse(directory).root;
      let current = rootDirectory;
      for (const part of relative(rootDirectory, directory).split(sep).filter(Boolean)) {
        current = join(current, part);
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Read-only catalog requires regular directories");
      }
      const stat = lstatSync(this.paths.databaseFile);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Read-only catalog requires a regular database");
      const auxiliarySnapshots = ["-wal", "-shm"].map(suffix => {
        const auxiliary = lstatSync(`${this.paths.databaseFile}${suffix}`);
        if (auxiliary.isSymbolicLink() || !auxiliary.isFile()) throw new Error("Read-only catalog requires existing regular WAL files");
        return { suffix, dev: auxiliary.dev, ino: auxiliary.ino };
      });
      const database = new DatabaseSync(this.paths.databaseFile, { readOnly: true });
      try {
        database.exec(`PRAGMA busy_timeout=${sqliteBusyTimeoutMs()}; PRAGMA query_only=ON;`);
        for (const snapshot of auxiliarySnapshots) {
          const auxiliary = lstatSync(`${this.paths.databaseFile}${snapshot.suffix}`);
          if (auxiliary.isSymbolicLink() || !auxiliary.isFile() || auxiliary.dev !== snapshot.dev || auxiliary.ino !== snapshot.ino)
            throw new Error("Read-only catalog WAL files changed");
        }
        if (storedSchemaVersion(database) !== SCHEMA_VERSION || !(database.prepare("PRAGMA table_info(meta)").all() as Array<{ name: string }>).some(column => column.name === "applied_at")) throw new Error("Read-only catalog schema is unavailable or outdated");
        const ownerMode = database.prepare("SELECT value FROM meta WHERE key='owner_records'").get() as { value: string } | undefined;
        const fileMode = database.prepare("SELECT value FROM meta WHERE key='record_files'").get() as { value: string } | undefined;
        if (ownerMode?.value !== "v1" || fileMode?.value !== "v2" || options.ownerRecords === false || options.fileRecords === false) throw new Error("Read-only catalog requires current owner records");
        this.#ownerRecords = true;
        this.#ownerReadView = true;
        this.contentStore.setReadOnly(true); this.traceShards.setReadOnly(true); this.codebaseShards.setReadOnly(true);
        this.#recordFiles = new RecordFileStore(this.paths.root, dirname(this.paths.databaseFile));
        this.codebaseShards.configureRecordFiles(this.#recordFiles, true);
        this.traceShards.configureRecordFiles(this.#recordFiles, true);
        this.#database = database;
        return this;
      } catch (error) { database.close(); throw error; }
    }
    await ensureLayout(this.paths);
    const existed = existsSync(this.paths.databaseFile);
    const database = new DatabaseSync(this.paths.databaseFile);
    try {
      // Concurrent Hosts must wait before the journal-mode change takes a lock.
      database.exec(`PRAGMA busy_timeout=${sqliteBusyTimeoutMs()}; PRAGMA foreign_keys=ON;`);
      await ensureJournalModeWithRetry(database, "primary");
      // Preserve an exact pre-migration copy before changing an existing
      // database. Future-schema databases are not touched and fail closed.
      if (existed && storedSchemaVersion(database) < SCHEMA_VERSION) {
        database.exec("PRAGMA wal_checkpoint(FULL)");
        this.backup();
      }
      // Schema upgrades go through the ordered migration registry, which
      // owns its own transaction. We do not wrap it here because SQLite
      // refuses nested BEGIN IMMEDIATE. If the migration refuses the
      // schema (e.g. a newer-than-supported version) we must close the
      // freshly opened connection so the file lock is released.
      ensureCurrentSchema(database);
      const ownerMode = database.prepare("SELECT value FROM meta WHERE key='owner_records'").get() as { value: string } | undefined;
      if (ownerMode && ownerMode.value !== "v1") throw new Error("Unsupported owner record storage mode");
      if (ownerMode && options.ownerRecords === false) throw new Error("Owner record storage cannot be disabled");
      this.#ownerRecords = Boolean(ownerMode || options.ownerRecords);
      if (this.#ownerRecords && options.fileRecords === false) throw new Error("Owner records require file records");
      if (this.#ownerRecords && !ownerMode) {
        const partition = database.prepare("SELECT 1 FROM records WHERE json_type(payload_json,'$._knowledge_partition') IS NOT NULL OR json_type(payload_json,'$._memory_partition') IS NOT NULL OR json_type(payload_json,'$._experience_partition') IS NOT NULL OR json_type(payload_json,'$._context_partition') IS NOT NULL OR json_type(payload_json,'$._evolution_partition') IS NOT NULL LIMIT 1").get();
        if (partition) throw new Error("Owner records require verified migration from legacy partitions");
        database.prepare("INSERT INTO meta(key,value) VALUES('owner_records','v1') ON CONFLICT(key) DO NOTHING").run();
      }
      const fileMode = database.prepare("SELECT value FROM meta WHERE key='record_files'").get() as { value: string } | undefined;
      if (fileMode && !["v1", "v2"].includes(fileMode.value)) throw new Error("Unsupported record file storage mode");
      if (fileMode && options.fileRecords === false) throw new Error("Record file storage cannot be disabled");
      if (fileMode || options.fileRecords === true || this.#ownerRecords) {
        this.#recordFiles = new RecordFileStore(this.paths.root, dirname(this.paths.databaseFile));
        this.codebaseShards.configureRecordFiles(this.#recordFiles, this.#ownerRecords);
        this.traceShards.configureRecordFiles(this.#recordFiles, this.#ownerRecords);
        if (fileMode?.value !== "v2") database.prepare("INSERT INTO meta(key,value) VALUES('record_files','v2') ON CONFLICT(key) DO UPDATE SET value='v2'").run();
      }
    } catch (error) {
      database.close();
      throw error;
    }
    this.#database = database;
    try {
      if (!options.skipLegacyPartitionMigration && !this.#ownerRecords) {
        this.migrateLegacyMemoryRecords();
        this.migrateLegacyExperienceRecords();
        await this.rebuildDomainIndexes(database);
      }
    } catch (error) {
      for (const partition of this.#memoryDatabases.values()) partition.close();
      this.#memoryDatabases.clear();
      this.#database = null;
      database.close();
      throw error;
    }
    return this;
  }

  /**
   * Apply pending migrations to an already-open database. Returns a
   * description of what changed. Caller is responsible for closing the
   * connection if they want to re-open from disk after a rollback.
   */
  applyMigrationsNow(target = SCHEMA_VERSION, options: { dryRun?: boolean } = {}) {
    this.assertOwnerWritable();
    // `applyMigrations` runs its own transaction; do not wrap it here.
    return applyMigrations(this.database, target, options);
  }

  /** Copy the live database file to `paths.backupsDir`. */
  backup(backupsDir = this.paths.backupsDir): string {
    this.assertOwnerWritable();
    return backupDatabase(this.paths.databaseFile, backupsDir);
  }

  /** Preserve only records being moved out of the shared database. Copying
   * the full Craft database here made a handful of legacy rows block startup
   * behind multi-gigabyte Trace and telemetry files. */
  private backupLegacyPartitionRecords(domain: PartitionDomain, rows: Array<Record<string, unknown>>, fileOps: MigrationBackupFileOps = {
    write: writeFileSync, rename: renameSync, unlink: unlinkSync,
  }): void {
    const groups = new Map<string, { scope: MemoryScope; rows: Array<Record<string, unknown>> }>();
    for (const row of rows) {
      const kind = String(row.kind), id = String(row.id);
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      const scope = this.memoryScope(kind, { ...payload, id }, domain !== "experience")!;
      const key = `${scope.kind}:${scope.id}`;
      const group = groups.get(key) ?? { scope, rows: [] };
      group.rows.push(row);
      groups.set(key, group);
    }
    for (const { scope, rows: scopedRows } of groups.values()) {
      const snapshots = new Map<string, ContentMigrationSnapshot>();
      if (domain === "memory") for (const row of scopedRows) {
        const payload = JSON.parse(String(row.payload_json)) as JsonObject;
        const ref = payload.content_ref as ContentRef | undefined;
        if (!ref) continue;
        if (ref.kind !== "memory" || ref.record_id !== row.id || ref.version !== Number(row.version)) throw new Error("Memory migration content identity drifted");
        const snapshot = this.legacyContentSnapshot(ref.path, dirname(ref.path), "Memory");
        const { manifest } = this.contentStore.readCompatSync(ref, `${scope.kind}:${scope.id}`);
        if (!this.memoryContentScopeMatches(manifest.scope, scope)) throw new Error("Memory migration content scope drifted");
        if (this.legacyContentSnapshot(ref.path, dirname(ref.path), "Memory").digest !== snapshot.digest) throw new Error("Memory migration content changed concurrently");
        snapshots.set(ref.path, snapshot);
      }
      const databaseFile = this.partitionDatabaseFile(domain, scope, true);
      this.writeLegacyPartitionBackup(domain, scope, dirname(databaseFile), scopedRows, fileOps, [...snapshots.values()]);
    }
  }

  private writeLegacyPartitionBackup(domain: PartitionDomain, scope: MemoryScope, capabilityRoot: string,
    rows: Array<Record<string, unknown>>, fileOps: MigrationBackupFileOps, snapshots: ContentMigrationSnapshot[] = []): void {
    if (scope.kind === "project") {
      const expected = dirname(this.partitionDatabaseFile(domain, scope, true));
      if (canonicalCandidatePath(capabilityRoot) !== canonicalCandidatePath(expected)) throw new Error("Project migration backup path does not match its partition");
    } else this.ensureCapabilityDirectory(capabilityRoot, domain);
    const backupsDir = join(capabilityRoot, "backups");
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    const backupStat = lstatSync(backupsDir);
    if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) throw new Error(`${domain} backup path must be a regular directory`);
    const records = rows.map(row => ({ kind: String(row.kind), id: String(row.id), version: Number(row.version),
      payload_json: String(row.payload_json), created_at: String(row.created_at), updated_at: String(row.updated_at) }));
    const content = `${JSON.stringify({ schema: "craft.capability-partition-migration-backup.v1", domain, scope, records,
      ...(snapshots.length ? { content_snapshots: snapshots } : {}) })}\n`;
    const digest = createHash("sha256").update(content).digest("hex");
    const target = join(backupsDir, `legacy-partition-${digest}.json`);
    if (existsSync(target)) {
      const targetStat = lstatSync(target);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) throw new Error(`${domain} migration backup must be a regular file`);
      if (readFileSync(target, "utf8") !== content) throw new Error(`${domain} migration backup identity conflict`);
      return;
    }
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fileOps.write(temporary, content, { flag: "wx", mode: 0o600 });
      fileOps.rename(temporary, target);
      const written = lstatSync(target);
      if (written.isSymbolicLink() || !written.isFile() || readFileSync(target, "utf8") !== content) throw new Error(`${domain} migration backup readback failed`);
    } catch (error) {
      try { fileOps.unlink(temporary); } catch (cleanupError) { if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError; }
      if (existsSync(target)) {
        const targetStat = lstatSync(target);
        if (targetStat.isSymbolicLink() || !targetStat.isFile()) throw new Error(`${domain} migration backup must be a regular file`);
        if (readFileSync(target, "utf8") === content) return;
      }
      throw error;
    }
  }

  /** Create a capability directory beneath the data root without following symlinks. */
  private ensureCapabilityDirectory(directory: string, domain: PartitionDomain): void {
    const root = resolve(this.paths.root), target = resolve(directory);
    if (target === root || !target.startsWith(`${root}${sep}`)) {
      throw new Error("Capability directory must remain within the Craft data root");
    }
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("Craft data root must be a regular directory");
    let current = root;
    for (const part of target.slice(root.length + 1).split(sep)) {
      current = join(current, part);
      try {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${domain} backup root must be a regular directory`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        mkdirSync(current, { mode: 0o700 });
      }
    }
  }

  private async rebuildDomainIndexes(database: DatabaseSync): Promise<void> {
    const entries: Array<[string, ContentKind]> = [
      [this.paths.knowledgeDatabaseFile, "knowledge"],
      [this.paths.memoryDatabaseFile, "memory"],
      [this.paths.experienceDatabaseFile, "experience"],
    ];
    // `records` also contains large trace and archive payloads. Select only rows with a
    // structured content reference, and project that reference instead of hydrating each
    // complete record body. Reopening each product previously repeated this indexed scan.
    const placeholders = CONTENT_REFERENCE_RECORD_KINDS.map(() => "?").join(",");
    const rows = database.prepare(`SELECT kind,id,version,json_extract(payload_json,'$.content_ref') AS content_ref,updated_at
      FROM records WHERE kind IN (${placeholders}) AND json_type(payload_json,'$.content_ref')='object'`)
      .all(...CONTENT_REFERENCE_RECORD_KINDS) as Array<Record<string, unknown>>;
    const references: Record<ContentKind, Array<{ kind: string; id: string; version: number; content_ref: string; updated_at: string }>> = {
      knowledge: [], memory: [], experience: [],
    };
    for (const row of rows) {
      const ref = JSON.parse(String(row.content_ref)) as JsonObject;
      const domain = (ref as Record<string, unknown>).kind;
      if (domain !== "knowledge" && domain !== "memory" && domain !== "experience") continue;
      references[domain].push({ kind: String(row.kind), id: String(row.id), version: Number(row.version),
        content_ref: JSON.stringify(ref), updated_at: String(row.updated_at) });
    }
    for (const [path, domain] of entries) {
      const index = new DatabaseSync(path);
      try {
        index.exec(`PRAGMA busy_timeout=${sqliteBusyTimeoutMs()};`);
        // The index is opened during the same `open()` as the primary database, so
        // a concurrent opener can hold the same exclusive WAL switch. It must
        // retry like the primary does, or one opener crashes the process.
        await ensureJournalModeWithRetry(index, "index");
        const expected = references[domain].map((row) => [row.kind, row.id, row.version, row.content_ref, row.updated_at] as const)
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        const matches = (): boolean => {
          try {
            const current = index.prepare("SELECT kind,id,version,content_ref,updated_at FROM content_index")
              .all() as Array<{ kind: string; id: string; version: number; content_ref: string; updated_at: string }>;
            const actual = current.map((row) => [row.kind, row.id, Number(row.version), row.content_ref, row.updated_at] as const)
              .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
            return actual.length === expected.length && actual.every((row, offset) => JSON.stringify(row) === JSON.stringify(expected[offset]));
          } catch (error) {
            if (error instanceof Error && /no such table/iu.test(error.message)) return false;
            throw error;
          }
        };
        // Most starts are read-only: avoid taking a writer lock when the index
        // is already current. Recheck after BEGIN IMMEDIATE so simultaneous
        // Hosts do not repeat the same rebuild once the first one commits.
        if (matches()) continue;
        index.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS content_index (kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, content_ref TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(kind,id,version));");
        if (matches()) { index.exec("COMMIT"); continue; }
        index.exec("DELETE FROM content_index;");
        const insert = index.prepare("INSERT INTO content_index(kind,id,version,content_ref,updated_at) VALUES(?,?,?,?,?)");
        for (const ref of references[domain]) insert.run(ref.kind, ref.id, ref.version, ref.content_ref, ref.updated_at);
        index.exec("COMMIT");
      } finally { index.close(); }
    }
  }

  get database(): DatabaseSync {
    if (!this.#database) throw new Error("CraftStore is not open.");
    return this.#database;
  }

  /** Yield between failed BEGIN attempts; never replay a callback that started. */
  async transactionWithRetry<T>(operation: (database: DatabaseSync) => T, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const timeout = options.timeoutMs ?? 750;
    if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 15_000) throw new Error("write retry timeout must be 0..15000 ms");
    if (this.#transactionDepth > 0 || this.#readSnapshotDepth > 0) throw new Error("asynchronous write retry cannot run inside a transaction or read snapshot");
    const deadline = performance.now() + timeout;
    for (;;) {
      options.signal?.throwIfAborted();
      let entered = false;
      try {
        return contextLockBudget.run(0, () => this.transaction(database => {
          entered = true;
          const result = operation(database);
          if (result && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") {
            // Observe a rejected Promise, but never treat async completion as a commit.
            void Promise.resolve(result).catch(() => undefined);
            throw new Error("write retry callback must be synchronous");
          }
          return result;
        }));
      } catch (error) {
        const details = error && typeof error === "object" ? (error as { safeDetails?: Record<string, unknown> }).safeDetails : undefined;
        if (entered || details?.database_role !== "primary" || details.phase !== "transaction_begin" || details.retryable !== true || performance.now() >= deadline) throw error;
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - performance.now()))));
      }
    }
  }

  get transactionActive(): boolean { return this.#transactionDepth > 0; }

  transaction<T>(operation: (database: DatabaseSync) => T): T {
    return withProjectFenceTransaction(() => this.transactionWithProjectFences(operation));
  }

  private transactionWithProjectFences<T>(operation: (database: DatabaseSync) => T): T {
    this.assertOwnerWritable();
    const database = this.database;
    const nested = this.#transactionDepth > 0;
    if (!nested && this.#readSnapshotDepth > 0) throw Object.assign(new Error("Cannot start a write transaction inside a read snapshot; retry after the snapshot closes"), { code: "CRAFT_READ_SNAPSHOT_WRITE_CONFLICT" });
    const pendingStart = this.#pendingMemoryRows.length;
    const deletionStart = this.#pendingMemoryDeletes.length;
    const savepoint = `craft_atomic_${this.#transactionDepth}`;
    const beginStartedAt = performance.now();
    try { if (nested) database.exec(`SAVEPOINT ${savepoint}`); else this.beginImmediate(database, "primary"); }
    catch (error) { throw storageFailure(error, database, "primary", nested ? "savepoint_begin" : "transaction_begin",
      nested ? undefined : Math.max(0, Math.round(performance.now() - beginStartedAt))); }
    this.#transactionDepth += 1;
    let result: T;
    try {
      result = synchronousProjectFenceResult(operation(database));
      database.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
    } catch (error) {
      this.#transactionDepth -= 1;
      database.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
      this.#pendingMemoryDeletes.splice(deletionStart);
      this.cleanupMemoryRows(this.#pendingMemoryRows.splice(pendingStart));
      throw storageFailure(error, database, "primary", nested ? "savepoint_operation" : "transaction_operation");
    }
    this.#transactionDepth -= 1;
    if (!nested) {
      this.#pendingMemoryRows.splice(pendingStart);
      // Central publication has committed. Retire only versions that are still
      // unreferenced; rollback never destroys a previously visible body.
      const retired = this.#pendingMemoryDeletes.splice(0);
      try { this.cleanupMemoryRows(retired); }
      catch (error) {
        this.#pendingMemoryDeletes.unshift(...retired);
        throw Object.assign(new Error("Transaction committed; partition retirement remains pending", { cause: error }), {
          code: "CRAFT_PARTITION_RETIREMENT_PENDING", committed: true, pending_retirements: retired.length,
        });
      }
    }
    return result;
  }

  /** Run a bounded read on one SQLite snapshot without reserving the writer. */
  readSnapshot<T>(operation: (database: DatabaseSync) => T): T {
    const database = this.database;
    if (this.#transactionDepth > 0 || this.#readSnapshotDepth > 0) return operation(database);
    database.exec("BEGIN DEFERRED");
    this.#readSnapshotDepth += 1;
    let result: T;
    try {
      result = operation(database);
      database.exec("COMMIT");
    } catch (error) {
      this.#readSnapshotDepth -= 1;
      database.exec("ROLLBACK");
      throw error;
    }
    this.#readSnapshotDepth -= 1;
    return result;
  }

  private readTraceMigrationBackup(path: string): Buffer {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Trace migration backup must be a regular file");
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }

  /** Content-free CAS token for the old live shard, including every record version and event. */
  projectTraceSourceDigest(traceId: string): string | null {
    if (this.legacyTrace(traceId) || this.traceShards.find("trace_archive", traceId) || !this.traceShards.find("trace", traceId)) return null;
    return `sha256:${createHash("sha256").update(JSON.stringify({ snapshot: this.traceShards.exportTrace(traceId), cold_refs: this.traceShards.traceColdReferences(traceId) })).digest("hex")}`;
  }

  projectTraceMigrationReceipt(traceId: string): JsonObject | null {
    if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE name='trace_project_migrations'").get()) return null;
    return (this.database.prepare("SELECT project_id,root,digest,backup_path FROM trace_project_migrations WHERE trace_id=?").get(traceId) as JsonObject | undefined) ?? null;
  }

  /** Installed once by the trusted in-process Host owner; not exposed as an MCP tool. */
  configureProjectTraceMigrationVerifier(verifier: (traceId: string, expectedManifest: string) => Promise<JsonObject>): void {
    if (this.#traceMigrationVerifier || typeof verifier !== "function") throw new Error("Project Trace verifier is already configured or invalid");
    this.#traceMigrationVerifier = verifier;
  }

  async migrateProjectTrace(traceId: string, expectedManifest: string): Promise<JsonObject> {
    this.assertOwnerWritable();
    if (!this.#traceMigrationVerifier) throw new Error("Project Trace Host verifier is unavailable");
    const verified = await this.#traceMigrationVerifier(traceId, expectedManifest);
    if (verified.status !== "ready") return verified;
    if (verified.trace_id !== traceId || typeof verified.project_scope_id !== "string" || typeof verified.project_root !== "string"
      || typeof verified.source_snapshot_digest !== "string") throw new Error("Project Trace Host verification is invalid");
    return this.#migrateVerifiedProjectTrace(traceId, verified.project_scope_id, verified.project_root, verified.source_snapshot_digest);
  }

  /** Storage primitive is reachable only through the configured Host verifier. */
  #migrateVerifiedProjectTrace(traceId: string, projectId: string, expectedRoot: string, expectedDigest: string): JsonObject {
    const traceIdentity: { canonicalId?: string } = {};
    const roots = this.projectRoots(projectId, traceIdentity);
    if (roots.length !== 1 || roots[0] !== realpathSync(expectedRoot)) throw new Error("Project Trace root changed; preview again");
    return this.traceShards.transaction(traceId, () => {
      if (!this.traceShards.find("trace", traceId)) {
        if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE name='trace_project_migrations'").get()) throw new Error("Trace source unavailable");
        const receipt = this.database.prepare("SELECT project_id,root,digest,backup_path FROM trace_project_migrations WHERE trace_id=?").get(traceId) as { project_id: string; root: string; digest: string; backup_path: string } | undefined;
        if (!receipt || receipt.project_id !== projectId || receipt.root !== roots[0] || receipt.digest !== expectedDigest
          || !this.traceStore(traceId).find("trace", traceId) || !existsSync(receipt.backup_path)) throw new Error("Trace migration requires reconciliation");
        const backupBytes = this.readTraceMigrationBackup(receipt.backup_path);
        if (`sha256:${createHash("sha256").update(backupBytes).digest("hex")}` !== expectedDigest)
          throw new Error("Trace migration backup requires reconciliation");
        const backup = JSON.parse(backupBytes.toString("utf8")) as { cold_refs?: unknown; snapshot?: { records?: unknown; events?: unknown } };
        if (!Array.isArray(backup.cold_refs) || !backup.snapshot || !Array.isArray(backup.snapshot.records) || !Array.isArray(backup.snapshot.events))
          throw new Error("Trace migration backup requires reconciliation");
        const target = this.traceStore(traceId).exportTrace(traceId);
        const records = new Set(target.records.map(row => JSON.stringify(row))), events = new Set(target.events.map(row => JSON.stringify(row)));
        if (!backup.snapshot.records.every(row => records.has(JSON.stringify(row))) || !backup.snapshot.events.every(row => events.has(JSON.stringify(row))))
          throw new Error("Trace migration target requires reconciliation");
        return { status: "migrated", idempotent: true, trace_id: traceId, backup_path: receipt.backup_path,
          cold_cleanup_status: backup.cold_refs.length ? "pending_reference_reconciliation" : "not_required", cold_files: backup.cold_refs.length };
      }
      if (this.legacyTrace(traceId) || this.traceShards.find("trace_archive", traceId)) throw new Error("Trace source requires reconciliation");
      const snapshot = this.traceShards.exportTrace(traceId), coldRefs = this.traceShards.traceColdReferences(traceId);
      const contents = JSON.stringify({ snapshot, cold_refs: coldRefs });
      if (`sha256:${createHash("sha256").update(contents).digest("hex")}` !== expectedDigest) throw new Error("Trace source changed; preview again");
      const storage = join(this.paths.root, "project", projectTracePartition(traceIdentity.canonicalId!));
      const directory = join(storage, "trace", "migration-backups");
      for (const path of [join(this.paths.root, "project"), storage, join(storage, "trace"), directory]) {
        try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const info = lstatSync(path);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Trace migration backup directory is unsafe");
      }
      const backupPath = join(directory, `${expectedDigest.slice(7)}.json`);
      try {
        const fd = openSync(backupPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
        if (process.platform !== "win32") { const parent = openSync(directory, constants.O_RDONLY); try { fsyncSync(parent); } finally { closeSync(parent); } }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || this.readTraceMigrationBackup(backupPath).toString("utf8") !== contents) throw error;
      }
      const staged = new TraceShardStore(storage);
      try {
        staged.importLegacy(traceId, snapshot.records, snapshot.events);
        if (JSON.stringify(staged.exportTrace(traceId)) !== JSON.stringify(snapshot)) throw new Error("Project Trace migration readback mismatch");
      } finally { staged.close(); }
      this.transaction(database => {
        database.exec("CREATE TABLE IF NOT EXISTS trace_project_owners(trace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root TEXT NOT NULL)");
        database.exec("CREATE TABLE IF NOT EXISTS trace_project_migrations(trace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root TEXT NOT NULL, digest TEXT NOT NULL, backup_path TEXT NOT NULL)");
        const owner = database.prepare("SELECT project_id,root FROM trace_project_owners WHERE trace_id=?").get(traceId) as { project_id: string; root: string } | undefined;
        if (owner && (owner.project_id !== projectId || owner.root !== roots[0])) throw new Error("Trace owner cannot change");
        if (!owner) database.prepare("INSERT INTO trace_project_owners VALUES(?,?,?)").run(traceId, projectId, roots[0]);
        database.prepare("INSERT OR IGNORE INTO trace_project_migrations VALUES(?,?,?,?,?)").run(traceId, projectId, roots[0], expectedDigest, backupPath);
        const receipt = database.prepare("SELECT project_id,root,digest,backup_path FROM trace_project_migrations WHERE trace_id=?").get(traceId) as { project_id: string; root: string; digest: string; backup_path: string };
        if (receipt.project_id !== projectId || receipt.root !== roots[0] || receipt.digest !== expectedDigest || receipt.backup_path !== backupPath) throw new Error("Trace migration receipt conflict");
      });
      for (const row of snapshot.records) if (row.kind !== "trace") this.indexProjectTraceChild(row.kind, row.id, JSON.parse(row.payload_json) as JsonObject);
      const ids = (kind: string) => [...new Set(snapshot.records.filter(row => row.kind === kind).map(row => row.id))];
      this.traceShards.remove(traceId, ids("trace_event"), ids("trace_feedback"), ids("telemetry_event"));
      return { status: "migrated", trace_id: traceId, backup_path: backupPath, cold_cleanup_status: coldRefs.length ? "pending_reference_reconciliation" : "not_required", cold_files: coldRefs.length };
    });
  }

  /** Read the unique current registration without creating a project directory. */
  projectTraceRegisteredRoot(projectId: string): string | null {
    const roots = this.projectRoots(projectId);
    return roots.length === 1 ? roots[0]! : null;
  }

  /** Bind a new project Trace only after verifying its unique registered root. */
  bindProjectTrace(traceId: string, projectId: string, projectRoot?: string): void {
    this.assertOwnerWritable();
    if (!traceId || !projectId || projectRoot !== undefined && !isAbsolute(projectRoot)) throw new Error("Project Trace binding is invalid");
    this.withProjectWriteFence(projectId, () => this.bindProjectTraceFenced(traceId, projectId, projectRoot));
  }

  private bindProjectTraceFenced(traceId: string, projectId: string, projectRoot?: string): void {
    this.assertProjectLifecycle(projectId);
    const identity: { canonicalId?: string } = {};
    const roots = this.projectRoots(projectId, identity);
    if (identity.canonicalId) this.assertProjectLifecycle(identity.canonicalId);
    if (roots.length !== 1 || projectRoot !== undefined && realpathSync(projectRoot) !== roots[0]) throw new Error("Project Trace root does not match its registered project");
    this.transaction(database => {
      database.exec("CREATE TABLE IF NOT EXISTS trace_project_owners(trace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root TEXT NOT NULL)");
      const existing = database.prepare("SELECT project_id,root FROM trace_project_owners WHERE trace_id=?").get(traceId) as { project_id: string; root: string } | undefined;
      if (existing && (existing.project_id !== projectId || existing.root !== roots[0])) throw new Error("Trace owner cannot change");
      // Historical Traces without verified migration evidence remain on their original global owner.
      if (!existing && (this.legacyTrace(traceId) || this.traceShards.find("trace", traceId))) return;
      if (!existing) database.prepare("INSERT INTO trace_project_owners(trace_id,project_id,root) VALUES(?,?,?)").run(traceId, projectId, roots[0]);
    });
  }

  private assertProjectLifecycle(projectId: string): void {
    const bareId = projectId.startsWith("project:") ? projectId.slice(8) : projectId;
    for (const id of new Set([projectId, bareId, `project:${bareId}`])) {
      const lifecycle = this.find("project_lifecycle", id, undefined, false);
      if (lifecycle && lifecycle.status !== "available") throw new Error("PROJECT_LIFECYCLE_BLOCKED: project requires lifecycle review");
    }
  }

  private traceStore(traceId: string): TraceShardStore {
    if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_project_owners'").get()) return this.traceShards;
    const owner = this.database.prepare("SELECT project_id,root FROM trace_project_owners WHERE trace_id=?").get(traceId) as { project_id: string; root: string } | undefined;
    if (!owner) return this.traceShards;
    this.assertProjectLifecycle(owner.project_id);
    const traceIdentity: { canonicalId?: string } = {};
    const roots = this.projectRoots(owner.project_id, traceIdentity);
    if (roots.length !== 1 || roots[0] !== owner.root) throw new Error("Project Trace owner is unavailable or ambiguous");
    const canonicalId = traceIdentity.canonicalId!;
    this.assertProjectLifecycle(canonicalId);
    const legacyPartition = projectTracePartition(owner.project_id), canonicalPartition = projectTracePartition(canonicalId);
    if (legacyPartition !== canonicalPartition && lstatSync(join(this.paths.root, "project", legacyPartition), { throwIfNoEntry: false }))
      throw new Error("Project Trace legacy partition requires reconciliation");
    let shard = this.#projectTraceShards.get(canonicalId);
    if (!shard) {
      const projectDirectory = join(this.paths.root, "project"), storage = join(projectDirectory, canonicalPartition);
      for (const path of [projectDirectory, storage]) {
        try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const info = lstatSync(path);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Project Trace directory is unsafe");
      }
      shard = new TraceShardStore(storage); this.#projectTraceShards.set(canonicalId, shard);
    }
    return shard;
  }

  projectTraceArchiveRoot(traceId: string): string | null {
    const shard = this.traceStore(traceId);
    return shard === this.traceShards ? null : dirname(shard.directory);
  }

  /** Close cached project Trace handles before a lifecycle transition removes or restores the partition. */
  closeProjectTraceShard(projectId: string): void {
    const identity: { canonicalId?: string } = {};
    this.projectRoots(projectId, identity);
    const canonicalId = identity.canonicalId ?? (projectId.startsWith("project:") ? projectId.slice("project:".length) : projectId);
    const shard = this.#projectTraceShards.get(canonicalId);
    if (!shard) return;
    shard.close(); this.#projectTraceShards.delete(canonicalId);
  }

  private projectTraceStores(): TraceShardStore[] {
    if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_project_owners'").get()) return [];
    const owners = this.database.prepare("SELECT MIN(trace_id) trace_id FROM trace_project_owners GROUP BY root").all() as Array<{ trace_id: string }>;
    return owners.map(owner => this.traceStore(owner.trace_id));
  }

  private readProjectTraceSnapshot<T>(operation: () => T): T {
    const sources = [...new Set([this.#projectAliasSource, this.projectLifecycleSource()].filter((source): source is ProjectAuthoritySource => source !== null))];
    const read = (index: number): T => {
      const source = sources[index];
      if (!source) return this.readSnapshot(operation);
      if (!source.readSnapshot) throw new Error("Partial Trace scans require snapshot-capable project authorities");
      return source.readSnapshot(() => read(index + 1));
    };
    return read(0);
  }

  private scanProjectTraceStores<T>(read: (shard: TraceShardStore) => T): { values: T[]; omitted: TracePartitionOmission[]; omittedCount: number } {
    if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_project_owners'").get()) return { values: [], omitted: [], omittedCount: 0 };
    type Owner = { trace_id: string; project_id: string; root: string };
    const statement = this.database.prepare("SELECT MIN(trace_id) trace_id,project_id,root FROM trace_project_owners WHERE ? IS NULL OR root > ? OR (root = ? AND project_id > ?) GROUP BY root,project_id ORDER BY root,project_id LIMIT 256");
    const values: T[] = [], omitted: TracePartitionOmission[] = [];
    const omittedIds = new Set<string>();
    const scanGroup = (group: Owner[]) => {
      try {
        const shards = new Set(group.map(owner => this.traceStore(owner.trace_id)));
        values.push(read(shards.values().next().value!));
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const projectIds = group.map(owner => owner.project_id);
        for (const id of projectIds) {
          const identity: { canonicalId?: string } = {};
          try { this.projectRoots(id, identity); } catch { /* An unverified alias remains a separate omitted identity. */ }
          const canonical = identity.canonicalId ?? id;
          omittedIds.add(canonical.startsWith("project:") ? canonical.slice(8) : canonical);
        }
        const reason = /PROJECT_LIFECYCLE_BLOCKED/u.test(message) ? "lifecycle_blocked" : /PROJECT_SCOPE_CONFLICT|legacy identity is ambiguous|legacy alias digest is invalid|legacy partition requires reconciliation/u.test(message)
          ? "identity_conflict" : /owner is unavailable or ambiguous|storage root is unavailable or ambiguous/u.test(message)
            ? "unavailable_or_ambiguous" : "partition_read_failed";
        omitted.push({ project_ids: projectIds, reason, error_fingerprint: `sha256:${createHash("sha256").update(`${error instanceof Error ? error.name : "NonErrorThrow"}:${message}`).digest("hex")}` });
      }
    };
    let group: Owner[] = [], rootCursor: string | null = null, projectCursor = "";
    for (;;) {
      const owners = statement.all(rootCursor, rootCursor, rootCursor, projectCursor) as Owner[];
      if (!owners.length) break;
      for (const owner of owners) {
        if (group.length && group[0]!.root !== owner.root) { scanGroup(group); group = []; }
        group.push(owner);
      }
      const last = owners[owners.length - 1]!; rootCursor = last.root; projectCursor = last.project_id;
      if (owners.length < 256) break;
    }
    if (group.length) scanGroup(group);
    return { values, omitted, omittedCount: omittedIds.size };
  }

  private indexProjectTraceChild(kind: string, id: string, payload: JsonObject): void {
    if (!["trace_event", "trace_feedback", "telemetry_event"].includes(kind) || typeof payload.trace_id !== "string") return;
    if (this.traceStore(payload.trace_id) === this.traceShards) return;
    this.database.exec("CREATE TABLE IF NOT EXISTS trace_project_children(kind TEXT NOT NULL,id TEXT NOT NULL,trace_id TEXT NOT NULL,PRIMARY KEY(kind,id))");
    const readOwner = () => this.database.prepare("SELECT trace_id FROM trace_project_children WHERE kind=? AND id=?").get(kind, id) as { trace_id: string } | undefined;
    const previous = readOwner();
    if (previous && previous.trace_id !== payload.trace_id) {
      // Wait for the original shard writer before deciding that its index is an orphan.
      // A busy failure remains retryable; never reclaim an in-flight reservation.
      const priorStore = this.traceStore(previous.trace_id);
      const exists = priorStore.transaction(previous.trace_id, () => Boolean(priorStore.find(kind, id, undefined, previous.trace_id)));
      if (exists) throw new Error("Trace child id is already bound to another Trace");
      this.database.prepare("DELETE FROM trace_project_children WHERE kind=? AND id=? AND trace_id=?").run(kind, id, previous.trace_id);
    }
    this.database.prepare("INSERT OR IGNORE INTO trace_project_children(kind,id,trace_id) VALUES(?,?,?)").run(kind, id, payload.trace_id);
    if (readOwner()?.trace_id !== payload.trace_id) throw new Error("Trace child id is already bound to another Trace");
  }

  private findProjectTraceRecord(kind: string, id: string, version?: number, metadata = false): JsonObject | null {
    if (kind === "trace" || kind === "trace_archive") {
      const shard = this.traceStore(id);
      return shard === this.traceShards ? null : metadata ? shard.findMetadata(kind, id, version) : shard.find(kind, id, version);
    }
    if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_project_owners'").get()) return null;
    if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_project_children'").get()) {
      const index = this.database.prepare("SELECT trace_id FROM trace_project_children WHERE kind=? AND id=?").get(kind, id) as { trace_id: string } | undefined;
      if (index) {
        const shard = this.traceStore(index.trace_id);
        const record = metadata ? shard.findMetadata(kind, id, version) : shard.find(kind, id, version, index.trace_id);
        if (record && record.trace_id === index.trace_id) return record;
      }
    }
    let result: JsonObject | null = null;
    for (const shard of this.projectTraceStores()) {
      const value = metadata ? shard.findMetadata(kind, id, version) : shard.find(kind, id, version);
      if (value && result) throw new Error("Trace child id is ambiguous across project owners");
      if (value) result = value;
    }
    return result;
  }

  /** Keep all writes for one Trace on its own WAL writer, while old Traces stay on the legacy database. */
  traceTransaction<T>(traceId: string, operation: () => T): T {
    return withProjectFenceTransaction(() => this.withTraceProjectFence(traceId, () => this.traceTransactionFenced(traceId, () => synchronousProjectFenceResult(operation()))));
  }

  private withTraceProjectFence<T>(traceId: string, operation: () => T): T {
    if (!this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_project_owners'").get()) return operation();
    const owner = this.database.prepare("SELECT project_id FROM trace_project_owners WHERE trace_id=?").get(traceId) as { project_id: string } | undefined;
    return owner ? this.withProjectWriteFence(owner.project_id, operation) : operation();
  }

  private traceTransactionFenced<T>(traceId: string, operation: () => T): T {
    if (!this.legacyTrace(traceId)) {
      const target = this.traceStore(traceId);
      if (target !== this.traceShards) return target.transaction(traceId, operation);
      const routed = target.transaction(traceId, () => this.traceStore(traceId) === target
        ? { moved: false as const, value: operation() } : { moved: true as const });
      return routed.moved ? this.traceStore(traceId).transaction(traceId, operation) : routed.value;
    }
    const routed = this.transaction(() => this.legacyTrace(traceId)
      ? { legacy: true as const, value: operation() }
      : { legacy: false as const });
    return routed.legacy ? routed.value : this.traceStore(traceId).transaction(traceId, operation);
  }

  private legacyTrace(traceId: string): boolean {
    return this.database.prepare("SELECT 1 FROM records WHERE kind='trace' AND id=? LIMIT 1").get(traceId) !== undefined;
  }

  private traceWriteIsLegacy(kind: string, id: string, payload: JsonObject): boolean {
    if (this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id)) return true;
    const traceId = kind === "trace" || kind === "trace_archive" ? id : payload.trace_id;
    return typeof traceId === "string" && this.legacyTrace(traceId);
  }

  /** Recheck a legacy Trace route while holding the primary writer before a direct record write. */
  private writeTraceRecord<T>(kind: string, id: string, payload: JsonObject,
    writeLegacy: (database: DatabaseSync) => T, writeShard: () => T): T {
    const traceId = kind === "trace" || kind === "trace_archive" ? id : String(payload.trace_id ?? "");
    return this.withTraceProjectFence(traceId, () => this.writeTraceRecordFenced(kind, id, payload, writeLegacy, writeShard));
  }

  private writeTraceRecordFenced<T>(kind: string, id: string, payload: JsonObject,
    writeLegacy: (database: DatabaseSync) => T, writeShard: () => T): T {
    if (!this.traceWriteIsLegacy(kind, id, payload)) return writeShard();
    const routed = this.transaction(database => this.traceWriteIsLegacy(kind, id, payload)
      ? { legacy: true as const, value: writeLegacy(database) }
      : { legacy: false as const });
    return routed.legacy ? routed.value : writeShard();
  }

  private cleanupMemoryRows(rows: PartitionRow[]): void {
    if (!rows.length) return;
    const clean = () => {
      const groups = new Map<string, PartitionRow[]>();
      for (const row of rows) {
        const pointer = this.partitionPointer(row.kind, row.logicalId ?? row.id, row.version);
        if (pointer?.file === row.file && (pointer.recordId ?? row.logicalId ?? row.id) === row.id) continue;
        const group = groups.get(row.file) ?? [];
        group.push(row); groups.set(row.file, group);
      }
      for (const [file, group] of groups) {
        const database = this.#memoryDatabases.get(file)!;
        this.transactionOn(database, () => {
          const deleteRecord = database.prepare("DELETE FROM records WHERE kind=? AND id=? AND version=?");
          const deleteIndex = database.prepare("DELETE FROM content_index WHERE kind=? AND id=? AND version=?");
          for (const row of group) {
            deleteRecord.run(row.kind, row.id, row.version);
            deleteIndex.run(row.kind, row.id, row.version);
          }
        });
      }
    };
    // Hold the publication lock while checking references and retiring rows.
    // This is maintenance after writes; normal partition reads remain read-only.
    if (this.#transactionDepth > 0) { clean(); return; }
    this.database.exec("BEGIN IMMEDIATE");
    this.#transactionDepth += 1;
    try { clean(); this.database.exec("COMMIT"); }
    catch (error) { this.database.exec("ROLLBACK"); throw error; }
    finally { this.#transactionDepth -= 1; }
  }

  legacyDatabaseDetected(): boolean {
    return existsSync(this.paths.legacyDatabaseFile);
  }

  bindSessionStorageHost(sessionId: string, host: string): string {
    this.assertOwnerWritable();
    // Historical identity rows remain readable for migration. New bindings are
    // deterministic and must never persist session identifiers.
    return sessionStorageDirectoryForScopeId(this.paths, sessionStorageScopeId(host, sessionId));
  }

  resolveSessionStorageScopeId(sessionId: string, requestedHost?: string): string {
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("session_id must be a non-empty identifier under 65536 UTF-8 bytes");
    const parsed = parseSessionStorageScopeId(sessionId);
    if (parsed) {
      if (requestedHost && parsed.host !== requestedHost) throw new Error("Session storage scope Host does not match the requested Host");
      return sessionId;
    }
    if (requestedHost) return sessionStorageScopeId(requestedHost, sessionId);
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const bindings = this.list("session_storage_identity", 10_000, item => item.session_digest === digest && item.session_id === sessionId, false);
    const scopeIds = [...new Set(bindings.map(item => String(item.scope_id ?? "")).filter(Boolean))];
    if (scopeIds.length > 1) throw new Error("Session storage Host is ambiguous; specify the Host identity");
    if (scopeIds.length === 1) return parseSessionStorageScopeId(scopeIds[0]!)?.host === "craft-mcp" ? sessionId : scopeIds[0]!;
    const legacy = this.find("session_storage_identity", `session_storage_${digest}`);
    if (legacy?.session_id === sessionId && legacy.host !== "craft-mcp") return sessionStorageScopeId(String(legacy.observed_host ?? legacy.host), sessionId);
    return sessionId;
  }

  sessionStorageRoot(sessionId: string, create = false, requestedHost?: string): string {
    if (create) this.assertOwnerWritable();
    const parsed = parseSessionStorageScopeId(sessionId);
    if (parsed) {
      const identityId = `session_storage_${createHash("sha256").update(sessionId).digest("hex")}`;
      const binding = this.find("session_storage_identity", identityId);
      if (binding && (binding.scope_id !== sessionId || binding.host !== parsed.host || binding.session_digest !== parsed.digest))
        throw new Error("Session storage Host identity conflicts with its scope ID");
      return create ? ensureSessionStorageDirectoryForScopeId(this.paths, sessionId) : sessionStorageDirectoryForScopeId(this.paths, sessionId);
    }
    if (requestedHost) {
      if (create) this.bindSessionStorageHost(sessionId, requestedHost);
      const scopeId = sessionStorageScopeId(requestedHost, sessionId);
      return create ? ensureSessionStorageDirectoryForScopeId(this.paths, scopeId) : sessionStorageDirectoryForScopeId(this.paths, scopeId);
    }
    sessionStorageDirectory(this.paths, "craft-mcp", sessionId);
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const bindings = this.list("session_storage_identity", 10_000, item => item.session_digest === digest && item.session_id === sessionId, false);
    const hosts = [...new Set(bindings.map(item => String(item.host)))];
    if (hosts.length > 1) throw new Error("Session storage Host is ambiguous; specify the Host identity");
    const legacyId = `session_storage_${digest}`;
    const legacyBinding = this.find("session_storage_identity", legacyId);
    const host = hosts[0] ?? (legacyBinding?.session_id === sessionId ? String(legacyBinding.observed_host ?? legacyBinding.host) : "craft-mcp");
    if (create && !hosts.length && !legacyBinding) this.bindSessionStorageHost(sessionId, host);
    return create ? ensureSessionStorageDirectory(this.paths, host, sessionId) : sessionStorageDirectory(this.paths, host, sessionId);
  }

  /** Serialize only one session's Memory body writes and archive cleanup. */
  withSessionMemoryWriteGuard<T>(sessionId: string, operation: () => T): T {
    const root = this.sessionStorageRoot(sessionId, true);
    const file = join(root, ".memory-write-lock.db");
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error("Session Memory write lock is unsafe");
    const database = new DatabaseSync(file);
    try {
      database.exec("PRAGMA busy_timeout=0");
      try { database.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if (error instanceof Error && /locked|busy/iu.test(error.message)) throw new Error("SESSION_MEMORY_BUSY: retry session Memory operation", { cause: error });
        throw error;
      }
      try { const result = operation(); database.exec("COMMIT"); return result; }
      catch (error) { database.exec("ROLLBACK"); throw error; }
    } finally { database.close(); }
  }

  private learningAuthorityFile(scopeId: string, create: boolean): string | null {
    const roots = this.projectRoots(scopeId);
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const frozenRoot = typeof registration?.root === "string" ? registration.root : undefined;
    if (roots.length > 1 || (frozenRoot && roots.length === 1 && roots[0] !== frozenRoot)) return null;
    const root = roots[0] ?? frozenRoot;
    if (!root || realpathSync(root) !== root || !statSync(root).isDirectory()) return null;
    const directory = this.projectDomainDirectory(root, "memory", create);
    if (!directory) return null;
    const file = join(directory, "interaction-authority.sqlite");
    if (!existsSync(file) && !create) return null;
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Interaction authority must be a regular file");
    }
    return file;
  }

  private learningAuthorityId(scopeId: string): string { return createHash("sha256").update(scopeId).digest("hex"); }

  prepareLearningEnrollmentAuthority(scopeId: string): void {
    this.assertOwnerWritable();
    const anchor = this.learningAuthorityFile(scopeId, true);
    if (!anchor) throw new Error("Interaction authority project unavailable");
    const lockFile = join(dirname(anchor), "interaction-bootstrap.sqlite");
    if (existsSync(lockFile)) { const stat = lstatSync(lockFile); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Interaction bootstrap must be a regular file"); }
    const lock = new DatabaseSync(lockFile);
    try { lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"); this.initializeLearningEnrollmentAuthority(scopeId); lock.exec("COMMIT"); }
    catch (error) { try { lock.exec("ROLLBACK"); } catch {} throw error; } finally { lock.close(); }
  }

  private initializeLearningEnrollmentAuthority(scopeId: string): void {
    const id = this.learningAuthorityId(scopeId);
    const existing = this.find("interaction_authority_registration", id, undefined, false);
    if (existing) {
      if (!this.learningEnrollmentAuthority(scopeId)) this.recoverBootstrapLearningAuthority(scopeId);
      if (!this.learningEnrollmentAuthority(scopeId)) this.recoverCommittedLearningAuthority(scopeId);
      if (!this.learningEnrollmentAuthority(scopeId)) throw new Error("Interaction authority unavailable");
      return;
    }
    const file = this.learningAuthorityFile(scopeId, true);
    if (!file) throw new Error("Interaction authority project unavailable");
    const roots = this.projectRoots(scopeId);
    if (roots.length !== 1) throw new Error("Interaction authority project unavailable");
    const token = randomUUID(), db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS authority (id INTEGER PRIMARY KEY CHECK(id=1), registration TEXT NOT NULL, revision TEXT NOT NULL, generation TEXT NOT NULL, pending INTEGER NOT NULL, phase TEXT NOT NULL)");
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO authority(id,registration,revision,generation,pending,phase) VALUES(1,?,?,?,1,'bootstrap') ON CONFLICT(id) DO UPDATE SET registration=excluded.registration,revision=excluded.revision,generation=excluded.generation,pending=1,phase='bootstrap'").run(token, randomUUID(), randomUUID());
      db.exec("COMMIT");
      this.create("interaction_authority_registration", id, { scope: { kind: "project", id: scopeId }, token, root: roots[0] });
      db.exec("BEGIN IMMEDIATE");
      if (Number(db.prepare("UPDATE authority SET pending=0,phase='stable' WHERE id=1 AND registration=? AND pending=1 AND phase='bootstrap'").run(token).changes) !== 1) throw new Error("Interaction authority changed");
      db.exec("COMMIT");
    } finally { db.close(); }
  }

  private recoverBootstrapLearningAuthority(scopeId: string): boolean {
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const file = this.learningAuthorityFile(scopeId, false);
    if (!file || typeof registration?.token !== "string") return false;
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      const changed = db.prepare("UPDATE authority SET pending=0,phase='stable' WHERE id=1 AND registration=? AND pending=1 AND phase='bootstrap'").run(registration.token);
      db.exec("COMMIT"); return Number(changed.changes) === 1;
    } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); }
  }

  learningEnrollmentAuthority(scopeId: string): string | null {
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const file = this.learningAuthorityFile(scopeId, false);
    if (!registration || typeof registration.token !== "string" || !file) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT registration,generation,pending FROM authority WHERE id=1").get() as { registration?: string; generation?: string; pending?: number } | undefined;
      return row?.pending === 0 && row.registration === registration.token && typeof row.generation === "string" ? `${row.registration}:${row.generation}` : null;
    } catch { return null; } finally { db.close(); }
  }

  private acquireLearningLifecycle(scopeId: string): DatabaseSync {
    const anchor = this.learningAuthorityFile(scopeId, false);
    if (!anchor) throw new Error("Interaction authority unavailable");
    const file = join(dirname(anchor), "interaction-lifecycle.sqlite");
    if (existsSync(file)) { const stat = lstatSync(file); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Interaction lifecycle must be a regular file"); }
    const db = new DatabaseSync(file);
    try { db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"); return db; }
    catch (error) { db.close(); throw error; }
  }

  private releaseLearningLifecycle(db: DatabaseSync): void { try { db.exec("ROLLBACK"); } finally { db.close(); } }

  recoverCommittedLearningAuthority(scopeId: string): boolean {
    this.assertOwnerWritable();
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const file = this.learningAuthorityFile(scopeId, false);
    if (!file || typeof registration?.token !== "string") return false;
    const lifecycle = this.acquireLearningLifecycle(scopeId);
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      const row = db.prepare("SELECT registration,revision,pending FROM authority WHERE id=1").get() as { registration?: string; revision?: string; pending?: number } | undefined;
      const receipt = typeof row?.revision === "string" ? this.find("interaction_authority_receipt", row.revision, undefined, false) : null;
      if (row?.pending !== 1 || row.registration !== registration.token || !receipt || (receipt.scope as JsonObject | undefined)?.id !== scopeId || receipt.token !== row.revision) { db.exec("ROLLBACK"); return false; }
      db.prepare("UPDATE authority SET pending=0,phase='stable' WHERE id=1 AND registration=? AND revision=? AND pending=1 AND phase='mutation' ").run(registration.token, String(row.revision));
      db.exec("COMMIT"); return true;
    } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); this.releaseLearningLifecycle(lifecycle); }
  }

  inspectPendingLearningAuthority(scopeId: string): JsonObject {
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const file = this.learningAuthorityFile(scopeId, false);
    if (!file || typeof registration?.token !== "string") return { status: "unavailable" };
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT registration,revision,pending,phase FROM authority WHERE id=1").get() as { registration?: string; revision?: string; pending?: number; phase?: string } | undefined;
      if (!row || row.registration !== registration.token || typeof row.revision !== "string") return { status: "unavailable" };
      if (row.pending !== 1) return { status: "ready" };
      const receipt = this.find("interaction_authority_receipt", row.revision, undefined, false);
      return { status: "pending", phase: row.phase, revision: row.revision, committed_receipt: Boolean(receipt && (receipt.scope as JsonObject | undefined)?.id === scopeId && receipt.token === row.revision), content_stored: false };
    } catch { return { status: "unavailable" }; } finally { db.close(); }
  }

  resolvePendingLearningAuthority(scopeId: string, revision: string, decision: string): JsonObject {
    this.assertOwnerWritable();
    if (decision !== "accept_current_project_authorization" || !/^[a-f0-9-]{36}$/u.test(revision)) throw new Error("Explicit current authorization decision is required");
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const file = this.learningAuthorityFile(scopeId, false);
    if (!file || typeof registration?.token !== "string") throw new Error("Interaction authority unavailable");
    const lifecycle = this.acquireLearningLifecycle(scopeId);
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      const row = db.prepare("SELECT registration,revision,pending,phase FROM authority WHERE id=1").get() as { registration?: string; revision?: string; pending?: number; phase?: string } | undefined;
      if (row?.registration !== registration.token || row.revision !== revision || row.pending !== 1 || row.phase !== "mutation") throw new Error("Interaction authority pending state changed");
      if (this.find("interaction_authority_receipt", revision, undefined, false)) throw new Error("Committed authority mutation must use receipt recovery");
      const next = randomUUID();
      db.prepare("UPDATE authority SET revision=?,generation=?,pending=0,phase='stable' WHERE id=1 AND registration=? AND revision=? AND pending=1").run(next, randomUUID(), registration.token, revision);
      db.exec("COMMIT");
      return { status: "resolved", authorization: "caller_declared_current_state", previous_revision: revision, content_stored: false };
    } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); this.releaseLearningLifecycle(lifecycle); }
  }

  async withLearningEnrollmentAuthority<T>(scopeId: string, operation: () => Promise<T>): Promise<T> {
    this.assertOwnerWritable();
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const file = this.learningAuthorityFile(scopeId, false);
    if (!file || typeof registration?.token !== "string") throw new Error("Interaction authority unavailable");
    const lifecycle = this.acquireLearningLifecycle(scopeId);
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      const row = db.prepare("SELECT registration,pending FROM authority WHERE id=1").get() as { registration?: string; pending?: number } | undefined;
      if (row?.pending !== 0 || row.registration !== registration.token) throw new Error("Interaction authority unavailable");
      const result = await operation(); db.exec("COMMIT"); return result;
    } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; } finally { db.close(); this.releaseLearningLifecycle(lifecycle); }
  }

  withLearningScopeMutation<T>(scopeId: string, operation: () => T, equivalentPathRepair = false): T {
    this.assertOwnerWritable();
    const registration = this.find("interaction_authority_registration", this.learningAuthorityId(scopeId), undefined, false);
    const root = typeof registration?.root === "string" ? registration.root : undefined;
    const guardedOperation = () => {
      if (!equivalentPathRepair || !root || this.#learningPathRepair) return operation();
      this.#learningPathRepair = { scopeId, root };
      try { return operation(); } finally { this.#learningPathRepair = null; }
    };
    const scope = { kind: "project", id: scopeId };
    const payload = equivalentPathRepair && root ? { scope, status: "active", alias_kind: "path", alias: root } : { scope };
    return this.protectedLearningMutation("scope_alias", `scope_guard_${this.learningAuthorityId(scopeId)}`, payload, guardedOperation);
  }

  private assertLearningPathRepair(kind: string, payload: JsonObject): void {
    if (!this.#learningPathRepair) return;
    const { scopeId, root } = this.#learningPathRepair;
    if (kind === "scope_alias") {
      const scope = payload.scope as JsonObject | undefined;
      if (scope?.kind === "project" && scope.id === scopeId && payload.status === "active" && payload.alias_kind === "path" && typeof payload.alias === "string" && realpathSync(payload.alias) === root) return;
    }
    if (kind === "project_identity") {
      const scope = payload.canonical_scope as JsonObject | undefined;
      if (scope?.kind === "project" && scope.id === scopeId && payload.local_path_alias === root) return;
    }
    throw new Error("Learning path repair cannot change authorization");
  }

  private protectedLearningBatch<T>(entries: readonly SaveEntry[], operation: () => T, creating = false): T {
    const managed = entries.filter(entry => ["context_learning_enrollment", "scope_alias", "project_identity"].includes(entry.kind));
    const protectedEntries = managed.filter(entry => {
      const scope = (entry.kind === "project_identity" ? entry.payload.canonical_scope : entry.payload.scope) as JsonObject | undefined;
      const prior = this.find(entry.kind, entry.id, undefined, false);
      const old = (entry.kind === "project_identity" ? prior?.canonical_scope : prior?.scope) as JsonObject | undefined;
      return [scope, old].some(item => item?.kind === "project" && typeof item.id === "string" && this.find("interaction_authority_registration", this.learningAuthorityId(item.id), undefined, false));
    });
    if (!protectedEntries.length) return operation();
    const first = protectedEntries[0]!;
    const scopeOf = (entry: SaveEntry) => entry.kind === "project_identity" ? entry.payload.canonical_scope : entry.payload.scope;
    if (protectedEntries.some(entry => JSON.stringify(scopeOf(entry)) !== JSON.stringify(scopeOf(first))
      || (this.find(entry.kind, entry.id, undefined, false) && JSON.stringify(entry.kind === "project_identity" ? this.find(entry.kind, entry.id, undefined, false)!.canonical_scope : this.find(entry.kind, entry.id, undefined, false)!.scope) !== JSON.stringify(scopeOf(entry))))) throw new Error("Learning authorization batch must have one scope");
    return this.protectedLearningMutation(first.kind, first.id, first.payload, operation, () => {
      const versions = new Map<string, Set<number>>();
      for (const entry of entries) {
        const key = JSON.stringify([entry.kind, entry.id]);
        let used = versions.get(key);
        if (!used) {
          used = new Set((this.database.prepare("SELECT version FROM records WHERE kind=? AND id=?").all(entry.kind, entry.id) as Array<{ version: number }>).map(row => Number(row.version)));
          versions.set(key, used);
        }
        if (creating && used.size) throw new Error(`${entry.kind} already exists: ${entry.id}`);
        const version = creating ? 1 : entry.version ?? Math.max(0, ...used) + 1;
        if (used.has(version)) throw new Error(`${entry.kind} version already exists: ${entry.id}`);
        used.add(version);
      }
    }, protectedEntries.length > 1);
  }

  private protectedLearningMutation<T>(kind: string, id: string, payload: JsonObject, operation: () => T, preflight: () => void = () => {}, forceInvalidate = false): T {
    if (this.#learningMutationDepth) return operation();
    const scope = (kind === "project_identity" ? payload.canonical_scope : payload.scope) as JsonObject | undefined, current = this.find(kind, id, undefined, false);
    const oldScope = (kind === "project_identity" ? current?.canonical_scope : current?.scope) as JsonObject | undefined;
    const registered = (candidate: JsonObject | undefined) => candidate?.kind === "project" && typeof candidate.id === "string"
      && Boolean(this.find("interaction_authority_registration", this.learningAuthorityId(candidate.id), undefined, false));
    const isProtected = registered(scope) || registered(oldScope);
    if (isProtected && current && JSON.stringify(oldScope) !== JSON.stringify(scope)) throw new Error("Learning authorization scope cannot change");
    if (!isProtected || !scope || typeof scope.id !== "string") {
      this.#learningMutationDepth++; try { return operation(); } finally { this.#learningMutationDepth--; }
    }
    if (this.#transactionDepth > 0) throw new Error("Learning enrollment mutation cannot run inside a transaction");
    const file = this.learningAuthorityFile(scope.id, false);
    if (!file) throw new Error("Interaction authority unavailable");
    const lifecycle = this.acquireLearningLifecycle(scope.id);
    const db = new DatabaseSync(file);
    const token = randomUUID();
    try {
      db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      const row = db.prepare("SELECT pending FROM authority WHERE id=1").get() as { pending?: number } | undefined;
      if (row?.pending !== 0) throw new Error("Interaction authorization pending");
      preflight();
      const roots = this.projectRoots(scope.id);
      const frozen = this.find("interaction_authority_registration", this.learningAuthorityId(scope.id), undefined, false)?.root;
      let equivalentAlias = false;
      if (kind === "scope_alias" && payload.status === "active" && payload.alias_kind === "path" && typeof payload.alias === "string"
        && roots.length === 1 && roots[0] === frozen && (!current || current.status === "active" && current.alias_kind === "path" && current.alias === payload.alias)) {
        try { equivalentAlias = realpathSync(payload.alias) === frozen; } catch { equivalentAlias = false; }
      }
      const equivalentIdentity = kind === "project_identity" && !current && roots.length === 1 && roots[0] === frozen && payload.local_path_alias === frozen;
      if (!forceInvalidate && (equivalentAlias || equivalentIdentity)) db.prepare("UPDATE authority SET revision=?,pending=1,phase='mutation' WHERE id=1").run(token);
      else db.prepare("UPDATE authority SET revision=?,generation=?,pending=1,phase='mutation' WHERE id=1").run(token, randomUUID());
      db.exec("COMMIT");
      this.#learningMutationDepth++;
      try { const result = this.transaction(() => {
          const value = operation();
          this.create("interaction_authority_receipt", token, { scope, token, content_stored: false });
          return value;
        });
        db.exec("BEGIN IMMEDIATE");
        if (Number(db.prepare("UPDATE authority SET pending=0,phase='stable' WHERE id=1 AND revision=? AND pending=1 AND phase='mutation' ").run(token).changes) !== 1) throw new Error("Interaction authority changed");
        db.exec("COMMIT"); return result;
      } finally { this.#learningMutationDepth--; }
    } finally { try { db.close(); } finally { this.releaseLearningLifecycle(lifecycle); } }
  }

  private assertOwnerScope(kind: string, id: string, payload: JsonObject): void {
    if (!this.#ownerRecords) return;
    const current = this.find(kind, id, undefined, false);
    if (current && JSON.stringify(this.memoryScope(kind, { ...current, id }, true, true)) !== JSON.stringify(this.memoryScope(kind, { ...payload, id }, true, true))) throw new Error("Record cannot change storage scope");
  }

  save(kind: string, id: string, payload: JsonObject, version?: number): JsonObject {
    this.assertLearningPathRepair(kind, payload);
    this.assertOwnerWritable();
    this.assertLifecycleAuthority(kind);
    if (["context_learning_enrollment", "scope_alias", "project_identity"].includes(kind) && !this.#learningMutationDepth) return this.protectedLearningMutation(kind, id, payload, () => this.save(kind, id, payload, version), () => { if (version !== undefined && this.find(kind, id, version, false)) throw new Error(`${kind} version already exists: ${id}`); });
    this.assertPartitionDomain(kind, id, payload);
    const existingPointer = this.partitionPointer(kind, id);
    this.assertOwnerScope(kind, id, payload);
    if (this.memoryScope(kind, { ...payload, id }, true, Boolean(existingPointer)) && (!this.#ownerRecords || INTERACTION_CANDIDATE_KINDS.has(kind) || ["experience", "notes"].includes(String(this.partitionDomain(kind, { ...payload, id }))))) {
      if (kind === "evolution_cycle" && existingPointer?.domain === "evolution") return this.saveEvolutionPartition(id, payload, version);
      return this.writeMemory(kind, id, payload, "save", undefined, version);
    }
    if (TRACE_SHARDED_KINDS.has(kind)) return this.writeTraceRecord(kind, id, payload,
      database => { this.assertPartitionDomain(kind, id, payload); return this.insert(database, { kind, id, payload, version }); },
      () => this.traceStore(kind === "trace" || kind === "trace_archive" ? id : String(payload.trace_id)).save(kind, id, payload, version));
    if (CODEBASE_GRAPH_KINDS.has(kind) && this.codebaseShards.raw(kind, id)
      && !this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id))
      return this.codebaseShards.save(kind, id, payload, version);
    return this.transaction((database) => {
      this.assertPartitionDomain(kind, id, payload);
      return this.insert(database, { kind, id, payload, version });
    });
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    this.assertLearningPathRepair(kind, payload);
    this.assertOwnerWritable();
    this.assertLifecycleAuthority(kind);
    if (["context_learning_enrollment", "scope_alias", "project_identity"].includes(kind) && !this.#learningMutationDepth) return this.protectedLearningMutation(kind, id, payload, () => this.create(kind, id, payload), () => { if (this.find(kind, id, undefined, false)) throw new Error(`${kind} already exists: ${id}`); });
    if (this.memoryScope(kind, { ...payload, id }) && (!this.#ownerRecords || INTERACTION_CANDIDATE_KINDS.has(kind) || ["experience", "notes"].includes(String(this.partitionDomain(kind, { ...payload, id }))))) return this.writeMemory(kind, id, payload, "create");
    if (TRACE_SHARDED_KINDS.has(kind)) return this.writeTraceRecord(kind, id, payload,
      database => {
        const existing = database.prepare("SELECT 1 present FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id);
        if (existing) throw new Error(`${kind} already exists: ${id}`);
        return this.insert(database, { kind, id, payload, version: 1 });
      },
      () => {
        const traceId = kind === "trace" || kind === "trace_archive" ? id : String(payload.trace_id);
        const shard = this.traceStore(traceId);
        return shard.transaction(traceId, () => {
          const result = shard.create(kind, id, payload);
          this.indexProjectTraceChild(kind, id, payload);
          return result;
        });
      });
    if (CODEBASE_GRAPH_KINDS.has(kind) && this.codebaseShards.raw(kind, id)) throw new Error(`${kind} already exists: ${id}`);
    return this.transaction((database) => {
      const existing = database.prepare("SELECT 1 present FROM records WHERE kind=? AND id=? LIMIT 1")
        .get(kind, id);
      if (existing) throw new Error(`${kind} already exists: ${id}`);
      return this.insert(database, { kind, id, payload, version: 1 });
    });
  }

  /** Create an immutable set atomically with one transaction/savepoint and bounded duplicate checks. */
  createBatch(entries: readonly SaveEntry[]): JsonObject[] {
    this.assertOwnerWritable();
    for (const entry of entries) this.assertLifecycleAuthority(entry.kind);
    if (!entries.length) return [];
    if (entries.some(entry => ["context_learning_enrollment", "scope_alias", "project_identity"].includes(entry.kind))) return this.protectedLearningBatch(entries, () => this.transaction(() => entries.map(entry => this.create(entry.kind, entry.id, entry.payload))), true);
    const traceId = this.traceBatchId(entries);
    if (traceId) return this.traceTransaction(traceId, () => entries.map(entry => this.create(entry.kind, entry.id, entry.payload)));
    if (this.#ownerRecords || this.#recordFiles) return this.transaction(() => entries.map(entry => this.create(entry.kind, entry.id, entry.payload)));
    if (entries.some(entry => this.partitionDomain(entry.kind, entry.payload))) {
      return this.transaction(() => entries.map(entry => this.create(entry.kind, entry.id, entry.payload)));
    }
    return this.transaction((database) => {
      const seen = new Set<string>();
      const idsByKind = new Map<string, string[]>();
      for (const entry of entries) {
        const key = JSON.stringify([entry.kind, entry.id]);
        if (seen.has(key)) throw new Error(`${entry.kind} already exists: ${entry.id}`);
        seen.add(key);
        const ids = idsByKind.get(entry.kind) ?? [];
        ids.push(entry.id);
        idsByKind.set(entry.kind, ids);
      }
      for (const [kind, ids] of idsByKind) for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);
        const placeholders = chunk.map(() => "?").join(",");
        const existing = database.prepare(`SELECT id FROM records WHERE kind=? AND id IN (${placeholders}) LIMIT 1`)
          .get(kind, ...chunk) as { id: string } | undefined;
        if (existing) throw new Error(`${kind} already exists: ${existing.id}`);
      }
      const insert = database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
      return entries.map((entry) => {
        const payload = payloadOnly(entry.payload);
        const now = new Date().toISOString();
        insert.run(entry.kind, entry.id, 1, JSON.stringify(payload), now, now);
        return { ...payload, id: entry.id, version: 1, created_at: now, updated_at: now };
      });
    });
  }

  saveBatch(entries: SaveEntry[]): JsonObject[] {
    this.assertOwnerWritable();
    for (const entry of entries) this.assertLifecycleAuthority(entry.kind);
    if (!entries.length) return [];
    if (entries.some(entry => ["context_learning_enrollment", "scope_alias", "project_identity"].includes(entry.kind))) return this.protectedLearningBatch(entries, () => this.transaction(() => entries.map(entry => this.save(entry.kind, entry.id, entry.payload, entry.version))));
    const traceId = this.traceBatchId(entries);
    if (traceId) return this.traceTransaction(traceId, () => entries.map(entry => this.save(entry.kind, entry.id, entry.payload, entry.version)));
    return this.transaction(() => entries.map(entry => this.save(entry.kind, entry.id, entry.payload, entry.version)));
  }

  private traceBatchId(entries: readonly SaveEntry[]): string | null {
    if (!entries.some(entry => TRACE_SHARDED_KINDS.has(entry.kind))) return null;
    const ids = entries.map(entry => TRACE_SHARDED_KINDS.has(entry.kind)
      ? entry.kind === "trace" || entry.kind === "trace_archive" ? entry.id : entry.payload.trace_id
      : null);
    if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== 1)
      throw new Error("Trace batch must contain one Trace and no unrelated records");
    return ids[0] as string;
  }

  updateIfVersion(kind: string, id: string, expectedVersion: number, payload: JsonObject): JsonObject {
    this.assertLearningPathRepair(kind, payload);
    this.assertOwnerWritable();
    this.assertLifecycleAuthority(kind);
    if (["context_learning_enrollment", "scope_alias", "project_identity"].includes(kind) && !this.#learningMutationDepth) return this.protectedLearningMutation(kind, id, payload, () => this.updateIfVersion(kind, id, expectedVersion, payload), () => { if (Number(this.find(kind, id, undefined, false)?.version ?? 0) !== expectedVersion) throw new Error(`Concurrent update detected for ${kind}: ${id}`); });
    this.assertPartitionDomain(kind, id, payload);
    this.assertOwnerScope(kind, id, payload);
    if (this.memoryScope(kind, { ...payload, id }) && (!this.#ownerRecords || INTERACTION_CANDIDATE_KINDS.has(kind) || ["experience", "notes"].includes(String(this.partitionDomain(kind, { ...payload, id }))))) return this.writeMemory(kind, id, payload, "save", expectedVersion);
    if (TRACE_SHARDED_KINDS.has(kind)) {
      const traceId = kind === "trace" || kind === "trace_archive" ? id : String(payload.trace_id ?? "");
      return this.writeTraceRecord(kind, id, payload, database => {
        this.assertPartitionDomain(kind, id, payload);
        const current = Number((database.prepare(
          "SELECT COALESCE(MAX(version),0) AS version FROM records WHERE kind=? AND id=?",
        ).get(kind, id) as { version: number }).version);
        if (current !== expectedVersion) throw new Error(`Concurrent update detected for ${kind}: ${id}`);
        return this.insert(database, { kind, id, payload, version: current + 1 });
      }, () => this.traceStore(traceId).transaction(traceId, () => {
        const current = this.traceStore(traceId).find(kind, id, undefined, traceId);
        if (Number(current?.version ?? 0) !== expectedVersion) throw new Error(`Concurrent update detected for ${kind}: ${id}`);
        return this.traceStore(traceId).save(kind, id, payload, expectedVersion + 1);
      }));
    }
    if (CODEBASE_GRAPH_KINDS.has(kind) && !this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id)) {
      const current = this.codebaseShards.raw(kind, id);
      if (current) {
        if (current.version !== expectedVersion) throw new Error(`Concurrent update detected for ${kind}: ${id}`);
        return this.codebaseShards.save(kind, id, payload, expectedVersion + 1);
      }
    }
    return this.transaction((database) => {
      this.assertPartitionDomain(kind, id, payload);
      const current = Number((database.prepare(
        "SELECT COALESCE(MAX(version),0) AS version FROM records WHERE kind=? AND id=?",
      ).get(kind, id) as { version: number }).version);
      if (current !== expectedVersion) throw new Error(`Concurrent update detected for ${kind}: ${id}`);
      return this.insert(database, { kind, id, payload, version: current + 1 });
    });
  }

  private insert(database: DatabaseSync, entry: SaveEntry): JsonObject {
      const { kind, id, version } = entry;
      const payload = payloadOnly(entry.payload);
      const now = new Date().toISOString();
      const next = version ?? Number((database.prepare(
        "SELECT COALESCE(MAX(version),0)+1 AS version FROM records WHERE kind=? AND id=?",
      ).get(kind, id) as { version: number }).version);
      const stored = this.#recordFiles?.write(kind, id, next, payload, now, now) ?? payload;
      database.prepare(`INSERT INTO records(
        kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)`)
        .run(kind, id, next, JSON.stringify(stored), now, now);
      return { ...payload, id, version: next, created_at: now, updated_at: now };
  }

  /** Advance a project Evolution Cycle and append its event in one project-local transaction. */
  advanceEvolutionCycle(id: string, expectedVersion: number, payload: JsonObject, eventType: string, eventPayload: JsonObject): JsonObject {
    this.assertOwnerWritable();
    const pointer = this.partitionPointer("evolution_cycle", id);
    if (!this.#ownerRecords && pointer?.domain !== "evolution") throw new Error("Evolution Cycle project partition is unavailable");
    const database = this.#ownerRecords ? this.database : this.memoryDatabase(pointer!.scope, "evolution").database;
    const stream = `evolution:${id}`;
    return this.transactionOn(database, () => {
      const priorRow = database.prepare("SELECT * FROM records WHERE kind='evolution_cycle' AND id=? ORDER BY version DESC LIMIT 1")
        .get(id) as Record<string, unknown> | undefined;
      if (!priorRow) throw new Error("Evolution Cycle partition record is unavailable");
      const current = this.record(priorRow, false);
      const transitionId = String(eventPayload.transition_id ?? "");
      if (!transitionId) throw new Error("Evolution Cycle event requires a transition ID");
      const priorEvent = database.prepare("SELECT * FROM events WHERE stream=? AND json_extract(payload_json,'$.transition_id')=? ORDER BY sequence DESC LIMIT 1")
        .get(stream, transitionId) as Record<string, unknown> | undefined;
      if (priorEvent) {
        const priorPayload = this.eventPayload(priorEvent);
        if (priorPayload.request_digest !== eventPayload.request_digest) throw new Error("Evolution Cycle transition idempotency conflict");
        return { cycle: current, event: priorPayload, idempotent: true };
      }
      if (Number(current.version) !== expectedVersion) throw new Error("Evolution Cycle version conflict; reread before advancing");
      const sequence = Number((database.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM events WHERE stream=?")
        .get(stream) as { sequence: number }).sequence);
      if (eventPayload.cycle_id !== id || Number(eventPayload.sequence) !== sequence) throw new Error("Evolution Cycle event sequence is stale");
      const saved = this.insert(database, { kind: "evolution_cycle", id, payload, version: expectedVersion + 1 });
      const created_at = new Date().toISOString();
      database.prepare("INSERT INTO events(stream,sequence,event_type,payload_json,created_at) VALUES(?,?,?,?,?)")
        .run(stream, sequence, eventType, JSON.stringify(this.eventProjection(stream, sequence, eventType, eventPayload, created_at)), created_at);
      return { cycle: saved, event: eventPayload, idempotent: false };
    });
  }

  private saveEvolutionPartition(id: string, payload: JsonObject, version?: number): JsonObject {
    const pointer = this.partitionPointer("evolution_cycle", id);
    if (pointer?.domain !== "evolution") throw new Error("Evolution Cycle project partition is unavailable");
    const { database } = this.memoryDatabase(pointer.scope, "evolution");
    // partitionPointer already proves the central pointer exists; find() fails closed if the partition row is missing.
    const current = this.find("evolution_cycle", id, undefined, false)!;
    const expectedVersion = Number.isSafeInteger(payload.version) ? Number(payload.version) : Number(current.version);
    return this.transactionOn(database, () => {
      const latest = Number((database.prepare("SELECT COALESCE(MAX(version),0) AS version FROM records WHERE kind='evolution_cycle' AND id=?")
        .get(id) as { version: number }).version);
      if (latest !== expectedVersion) throw new Error(`Concurrent update detected for evolution_cycle: ${id}`);
      const nextVersion = version ?? latest + 1;
      if (nextVersion !== latest + 1) throw new Error("Evolution Cycle versions must be appended in order");
      return this.insert(database, { kind: "evolution_cycle", id, payload, version: nextVersion });
    });
  }

  private partitionDomain(kind: string, payload: JsonObject): PartitionDomain | null {
    const domain = this.recordDomain(kind, payload);
    if (!this.#ownerRecords) return domain;
    if (INTERACTION_CANDIDATE_KINDS.has(kind)) {
      if (this.memoryScope(kind, payload, false, true)?.kind !== "project") throw new Error("Interaction candidate requires project scope");
      return domain;
    }
    return (domain === "experience" || domain === "notes") && this.memoryScope(kind, payload, false, true)?.kind === "project" ? domain : null;
  }

  private recordDomain(kind: string, payload: JsonObject): PartitionDomain | null {
    // Historical replay candidates without one validated project remain in
    // their original catalog for reconciliation; never invent global scope.
    if (kind === "experience_replay_candidate" && (typeof payload.project_scope_id !== "string" || !/^project:[A-Za-z0-9_-]{1,96}$/u.test(payload.project_scope_id))) return null;
    if (["context_ephemeral_index", "context_resume_snapshot"].includes(kind) && typeof payload.session_scope_id === "string") return "context";
    if (["craft_note", "craft_note_usage", "craft_note_qualification_cursor", "craft_notes_location"].includes(kind) && typeof payload.notes_project_scope === "string") return "notes";
    if (EVOLUTION_PARTITIONED_KINDS.has(kind)) return "evolution";
    if (MEMORY_PARTITIONED_KINDS.has(kind)) return "memory";
    if (EXPERIENCE_PARTITIONED_KINDS.has(kind)) return "experience";
    if ((kind.startsWith("knowledge_") && !kind.startsWith("knowledge_memory_")) || kind.startsWith("wiki_")) return "knowledge";
    if (kind !== "evidence") return null;
    const metadata = payload.metadata && typeof payload.metadata === "object" ? payload.metadata as JsonObject : {};
    if (["knowledge", "memory", "experience"].includes(String(metadata.capability_owner))) return metadata.capability_owner as PartitionDomain;
    // These Evidence types have an explicit Knowledge ownership contract.
    if (payload.source_type === "knowledge_fragment" || metadata.provenance === "codex_session_program_verification"
      || payload.source_type === "host_model_review" && typeof metadata.review_id === "string" && metadata.review_id.startsWith("knowledge_host_review_")) return "knowledge";
    return null;
  }

  private assertPartitionDomain(kind: string, id: string, payload: JsonObject): void {
    const pointer = this.partitionPointer(kind, id);
    if (pointer && pointer.domain !== this.partitionDomain(kind, payload)) throw new Error("Record cannot change capability storage owner");
  }

  private knowledgeScope(kind: string, payload: JsonObject, allowMissingParents = false): MemoryScope | undefined {
    const metadata = payload.metadata && typeof payload.metadata === "object" ? payload.metadata as JsonObject : {};
    let declared: unknown = payload.scope ?? metadata.scope;
    if (declared === undefined && typeof payload.project_scope_id === "string") declared = payload.project_scope_id;
    if (declared === undefined && typeof metadata.project_scope_id === "string") declared = metadata.project_scope_id;
    const contentRef = payload.content_ref as JsonObject | undefined;
    if (declared === undefined && contentRef?.kind === "knowledge" && typeof contentRef.scope === "string") declared = contentRef.scope;
    if (declared === undefined && typeof payload.project_id === "string") declared = { kind: "project", id: payload.project_id };
    const refs: Array<[string, string]> = [];
    const ref = (parentKind: string, id: unknown) => { if (typeof id === "string" && id) refs.push([parentKind, id]); };
    if (kind !== "knowledge_claim") ref("knowledge_claim", payload.claim_id);
    if (kind !== "knowledge_source") ref("knowledge_source", payload.source_id ?? metadata.source_id);
    if (kind !== "knowledge_document") ref("knowledge_document", payload.document_id);
    if (kind.startsWith("wiki_candidate_")) ref("wiki_skill_candidate", payload.candidate_id);
    for (const id of Array.isArray(payload.case_ids) ? payload.case_ids : []) ref("knowledge_evaluation_case", id);
    for (const id of Array.isArray(payload.expected_claim_ids) ? payload.expected_claim_ids : []) ref("knowledge_claim", id);
    for (const item of Array.isArray(payload.candidate_claim_refs) ? payload.candidate_claim_refs as JsonObject[] : []) ref("knowledge_claim", item.claim_id ?? item.id);
    for (const id of Array.isArray(payload.claim_ids) ? payload.claim_ids : []) ref("knowledge_claim", id);
    for (const item of Array.isArray(payload.claim_refs) ? payload.claim_refs as JsonObject[] : []) ref("knowledge_claim", item.claim_id ?? item.id);
    ref("knowledge_claim", payload.from_claim_id);
    ref("knowledge_claim", payload.to_claim_id);
    for (const id of Array.isArray(payload.evidence_ids) ? payload.evidence_ids : []) ref("evidence", id);
    for (const id of Array.isArray(payload.source_evidence_ids) ? payload.source_evidence_ids : []) ref("evidence", id);
    ref("evidence", payload.evidence_id);
    for (const endpoint of [payload.source, payload.target]) {
      if (endpoint && typeof endpoint === "object" && !Array.isArray(endpoint)) {
        const item = endpoint as JsonObject;
        if (typeof item.kind === "string" && (item.kind.startsWith("knowledge_") || item.kind === "evidence")) ref(item.kind, item.id);
      }
    }
    const scopes = refs.map(([parentKind, id]) => {
      const parent = this.find(parentKind, id, undefined, false);
      // This fixed built-in descriptor is a per-install catalogue for the
      // central Knowledge root. Its `user:local` applicability is not custody
      // for derived project/global facts.
      if (parentKind === "knowledge_source" && id === "builtin.evidence-wiki") return [{ kind: "global" as const, id: "global" }];
      if (parentKind === "knowledge_source" && id === "builtin.serena-project-knowledge"
        && parent?.kind === "serena" && parent.locator === ".serena/memories") {
        const templateScope = this.memoryScope(parentKind, parent, false);
        return [templateScope!];
      }
      if (!parent) {
        if (allowMissingParents) return [];
        throw new Error(`Knowledge storage parent is unavailable: ${parentKind}/${id}`);
      }
      const pointer = this.partitionPointer(parentKind, id);
      const scope = pointer?.domain === "knowledge" ? pointer.scope : this.memoryScope(parentKind, parent, false);
      return scope ? [scope] : [];
    }).flat();
    let declaredScope: MemoryScope | undefined;
    if (declared !== undefined && declared !== null) {
      if (typeof declared === "string") {
        if (declared === "global") declaredScope = { kind: "global", id: "global" };
        else {
          const separator = declared.indexOf(":");
          if (separator > 0) declaredScope = { kind: declared.slice(0, separator) as MemoryScope["kind"], id: declared.slice(separator + 1) };
          else if (["user", "task", "workspace"].includes(declared)) {
            const id = payload[`${declared}_id`];
            declaredScope = { kind: declared as MemoryScope["kind"], id: typeof id === "string" && id.trim() ? id : "legacy" };
          } else throw new Error("Memory storage scope is malformed");
        }
      } else if (typeof declared === "object" && !Array.isArray(declared)) {
        const candidate = declared as Record<string, unknown>;
        if (typeof candidate.kind !== "string" || typeof candidate.id !== "string" || !candidate.id.trim()) throw new Error("Memory storage scope is malformed");
        declaredScope = { kind: candidate.kind as MemoryScope["kind"], id: candidate.id };
      } else throw new Error("Memory storage scope is malformed");
      if (!(["global", "user", "project", "workspace", "task", "session", "team", "organization", "legacy"] as string[]).includes(declaredScope.kind)) {
        throw new Error("Memory storage scope is malformed");
      }
      if (declaredScope.kind === "project" && declaredScope.id.startsWith("project:")) declaredScope = { ...declaredScope, id: declaredScope.id.slice("project:".length) };
    }
    // Historical Knowledge pointers may retain the canonical `project:` prefix
    // inside the project id; declared string scopes store the same id without it.
    const specific = scopes.filter(scope => scope.kind !== "global" && scope.kind !== "user")
      .map(scope => scope.kind === "project" && scope.id.startsWith("project:") ? { ...scope, id: scope.id.slice("project:".length) } : scope);
    const unique = new Map(specific.map(scope => [JSON.stringify(scope), scope]));
    if (unique.size > 1) throw new Error("Knowledge record cannot combine different storage scopes");
    if (unique.size === 1 && scopes.some(scope => scope.kind === "user")) {
      throw new Error("Knowledge record cannot combine different storage scopes");
    }
    if (unique.size === 1) {
      const inherited = [...unique.values()][0]!;
      if (declaredScope && JSON.stringify(declaredScope) !== JSON.stringify(inherited)
        && inherited.kind !== "global" && inherited.kind !== "user") throw new Error("Knowledge record cannot combine different storage scopes");
      return declaredScope ?? inherited;
    }
    // Global and user-local sources/evidence may support a narrower derived
    // record, but they do not establish that record's scope when it is omitted.
    const neutral = new Map(scopes.map(scope => [JSON.stringify(scope), scope]));
    if (neutral.size === 1) {
      const inherited = [...neutral.values()][0]!;
      if (declaredScope && inherited.kind === "user" && declaredScope.kind === "user"
        && JSON.stringify(declaredScope) !== JSON.stringify(inherited)) throw new Error("Knowledge record cannot combine different storage scopes");
      if (declaredScope) return declaredScope;
      const mayInheritNeutralParent = refs.some(([parentKind]) => ["knowledge_claim", "knowledge_evaluation_case", "wiki_skill_candidate"].includes(parentKind))
        || kind !== "knowledge_claim" && refs.some(([parentKind]) => parentKind === "knowledge_source");
      return mayInheritNeutralParent ? inherited : undefined;
    }
    if (neutral.size > 1) throw new Error("Knowledge record cannot combine different storage scopes");
    return declaredScope;
  }

  private memoryScope(kind: string, payload: JsonObject, storage = true, allowMissingKnowledgeParents = false): MemoryScope | null {
    const domain = this.recordDomain(kind, payload);
    if (!domain) return null;
    if (domain === "context") {
      if (typeof payload.session_host !== "string" || typeof payload.session_id !== "string" || payload.session_scope_id !== sessionStorageScopeId(payload.session_host, payload.session_id)) throw new Error("Context session storage identity is invalid");
      return { kind: "session", id: String(payload.session_scope_id) };
    }
    let value = domain === "notes" ? { kind: "project", id: payload.notes_project_scope } : payload.scope;
    // The built-in Serena descriptor is a configuration template, not data for
    // an actual project named selected-project. Its descendants still resolve
    // the declared project scope and cannot be ingested without a real binding.
    if (storage && kind === "knowledge_source" && payload.id === "builtin.serena-project-knowledge"
      && payload.kind === "serena" && payload.locator === ".serena/memories"
      && value && typeof value === "object" && (value as JsonObject).kind === "project" && (value as JsonObject).id === "selected-project") {
      return { kind: "global", id: "global" };
    }
    if (kind === "evidence" && value === undefined && payload.metadata && typeof payload.metadata === "object") {
      const metadata = payload.metadata as JsonObject;
      value = metadata.scope ?? metadata.project_scope_id;
    }
    if (domain === "knowledge") {
      value = this.knowledgeScope(kind, payload, allowMissingKnowledgeParents);
      if (value === undefined || value === null) throw new Error("Knowledge storage scope is unavailable");
    }
    if (domain === "experience" && (value === undefined || value === null) && payload.source && typeof payload.source === "object") {
      value = (payload.source as JsonObject).scope;
    }
    if (domain === "experience" && (value === undefined || value === null) && typeof payload.project_id === "string") {
      value = { kind: "project", id: payload.project_id };
    }
    if (kind === "experience_replay_candidate" && (value === undefined || value === null) && typeof payload.project_scope_id === "string") {
      value = { kind: "project", id: payload.project_scope_id };
    }
    if (domain === "experience" && (value === undefined || value === null) && kind === "workflow_evolution_request") {
      const refs = Array.isArray(payload.observation_refs) ? payload.observation_refs as JsonObject[] : [];
      const scopes = refs.flatMap((ref) => {
        const source = ref.source && typeof ref.source === "object" ? ref.source as JsonObject : {};
        const sourceScope = source.scope;
        if (typeof sourceScope === "string") {
          if (sourceScope === "global") return [{ kind: "global", id: "global" }];
          const separator = sourceScope.indexOf(":");
          if (separator > 0) return [{ kind: sourceScope.slice(0, separator), id: sourceScope.slice(separator + 1) }];
          throw new Error("Experience observation scope is malformed");
        }
        if (sourceScope && typeof sourceScope === "object") {
          if (Array.isArray(sourceScope)) throw new Error("Experience observation scope is malformed");
          const candidate = sourceScope as Record<string, unknown>;
          if (typeof candidate.kind !== "string" || typeof candidate.id !== "string" || !candidate.id.trim()) {
            throw new Error("Experience observation scope is malformed");
          }
          return [{ kind: candidate.kind, id: candidate.id }];
        }
        return [];
      });
      const uniqueScopes = new Map(scopes.map((candidate) => [JSON.stringify(candidate), candidate]));
      if (uniqueScopes.size > 1) throw new Error("Experience request cannot combine observations from different scopes");
      if (uniqueScopes.size === 1) value = [...uniqueScopes.values()][0];
    }
    if (domain === "experience") {
      const parent = kind === "experience_asset_migration_failure" || kind === "experience_procedure_gate" || kind === "experience_release" || kind === "experience_skill_export"
        || kind === "experience_evaluation_dispatch" ? ["experience_procedure", String(payload.procedure_id ?? payload.id)]
        : kind === "experience_shadow_evaluation" ? ["experience_shadow_experiment", String(payload.experiment_id ?? "")]
        : kind === "workflow_evolution_proposal" ? ["workflow_evolution_request", String(payload.request_id ?? "")]
        : null;
      if (parent) {
        const parentRecord = parent[1] ? this.find(parent[0]!, parent[1], undefined, false) : null;
        if (!parentRecord) {
          if (storage && (value === undefined || value === null)) throw new Error("Experience storage parent is unavailable");
        } else {
          const parentScope = this.partitionPointer(parent[0]!, parent[1]!)?.scope
            ?? this.memoryScope(parent[0]!, parentRecord, false)!;
          if (value === undefined || value === null) value = parentScope;
          else if (storage && JSON.stringify(this.memoryScope("experience_observation", { scope: value }, false)) !== JSON.stringify(parentScope)) {
            throw new Error("Experience child storage scope differs from parent");
          }
        }
      }
    }
    if (domain === "memory" && kind === "memory_confirmation" && (!value || typeof value !== "object")) {
      const memoryId = typeof payload.memory_id === "string" ? payload.memory_id : "";
      value = memoryId ? this.find("memory_ledger", memoryId, undefined, false)?.scope : undefined;
    }
    if (domain === "memory" && kind === "memory_observation" && (!value || typeof value !== "object") && typeof payload.project_id === "string") {
      value = { kind: "project", id: payload.project_id };
    }
    if (value === undefined && typeof payload.scope_kind === "string" && typeof payload.scope_id === "string") {
      value = { kind: payload.scope_kind, id: payload.scope_id };
    }
    if (value === undefined || value === null) value = { kind: "global", id: "global" };
    if (typeof value === "string") {
      if (value === "global") value = { kind: "global", id: "global" };
      else {
        const separator = value.indexOf(":");
        if (separator > 0) value = { kind: value.slice(0, separator), id: value.slice(separator + 1) };
        else if (["user", "task", "workspace"].includes(value)) {
          const scopedId = payload[`${value}_id`];
          value = { kind: value, id: typeof scopedId === "string" && scopedId.trim() ? scopedId : "legacy" };
        }
        else throw new Error("Memory storage scope is malformed");
      }
    }
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("Memory storage scope is malformed");
    const scope = value as Record<string, unknown>;
    if ((!(["global", "user", "project", "workspace", "task", "session", "team", "organization"].includes(String(scope.kind)))
      && !(domain === "knowledge" && scope.kind === "legacy")) || typeof scope.id !== "string" || !scope.id.trim()) {
      throw new Error("Memory storage scope is malformed");
    }
    if (domain === "evolution" && scope.kind !== "project") throw new Error("Evolution Cycle storage requires project scope");
    if (INTERACTION_CANDIDATE_KINDS.has(kind) && scope.kind !== "project") throw new Error("Interaction candidate requires project scope");
    return { kind: scope.kind as MemoryScope["kind"], id: scope.id };
  }

  private assertSessionMemoryWritable(sessionId: string): void {
    const scopeId = this.resolveSessionStorageScopeId(sessionId);
    const digest = createHash("sha256").update(scopeId).digest("hex");
    if (this.find("memory_session_archive", `memory_session_archive_${digest.slice(-32)}`)) {
      throw new Error("Archived session Memory cannot be written");
    }
  }

  private memoryDatabaseFile(scope: MemoryScope, create = true): string {
    if (scope.kind === "global" || scope.kind === "user") return this.paths.memoryDatabaseFile;
    if (scope.kind === "session") {
      if (create) this.assertSessionMemoryWritable(scope.id);
      return join(this.sessionStorageRoot(scope.id, create), "memory", "memory.db");
    }
    if (scope.kind === "task") {
      const id = scope.id;
      if (id.trim() !== id || Buffer.byteLength(id, "utf8") > 255 || id === "." || id === ".." || /[/\\\x00-\x1f\x7f]/u.test(id)) {
        throw new Error("task_id must be one bounded, safe directory name");
      }
      // Windows cannot use : * ? " < > | in a path segment, so hash those ids to
      // a stable directory name while keeping the scope id unchanged.
      const segment = /[:*?"<>|]/u.test(id) ? `task--${createHash("sha256").update(id).digest("hex").slice(0, 32)}` : id;
      return join(this.paths.runtimeDir, "memory-tasks", segment, "memory.db");
    }
    if (scope.kind !== "project") {
      const digest = createHash("sha256").update(scope.id).digest("hex").slice(0, 24);
      return join(this.paths.memoryDir, "scopes", `${scope.kind}-${digest}`, "memory.db");
    }
    const roots = this.projectRoots(scope.id);
    if (roots.length !== 1) throw new Error(roots.length ? "Project Memory storage root is ambiguous" : "Project Memory storage root is not registered");
    const directory = this.projectMemoryDirectory(roots[0]!, [], create);
    return join(directory ?? join(projectStorageDirectory(this.paths, roots[0]!), "memory"), "memory.db");
  }

  private experienceDatabaseFile(scope: MemoryScope, create = true): string {
    if (scope.kind === "global" || scope.kind === "user") return this.paths.experienceDatabaseFile;
    if (scope.kind !== "project") {
      const digest = createHash("sha256").update(`${scope.kind}:${scope.id}`).digest("hex").slice(0, 24);
      return join(this.paths.experienceDir, "scopes", `${scope.kind}-${digest}`, "experience.db");
    }
    const roots = this.projectRoots(scope.id);
    if (roots.length !== 1) throw new Error(roots.length ? "Project Experience storage root is ambiguous" : "Project Experience storage root is not registered");
    const directory = this.projectDomainDirectory(roots[0]!, "experience", create);
    return join(directory ?? join(projectStorageDirectory(this.paths, roots[0]!), "experience"), "experience.db");
  }

  private partitionDatabaseFile(domain: PartitionDomain, scope: MemoryScope, create = true): string {
    if (domain === "context") {
      if (scope.kind !== "session" || !parseSessionStorageScopeId(scope.id)) throw new Error("Context storage requires a Host session scope");
      if (create) this.assertSessionMemoryWritable(scope.id);
      return join(this.sessionStorageRoot(scope.id, create), "context", "context.db");
    }
    if (domain === "memory") return this.memoryDatabaseFile(scope, create);
    if (domain === "experience") return this.experienceDatabaseFile(scope, create);
    if (domain === "notes") {
      if (scope.kind !== "project") throw new Error("Notes storage requires project scope");
      const roots = this.projectRoots(scope.id);
      if (roots.length !== 1) throw new Error(roots.length ? "Project Notes storage root is ambiguous" : "Project Notes storage root is not registered");
      const directory = this.projectDomainDirectory(roots[0]!, "notes", create);
      return join(directory ?? join(projectStorageDirectory(this.paths, roots[0]!), "notes"), "notes.db");
    }
    if (domain === "evolution") {
      if (scope.kind !== "project") throw new Error("Evolution Cycle storage requires project scope");
      const roots = this.projectRoots(scope.id);
      if (roots.length !== 1) throw new Error(roots.length ? "Project Evolution storage root is ambiguous" : "Project Evolution storage root is not registered");
      const directory = this.projectDomainDirectory(roots[0]!, "evolution", create);
      return join(directory ?? join(projectStorageDirectory(this.paths, roots[0]!), "evolution"), "evolution.db");
    }
    if (scope.kind === "global" || scope.kind === "user") return this.paths.knowledgeDatabaseFile;
    if (scope.kind !== "project") {
      const digest = createHash("sha256").update(`${scope.kind}:${scope.id}`).digest("hex").slice(0, 24);
      return join(this.paths.knowledgeDir, "scopes", `${scope.kind}-${digest}`, "knowledge.db");
    }
    const roots = this.projectRoots(scope.id);
    if (roots.length !== 1) throw new Error(roots.length ? "Project Knowledge storage root is ambiguous" : "Project Knowledge storage root is not registered");
    const directory = this.projectDomainDirectory(roots[0]!, "knowledge", create);
    return join(directory ?? join(projectStorageDirectory(this.paths, roots[0]!), "knowledge"), "knowledge.db");
  }

  private projectMemoryDirectory(root: string, children: string[], create: boolean): string | null {
    return this.projectDomainDirectory(root, "memory", create, children);
  }

  /** An old project Markdown reference may be read only from its exact former domain tree. */
  private legacyProjectContentDirectory(root: string, domain: PartitionDomain, referencePath?: string, writing = false): string | null {
    if (!referencePath || writing) return null;
    const file = resolve(referencePath);
    const actual = canonicalCandidatePath(file);
    const legacyRoot = join(this.paths.root, "projects", projectStorageIdentity(root).directory_name);
    const directories = [join(root, ".craft_data", domain, "md"), join(legacyRoot, domain, "md")];
    const directory = directories.find(candidate => {
      const expected = canonicalCandidatePath(candidate);
      return domain === "experience" ? actual.startsWith(`${expected}${sep}`) : dirname(actual) === expected;
    });
    if (!directory) return null;
    const expected = canonicalCandidatePath(directory);
    let referenceDirectory = dirname(file);
    while (canonicalCandidatePath(referenceDirectory) !== expected && dirname(referenceDirectory) !== referenceDirectory) {
      referenceDirectory = dirname(referenceDirectory);
    }
    // The earlier containment check ensures the ancestor walk reaches this
    // canonical directory before filesystem root; no second miss branch is
    // reachable after the loop exits.
    const subdirectories: string[] = [];
    for (let current = dirname(file); current !== referenceDirectory; current = dirname(current)) {
      subdirectories.unshift(current);
    }
    for (const path of [dirname(dirname(referenceDirectory)), dirname(referenceDirectory), referenceDirectory, ...subdirectories, file]) {
      let stat;
      try { stat = lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      if (stat.isSymbolicLink() || (path === file ? !stat.isFile() : !stat.isDirectory())) {
        throw new Error("Legacy project content path must use regular files and directories");
      }
    }
    return referenceDirectory;
  }

  private projectDomainDirectory(root: string, domain: PartitionDomain, create: boolean, children: string[] = []): string | null {
    let directory = create ? ensureProjectStorageDirectory(this.paths, root) : existingProjectStorageDirectory(this.paths, root);
    if (!directory) return null;
    for (const part of [domain, ...children]) {
      directory = join(directory, part);
      try {
        const stat = lstatSync(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Project capability data path must use regular directories");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!create) return null;
        mkdirSync(directory, { mode: 0o700 });
      }
    }
    return directory;
  }

  private projectRoots(projectId: string, traceIdentity?: { canonicalId?: string }): string[] {
    this.#projectAuthorityGuard?.();
    this.assertProjectLifecycle(projectId);
    const acceptedProjectIds = new Set([projectId, projectId.startsWith("project:") ? projectId : `project:${projectId}`]);
    const rows = this.#projectAliasSource
      ? this.#projectAliasSource.list("scope_alias", 100_000, undefined, false).map(alias => ({ payload_json: JSON.stringify(alias) }))
      : this.database.prepare("SELECT r.payload_json FROM records r JOIN (SELECT id,MAX(version) version FROM records WHERE kind='scope_alias' GROUP BY id) latest ON latest.id=r.id AND latest.version=r.version WHERE r.kind='scope_alias'").all() as Array<{ payload_json: string }>;
    const comparable = (id: string) => id.startsWith("project:") ? id.slice("project:".length) : id;
    const traceAliases = new Set<string>();
    let invalidTraceAlias = false;
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as JsonObject;
        const scope = payload.scope as JsonObject | undefined;
        if (traceIdentity && payload.status === "active" && payload.alias_kind === "legacy" && typeof payload.alias === "string"
          && comparable(payload.alias) === comparable(projectId)) {
          if (payload.alias_digest !== undefined && payload.alias_digest !== scopeAliasDigest(payload.alias)) invalidTraceAlias = true;
          else if (scope?.kind === "project" && typeof scope.id === "string") traceAliases.add(comparable(scope.id));
        }
        if (payload.status === "active" && payload.alias_kind === "legacy"
          && [projectId, `project:${projectId}`].includes(String(payload.alias))
          && scope?.kind === "project" && typeof scope.id === "string") acceptedProjectIds.add(scope.id);
      } catch { /* malformed aliases are ignored */ }
    }
    if (traceIdentity) {
      if (invalidTraceAlias) throw new Error("Project Trace legacy alias digest is invalid");
      if (traceAliases.size > 1) throw new Error("Project Trace legacy identity is ambiguous");
      traceIdentity.canonicalId = traceAliases.values().next().value ?? comparable(projectId);
    }
    const checkedLifecycles = new Set<string>();
    for (const id of [...acceptedProjectIds, ...(traceIdentity?.canonicalId ? [traceIdentity.canonicalId] : [])]) {
      const normalized = comparable(id);
      if (checkedLifecycles.has(normalized)) continue;
      this.assertProjectLifecycle(id);
      checkedLifecycles.add(normalized);
    }
    let unavailable = false;
    const roots = rows.flatMap(row => {
      try {
        const payload = JSON.parse(row.payload_json) as JsonObject;
        const rowScope = payload.scope as JsonObject | undefined;
        if (payload.status !== "active" || payload.alias_kind !== "path" || rowScope?.kind !== "project" || !acceptedProjectIds.has(String(rowScope.id))
          || typeof payload.alias !== "string" || payload.alias_digest !== undefined && payload.alias_digest !== scopeAliasDigest(payload.alias)) return [];
        try {
          const path = realpathSync(payload.alias);
          if (statSync(path).isDirectory()) return [path];
          unavailable = true; return [];
        } catch { unavailable = true; return []; }
      } catch { return []; }
    });
    const identityIds = [...acceptedProjectIds];
    // `acceptedProjectIds` always contains projectId and its canonical alias.
    const identities = this.database.prepare(`SELECT r.id,r.payload_json FROM records r JOIN (SELECT id,MAX(version) version FROM records WHERE kind='project_identity' GROUP BY id) latest ON latest.id=r.id AND latest.version=r.version WHERE r.kind='project_identity' AND r.id IN (${identityIds.map(() => "?").join(",")})`)
      .all(...identityIds) as Array<{ id: string; payload_json: string }>;
    roots.push(...identities.flatMap(row => {
      try {
        const payload = JSON.parse(row.payload_json) as JsonObject;
        const canonical = payload.canonical_scope as JsonObject | undefined;
        if (canonical?.kind !== "project" || canonical.id !== row.id || !acceptedProjectIds.has(String(canonical.id))
          || typeof payload.identity_digest !== "string" || payload.identity_digest !== projectIdentityDigest(canonical, payload.project_kind, payload.remote_digest)
          || typeof payload.local_path_alias !== "string" || !isAbsolute(payload.local_path_alias)) return [];
        try {
          const path = realpathSync(payload.local_path_alias);
          if (statSync(path).isDirectory()) return [path];
          unavailable = true; return [];
        } catch { unavailable = true; return []; }
      } catch { return []; }
    }));
    if (roots.length && unavailable) throw new Error("Project storage root is unavailable or ambiguous");
    const uniqueRoots = [...new Set(roots)].sort();
    if (uniqueRoots.length) {
      const accepted = new Set([...acceptedProjectIds].map(id => id.startsWith("project:") ? id.slice("project:".length) : id));
      for (const row of rows) {
        try {
          const alias = JSON.parse(row.payload_json) as JsonObject;
          const scope = alias.scope as JsonObject | undefined;
          if (alias.status !== "active" || alias.alias_kind !== "path" || scope?.kind !== "project" || typeof scope.id !== "string"
            || accepted.has(scope.id.startsWith("project:") ? scope.id.slice("project:".length) : scope.id)
            || typeof alias.alias !== "string" || alias.alias_digest !== undefined && alias.alias_digest !== scopeAliasDigest(alias.alias)) continue;
          let path: string;
          try { path = realpathSync(alias.alias); } catch { continue; }
          if (uniqueRoots.includes(path)) throw new Error("PROJECT_SCOPE_CONFLICT: project root is bound to multiple scopes");
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("PROJECT_SCOPE_CONFLICT:")) throw error;
        }
      }
    }
    return uniqueRoots;
  }

  private memoryDatabase(scope: MemoryScope, domain: PartitionDomain = "memory", removal = false): { database: DatabaseSync; file: string } {
    const file = this.partitionDatabaseFile(domain, scope, !(removal && (domain === "memory" || domain === "context") && scope.kind === "session"));
    const existing = this.#memoryDatabases.get(file);
    if (existing) return { database: existing, file };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (scope.kind === "session" || scope.kind === "task") {
      const directory = dirname(file);
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Session Memory path must use regular directories");
    }
    try { const stat = lstatSync(file); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Memory database must be a regular file"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const database = new DatabaseSync(file);
    try {
      database.exec(`PRAGMA busy_timeout=${sqliteBusyTimeoutMs()}; PRAGMA foreign_keys=ON;`);
      ensureJournalMode(database);
      ensureCurrentSchema(database);
      if (!tableExists(database, "content_index")) database.exec("CREATE TABLE content_index (kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, content_ref TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(kind,id,version))");
    } catch (error) { database.close(); throw error; }
    this.#memoryDatabases.set(file, database);
    return { database, file };
  }

  /** Reads never initialize a partition or acquire a SQLite writer lock. */
  private memoryDatabaseForRead(scope: MemoryScope, domain: PartitionDomain = "memory", pointerFile?: string): { database: DatabaseSync; file: string } {
    const current = this.partitionDatabaseFile(domain, scope, false);
    const file = pointerFile ?? current;
    if (canonicalCandidatePath(file) !== canonicalCandidatePath(current)) {
      let legacy: string[] = [];
      if (scope.kind === "project") {
        const roots = this.projectRoots(scope.id);
        if (roots.length !== 1) throw new Error("Legacy project partition root is unavailable or ambiguous");
        legacy = [join(roots[0]!, ".craft_data", domain, `${domain}.db`),
          join(this.paths.root, "projects", projectStorageIdentity(roots[0]!).directory_name, domain, `${domain}.db`)];
      } else if (domain === "memory" && scope.kind === "session") {
        legacy = [join("/tmp", ".craft_data", "memory", scope.id, "memory.db"),
          join("/tmp", ".craft_data", "memory", createHash("sha256").update(scope.id).digest("hex").slice(0, 32), "memory.db")];
      }
      if (!legacy.some(path => canonicalCandidatePath(path) === canonicalCandidatePath(file))) throw new Error("Partition pointer leaves its registered legacy scope");
      for (const path of [...(scope.kind === "session" ? [join("/tmp", ".craft_data")] : []), dirname(dirname(file)), dirname(file)]) {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Legacy partition path must use regular directories");
      }
    }
    const cached = this.#memoryReadDatabases.get(file);
    if (cached) return { database: cached, file };
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Memory database must be a regular file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${domain === "context" ? "Context" : "Memory"} partition database is unavailable`);
      throw error;
    }
    const snapshots = this.#ownerReadView ? ["-wal", "-shm"].map(suffix => {
      const auxiliary = lstatSync(`${file}${suffix}`);
      if (auxiliary.isSymbolicLink() || !auxiliary.isFile()) throw new Error("Read-only partition requires existing regular WAL files");
      return { suffix, dev: auxiliary.dev, ino: auxiliary.ino };
    }) : [];
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      database.exec(`PRAGMA busy_timeout=${sqliteBusyTimeoutMs()}; PRAGMA query_only=ON;`);
      for (const snapshot of snapshots) {
        const auxiliary = lstatSync(`${file}${snapshot.suffix}`);
        if (auxiliary.isSymbolicLink() || !auxiliary.isFile() || auxiliary.dev !== snapshot.dev || auxiliary.ino !== snapshot.ino) throw new Error("Read-only partition WAL files changed");
      }
    } catch (error) { database.close(); throw error; }
    this.#memoryReadDatabases.set(file, database);
    return { database, file };
  }

  private migrateLegacyMemoryRecords(): void {
    const kinds = [...MEMORY_PARTITIONED_KINDS];
    const placeholders = kinds.map(() => "?").join(",");
    const database = this.database;
    const rows = database.prepare(`SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind IN (${placeholders}) AND json_extract(payload_json,'$._memory_partition') IS NULL ORDER BY CASE kind WHEN 'memory_ledger' THEN 0 WHEN 'memory_candidate' THEN 1 WHEN 'memory_observation' THEN 2 ELSE 3 END,kind,id,version`).all(...kinds) as Array<Record<string, unknown>>;
    if (!rows.length) return;
    this.backupLegacyPartitionRecords("memory", rows);
    const retiredContent: string[] = [];
    for (const row of rows) {
      const kind = String(row.kind), id = String(row.id), version = Number(row.version);
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      // `kind` comes from MEMORY_PARTITIONED_KINDS above, so this cannot be null.
      const scope = this.memoryScope(kind, { ...payload, id })!;
      let migratedPayload = { ...payload };
      if (kind === "memory_ledger") migratedPayload = { ...migratedPayload,
        status: String(payload.status ?? "active"), sensitivity: String(payload.sensitivity ?? "internal") };
      const ref = migratedPayload.content_ref as JsonObject | undefined;
      if (kind === "memory_ledger" && ref && typeof ref.path === "string") {
        const { body, manifest } = this.contentStore.readCompatSync(ref as never, `${scope.kind}:${scope.id}`);
        if (!this.memoryContentScopeMatches(manifest.scope, scope)) throw new Error("Memory migration content scope drifted");
        const roots = scope.kind === "project" ? this.projectRoots(scope.id) : [];
        if (scope.kind === "project" && roots.length !== 1) throw new Error("Project Memory storage root is unavailable or ambiguous");
        const expectedRoot = roots[0];
        const next = this.contentStore.writeSync({ kind: "memory", record_id: id, version, scope: manifest.scope,
          status: String(payload.status ?? "active"), sensitivity: String(payload.sensitivity ?? "internal"), source_id: String(payload.source_id), body,
          ...(expectedRoot ? { project_root: expectedRoot } : {}) });
        migratedPayload = { ...migratedPayload, content_ref: next };
        if (ref.path !== next.path) retiredContent.push(ref.path);
      }
      const { database: partition, file } = this.memoryDatabase(scope);
      this.transactionOn(partition, () => {
        const existing = partition.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string } | undefined;
        if (existing) {
          if (String(existing.payload_json) !== JSON.stringify(migratedPayload)) throw new Error(`Memory migration collision: ${kind}/${id}@${version}`);
        } else {
          partition.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(kind, id, version, JSON.stringify(migratedPayload), String(row.created_at), String(row.updated_at));
        }
        this.updateMemoryContentIndex(partition, kind, id, version, migratedPayload, String(row.updated_at));
      });
      const header = this.memoryHeader(migratedPayload, scope, file);
      const result = database.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?")
        .run(JSON.stringify(header), kind, id, version, String(row.payload_json));
      if (Number(result.changes) === 0) {
        const current = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string } | undefined;
        if (current?.payload_json !== JSON.stringify(header)) throw new Error(`Memory migration changed concurrently: ${kind}/${id}@${version}`);
      }
    }
    for (const path of retiredContent) {
      if (!path.startsWith(this.paths.memoryContentDir + sep)) continue;
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }

  private migrateLegacyExperienceRecords(): void {
    const kinds = [...EXPERIENCE_PARTITIONED_KINDS];
    const placeholders = kinds.map(() => "?").join(",");
    const database = this.database;
    const rows = database.prepare(`SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind IN (${placeholders}) AND json_extract(payload_json,'$._experience_partition') IS NULL ORDER BY CASE kind WHEN 'workflow_evolution_request' THEN 0 WHEN 'experience_procedure' THEN 1 WHEN 'experience_shadow_experiment' THEN 2 ELSE 3 END,kind,id,version`).all(...kinds) as Array<Record<string, unknown>>;
    if (!rows.length) return;
    this.backupLegacyPartitionRecords("experience", rows);
    for (const row of rows) {
      const kind = String(row.kind), id = String(row.id), version = Number(row.version);
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      const scope = this.memoryScope(kind, { ...payload, id }, false)!;
      const migratedPayload = { ...payload };
      if (kind === "experience_procedure" && scope.kind === "project" && payload.content_ref) {
        migratedPayload.content_ref = this.contentStore.relocateSync(payload.content_ref as never, `project:${scope.id}`);
      }
      const { database: partition, file } = this.memoryDatabase(scope, "experience");
      this.transactionOn(partition, () => {
        const existing = partition.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string } | undefined;
        if (existing) {
          if (String(existing.payload_json) !== JSON.stringify(migratedPayload)) throw new Error(`Experience migration collision: ${kind}/${id}@${version}`);
        } else {
          partition.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(kind, id, version, JSON.stringify(migratedPayload), String(row.created_at), String(row.updated_at));
        }
        this.updateMemoryContentIndex(partition, kind, id, version, migratedPayload, String(row.updated_at), "experience");
      });
      const header = this.memoryHeader(migratedPayload, scope, file, "experience");
      const result = database.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?")
        .run(JSON.stringify(header), kind, id, version, String(row.payload_json));
      if (Number(result.changes) === 0) {
        const current = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string } | undefined;
        if (current?.payload_json !== JSON.stringify(header)) throw new Error(`Experience migration changed concurrently: ${kind}/${id}@${version}`);
      }
    }
  }

  /** Inventory unpartitioned Experience owner records without exposing bodies. */
  previewLegacyOwnerExperienceMigration(): JsonObject {
    if (!this.#ownerRecords) throw new Error("Experience owner migration requires an owner catalog");
    const kinds = [...EXPERIENCE_PARTITIONED_KINDS, "evidence"];
    const rows = this.database.prepare(`SELECT * FROM records WHERE kind IN (${kinds.map(() => "?").join(",")}) AND json_extract(payload_json,'$._experience_partition') IS NULL ORDER BY kind,id,version`).all(...kinds) as Array<Record<string, unknown>>;
    let eligible: JsonObject[] = [];
    const pending: JsonObject[] = [], observedScopes = new Map<string, Set<string>>(), unresolved = new Set<string>();
    for (const row of rows) {
      const kind = String(row.kind), id = String(row.id), version = Number(row.version);
      const groupKey = JSON.stringify([kind, id]);
      const payload = this.recordPayload(row);
      if (kind === "experience_replay_candidate" && this.recordDomain(kind, payload) === null) { unresolved.add(groupKey); pending.push({ kind, id, version, reason: "project_scope_unavailable" }); continue; }
      if (this.recordDomain(kind, payload) !== "experience") continue;
      let scope: MemoryScope | null;
      try { scope = this.memoryScope(kind, { ...payload, id }, false, true); }
      catch { unresolved.add(groupKey); pending.push({ kind, id, version, reason: "project_scope_unavailable" }); continue; }
      const scopes = observedScopes.get(groupKey) ?? new Set<string>(); scopes.add(JSON.stringify(scope)); observedScopes.set(groupKey, scopes);
      if (scope?.kind !== "project") continue;
      const roots = this.projectRoots(scope.id);
      if (roots.length !== 1) { pending.push({ kind, id, version, reason: "project_root_unavailable_or_ambiguous" }); continue; }
      eligible.push({ kind, id, version, scope, root_digest: `sha256:${createHash("sha256").update(roots[0]!).digest("hex")}`,
        payload_digest: `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}` });
    }
    eligible = eligible.filter(entry => {
      const key = JSON.stringify([entry.kind, entry.id]);
      if (!unresolved.has(key) && observedScopes.get(key)!.size === 1) return true;
      pending.push({ kind: entry.kind, id: entry.id, version: entry.version, reason: "version_scope_conflict" });
      return false;
    });
    const manifest = { eligible, pending };
    return { ...manifest, digest: `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}` };
  }

  /** Back up, stage and publish the exact previewed owner versions; retry is idempotent. */
  applyLegacyOwnerExperienceMigration(expectedDigest: string): JsonObject {
    this.assertOwnerWritable();
    if (!/^sha256:[a-f0-9]{64}$/u.test(expectedDigest)) throw new Error("Experience owner migration digest is invalid");
    const receiptId = `experience_owner_migration_${expectedDigest.slice(7)}`;
    const previous = this.find("experience_owner_migration_receipt", receiptId, undefined, false);
    if (previous) {
      const entries = previous.entries;
      if (!Array.isArray(entries)) throw new Error("Experience owner migration receipt is invalid");
      for (const entry of entries as JsonObject[]) {
        const record = this.find(String(entry.kind), String(entry.id), Number(entry.version), false);
        if (!record || `sha256:${createHash("sha256").update(JSON.stringify(payloadOnly(record))).digest("hex")}` !== entry.payload_digest) throw new Error("Experience owner migration readback changed");
      }
      return { migrated: entries.length, pending: Number(previous.pending ?? 0), digest: expectedDigest, idempotent: true };
    }
    const preview = this.previewLegacyOwnerExperienceMigration();
    if (preview.digest !== expectedDigest) throw new Error("Experience owner migration preview changed");
    const eligible = preview.eligible as JsonObject[];
    const grouped = new Map<string, { scope: MemoryScope; rows: Array<Record<string, unknown>> }>();
    for (const entry of eligible) {
      const row = this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(String(entry.kind), String(entry.id), Number(entry.version)) as Record<string, unknown> | undefined;
      if (!row) throw new Error("Experience owner migration source changed");
      const scope = entry.scope as MemoryScope, key = JSON.stringify(scope), group = grouped.get(key) ?? { scope, rows: [] };
      group.rows.push({ ...row, payload_json: JSON.stringify(this.recordPayload(row)) }); grouped.set(key, group);
    }
    const fileOps = { write: writeFileSync, rename: renameSync, unlink: unlinkSync };
    for (const group of grouped.values()) this.writeLegacyPartitionBackup("experience", group.scope, dirname(this.experienceDatabaseFile(group.scope)), group.rows, fileOps);
    return this.transaction(main => {
      if (this.previewLegacyOwnerExperienceMigration().digest !== expectedDigest) throw new Error("Experience owner migration preview changed");
      const owner = createHash("sha256").update(this.paths.databaseFile).digest("hex");
      const migratedEntries: JsonObject[] = [];
      for (const entry of eligible) {
        const row = main.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(String(entry.kind), String(entry.id), Number(entry.version)) as Record<string, unknown> | undefined;
        if (!row) throw new Error("Experience owner migration source changed");
        const original = String(row.payload_json), payload = this.recordPayload(row), scope = entry.scope as MemoryScope;
        const relocated: JsonObject = { ...payload, _experience_storage_owner: owner,
          ...(entry.kind === "experience_learning_work_item" ? { _work_item_storage_owner: owner } : {}) };
        if (entry.kind === "experience_procedure" && payload.content_ref) relocated.content_ref = this.contentStore.relocateSync(payload.content_ref as never, scope.id.startsWith("project:") ? scope.id : `project:${scope.id}`);
        const { database: target, file } = this.memoryDatabase(scope, "experience");
        let inserted = false;
        this.transactionOn(target, () => {
          const existing = target.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(String(entry.kind), String(entry.id), Number(entry.version)) as { payload_json: string } | undefined;
          if (existing && existing.payload_json !== JSON.stringify(relocated)) throw new Error("Experience owner migration destination conflict");
          if (!existing) {
            target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(String(entry.kind), String(entry.id), Number(entry.version), JSON.stringify(relocated), String(row.created_at), String(row.updated_at));
            inserted = true;
          }
        });
        if (inserted) this.#pendingMemoryRows.push({ file, kind: String(entry.kind), id: String(entry.id), version: Number(entry.version) });
        if (this.projectRoots(scope.id).length !== 1 || `sha256:${createHash("sha256").update(this.projectRoots(scope.id)[0]!).digest("hex")}` !== entry.root_digest) throw new Error("Experience owner migration project root changed");
        const header = this.memoryHeader(relocated, scope, file, "experience");
        if (Number(main.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?").run(JSON.stringify(header), String(entry.kind), String(entry.id), Number(entry.version), original).changes) !== 1) throw new Error("Experience owner migration source changed");
        migratedEntries.push({ kind: entry.kind, id: entry.id, version: entry.version, payload_digest: `sha256:${createHash("sha256").update(JSON.stringify(relocated)).digest("hex")}` });
      }
      this.create("experience_owner_migration_receipt", receiptId, { digest: expectedDigest, entries: migratedEntries, pending: (preview.pending as JsonObject[]).length, content_stored: false });
      return { migrated: eligible.length, pending: (preview.pending as JsonObject[]).length, digest: expectedDigest, idempotent: false };
    });
  }

  /** Move a bounded keyset page. Legacy reads keep working while the background owner drains pages. */
  reconcileKnowledgeStorage(args: { max_records?: number; cursor?: string; dry_run?: boolean; summary_only?: boolean; records_only?: boolean } = {}): JsonObject {
    this.assertOwnerWritable();
    const limit = args.max_records ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("max_records must be between 1 and 500");
    if (args.dry_run !== undefined && typeof args.dry_run !== "boolean") throw new Error("dry_run must be boolean");
    if (args.summary_only !== undefined && typeof args.summary_only !== "boolean") throw new Error("summary_only must be boolean");
    if (args.records_only !== undefined && typeof args.records_only !== "boolean") throw new Error("records_only must be boolean");
    const summaryOnly = args.summary_only === true;
    let after: [string, string, number] = ["", "", 0];
    if (args.cursor !== undefined) {
      if (typeof args.cursor !== "string" || !/^[A-Za-z0-9_-]{1,4096}$/u.test(args.cursor)) throw new Error("Knowledge migration cursor is invalid");
      try {
        const value: unknown = JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8"));
        if (!Array.isArray(value) || value.length !== 3 || typeof value[0] !== "string" || typeof value[1] !== "string"
          || !Number.isSafeInteger(value[2]) || value[2] < 1) throw new Error();
        after = value as [string, string, number];
      } catch { throw new Error("Knowledge migration cursor is invalid"); }
    }
    if (this.#ownerRecords) {
      const rows = this.database.prepare(`SELECT kind,id,version,payload_json FROM records
        WHERE (kind GLOB 'knowledge_*' OR kind GLOB 'wiki_*' OR kind='evidence')
        AND (kind>? OR (kind=? AND id>?) OR (kind=? AND id=? AND version>?))
        ORDER BY kind,id,version LIMIT ?`).all(after[0], after[0], after[1], after[0], after[1], after[2], limit + 1);
      const page = rows.slice(0, limit), blocked: JsonObject[] = [];
      let skipped = 0;
      for (const row of page) {
        try {
          const payload = this.recordPayload(row);
          if (this.recordDomain(String(row.kind), payload) !== "knowledge") { skipped++; continue; }
          this.memoryScope(String(row.kind), { ...payload, id: row.id });
          if (payload.content_ref) this.contentStore.readCompatSync(payload.content_ref as never, typeof payload.scope === "string" ? payload.scope : undefined);
        } catch { blocked.push({ kind: row.kind, id: row.id, version: row.version, reason: "owner_record_verification_failed" }); }
      }
      const last = page.at(-1), hasMore = rows.length > limit;
      return { status: blocked.length ? "blocked" : hasMore ? "partial" : "completed", phase: "owner_records", examined: page.length,
        migratable: 0, migrated: 0, skipped, ...blockedSummary(blocked, summaryOnly), summary_only: summaryOnly,
        has_more: hasMore,
        next_cursor: hasMore && last ? Buffer.from(JSON.stringify([last.kind, last.id, last.version])).toString("base64url") : null,
        dry_run: args.dry_run === true, raw_content_stored: false };
    }
    if (after[0] === "content_scan") {
      if (after[2] !== 1 || args.records_only === true) throw new Error("Knowledge migration cursor is invalid");
      return this.retireLegacyKnowledgeContent(after[1], limit, args.dry_run === true, summaryOnly);
    }
    const rows = this.database.prepare(`SELECT kind,id,version,payload_json,created_at,updated_at FROM records
      WHERE (kind GLOB 'knowledge_*' OR kind GLOB 'wiki_*' OR kind='evidence') AND kind NOT GLOB 'knowledge_memory_*'
        AND json_extract(payload_json,'$._knowledge_partition') IS NULL
        AND (kind>? OR (kind=? AND id>?) OR (kind=? AND id=? AND version>?))
      ORDER BY kind,id,version LIMIT ?`).all(after[0], after[0], after[1], after[0], after[1], after[2], limit + 1) as Array<Record<string, unknown>>;
    const page = rows.slice(0, limit), hasMore = rows.length > limit;
    if (!page.length) return args.records_only === true
      ? { status: "completed", phase: "records", examined: 0, migratable: 0, migrated: 0, skipped: 0, blocked: [], has_more: false, next_cursor: null, dry_run: args.dry_run === true, raw_content_stored: false }
      : this.retireLegacyKnowledgeContent("", limit, args.dry_run === true, summaryOnly);
    const blocked: JsonObject[] = [];
    const groups = new Map<string, { scope: MemoryScope; rows: Array<Record<string, unknown>> }>();
    const pendingPublications: Array<{ row: Record<string, unknown>; header: JsonObject }> = [];
    let skipped = 0, migrated = 0;
    for (const row of page) {
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      if (this.partitionDomain(String(row.kind), payload) !== "knowledge") { skipped++; continue; }
      try {
        const scope = this.memoryScope(String(row.kind), { ...payload, id: row.id })!;
        const file = this.partitionDatabaseFile("knowledge", scope, false);
        const group = groups.get(file) ?? { scope, rows: [] }; group.rows.push(row); groups.set(file, group);
      } catch (error) {
        blocked.push({ kind: row.kind, id: row.id, version: row.version, reason: "storage_scope_unavailable",
          failure_kind: knowledgeMigrationFailureKind(error), failure_phase: "scope_resolution" });
      }
    }
    if (args.dry_run === true) for (const group of groups.values()) {
      const validRows: Array<Record<string, unknown>> = [];
      for (const row of group.rows) {
        try { this.knowledgeContentMigrationSnapshot(group.scope, row); validRows.push(row); }
        catch (error) {
          blocked.push({ kind: row.kind, id: row.id, version: row.version, reason: "partition_migration_failed",
            failure_kind: knowledgeMigrationFailureKind(error), failure_phase: "content_preflight" });
        }
      }
      group.rows = validRows;
    }
    const migrateGroup = (scope: MemoryScope, groupRows: Array<Record<string, unknown>>): void => {
      let failure_phase = "partition_path";
      try {
        const file = this.partitionDatabaseFile("knowledge", scope);
        const snapshots = new Map<string, ContentMigrationSnapshot>();
        failure_phase = "content_validation";
        if (scope.kind === "project") for (const row of groupRows) {
          const snapshot = this.knowledgeContentMigrationSnapshot(scope, row);
          if (snapshot) snapshots.set(snapshot.path, snapshot);
        }
        failure_phase = "backup";
        this.writeLegacyPartitionBackup("knowledge", scope, dirname(file), groupRows,
          { write: writeFileSync, rename: renameSync, unlink: unlinkSync }, [...snapshots.values()]);
        failure_phase = "partition_open";
        const partition = this.memoryDatabase(scope, "knowledge").database;
        failure_phase = "partition_stage";
        const staged = this.transactionOn(partition, () => groupRows.map(row => {
          const kind = String(row.kind), id = String(row.id), version = Number(row.version);
          const payload = JSON.parse(String(row.payload_json)) as JsonObject;
          const ref = payload.content_ref as JsonObject | undefined;
          const migratedPayload = scope.kind === "project" && ref?.kind === "knowledge"
            ? { ...payload, content_ref: this.contentStore.relocateSync(ref as never, `project:${scope.id}`) } : payload;
          const encoded = JSON.stringify(migratedPayload);
          const prior = partition.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string } | undefined;
          if (prior && prior.payload_json !== encoded) throw new Error("Knowledge migration collision");
          if (!prior) partition.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(kind, id, version, encoded, String(row.created_at), String(row.updated_at));
          this.updateMemoryContentIndex(partition, kind, id, version, migratedPayload, String(row.updated_at), "knowledge");
          return { row, header: this.memoryHeader(migratedPayload, scope, file, "knowledge") };
        }));
        pendingPublications.push(...staged);
      } catch (error) {
        const failure_kind = knowledgeMigrationFailureKind(error);
        if (groupRows.length > 1 && ["content_path_out_of_scope", "scope_validation", "content_validation", "source_missing"].includes(failure_kind)) {
          const middle = Math.floor(groupRows.length / 2);
          migrateGroup(scope, groupRows.slice(0, middle));
          migrateGroup(scope, groupRows.slice(middle));
          return;
        }
        for (const row of groupRows) blocked.push({ kind: row.kind, id: row.id, version: row.version,
          reason: "partition_migration_failed", failure_kind, failure_phase });
      }
    };
    if (args.dry_run !== true) {
      for (const { scope, rows: groupRows } of groups.values()) migrateGroup(scope, groupRows);
      if (pendingPublications.length) {
        try {
          this.transaction(database => {
            for (const { row, header } of pendingPublications) {
              const encoded = JSON.stringify(header);
              const changed = database.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?")
                .run(encoded, String(row.kind), String(row.id), Number(row.version), String(row.payload_json));
              if (Number(changed.changes) === 0) {
                const current = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?")
                  .get(String(row.kind), String(row.id), Number(row.version)) as { payload_json: string } | undefined;
                if (current?.payload_json !== encoded) throw new Error("Knowledge migration changed concurrently");
              }
            }
          });
          migrated += pendingPublications.length;
        } catch (error) {
          const failure_kind = knowledgeMigrationFailureKind(error);
          for (const { row } of pendingPublications) blocked.push({ kind: row.kind, id: row.id, version: row.version,
            reason: "partition_migration_failed", failure_kind, failure_phase: "central_publish" });
        }
      }
    }
    const last = page.at(-1)!;
    const recordsDone = args.records_only === true && !hasMore;
    const cursor = recordsDone ? null : Buffer.from(JSON.stringify(hasMore ? [last.kind, last.id, last.version] : ["content_scan", "", 1])).toString("base64url");
    return { status: recordsDone && !blocked.length ? "completed" : "partial", phase: "records", examined: page.length,
      migratable: [...groups.values()].reduce((total, group) => total + group.rows.length, 0), migrated, skipped,
      ...blockedSummary(blocked, summaryOnly), blocked_failure_kinds: blockedFailureKinds(blocked),
      blocked_failure_phases: blockedFailurePhases(blocked), summary_only: summaryOnly,
      has_more: !recordsDone, next_cursor: cursor, dry_run: args.dry_run === true, raw_content_stored: false };
  }

  private knowledgeContentMigrationSnapshot(scope: MemoryScope, row: Record<string, unknown>): ContentMigrationSnapshot | null {
    if (scope.kind !== "project") return null;
    const payload = JSON.parse(String(row.payload_json)) as JsonObject;
    const ref = payload.content_ref as ContentRef | undefined;
    if (ref?.kind !== "knowledge") return null;
    const expectedScope = `project:${scope.id}`;
    const { manifest } = this.contentStore.readCompatSync(ref, expectedScope);
    if (manifest.scope !== expectedScope) throw new Error("Knowledge migration content scope drifted");
    if (!resolve(ref.path).startsWith(`${resolve(this.paths.knowledgeContentDir)}${sep}`)) return null;
    return this.legacyKnowledgeSnapshot(ref.path);
  }

  private memoryContentScopeMatches(value: string, scope: MemoryScope): boolean {
    return value === `${scope.kind}:${scope.id}` || value === "global" && scope.kind === "global" && scope.id === "global";
  }

  private legacyKnowledgeSnapshot(path: string): ContentMigrationSnapshot {
    return this.legacyContentSnapshot(path, this.paths.knowledgeContentDir, "Knowledge");
  }

  private legacyContentSnapshot(path: string, directory: string, capability: string): ContentMigrationSnapshot {
    const root = resolve(directory), rootStat = lstatSync(root), stat = lstatSync(path);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || stat.isSymbolicLink() || !stat.isFile() || stat.size > 8 * 1024 * 1024
      || !realpathSync(path).startsWith(realpathSync(root) + sep) || !resolve(path).startsWith(root + sep)) throw new Error(`Legacy ${capability} content must be a bounded regular file`);
    const markdown = readFileSync(path, "utf8");
    return { path, digest: `sha256:${createHash("sha256").update(markdown).digest("hex")}`, markdown };
  }

  /** Files themselves are the retry queue: never remove a legacy body before
   * its scoped copy, self-contained backup and all versioned references agree. */
  private retireLegacyKnowledgeContent(after: string, limit: number, dryRun: boolean, summaryOnly: boolean): JsonObject {
    const root = this.paths.knowledgeContentDir;
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Legacy Knowledge content directory must be regular");
    const names = readdirSync(root).filter(name => name.endsWith(".md") && name > after).sort();
    const page = names.slice(0, limit), hasMore = names.length > limit;
    const blocked: JsonObject[] = [];
    let skipped = 0, migratable = 0, retired = 0;
    const placeholders = CONTENT_REFERENCE_RECORD_KINDS.map(() => "?").join(",");
    const referenced = this.database.prepare(`SELECT 1 FROM records WHERE kind IN (${placeholders})
      AND json_extract(payload_json,'$.content_ref.path')=? LIMIT 1`);
    // One metadata scan per page, rather than re-parsing every historical
    // record for each file. A final point check still runs under the writer transaction.
    const referencedPaths = new Set(this.database.prepare(`SELECT DISTINCT json_extract(payload_json,'$.content_ref.path') path
      FROM records WHERE kind IN (${placeholders}) AND json_extract(payload_json,'$.content_ref.path') IS NOT NULL`)
      .all(...CONTENT_REFERENCE_RECORD_KINDS).map(row => String(row.path)));
    for (const name of page) {
      const path = join(root, name);
      const identity = { kind: "knowledge_content", id: createHash("sha256").update(name).digest("hex"), version: 1 };
      try {
        const snapshot = this.legacyKnowledgeSnapshot(path);
        const { manifest, body } = this.contentStore.readUncheckedSync(path);
        if (manifest.record_kind !== "knowledge" || !manifest.scope.startsWith("project:")) { skipped++; continue; }
        if (referencedPaths.has(path)) {
          blocked.push({ ...identity, reason: "legacy_content_still_referenced" }); continue;
        }
        const scope: MemoryScope = { kind: "project", id: manifest.scope.slice("project:".length) };
        const file = this.partitionDatabaseFile("knowledge", scope, false);
        const ref: ContentRef = { kind: "knowledge", record_id: manifest.record_id, version: manifest.record_version, path,
          scope: manifest.scope, digest: manifest.body_digest, bytes: Buffer.byteLength(body), format: "markdown", title: manifest.title ?? manifest.record_id };
        this.contentStore.readCompatSync(ref, manifest.scope);
        migratable++;
        if (dryRun) continue;
        const moved = this.contentStore.relocateSync(ref, manifest.scope);
        this.writeLegacyPartitionBackup("knowledge", scope, dirname(file), [],
          { write: writeFileSync, rename: renameSync, unlink: unlinkSync }, [snapshot]);
        this.transaction(() => {
          // The short writer transaction prevents publication of a competing
          // reference between this check and unlink. Copy and backup happened outside it.
          if (referenced.get(...CONTENT_REFERENCE_RECORD_KINDS, path)) throw new Error("Legacy Knowledge content acquired a reference");
          this.contentStore.readSync(moved);
          if (this.legacyKnowledgeSnapshot(path).digest !== snapshot.digest) throw new Error("Legacy Knowledge content changed concurrently");
          unlinkSync(path);
        });
        retired++;
      } catch { blocked.push({ ...identity, reason: "legacy_content_retirement_failed" }); }
    }
    return { status: blocked.length || hasMore ? "partial" : "completed", phase: "content", examined: page.length,
      migratable, migrated: 0, retired_content: retired, skipped, ...blockedSummary(blocked, summaryOnly), summary_only: summaryOnly,
      has_more: hasMore,
      next_cursor: hasMore ? Buffer.from(JSON.stringify(["content_scan", page.at(-1), 1])).toString("base64url") : null,
      dry_run: dryRun, raw_content_stored: false };
  }

  private memoryHeader(payload: JsonObject, scope: MemoryScope, file: string, domain: PartitionDomain = "memory"): JsonObject {
    const projection: JsonObject = { scope };
    if (domain === "context") projection.context_payload_digest = `sha256:${createHash("sha256").update(JSON.stringify(payloadOnly(payload))).digest("hex")}`;
    for (const key of ["source_id", "document_id", "claim_id", "content_ref", "content_digest", "memory_id", "memory_version", "procedure_id", "scenario_key", "source_session_id", ...(domain === "context" ? ["session_id", "session_host", "session_scope_id"] : [])]) {
      if (payload[key] !== undefined) projection[key] = payload[key];
    }
    return { ...projection, [`_${domain}_partition`]: { file, scope } };
  }

  private partitionPointer(kind: string, id: string, version?: number): { domain: PartitionDomain; scope: MemoryScope; file: string; recordId?: string } | null {
    let row = version === undefined
      ? this.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id)
      : this.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version);
    if (!row && kind === "evolution_cycle") row = this.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id);
    if (!row) return null;
    return this.partitionPointerFromPayload(JSON.parse(String((row as { payload_json: string }).payload_json)) as JsonObject);
  }

  private partitionPointerFromPayload(payload: JsonObject): { domain: PartitionDomain; scope: MemoryScope; file: string; recordId?: string } | null {
    for (const domain of ["memory", "experience", "knowledge", "evolution", "context", "notes"] as const) {
      const pointer = payload[`_${domain}_partition`] as JsonObject | undefined;
      if (!pointer || !pointer.scope || typeof pointer.scope !== "object") continue;
      const scope = pointer.scope as MemoryScope;
      return { domain, scope, file: typeof pointer.file === "string" ? pointer.file : this.partitionDatabaseFile(domain, scope, false),
        ...(typeof pointer.record_id === "string" ? { recordId: pointer.record_id } : {}) };
    }
    return null;
  }

  private memoryPointer(kind: string, id: string, version?: number): JsonObject | null {
    const pointer = this.partitionPointer(kind, id, version);
    return pointer?.domain === "memory" ? { file: pointer.file, scope: pointer.scope } : null;
  }

  private writeMemory(kind: string, id: string, payload: JsonObject, mode: "create" | "save", expectedVersion?: number,
    version?: number, partitionRetry = 0, projectFenced = false): JsonObject {
    const domain = this.partitionDomain(kind, payload)!;
    const current = this.find(kind, id, undefined, false);
    const currentPointer = mode === "save" && current ? this.partitionPointer(kind, id) : null;
    const scope = this.memoryScope(kind, { ...payload, id }, true, Boolean(currentPointer))!;
    if (scope.kind === "project" && !projectFenced) {
      try { return this.withProjectWriteFence(scope.id, () => this.writeMemory(kind, id, payload, mode, expectedVersion, version, partitionRetry, true)); }
      catch (error) {
        if (error instanceof Error && (error.message === "Project storage root is not registered" || error.message === "Project storage root is ambiguous"))
          this.partitionDatabaseFile(domain, scope, false);
        throw error;
      }
    }
    if (mode === "create" && current) throw new Error(`${kind} already exists: ${id}`);
    if (mode === "save" && current && JSON.stringify(currentPointer?.scope ?? this.memoryScope(kind, current)) !== JSON.stringify(scope)) {
      throw new Error("Memory record cannot change storage scope");
    }
    // A normal save is optimistic too: bind it to the version observed before
    // staging so a concurrent delete or update cannot publish a dangling or
    // stale pointer. Callers that need retry semantics can re-read and retry.
    const payloadVersion = Number.isSafeInteger(payload.version) ? Number(payload.version) : Number(current?.version ?? 0);
    const requiredVersion = mode === "save" ? expectedVersion ?? payloadVersion : expectedVersion;
    if (requiredVersion !== undefined && Number(current?.version ?? 0) !== requiredVersion) throw new Error(`Concurrent update detected for ${kind}: ${id}`);
    const { database: partition, file } = this.memoryDatabase(scope, domain);
    const persist = () => this.transaction(main => {
      // Acquire the publication lock before staging. If BEGIN times out, no
      // partition state has changed. A crash after staging leaves an immutable
      // unpublished row that an identical retry can safely adopt under this lock.
      if ((domain === "memory" || domain === "context") && scope.kind === "session") this.assertSessionMemoryWritable(scope.id);
      if (domain === "experience") this.memoryScope(kind, { ...payload, id });
      this.assertPartitionDomain(kind, id, payload);
      const latestRow = main.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id);
      const latest = latestRow ? this.record(latestRow as Record<string, unknown>, false) : null;
      if (mode === "create" && latest) throw new Error(`${kind} already exists: ${id}`);
      const latestScope = latest ? this.partitionPointerFromPayload(latest)?.scope ?? this.memoryScope(kind, latest) : null;
      if (latest && JSON.stringify(latestScope) !== JSON.stringify(scope)) throw new Error("Memory record cannot change storage scope");
      if (requiredVersion !== undefined && Number(latest?.version ?? 0) !== requiredVersion) {
        throw new Error(`Concurrent update detected for ${kind}: ${id}`);
      }
      const workItemOwner = createHash("sha256").update(this.paths.databaseFile).digest("hex");
      const partitionPayload = { ...payloadOnly(payload), ...(domain === "memory" ? { scope } : {}),
        ...(domain === "experience" && this.#ownerRecords ? { _experience_storage_owner: workItemOwner } : {}),
        ...(kind === "experience_learning_work_item" || kind === "experience_evaluation_dispatch" && typeof payload.learning_work_item_id === "string"
          ? { _work_item_storage_owner: workItemOwner } : {}) };
      const partitionVersion = version ?? Number(latest?.version ?? 0) + 1;
      const saved = this.transactionOn(partition, () => {
        if (kind === "experience_learning_work_item") {
          // The catalog write lock fences every publisher. Retire only staged
          // dispatches owned by this exact catalog with no published pointer.
          const staged = partition.prepare("SELECT id,version FROM records WHERE kind='experience_evaluation_dispatch' AND json_extract(payload_json,'$._work_item_storage_owner')=? AND json_extract(payload_json,'$.learning_work_item_id')=?")
            .all(workItemOwner, id) as Array<{ id: string; version: number }>;
          const published = main.prepare("SELECT 1 FROM records WHERE kind='experience_evaluation_dispatch' AND id=? AND version=?");
          const remove = partition.prepare("DELETE FROM records WHERE kind='experience_evaluation_dispatch' AND id=? AND version=?");
          for (const entry of staged) if (!published.get(entry.id, entry.version)) remove.run(entry.id, entry.version);
        }
        const prior = partition.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?")
          .get(kind, id, partitionVersion) as Record<string, unknown> | undefined;
        if (prior) {
          if (JSON.stringify(this.recordPayload(prior)) !== JSON.stringify(partitionPayload)) {
            const priorOwner = this.recordPayload(prior)._work_item_storage_owner;
            if (kind !== "experience_learning_work_item" || priorOwner !== partitionPayload._work_item_storage_owner
              || main.prepare("SELECT 1 FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, partitionVersion)) {
              throw new Error(mode === "create" ? `${kind} already exists: ${id}` : `Unpublished partition version conflicts for ${kind}: ${id}`);
            }
            // A process can die after staging the project row and before the
            // central pointer commits. Under the publication lock no other
            // writer can publish this unreferenced version while we replace it.
            partition.prepare("DELETE FROM records WHERE kind=? AND id=? AND version=?").run(kind, id, partitionVersion);
          } else {
            return this.record(prior, false);
          }
        }
        const record = domain === "experience" && this.#ownerRecords
          ? (() => {
            const now = new Date().toISOString();
            partition.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
              .run(kind, id, partitionVersion, JSON.stringify(partitionPayload), now, now);
            return { ...partitionPayload, id, version: partitionVersion, created_at: now, updated_at: now };
          })()
          : this.insert(partition, { kind, id, payload: partitionPayload, version: partitionVersion });
        this.updateMemoryContentIndex(partition, kind, id, Number(record.version), partitionPayload, String(record.updated_at), domain);
        return record;
      });
      this.#pendingMemoryRows.push({ file, kind, id, version: partitionVersion });
      const header = this.memoryHeader(partitionPayload, scope, file, domain);
      main.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run(kind, id, Number(saved.version), JSON.stringify(header), String(saved.created_at), String(saved.updated_at));
      return saved;
    });
    try { return persist(); }
    catch (error) {
      const details = (error as { safeDetails?: Record<string, unknown> }).safeDetails;
      if (partitionRetry >= 3 || details?.database_role !== "capability_partition"
        || details.phase !== "transaction_begin" || details.retryable !== true) throw error;
      // ponytail: three 25 ms retries (75 ms max), only after the primary publication transaction rolls back.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, 25);
      return this.writeMemory(kind, id, payload, mode, expectedVersion, version, partitionRetry + 1, projectFenced);
    }
  }

  /** Bounded keyset scan for background asset maintenance, including historical revisions. */
  experienceDefinitionMigrationPage(afterId: string, afterVersion: number, limit: number): JsonObject[] {
    if (!Number.isSafeInteger(afterVersion) || afterVersion < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Experience migration page bounds are invalid");
    }
    const rows = this.database.prepare(`SELECT * FROM records WHERE kind='experience_procedure'
      AND (id>? OR (id=? AND version>?)) ORDER BY id,version LIMIT ?`).all(afterId, afterId, afterVersion, limit);
    return rows.map(row => this.recordFromSnapshot(row as Record<string, unknown>, false));
  }

  /** Change only a checked definition's physical location; logical history remains immutable. */
  relocateExperienceDefinition(id: string, version: number, expected: JsonObject, next: JsonObject): void {
    this.assertOwnerWritable();
    for (const key of ["format", "procedure_id", "procedure_version", "kind", "digest"]) {
      if (expected[key] !== next[key]) throw new Error("Experience definition relocation cannot change identity");
    }
    if (typeof next.path !== "string" || !next.path.trim()) throw new Error("Experience definition relocation requires a path");
    const pointer = this.partitionPointer("experience_procedure", id, version);
    if (!pointer && !this.#ownerRecords) throw new Error("Experience definition relocation record is missing");
    const database = this.#ownerRecords ? this.database : this.memoryDatabase(pointer!.scope, "experience").database;
    this.transactionOn(database, () => {
      const row = database.prepare("SELECT * FROM records WHERE kind='experience_procedure' AND id=? AND version=?")
        .get(pointer?.recordId ?? id, version) as Record<string, unknown> | undefined;
      if (!row) throw new Error("Experience definition relocation record is missing");
      const payload = this.recordPayload(row);
      if (next.scope !== payload.scope) throw new Error("Experience definition relocation cannot change scope");
      const current = JSON.stringify(payload.definition_ref);
      if (current === JSON.stringify(next)) return;
      if (current !== JSON.stringify(expected)) throw new Error("Experience definition relocation changed concurrently");
      database.prepare("UPDATE records SET payload_json=? WHERE kind='experience_procedure' AND id=? AND version=?")
        .run(JSON.stringify(this.#recordFiles?.write("experience_procedure", pointer?.recordId ?? id, version, { ...payload, definition_ref: next }, String(row.created_at), String(row.updated_at)) ?? { ...payload, definition_ref: next }), pointer?.recordId ?? id, version);
    });
  }

  private transactionOn<T>(database: DatabaseSync, operation: () => T): T {
    // Never wait for a partition writer while holding the central publication
    // lock. Other writers can retry after this optimistic attempt rolls back.
    const previousTimeout = this.#transactionDepth > 0
      ? Number(database.prepare("PRAGMA busy_timeout").get()!.timeout) : undefined;
    if (previousTimeout !== undefined) database.exec("PRAGMA busy_timeout=0;");
    try {
      const role = database === this.#database ? "primary" : "capability_partition";
      const beginStartedAt = performance.now();
      try { this.beginImmediate(database, role); }
      catch (error) { throw storageFailure(error, database, role, "transaction_begin",
        Math.max(0, Math.round(performance.now() - beginStartedAt))); }
      try { const result = operation(); database.exec("COMMIT"); return result; }
      catch (error) { database.exec("ROLLBACK"); throw storageFailure(error, database, database === this.#database ? "primary" : "capability_partition", "transaction_operation"); }
    } finally { if (previousTimeout !== undefined) database.exec(`PRAGMA busy_timeout=${previousTimeout};`); }
  }

  private beginImmediate(database: DatabaseSync, role: string): void {
    const limit = role === "primary" ? contextLockBudget.getStore() : undefined;
    const previous = limit === undefined ? undefined : Number(database.prepare("PRAGMA busy_timeout").get()!.timeout);
    const changeTimeout = previous !== undefined && limit !== undefined && previous > limit;
    if (changeTimeout) database.exec(`PRAGMA busy_timeout=${limit};`);
    try {
      try { database.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        const failure = storageFailure(error, database, role, "transaction_begin");
        const details = failure && typeof failure === "object" ? (failure as { safeDetails?: Record<string, unknown> }).safeDetails : undefined;
        // Retry only BEGIN in Hook mode; never replay an operation after it starts.
        if (process.env.CRAFT_HOOK_MODE !== "1" || role !== "primary"
          || details?.phase !== "transaction_begin" || details.retryable !== true) throw failure;
        const wait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
        Atomics.wait(wait, 0, 0, 25);
        try { database.exec("BEGIN IMMEDIATE"); }
        catch (retryError) { throw storageFailure(retryError, database, role, "transaction_begin"); }
      }
    } finally { if (changeTimeout) database.exec(`PRAGMA busy_timeout=${previous};`); }
  }

  private updateMemoryContentIndex(database: DatabaseSync, kind: string, id: string, version: number, payload: JsonObject, updatedAt: string, domain: PartitionDomain = "memory"): void {
    const ref = payload.content_ref;
    if (!ref || typeof ref !== "object" || Array.isArray(ref) || (ref as JsonObject).kind !== domain) {
      database.prepare("DELETE FROM content_index WHERE kind=? AND id=? AND version=?").run(kind, id, version);
      return;
    }
    database.prepare("INSERT OR REPLACE INTO content_index(kind,id,version,content_ref,updated_at) VALUES(?,?,?,?,?)")
      .run(kind, id, version, JSON.stringify(ref), updatedAt);
  }

  private assertContextPartitionDigest(header: Record<string, unknown>, source: Record<string, unknown>): void {
    const expected = (JSON.parse(String(header.payload_json)) as JsonObject).context_payload_digest;
    if (typeof expected !== "string" || typeof source.payload_json !== "string"
      || expected !== `sha256:${createHash("sha256").update(JSON.stringify(this.recordPayload(source))).digest("hex")}`) throw new Error("Context partition digest mismatch");
  }

  /** Pre-authorization index view; never reads authoritative record or Markdown files. */
  findMetadata(kind: string, id: string, version?: number): JsonObject | null {
    let row = (version === undefined
      ? this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id)
      : this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version));
    if (!row && kind === "evolution_cycle" && (!this.#ownerRecords || version === undefined)) row = this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id);
    if (!row) return TRACE_SHARDED_KINDS.has(kind) ? this.findProjectTraceRecord(kind, id, version, true) ?? this.traceShards.findMetadata(kind, id, version)
      : CODEBASE_GRAPH_KINDS.has(kind) ? this.codebaseShards.findMetadata(kind, id, version) : null;
    return this.recordMetadataFromSnapshot(row, version);
  }

  private recordMetadataFromSnapshot(row: Record<string, unknown>, version?: number): JsonObject {
    const partition = this.partitionPointerFromPayload(JSON.parse(String(row.payload_json)) as JsonObject);
    let source = row;
    if (partition) {
      const target = this.memoryDatabaseForRead(partition.scope, partition.domain, partition.file).database;
      const found = partition.domain === "evolution" && version === undefined
        ? target.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(String(row.kind), partition.recordId ?? String(row.id))
        : target.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(String(row.kind), partition.recordId ?? String(row.id), Number(version ?? row.version));
      if (!found) throw new Error("Published partition metadata is unavailable");
      source = found;
    }
    return { ...recordMetadata(String(row.kind), JSON.parse(String(source.payload_json))), id: row.id, version: source.version, created_at: source.created_at, updated_at: source.updated_at };
  }

  find(kind: string, id: string, version?: number, hydrate = true): JsonObject | null {
    if (kind === "scope_alias" || PROJECT_LIFECYCLE_KINDS.has(kind)) this.#projectAuthorityGuard?.();
    if (kind === "scope_alias" && this.#projectAliasSource) return this.#projectAliasSource.find(kind, id, version, hydrate);
    const lifecycleSource = PROJECT_LIFECYCLE_KINDS.has(kind) ? this.projectLifecycleSource() : null;
    if (lifecycleSource) return lifecycleSource.find(kind, id, version, hydrate);
    let row = version === undefined
      ? this.database.prepare(
        "SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1",
      ).get(kind, id)
      : this.database.prepare(
        "SELECT * FROM records WHERE kind=? AND id=? AND version=?",
      ).get(kind, id, version);
    if (!row && kind === "evolution_cycle" && (!this.#ownerRecords || version === undefined)) row = this.database.prepare(
      "SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1",
    ).get(kind, id);
    if (!row) return TRACE_SHARDED_KINDS.has(kind) ? this.findProjectTraceRecord(kind, id, version) ?? this.traceShards.find(kind, id, version)
      : CODEBASE_GRAPH_KINDS.has(kind) ? this.codebaseShards.find(kind, id, version) : null;
    const raw = row as Record<string, unknown>;
    const partition = this.partitionPointerFromPayload(JSON.parse(String(raw.payload_json)) as JsonObject);
    if (partition) {
      const target = this.memoryDatabaseForRead(partition.scope, partition.domain, partition.file).database;
      const source = partition.domain === "evolution" && version === undefined
        ? target.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, partition.recordId ?? id)
        : target.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(kind, partition.recordId ?? id, Number(version ?? raw.version));
      if (!source) throw new Error(`${PARTITION_LABELS[partition.domain]} partition record is missing: ${kind}/${id}@${String(version ?? raw.version)}`);
      if (partition.domain === "context") this.assertContextPartitionDigest(raw, source as Record<string, unknown>);
      return this.record({ ...(source as Record<string, unknown>), id }, hydrate);
    }
    return this.record(raw, hydrate);
  }

  private recordFromSnapshot(row: Record<string, unknown>, hydrate: boolean): JsonObject {
    const partition = this.partitionPointerFromPayload(JSON.parse(String(row.payload_json)) as JsonObject);
    if (!partition) return this.record(row, hydrate);
    const target = this.memoryDatabaseForRead(partition.scope, partition.domain, partition.file).database;
    const source = partition.domain === "evolution"
      ? target.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(String(row.kind), partition.recordId ?? String(row.id))
      : target.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(String(row.kind), partition.recordId ?? String(row.id), Number(row.version));
    if (!source) throw new Error(`${PARTITION_LABELS[partition.domain]} partition record is missing: ${String(row.kind)}/${String(row.id)}@${String(row.version)}`);
    if (partition.domain === "context") this.assertContextPartitionDigest(row, source as Record<string, unknown>);
    return this.record({ ...(source as Record<string, unknown>), id: row.id }, hydrate);
  }

  /** Read a bounded set of latest records with one query per SQLite parameter batch. */
  findMany(kind: string, ids: readonly string[], hydrate = true): JsonObject[] {
    if (typeof kind !== "string" || !kind.trim()) throw new Error("kind must not be empty");
    if (!Array.isArray(ids) || ids.length > 10_000 || ids.some(id => typeof id !== "string" || !id.trim())) throw new Error("record ids exceed read bounds");
    const unique = [...new Set(ids)];
    if (TRACE_SHARDED_KINDS.has(kind) || CODEBASE_GRAPH_KINDS.has(kind)) return unique.flatMap(id => {
      const found = this.find(kind, id, undefined, hydrate);
      return found ? [found] : [];
    });
    const byId = new Map<string, JsonObject>();
    for (let offset = 0; offset < unique.length; offset += 500) {
      const batch = unique.slice(offset, offset + 500);
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
        SELECT id,MAX(version) version FROM records WHERE kind=? AND id IN (${placeholders}) GROUP BY id
        ) latest ON latest.id=r.id AND latest.version=r.version WHERE r.kind=?`)
        .all(kind, ...batch, kind) as Array<Record<string, unknown>>;
      for (const row of rows) byId.set(String(row.id), this.recordFromSnapshot(row, hydrate));
    }
    return unique.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  }

  get(kind: string, id: string, version?: number): JsonObject {
    const record = this.find(kind, id, version);
    if (!record) throw new Error(`Unknown ${kind}: ${id}`);
    return record;
  }

  list(kind: string, limit = 20, predicate?: (record: JsonObject) => boolean, hydrate = true, dependencies?: { source_ids: string[]; document_ids: string[] }, scope?: string): JsonObject[] {
    if (kind === "scope_alias" || PROJECT_LIFECYCLE_KINDS.has(kind)) this.#projectAuthorityGuard?.();
    const bounded = validLimit(limit);
    if (kind === "scope_alias" && this.#projectAliasSource) return this.#projectAliasSource.list(kind, bounded, predicate, hydrate, dependencies, scope);
    const lifecycleSource = PROJECT_LIFECYCLE_KINDS.has(kind) ? this.projectLifecycleSource() : null;
    if (lifecycleSource) return lifecycleSource.list(kind, bounded, predicate, hydrate, dependencies, scope);
    const scopeFilter = scope === undefined ? null : scopedListFilter(scope);
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version
      WHERE r.kind=? ${dependencies ? "AND (json_array_length(?)=0 OR json_extract(r.payload_json,'$.source_id') IN (SELECT value FROM json_each(?))) AND (json_array_length(?)=0 OR json_extract(r.payload_json,'$.document_id') IN (SELECT value FROM json_each(?)))" : ""} ${scopeFilter ? `AND (${scopeFilter.sql})` : ""} ORDER BY r.updated_at DESC,r.rowid DESC,r.id DESC ${predicate ? "" : "LIMIT ?"}`)
      .all(kind, kind, ...(dependencies ? [JSON.stringify(dependencies.source_ids), JSON.stringify(dependencies.source_ids), JSON.stringify(dependencies.document_ids), JSON.stringify(dependencies.document_ids)] : []), ...(scopeFilter?.parameters ?? []), ...(predicate ? [] : [bounded]));
    const records: JsonObject[] = [];
    for (const row of rows) {
      const header = row as Record<string, unknown>;
      // The ordered query already contains the exact latest version. Re-reading
      // every row through find() turns a bounded list into N additional SQLite
      // queries (and N latest-version lookups against the shared WAL database).
      const record = this.recordFromSnapshot(header, hydrate);
      if (predicate && !predicate(record)) continue;
      records.push(record);
      if (records.length === bounded) break;
    }
    if (!TRACE_SHARDED_KINDS.has(kind) && !CODEBASE_GRAPH_KINDS.has(kind)) return records;
    const merged = new Map<string, JsonObject>();
    for (const item of TRACE_SHARDED_KINDS.has(kind) ? this.traceShards.list(kind, bounded, predicate)
      : this.codebaseShards.list(kind, bounded, predicate)) merged.set(String(item.id), item);
    if (TRACE_SHARDED_KINDS.has(kind)) for (const shard of this.projectTraceStores())
      for (const item of shard.list(kind, bounded, predicate)) {
        if (merged.has(String(item.id))) throw new Error("Trace record id is ambiguous across owners");
        merged.set(String(item.id), item);
      }
    for (const item of records) merged.set(String(item.id), item); // Legacy rows win until migrated.
    return [...merged.values()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(b.id).localeCompare(String(a.id))).slice(0, bounded);
  }

  /** Best-effort Trace reads share an owner snapshot; individual shard reads are not an atomic cross-shard snapshot. */
  listTraceRecordsManyPartial(kinds: readonly string[], limit: number): Omit<PartialTraceResult<{ records: Record<string, JsonObject[]>; possibly_truncated: Record<string, boolean> }>, "omitted_projects"> & { omitted_projects: Array<Pick<TracePartitionOmission, "reason" | "error_fingerprint">> } {
    if (!Array.isArray(kinds) || kinds.length > 32 || kinds.some(kind => typeof kind !== "string" || !TRACE_SHARDED_KINDS.has(kind))) throw new Error("Partial Trace list requires at most 32 Trace record kinds");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("Partial Trace list limit must be between 1 and 1000");
    const unique = [...new Set(kinds)];
    if (!unique.length) return { records: {}, possibly_truncated: {}, incomplete: false, omitted_project_count: 0, omitted_projects: [] };
    return this.readProjectTraceSnapshot(() => {
      const scan = this.scanProjectTraceStores(shard => unique.map(kind => shard.list(kind, limit)));
      const records: Record<string, JsonObject[]> = {}, possibly_truncated: Record<string, boolean> = {};
      for (const [index, kind] of unique.entries()) {
        const merged = new Map<string, JsonObject>();
        const shared = this.traceShards.list(kind, limit);
        for (const item of shared) merged.set(String(item.id), item);
        for (const owner of scan.values) for (const item of owner[index]!) {
          if (merged.has(String(item.id))) throw new Error("Trace record id is ambiguous across owners");
          merged.set(String(item.id), item);
        }
        const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
          SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id
          ) latest ON latest.id=r.id AND latest.version=r.version
          WHERE r.kind=? ORDER BY r.updated_at DESC,r.rowid DESC,r.id DESC LIMIT ?`).all(kind, kind, limit);
        for (const row of rows) { const item = this.recordFromSnapshot(row as Record<string, unknown>, true); merged.set(String(item.id), item); }
        const sorted = [...merged.values()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(b.id).localeCompare(String(a.id)));
        possibly_truncated[kind] = shared.length === limit || rows.length === limit || scan.values.some(owner => owner[index]!.length === limit) || sorted.length > limit;
        records[kind] = sorted.slice(0, limit);
      }
      return { records, possibly_truncated, incomplete: scan.omittedCount > 0, omitted_project_count: scan.omittedCount,
        omitted_projects: scan.omitted.map(({ reason, error_fingerprint }) => ({ reason, error_fingerprint })) };
    });
  }

  /** Read one bounded page of the latest session Memory metadata without loading bodies. */
  listSessionMemoryPage(kind: string, sessionId: string, afterId = "", limit = 100): { records: JsonObject[]; has_more: boolean; next_cursor: string | null } {
    if (!["memory_ledger", "memory_candidate", "memory_confirmation", "memory_observation_intent"].includes(kind)) throw new Error("Unsupported session Memory collection");
    if (typeof afterId !== "string") throw new Error("after_id must be a string");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("session Memory page limit must be between 1 and 500");
    const scopeId = this.resolveSessionStorageScopeId(sessionId);
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? AND id>? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version
      WHERE r.kind=? AND (json_extract(r.payload_json,'$.scope')=? OR
        (json_extract(r.payload_json,'$.scope.kind')='session' AND json_extract(r.payload_json,'$.scope.id')=?))
      ORDER BY r.id ASC LIMIT ?`).all(kind, afterId, kind, `session:${scopeId}`, scopeId, limit + 1) as Array<Record<string, unknown>>;
    const page = rows.slice(0, limit);
    const records = page.map(row => this.recordFromSnapshot(row, false));
    const hasMore = rows.length > limit;
    return { records, has_more: hasMore, next_cursor: hasMore && page.length ? String(page[page.length - 1]!.id) : null };
  }

  /** List one stable ID-ordered page; callers may persist the returned ID as a resumable cursor. */
  listByIdPage(kind: string, afterId: string, limit = 100): { records: JsonObject[]; has_more: boolean; next_cursor: string | null } {
    if (typeof kind !== "string" || !kind.trim()) throw new Error("kind must not be empty");
    if (typeof afterId !== "string") throw new Error("after_id must be a string");
    const bounded = validLimit(limit);
    if (bounded > 1_000) throw new Error("page limit must not exceed 1000");
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version
      WHERE r.kind=? AND r.id>? ORDER BY r.id ASC LIMIT ?`).all(kind, kind, afterId, bounded + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > bounded;
    const page = rows.slice(0, bounded);
    const records = page.map(row => this.recordFromSnapshot(row, true));
    return { records, has_more: hasMore, next_cursor: hasMore && page.length ? String(page[page.length - 1]!.id) : null };
  }

  /** Page only the current, explicitly Host-bound Context records for one session. */
  listSessionContextPage(kind: string, sessionId: string, host: string, afterId: string, limit = 100): { records: JsonObject[]; has_more: boolean; next_cursor: string | null } {
    if (!["context_ephemeral_index", "context_resume_snapshot"].includes(kind)) throw new Error("Unsupported session Context collection");
    if (typeof afterId !== "string") throw new Error("after_id must be a string");
    const scopeId = sessionStorageScopeId(host, sessionId);
    const bounded = validLimit(limit);
    if (bounded > 1_000) throw new Error("page limit must not exceed 1000");
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? AND id>? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version
      WHERE r.kind=? AND json_extract(r.payload_json,'$.session_scope_id')=?
        AND json_extract(r.payload_json,'$.session_host')=? AND json_extract(r.payload_json,'$.session_id')=?
      ORDER BY r.id ASC LIMIT ?`).all(kind, afterId, kind, scopeId, host, sessionId, bounded + 1) as Array<Record<string, unknown>>;
    const page = rows.slice(0, bounded), hasMore = rows.length > bounded;
    return { records: page.map(row => this.recordFromSnapshot(row, false)), has_more: hasMore,
      next_cursor: hasMore && page.length ? String(page[page.length - 1]!.id) : null };
  }

  /** Fetch a bounded page of terminal traces eligible for archival without hydrating unrelated history. */
  listTraceRetentionCandidates(cutoff: string, limit: number): JsonObject[] {
    const bounded = validLimit(limit);
    return this.mergeTraceRetentionCandidates(cutoff, bounded, this.projectTraceStores().map(shard => shard.retentionCandidates(cutoff, bounded)));
  }

  /** Explicitly report projects omitted from a best-effort maintenance scan. */
  listTraceRetentionCandidatesPartial(cutoff: string, limit: number): PartialTraceResult<{ records: JsonObject[] }> {
    const bounded = validLimit(limit);
    return this.readProjectTraceSnapshot(() => {
      const scan = this.scanProjectTraceStores(shard => shard.retentionCandidates(cutoff, bounded));
      return { records: this.mergeTraceRetentionCandidates(cutoff, bounded, scan.values), incomplete: scan.omittedCount > 0,
        omitted_project_count: scan.omittedCount, omitted_projects: scan.omitted };
    });
  }

  private mergeTraceRetentionCandidates(cutoff: string, bounded: number, projects: JsonObject[][]): JsonObject[] {
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind='trace' GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version
      WHERE r.kind='trace'
        AND json_extract(r.payload_json,'$.status') IN ('completed','failed','cancelled','blocked')
        AND COALESCE(json_extract(r.payload_json,'$.last_event_at'),r.updated_at,json_extract(r.payload_json,'$.started_at')) < ?
      ORDER BY COALESCE(json_extract(r.payload_json,'$.last_event_at'),r.updated_at,json_extract(r.payload_json,'$.started_at')) ASC
      LIMIT ?`).all(cutoff, bounded) as Array<Record<string, unknown>>;
    const merged = new Map<string, JsonObject>();
    for (const items of [this.traceShards.retentionCandidates(cutoff, bounded), ...projects])
      for (const item of items) merged.set(String(item.id), item);
    for (const row of rows) { const item = this.record(row, true); merged.set(String(item.id), item); }
    return [...merged.values()].sort((a, b) => String(a.last_event_at ?? a.updated_at).localeCompare(String(b.last_event_at ?? b.updated_at))).slice(0, bounded);
  }

  /** Resolve a Trace child without scanning unrelated Trace shards. */
  findTraceChild(kind: "trace_event" | "trace_feedback", id: string, traceId: string): JsonObject | null {
    const row = this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id) as Record<string, unknown> | undefined;
    return row ? this.record(row, true) : this.traceStore(traceId).find(kind, id, undefined, traceId);
  }

  /** Read only one trace's latest child records; used to build an archive outside write transactions. */
  listTraceChildren(kind: "trace_event" | "trace_feedback" | "telemetry_event", traceId: string): JsonObject[] {
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? AND json_extract(payload_json,'$.trace_id')=? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version
      WHERE r.kind=? AND json_extract(r.payload_json,'$.trace_id')=? ORDER BY r.id`).all(kind, traceId, kind, traceId) as Array<Record<string, unknown>>;
    const merged = new Map<string, JsonObject>();
    for (const item of this.traceStore(traceId).children(kind, traceId)) merged.set(String(item.id), item);
    for (const row of rows) { const item = this.record(row, true); merged.set(String(item.id), item); }
    return [...merged.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  /** SQL scope filtering precedes body hydration. Additional ACL predicates use metadata only. */
  listProjectMetadata(kind: string, scope: string, limit = 100): JsonObject[] {
    if (!/^project:[a-f0-9]{64}$/u.test(scope)) throw new Error("Invalid project scope");
    const bounded = validLimit(limit);
    const rows = this.database.prepare(`SELECT r.* FROM records r JOIN (SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id) latest
      ON latest.id=r.id AND latest.version=r.version WHERE r.kind=? AND (json_extract(r.payload_json,'$.scope')=?
      OR (json_extract(r.payload_json,'$.scope.kind')='project' AND json_extract(r.payload_json,'$.scope.id') IN (?,?))) ORDER BY r.updated_at DESC,r.id DESC LIMIT ?`)
      .all(kind, kind, scope, scope, scope.slice(8), bounded);
    return rows.map(row => this.recordMetadataFromSnapshot(row as Record<string, unknown>));
  }

  listScoped(kind: string, scopes: readonly { kind: string; id: string }[], limit = 20, predicate?: (record: JsonObject) => boolean, temporal?: { known_at?: string; history?: boolean }, options: { hydrateContent?: boolean; metadataPredicate?: (record: JsonObject) => boolean } = {}): JsonObject[] {
    const bounded = validLimit(limit);
    if (!Array.isArray(scopes) || scopes.some(scope => !scope || typeof scope.kind !== "string" || typeof scope.id !== "string")) throw new Error("Invalid scoped query");
    if (!scopes.length) return [];
    const scopeSql = `EXISTS (SELECT 1 FROM json_each(?) s WHERE
      json_extract(r.payload_json,'$.scope')=json_extract(s.value,'$.kind')||':'||json_extract(s.value,'$.id')
      OR (json_extract(r.payload_json,'$.scope')=json_extract(s.value,'$.id') AND substr(json_extract(s.value,'$.id'),1,length(json_extract(s.value,'$.kind'))+1)=json_extract(s.value,'$.kind')||':')
      OR (json_extract(s.value,'$.kind')='global' AND json_extract(r.payload_json,'$.scope')='global')
      OR (json_extract(r.payload_json,'$.scope.kind')=json_extract(s.value,'$.kind') AND json_extract(r.payload_json,'$.scope.id')=json_extract(s.value,'$.id'))
      OR (json_extract(r.payload_json,'$.scope.kind')=json_extract(s.value,'$.kind') AND substr(json_extract(s.value,'$.id'),1,length(json_extract(s.value,'$.kind'))+1)=json_extract(s.value,'$.kind')||':' AND json_extract(r.payload_json,'$.scope.id')=substr(json_extract(s.value,'$.id'),length(json_extract(s.value,'$.kind'))+2)))`;
    const values = [JSON.stringify(scopes)];
    if (temporal?.known_at !== undefined && !Number.isFinite(Date.parse(temporal.known_at))) throw new Error("Invalid scoped known_at");
    const cutoff = temporal?.known_at === undefined ? "" : " AND updated_at<=?";
    const timeValues = temporal?.known_at === undefined ? [] : [new Date(temporal.known_at).toISOString()];
    const watermark = Number(this.database.prepare("SELECT COALESCE(MAX(rowid),0) watermark FROM records").get()!.watermark);
    const latest = temporal?.history === true ? "" : ` JOIN (SELECT id,MAX(version) version FROM records WHERE kind=? AND rowid<=?${cutoff} GROUP BY id) latest ON latest.id=r.id AND latest.version=r.version`;
    const parameters = [...(temporal?.history === true ? [] : [kind, watermark, ...timeValues]), kind, ...timeValues, ...values, watermark];
    const statement = this.database.prepare(`SELECT r.*,r.rowid read_rowid FROM records r${latest} WHERE r.kind=?${cutoff} AND ${scopeSql} AND r.rowid<=? AND (r.updated_at<? OR (r.updated_at=? AND r.rowid<?)) ORDER BY r.updated_at DESC,r.rowid DESC LIMIT 512`);
    const selected: JsonObject[] = [];
    // Short, bounded metadata pages avoid retaining a SQLite iterator while a
    // predicate performs nested Store reads. Only authorized results hydrate.
    let cursorTime = "\uffff", cursorRow = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = statement.all(...parameters, cursorTime, cursorTime, cursorRow);
      for (const row of rows) {
        const header = row as Record<string, unknown>;
        if (options.metadataPredicate && !options.metadataPredicate(this.recordMetadataFromSnapshot(header))) continue;
        const item = this.recordFromSnapshot(header, false);
        if (predicate && !predicate(item)) continue;
        selected.push(this.recordFromSnapshot(header, options.hydrateContent !== false));
        if (selected.length === bounded) return selected;
      }
      if (rows.length < 512) break;
      const last = rows[rows.length - 1]!;
      cursorTime = String(last.updated_at); cursorRow = Number(last.read_rowid);
    }
    return selected;
  }

  count(kind: string): number {
    const central = Number((this.database.prepare(`SELECT COUNT(*) count FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version WHERE r.kind=?`)
      .get(kind, kind) as { count: number }).count);
    return central + (TRACE_SHARDED_KINDS.has(kind) ? this.traceShards.count(kind) + this.projectTraceStores().reduce((sum, shard) => sum + shard.count(kind), 0)
      : CODEBASE_GRAPH_KINDS.has(kind) ? this.codebaseShards.count(kind) : 0);
  }

  /** A count that makes unavailable project partitions visible to callers. */
  countTraceRecordsPartial(kind: string): PartialTraceResult<{ count: number }> {
    if (!TRACE_SHARDED_KINDS.has(kind)) throw new Error("Partial Trace count requires a Trace record kind");
    return this.readProjectTraceSnapshot(() => {
    const central = Number((this.database.prepare(`SELECT COUNT(*) count FROM records r JOIN (
      SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id
      ) latest ON latest.id=r.id AND latest.version=r.version WHERE r.kind=?`)
      .get(kind, kind) as { count: number }).count);
    const scan = this.scanProjectTraceStores(shard => shard.count(kind));
    return { count: central + this.traceShards.count(kind) + scan.values.reduce((sum, value) => sum + value, 0),
      incomplete: scan.omittedCount > 0, omitted_project_count: scan.omittedCount, omitted_projects: scan.omitted };
    });
  }

  /** Count latest records for multiple kinds in one indexed query. */
  countMany(kinds: readonly string[]): Record<string, number> {
    if (!Array.isArray(kinds) || kinds.length > 1_000 || kinds.some(kind => typeof kind !== "string" || !kind.trim())) {
      throw new Error("record count kinds exceed bounds");
    }
    const unique = [...new Set(kinds)];
    const counts = Object.fromEntries(unique.map(kind => [kind, 0]));
    if (!unique.length) return counts;
    const rows = this.database.prepare(`SELECT kind,COUNT(*) AS count FROM (
      SELECT kind,id,MAX(version) AS version FROM records
      WHERE kind IN (SELECT value FROM json_each(?)) GROUP BY kind,id
      ) latest GROUP BY kind`).all(JSON.stringify(unique)) as Array<{ kind: string; count: number }>;
    for (const row of rows) counts[row.kind] = Number(row.count);
    for (const kind of unique) {
      if (TRACE_SHARDED_KINDS.has(kind)) counts[kind] += this.traceShards.count(kind) + this.projectTraceStores().reduce((sum, shard) => sum + shard.count(kind), 0);
      else if (CODEBASE_GRAPH_KINDS.has(kind)) counts[kind] += this.codebaseShards.count(kind);
    }
    return counts;
  }

  /** Count many kinds while explicitly reporting inaccessible Trace project partitions. */
  countManyPartial(kinds: readonly string[]): PartialTraceResult<{ counts: Record<string, number> }> {
    if (!Array.isArray(kinds) || kinds.length > 1_000 || kinds.some(kind => typeof kind !== "string" || !kind.trim())) {
      throw new Error("record count kinds exceed bounds");
    }
    const unique = [...new Set(kinds)];
    if (!unique.some(kind => TRACE_SHARDED_KINDS.has(kind))) return { counts: this.countMany(unique), incomplete: false, omitted_project_count: 0, omitted_projects: [] };
    return this.readProjectTraceSnapshot(() => {
    const counts: Record<string, number> = Object.fromEntries(unique.map(kind => [kind, 0]));
    const rows = this.database.prepare(`SELECT kind,COUNT(*) AS count FROM (
      SELECT kind,id,MAX(version) AS version FROM records
      WHERE kind IN (SELECT value FROM json_each(?)) GROUP BY kind,id
      ) latest GROUP BY kind`).all(JSON.stringify(unique)) as Array<{ kind: string; count: number }>;
    for (const row of rows) counts[row.kind] = Number(row.count);
    const traceKinds = unique.filter(kind => TRACE_SHARDED_KINDS.has(kind));
    for (const kind of unique) if (!TRACE_SHARDED_KINDS.has(kind) && CODEBASE_GRAPH_KINDS.has(kind)) counts[kind] += this.codebaseShards.count(kind);
    for (const kind of traceKinds) counts[kind] += this.traceShards.count(kind);
    const scan = this.scanProjectTraceStores(shard => traceKinds.map(kind => shard.count(kind)));
    for (const values of scan.values) for (const [index, kind] of traceKinds.entries()) counts[kind] += values[index]!;
    return { counts, incomplete: scan.omittedCount > 0, omitted_project_count: scan.omittedCount, omitted_projects: scan.omitted };
    });
  }

  /** Fingerprint exact latest record payloads without parsing or hydrating them. */
  latestRecordsDigest(kind: string, ids: readonly string[]): string {
    if (typeof kind !== "string" || !kind.trim()) throw new Error("kind must not be empty");
    if (!Array.isArray(ids) || ids.length > 10_000 || ids.some(id => typeof id !== "string" || !id.trim())) throw new Error("record ids exceed digest bounds");
    const requested = [...new Set(ids)].sort();
    const hash = createHash("sha256");
    hash.update(kind).update("\0");
    if (requested.length) {
      const placeholders = requested.map(() => "?").join(",");
      const rows = this.database.prepare(`SELECT r.id,r.version,r.payload_json FROM records r JOIN (
        SELECT id,MAX(version) version FROM records WHERE kind=? AND id IN (${placeholders}) GROUP BY id
        ) latest ON latest.id=r.id AND latest.version=r.version WHERE r.kind=? ORDER BY r.id`)
        .all(kind, ...requested, kind) as Array<{ id: string; version: number; payload_json: string }>;
      const byId = new Map(rows.map(row => [row.id, row]));
      if (CODEBASE_GRAPH_KINDS.has(kind)) for (const id of requested) {
        if (byId.has(id)) continue;
        const row = this.codebaseShards.raw(kind, id);
        if (row) byId.set(id, row);
      }
      for (const id of requested) {
        const row = byId.get(id);
        if (!row) { hash.update(id).update("\0missing\0"); continue; }
        hash.update(id).update("\0").update(String(row.version)).update("\0")
          .update(String(Buffer.byteLength(row.payload_json, "utf8"))).update("\0").update(row.payload_json).update("\0");
      }
    }
    return hash.digest("hex");
  }

  /** Bounded metadata history for one asset. Scope/ACL checks belong to its caller. */
  historyMetadata(kind: string, id: string, before: number, limit: number): JsonObject[] {
    if (!Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new Error("Invalid history bounds");
    if (TRACE_SHARDED_KINDS.has(kind) && !this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id)) return [...this.traceShards.historyMetadata(kind, id, before, limit), ...this.projectTraceStores().flatMap(shard => shard.historyMetadata(kind, id, before, limit))].sort((a, b) => Number(b.version) - Number(a.version)).slice(0, limit);
    if (CODEBASE_GRAPH_KINDS.has(kind) && !this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id)) return this.codebaseShards.historyMetadata(kind, id, before, limit);
    return this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version<? ORDER BY version DESC LIMIT ?").all(kind, id, before, limit)
      .map(row => this.recordMetadataFromSnapshot(row, Number(row.version)));
  }

  history(kind: string, id: string, before: number, limit: number): JsonObject[] {
    if (!Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new Error("Invalid history bounds");
    if (TRACE_SHARDED_KINDS.has(kind) && !this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id))
      return [...this.traceShards.history(kind, id, before, limit), ...this.projectTraceStores().flatMap(shard => shard.history(kind, id, before, limit))].sort((a, b) => Number(b.version) - Number(a.version)).slice(0, limit);
    if (CODEBASE_GRAPH_KINDS.has(kind) && !this.database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id))
      return this.codebaseShards.history(kind, id, before, limit);
    const rows = this.database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version<? ORDER BY version DESC LIMIT ?").all(kind, id, before, limit);
    return rows.map(row => this.find(kind, id, Number(row.version), false)!).filter(Boolean);
  }

  /** Return every stored version without hydrating Markdown content. Used by
   * reversible content migrations and integrity tooling only. */
  rawRecords(kind?: string): RawRecord[] {
    const rows = kind === undefined
      ? this.database.prepare("SELECT * FROM records ORDER BY kind,id,version").all()
      : this.database.prepare("SELECT * FROM records WHERE kind=? ORDER BY id,version").all(kind);
    return rows.map((row) => {
      const item = row as Record<string, unknown>;
      const record = this.find(String(item.kind), String(item.id), Number(item.version), false)!;
      const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...payload } = record;
      return { kind: String(item.kind), id: String(item.id), version: Number(item.version), payload,
        created_at: String(record.created_at), updated_at: String(record.updated_at) };
    });
  }

  /** Migration-only in-place payload replacement. The caller must create a
   * database backup first; ordinary domain updates remain append-only. */
  replacePayload(kind: string, id: string, version: number, payload: JsonObject): void {
    this.assertOwnerWritable();
    this.replacePayloadBatch([{ kind, id, version, payload }]);
  }

  replacePayloadBatch(entries: Array<{ kind: string; id: string; version: number; payload: JsonObject }>): void {
    this.assertOwnerWritable();
    for (const entry of entries) this.assertLifecycleAuthority(entry.kind);
    if (!entries.length) return;
    if (entries.some(entry => ["context_learning_enrollment", "scope_alias", "project_identity"].includes(entry.kind))) throw new Error("Learning authorization history is immutable");
    for (const { kind, id, version } of entries) {
      const pointer = this.partitionPointer(kind, id, version);
      if (pointer) {
        this.assertCurrentPartitionPointer(pointer);
        this.memoryDatabase(pointer.scope, pointer.domain);
      }
    }
    this.transaction(main => {
      for (const { kind, id, version, payload } of entries) {
        const current = this.find(kind, id, version, false);
        if (!current) throw new Error(`Unknown record version: ${kind}/${id}/${version}`);
        const pointer = this.partitionPointer(kind, id, version);
        const clean = payloadOnly(payload), updatedAt = new Date().toISOString();
        if (!pointer) {
          main.prepare("UPDATE records SET payload_json=?,updated_at=? WHERE kind=? AND id=? AND version=?")
            .run(JSON.stringify(this.#recordFiles?.write(kind, id, version, clean, String(current.created_at), updatedAt) ?? clean), updatedAt, kind, id, version);
          continue;
        }
        const { scope, domain, file } = pointer;
        if (domain !== this.partitionDomain(kind, clean)) throw new Error("Record cannot change capability storage owner");
        if (JSON.stringify(this.memoryScope(kind, { ...clean, id })) !== JSON.stringify(scope)) throw new Error("Memory record cannot change storage scope");
        const target = this.memoryDatabase(scope, domain).database;
        // Physical revision identity makes in-place logical migrations atomic:
        // the old payload stays readable until all central pointers commit.
        const recordId = `${id}:revision:${randomUUID()}`;
        this.transactionOn(target, () => {
          const exists = target.prepare("SELECT 1 present FROM records WHERE kind=? AND id=? AND version=?")
            .get(kind, pointer.recordId ?? id, version);
          if (!exists) throw new Error(`Unknown record version: ${kind}/${id}/${version}`);
          target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(kind, recordId, version, JSON.stringify(this.#recordFiles?.write(kind, recordId, version, { ...clean, _craft_logical_record_id: id }, String(current.created_at), updatedAt) ?? { ...clean, _craft_logical_record_id: id }), String(current.created_at), updatedAt);
          this.updateMemoryContentIndex(target, kind, recordId, version, clean, updatedAt, domain);
        });
        this.#pendingMemoryRows.push({ file, kind, id: recordId, logicalId: id, version });
        const header = this.memoryHeader(clean, scope, file, domain);
        (header[`_${domain}_partition`] as JsonObject).record_id = recordId;
        main.prepare("UPDATE records SET payload_json=?,updated_at=? WHERE kind=? AND id=? AND version=?")
          .run(JSON.stringify(header), updatedAt, kind, id, version);
        // Keep superseded immutable payloads in their scoped database. A central
        // pre-migration backup may still point to them during an explicit restore.
      }
    });
  }

  searchCapabilities(terms: string[], limit: number): JsonObject[] {
    const bounded = Math.min(validLimit(limit), 20);
    if (!terms.length) return [];
    return this.list("capability", Number.MAX_SAFE_INTEGER).map((item) => {
      const text = [item.name, item.description, item.search_text ?? item.body].join(" ").toLowerCase();
      const score = terms.reduce((total, term) => total + Number(text.includes(term.toLowerCase())), 0);
      return { ...item, score };
    }).filter((item) => Number(item.score) > 0)
      .sort((left, right) => Number(right.score) - Number(left.score))
      .slice(0, bounded);
  }

  /** Remove only project-owned central catalog versions, leaving project-local partition files untouched. */
  retireProjectCatalogRecords(projectId: string, rows: readonly ProjectCatalogSnapshotRow[]): JsonObject {
    this.assertOwnerWritable();
    if (!/^project:[a-f0-9]{64}$/u.test(projectId) || !Array.isArray(rows) || rows.length > 500) throw new Error("Project catalog retirement request is invalid");
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify([row.kind, row.id, row.version]);
      if (!row.kind || !row.id || !Number.isSafeInteger(row.version) || row.version < 1 || seen.has(key)
        || !projectCatalogPayloadMatches(row.payload_json, projectId, row.kind, row.id)
        || `sha256:${createHash("sha256").update(row.payload_json).digest("hex")}` !== row.payload_digest) throw new Error("Project catalog retirement row is invalid");
      seen.add(key);
    }
    return this.withProjectWriteFence(projectId, () => this.transaction(database => {
      let retired = 0;
      for (const row of rows) {
        const existing = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(row.kind, row.id, row.version) as { payload_json: string } | undefined;
        if (!existing) continue;
        if (existing.payload_json !== row.payload_json) throw new Error("Project catalog changed after archive verification");
        retired += Number(database.prepare("DELETE FROM records WHERE kind=? AND id=? AND version=?").run(row.kind, row.id, row.version).changes);
      }
      return { retired, idempotent: retired === 0 };
    }));
  }

  /** Restore exact central catalog versions only when the original project partition remains registered and writable. */
  restoreProjectCatalogRecords(projectId: string, rows: readonly ProjectCatalogSnapshotRow[]): JsonObject {
    this.assertOwnerWritable();
    if (!/^project:[a-f0-9]{64}$/u.test(projectId) || !Array.isArray(rows) || rows.length > 500) throw new Error("Project catalog restore request is invalid");
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify([row.kind, row.id, row.version]);
      if (!row.kind || !row.id || !Number.isSafeInteger(row.version) || row.version < 1 || seen.has(key)
        || !projectCatalogPayloadMatches(row.payload_json, projectId, row.kind, row.id)
        || `sha256:${createHash("sha256").update(row.payload_json).digest("hex")}` !== row.payload_digest) throw new Error("Project catalog restore row is invalid");
      seen.add(key);
    }
    return this.withProjectWriteFence(projectId, () => this.transaction(database => {
      let restored = 0;
      for (const row of rows) {
        const existing = database.prepare("SELECT payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?").get(row.kind, row.id, row.version) as { payload_json: string; created_at: string; updated_at: string } | undefined;
        if (existing) {
          if (existing.payload_json !== row.payload_json || existing.created_at !== row.created_at || existing.updated_at !== row.updated_at) throw new Error("Project catalog restore identity conflicts");
          continue;
        }
        database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
          .run(row.kind, row.id, row.version, row.payload_json, row.created_at, row.updated_at);
        restored++;
      }
      return { restored, idempotent: restored === 0 };
    }));
  }

  /** Apply an archive journal step while the lifecycle authority holds its project fence. */
  retireProjectCatalogRecordsForLifecycle(projectId: string, rows: readonly ProjectCatalogSnapshotRow[]): JsonObject {
    this.assertOwnerWritable();
    if (!/^project:[a-f0-9]{64}$/u.test(projectId) || !Array.isArray(rows) || rows.length > 500
      || (this.projectLifecycleSource()?.find("project_lifecycle", projectId) ?? this.find("project_lifecycle", projectId, undefined, false))?.status !== "archiving") {
      throw new Error("Project catalog archive transition is unavailable");
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify([row.kind, row.id, row.version]);
      if (!row.kind || !row.id || !Number.isSafeInteger(row.version) || row.version < 1 || seen.has(key)
        || !projectCatalogPayloadMatches(row.payload_json, projectId, row.kind, row.id)
        || `sha256:${createHash("sha256").update(row.payload_json).digest("hex")}` !== row.payload_digest) throw new Error("Project catalog retirement row is invalid");
      seen.add(key);
    }
    return this.transaction(database => {
      let retired = 0;
      for (const row of rows) {
        const existing = database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(row.kind, row.id, row.version) as { payload_json: string } | undefined;
        if (!existing) continue;
        if (existing.payload_json !== row.payload_json) throw new Error("Project catalog changed after archive verification");
        retired += Number(database.prepare("DELETE FROM records WHERE kind=? AND id=? AND version=?").run(row.kind, row.id, row.version).changes);
      }
      return { retired, idempotent: retired === 0 };
    });
  }

  /** Restore an archive journal step while the lifecycle authority holds its project fence. */
  restoreProjectCatalogRecordsForLifecycle(projectId: string, rows: readonly ProjectCatalogSnapshotRow[]): JsonObject {
    this.assertOwnerWritable();
    if (!/^project:[a-f0-9]{64}$/u.test(projectId) || !Array.isArray(rows) || rows.length > 500
      || (this.projectLifecycleSource()?.find("project_lifecycle", projectId) ?? this.find("project_lifecycle", projectId, undefined, false))?.status !== "restoring") {
      throw new Error("Project catalog restore transition is unavailable");
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify([row.kind, row.id, row.version]);
      if (!row.kind || !row.id || !Number.isSafeInteger(row.version) || row.version < 1 || seen.has(key)
        || !projectCatalogPayloadMatches(row.payload_json, projectId, row.kind, row.id)
        || `sha256:${createHash("sha256").update(row.payload_json).digest("hex")}` !== row.payload_digest) throw new Error("Project catalog restore row is invalid");
      seen.add(key);
    }
    return this.transaction(database => {
      let restored = 0;
      for (const row of rows) {
        const existing = database.prepare("SELECT payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?").get(row.kind, row.id, row.version) as { payload_json: string; created_at: string; updated_at: string } | undefined;
        if (existing) {
          if (existing.payload_json !== row.payload_json || existing.created_at !== row.created_at || existing.updated_at !== row.updated_at) throw new Error("Project catalog restore identity conflicts");
          continue;
        }
        database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
          .run(row.kind, row.id, row.version, row.payload_json, row.created_at, row.updated_at);
        restored++;
      }
      return { restored, idempotent: restored === 0 };
    });
  }

  remove(kind: string, id: string): number {
    this.assertOwnerWritable();
    this.assertLifecycleAuthority(kind);
    if (this.#learningPathRepair) throw new Error("Learning path repair cannot remove records");
    if (["context_learning_enrollment", "scope_alias", "project_identity"].includes(kind) && !this.#learningMutationDepth) { const current = this.find(kind, id); if (current) return this.protectedLearningMutation(kind, id, current, () => this.remove(kind, id)); }
    return this.transaction(main => {
      const rows = main.prepare("SELECT version FROM records WHERE kind=? AND id=?").all(kind, id);
      const partitions = new Map<string, DatabaseSync>();
      for (const row of rows) {
        const pointer = this.partitionPointer(kind, id, Number(row.version));
        if (pointer) {
          this.assertCurrentPartitionPointer(pointer);
          if (!partitions.has(pointer.file)) partitions.set(pointer.file, this.memoryDatabase(pointer.scope, pointer.domain, true).database);
        }
      }
      for (const [file, target] of partitions) {
        const versions = target.prepare("SELECT id,version FROM records WHERE kind=? AND (id=? OR json_extract(payload_json,'$._craft_logical_record_id')=?)")
          .all(kind, id, id);
        for (const row of versions) this.#pendingMemoryDeletes.push({ file, kind, id: String(row.id), logicalId: id, version: Number(row.version) });
      }
      return Number(main.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, id).changes);
    });
  }

  private assertCurrentPartitionPointer(pointer: { domain: PartitionDomain; scope: MemoryScope; file: string }): void {
    const current = this.partitionDatabaseFile(pointer.domain, pointer.scope, false);
    if (canonicalCandidatePath(pointer.file) !== canonicalCandidatePath(current)) {
      throw new Error("Legacy partition requires verified storage migration before mutation");
    }
  }

  /** Move a page of Host-bound Context versions; retries verify unpublished copies. */
  migrateLegacyContextVersions(entries: Array<{ kind: string; id: string; version: number; source_digest?: string }>): { migrated: number; already_current: number } {
    this.assertOwnerWritable();
    if (entries.length > 500) throw new Error("Context migration page is too large");
    const rows: Array<Record<string, unknown>> = [], seen = new Set<string>();
    let alreadyCurrent = 0;
    for (const entry of entries) {
      if (!["context_ephemeral_index", "context_resume_snapshot"].includes(entry.kind) || !entry.id || !Number.isSafeInteger(entry.version) || entry.version < 1) throw new Error("Context migration identity is invalid");
      const key = JSON.stringify([entry.kind, entry.id, entry.version]);
      if (seen.has(key)) throw new Error("Context migration page repeats an identity");
      seen.add(key);
      const row = this.database.prepare("SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?").get(entry.kind, entry.id, entry.version) as Record<string, unknown> | undefined;
      if (!row) throw new Error("Context migration source is missing");
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      const pointer = this.partitionPointerFromPayload(payload);
      if (!pointer && entry.source_digest !== undefined && entry.source_digest !== `sha256:${createHash("sha256").update(String(row.payload_json)).digest("hex")}`) throw new Error("Context migration preflight source changed");
      if (pointer) {
        if (pointer.domain !== "context") throw new Error("Context migration pointer has the wrong owner");
        const source = this.memoryDatabaseForRead(pointer.scope, pointer.domain, pointer.file).database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(entry.kind, entry.id, entry.version) as Record<string, unknown> | undefined;
        if (!source) throw new Error("Context migration current partition is not verified");
        try { this.assertContextPartitionDigest(row, source); }
        catch (cause) { throw new Error("Context migration current partition is not verified", { cause }); }
        alreadyCurrent++; continue;
      }
      if (this.partitionDomain(entry.kind, payload) !== "context") throw new Error("Context migration Host session identity is unavailable");
      this.memoryScope(entry.kind, { ...payload, id: entry.id });
      rows.push(row);
    }
    const groups = new Map<string, { scope: MemoryScope; rows: Array<Record<string, unknown>> }>();
    for (const row of rows) {
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      const scope = this.memoryScope(String(row.kind), { ...payload, id: row.id })!;
      const group = groups.get(scope.id) ?? { scope, rows: [] };
      group.rows.push(row); groups.set(scope.id, group);
    }
    for (const group of groups.values()) this.writeLegacyPartitionBackup("context", group.scope, join(this.paths.backupsDir, "context-migration"), group.rows,
      { write: writeFileSync, rename: renameSync, unlink: unlinkSync });
    for (const row of rows) {
      const payload = JSON.parse(String(row.payload_json)) as JsonObject;
      const scope = this.memoryScope(String(row.kind), { ...payload, id: row.id })!;
      const target = this.memoryDatabase(scope, "context");
      this.transaction(main => {
        this.assertSessionMemoryWritable(scope.id);
        const current = main.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(String(row.kind), String(row.id), Number(row.version)) as { payload_json: string } | undefined;
        if (current?.payload_json !== row.payload_json) throw new Error("Context migration source changed concurrently");
        this.transactionOn(target.database, () => {
          const existing = target.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(String(row.kind), String(row.id), Number(row.version)) as { payload_json: string } | undefined;
          if (existing && existing.payload_json !== row.payload_json) throw new Error("Context migration target conflicts");
          if (!existing) target.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(String(row.kind), String(row.id), Number(row.version), String(row.payload_json), String(row.created_at), String(row.updated_at));
        });
        const header = this.memoryHeader(payload, scope, target.file, "context");
        const changed = main.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?")
          .run(JSON.stringify(header), String(row.kind), String(row.id), Number(row.version), String(row.payload_json));
        if (Number(changed.changes) !== 1) throw new Error("Context migration source changed concurrently");
      });
    }
    return { migrated: rows.length, already_current: alreadyCurrent };
  }

  /** Restore missing migrated partition versions only when the published pointer still matches the backup. */
  restoreContextMigrationBackup(name: string): { restored: number; already_present: number } {
    this.assertOwnerWritable();
    if (!/^legacy-partition-[a-f0-9]{64}\.json$/u.test(name)) throw new Error("Context migration backup name is invalid");
    const directory = join(this.paths.backupsDir, "context-migration", "backups");
    for (const path of [this.paths.root, this.paths.backupsDir, join(this.paths.backupsDir, "context-migration"), directory]) {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Context migration backup directory is unsafe");
    }
    const path = join(directory, name), stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 210_000_000) throw new Error("Context migration backup is unsafe");
    const content = readFileSync(path, "utf8");
    if (name !== `legacy-partition-${createHash("sha256").update(content).digest("hex")}.json`) throw new Error("Context migration backup digest mismatch");
    const backup = JSON.parse(content) as { schema?: unknown; domain?: unknown; scope?: MemoryScope; records?: Array<Record<string, unknown>> };
    if (backup.schema !== "craft.capability-partition-migration-backup.v1" || backup.domain !== "context" || backup.scope?.kind !== "session"
      || !parseSessionStorageScopeId(backup.scope.id) || !Array.isArray(backup.records) || backup.records.length < 1 || backup.records.length > 500) throw new Error("Context migration backup is invalid");
    const scope = backup.scope, target = this.memoryDatabase(scope, "context");
    let restored = 0, alreadyPresent = 0;
    for (const row of backup.records) {
      if (!["context_ephemeral_index", "context_resume_snapshot"].includes(String(row.kind)) || typeof row.id !== "string" || !row.id
        || !Number.isSafeInteger(row.version) || Number(row.version) < 1 || typeof row.payload_json !== "string"
        || typeof row.created_at !== "string" || typeof row.updated_at !== "string") throw new Error("Context migration backup record is invalid");
      const payload = JSON.parse(row.payload_json) as JsonObject;
      if (JSON.stringify(this.memoryScope(row.kind as string, { ...payload, id: row.id })) !== JSON.stringify(scope)) throw new Error("Context migration backup scope mismatch");
      const expectedHeader = JSON.stringify(this.memoryHeader(payload, scope, target.file, "context"));
      this.transaction(main => {
        this.assertSessionMemoryWritable(scope.id);
        const current = main.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(String(row.kind), String(row.id), Number(row.version)) as { payload_json: string } | undefined;
        if (current?.payload_json !== expectedHeader) throw new Error("Context migration published pointer changed");
        this.transactionOn(target.database, () => {
          const existing = target.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(String(row.kind), String(row.id), Number(row.version)) as { payload_json: string } | undefined;
          if (existing && existing.payload_json !== row.payload_json) throw new Error("Context migration restore target conflicts");
          if (existing) { alreadyPresent++; return; }
          target.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(String(row.kind), String(row.id), Number(row.version), String(row.payload_json), String(row.created_at), String(row.updated_at));
          restored++;
        });
      });
    }
    return { restored, already_present: alreadyPresent };
  }

  /** Inventory central Notes without guessing ownership for remote or ambiguous records. */
  previewLegacyNotesMigration(): JsonObject {
    const rows = this.database.prepare("SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind IN ('craft_note','craft_note_usage','craft_note_qualification_cursor','craft_notes_location') AND json_extract(payload_json,'$._notes_partition') IS NULL ORDER BY kind,id,version").all() as Array<Record<string, unknown>>;
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows.filter(row => row.kind === "craft_note")) {
      const group = grouped.get(String(row.id)) ?? []; group.push(row); grouped.set(String(row.id), group);
    }
    const eligible: JsonObject[] = [], pending: JsonObject[] = [];
    for (const [id, versions] of grouped) {
      const payloads = versions.map(row => this.recordPayload(row));
      if (payloads.every(value => value.subject_type === "device")) continue;
      const projects = new Set(payloads.map(value => value.project_id));
      const keys = new Set(payloads.map(value => value.subject_key));
      const project = projects.size === 1 ? [...projects][0] : undefined;
      const key = keys.size === 1 ? [...keys][0] : undefined;
      let verified = false;
      if (typeof project === "string" && /^project:[a-f0-9]{64}$/u.test(project) && typeof key === "string" && key.startsWith("local:")
        && payloads.every(value => value.device_id === "local" && ["directory", "file"].includes(String(value.subject_type)))) {
        try {
          const roots = this.projectRoots(project);
          const path = realpathSync(key.slice("local:".length));
          if (roots.length === 1) {
            const inside = relative(roots[0]!, path);
            verified = inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
          }
        } catch { /* unavailable roots or paths require reconciliation */ }
      }
      if (verified) eligible.push({ kind: "craft_note", id, project_id: project, versions: versions.map(row => Number(row.version)), rows_digest: `sha256:${createHash("sha256").update(JSON.stringify(versions)).digest("hex")}` });
      else pending.push({ kind: "craft_note", id, reason: "project_or_path_unverified" });
    }
    const relatedGroups = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows.filter(row => row.kind !== "craft_note")) {
      const groupKey = JSON.stringify([row.kind, row.id]);
      const group = relatedGroups.get(groupKey) ?? []; group.push(row); relatedGroups.set(groupKey, group);
    }
    for (const versions of relatedGroups.values()) {
      const kind = String(versions[0]!.kind), id = String(versions[0]!.id);
      const payloads = versions.map(row => this.recordPayload(row));
      const references = payloads.map(value => kind === "craft_note_qualification_cursor" ? typeof value.note_id === "string" && value.note_id ? `id:${value.note_id}` : null
        : kind === "craft_note_usage" ? typeof value.subject_type === "string" && typeof value.subject_key === "string" ? `subject:${value.subject_type}:${value.subject_key}` : null
        : typeof value.path === "string" && value.path ? `subject:directory:${String(value.device_id ?? "local")}:${value.path}` : null);
      const matches = new Set<string>();
      if (references[0] !== null && new Set(references).size === 1) for (const [noteId, noteRows] of grouped) {
        const notePayloads = noteRows.map(row => this.recordPayload(row));
        if (notePayloads.every(note => references[0] === `id:${noteId}` || references[0] === `subject:${String(note.subject_type)}:${String(note.subject_key)}`)) matches.add(noteId);
      }
      const linked = matches.size === 1 ? eligible.find(item => item.kind === "craft_note" && item.id === [...matches][0]) : undefined;
      if (linked) eligible.push({ kind, id, project_id: linked.project_id, parent_note_id: linked.id, versions: versions.map(row => Number(row.version)), rows_digest: `sha256:${createHash("sha256").update(JSON.stringify(versions)).digest("hex")}` });
      else pending.push({ kind, id, reason: "related_scope_unverified" });
    }
    const manifest = { eligible, pending };
    return { ...manifest, digest: `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}` };
  }

  /** Copy all versions, verify each copy, then atomically publish the central pointers. */
  migrateLegacyNotes(expectedDigest: string): JsonObject {
    this.assertOwnerWritable();
    if (!/^sha256:[a-f0-9]{64}$/u.test(expectedDigest)) throw new Error("Notes migration preview changed");
    const planId = `notes_migration_${expectedDigest.slice(7)}`;
    let plan = this.find("notes_migration_plan", planId);
    if (!plan) {
      const preview = this.previewLegacyNotesMigration();
      if (preview.digest !== expectedDigest) throw new Error("Notes migration preview changed");
      plan = this.create("notes_migration_plan", planId, { digest: expectedDigest, eligible: preview.eligible, pending: preview.pending });
    }
    const manifest = { eligible: plan.eligible, pending: plan.pending };
    if (plan.digest !== expectedDigest || !Array.isArray(plan.eligible) || !Array.isArray(plan.pending)
      || `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}` !== expectedDigest) throw new Error("Notes migration plan changed");
    const eligible = plan.eligible as JsonObject[];
    let migrated = 0, alreadyCurrent = 0;
    for (const entry of eligible) {
      const kind = String(entry.kind), id = String(entry.id), project = String(entry.project_id);
      const scope: MemoryScope = { kind: "project", id: project };
      const plannedVersions = entry.versions as number[];
      const pointers = plannedVersions.map(version => this.partitionPointer(kind, id, version));
      if (pointers.every(pointer => pointer?.domain === "notes")) {
        if (pointers.some(pointer => pointer!.scope.kind !== "project" || pointer!.scope.id !== project)) throw new Error("Notes migration project scope changed");
        for (const version of plannedVersions) this.get(kind, id, version);
        alreadyCurrent++;
        continue;
      }
      if (pointers.some(pointer => pointer !== null)) throw new Error("Notes migration version pointers changed");
      const rows = this.database.prepare("SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND json_extract(payload_json,'$._notes_partition') IS NULL ORDER BY version").all(kind, id) as Array<Record<string, unknown>>;
      if (JSON.stringify(rows.map(row => Number(row.version))) !== JSON.stringify(entry.versions)
        || `sha256:${createHash("sha256").update(JSON.stringify(rows)).digest("hex")}` !== entry.rows_digest) throw new Error("Notes migration versions changed");
      if (kind === "craft_note") {
        const note = this.recordPayload(rows[0]!);
        const roots = this.projectRoots(project);
        let inside = false;
        try {
          if (roots.length === 1 && typeof note.subject_key === "string" && note.subject_key.startsWith("local:")) {
            const path = realpathSync(note.subject_key.slice("local:".length));
            const relativePath = relative(roots[0]!, path);
            inside = relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
          }
        } catch { /* paths can disappear after preview */ }
        if (!inside) throw new Error("Notes migration project path changed");
      }
      const target = this.memoryDatabase(scope, "notes");
      this.writeLegacyPartitionBackup("notes", scope, dirname(target.file), rows.map(row => ({ ...row, payload_json: JSON.stringify(this.recordPayload(row)) })),
        { write: writeFileSync, rename: renameSync, unlink: unlinkSync });
      this.transaction(main => {
      if (kind !== "craft_note") {
        const currentPayloads = rows.map(row => this.recordPayload(row));
        const refs = currentPayloads.map(value => kind === "craft_note_qualification_cursor" ? `id:${String(value.note_id ?? "")}`
          : kind === "craft_note_usage" ? `subject:${String(value.subject_type)}:${String(value.subject_key)}`
          : `subject:directory:${String(value.device_id ?? "local")}:${String(value.path ?? "")}`);
        const matching = this.list("craft_note", 100_000, note => refs.every(ref => ref === `id:${String(note.id)}`
          || ref === `subject:${String(note.subject_type)}:${String(note.subject_key)}`), false);
        if (matching.length !== 1 || matching[0]?.id !== entry.parent_note_id || matching[0]?.project_id !== project)
          throw new Error("Notes migration association changed concurrently");
      }
        this.transactionOn(target.database, () => {
          for (const row of rows) {
            const payload: JsonObject = { ...this.recordPayload(row), notes_project_scope: project };
            if (kind === "craft_note" && payload.project_assignment_status === "pending") delete payload.project_assignment_status;
            const encoded = JSON.stringify(payload), version = Number(row.version);
            const prior = target.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string } | undefined;
            if (prior && prior.payload_json !== encoded) throw new Error("Notes migration target collision");
            if (!prior) target.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(kind, id, version, encoded, String(row.created_at), String(row.updated_at));
            const copied = target.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version) as { payload_json: string };
            if (copied.payload_json !== encoded) throw new Error("Notes migration readback mismatch");
          }
          const publishedRows = main.prepare("SELECT version,payload_json FROM records WHERE kind=? AND id=? AND json_extract(payload_json,'$._notes_partition') IS NOT NULL ORDER BY version").all(kind, id) as Array<{ version: number; payload_json: string }>;
          const publishedVersions = publishedRows.map(row => {
            const pointer = this.partitionPointerFromPayload(JSON.parse(row.payload_json) as JsonObject);
            if (pointer?.domain !== "notes" || pointer.scope.kind !== "project" || pointer.scope.id !== project) throw new Error("Notes migration project scope changed");
            return Number(row.version);
          });
          const expectedVersions = [...new Set([...plannedVersions, ...publishedVersions])].sort((a, b) => a - b);
          const targetVersions = target.database.prepare("SELECT version FROM records WHERE kind=? AND id=? ORDER BY version").all(kind, id) as Array<{ version: number }>;
          if (JSON.stringify(targetVersions.map(row => Number(row.version))) !== JSON.stringify(expectedVersions)) throw new Error("Notes migration target version set conflicts");
        });
        for (const row of rows) {
          const payload: JsonObject = { ...this.recordPayload(row), notes_project_scope: project };
          if (kind === "craft_note" && payload.project_assignment_status === "pending") delete payload.project_assignment_status;
          const header = JSON.stringify(this.memoryHeader(payload, scope, target.file, "notes"));
          const changed = main.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?").run(header, kind, id, Number(row.version), String(row.payload_json));
          if (Number(changed.changes) !== 1) throw new Error("Notes migration changed concurrently");
        }
      });
      migrated++;
    }
    return { migrated, already_current: alreadyCurrent, pending: plan.pending, preview_digest: expectedDigest };
  }

  /** Copy verified legacy rows into the new partition, then switch each central pointer with CAS. */
  async migrateLegacyPartitionVersions(entries: Array<{ kind: string; id: string; version: number }>): Promise<{
    migrated: number; already_current: number; backup_directory: string | null;
  }> {
    this.assertOwnerWritable();
    if (!entries.length) return { migrated: 0, already_current: 0, backup_directory: null };
    if (entries.length > 500) throw new Error("Legacy partition migration page is too large");
    type Move = { kind: string; id: string; version: number; domain: PartitionDomain; scope: MemoryScope;
      source: string; target: string; physicalId: string; header: string; centralCreatedAt: string; centralUpdatedAt: string;
      row: { payload_json: string; created_at: string; updated_at: string } };
    const moves: Move[] = [];
    let alreadyCurrent = 0;
    const unique = new Set<string>();
    for (const { kind, id, version } of entries) {
      if (!kind || !id || !Number.isSafeInteger(version) || version < 1) throw new Error("Legacy partition identity is invalid");
      const key = JSON.stringify([kind, id, version]);
      if (unique.has(key)) throw new Error("Legacy partition migration page repeats an identity");
      unique.add(key);
      const central = this.database.prepare("SELECT payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?")
        .get(kind, id, version) as Move["row"] | undefined;
      if (!central) throw new Error("Legacy partition pointer is missing");
      const pointer = this.partitionPointerFromPayload(JSON.parse(central.payload_json) as JsonObject);
      if (!pointer) throw new Error("Legacy partition pointer is missing");
      const target = this.partitionDatabaseFile(pointer.domain, pointer.scope, false);
      if (canonicalCandidatePath(pointer.file) === canonicalCandidatePath(target)) { alreadyCurrent++; continue; }
      const source = this.memoryDatabaseForRead(pointer.scope, pointer.domain, pointer.file);
      const physicalId = pointer.recordId ?? id;
      const row = source.database.prepare("SELECT payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?")
        .get(kind, physicalId, version) as Move["row"] | undefined;
      if (!row) throw new Error("Legacy partition row is missing");
      moves.push({ kind, id, version, domain: pointer.domain, scope: pointer.scope,
        source: source.file, target, physicalId, header: central.payload_json,
        centralCreatedAt: central.created_at, centralUpdatedAt: central.updated_at, row });
    }
    if (!moves.length) return { migrated: 0, already_current: alreadyCurrent, backup_directory: null };
    const migrationRoot = join(this.paths.backupsDir, "storage-migration");
    for (const path of [this.paths.root, this.paths.backupsDir]) {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Storage migration backup path must use regular directories");
    }
    try { mkdirSync(migrationRoot, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const migrationRootStat = lstatSync(migrationRoot);
    if (migrationRootStat.isSymbolicLink() || !migrationRootStat.isDirectory()) {
      throw new Error("Storage migration backup path must use regular directories");
    }
    const backupDirectory = join(migrationRoot, `${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID()}`);
    mkdirSync(backupDirectory, { mode: 0o700 });
    const sources = new Map<string, DatabaseSync>();
    for (const move of moves) {
      sources.set(move.source, this.memoryDatabaseForRead(move.scope, move.domain, move.source).database);
      sources.set(move.target, this.memoryDatabase(move.scope, move.domain).database);
    }
    const backupManifest: Array<{ source: string; backup: string }> = [];
    for (const [source, database] of sources) {
      const destination = join(backupDirectory, `${backupManifest.length}-${createHash("sha256").update(source).digest("hex").slice(0, 16)}.db`);
      await backup(database, destination);
      const check = new DatabaseSync(destination, { readOnly: true });
      try {
        if (String((check.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check) !== "ok") {
          throw new Error("Legacy partition backup failed integrity check");
        }
        for (const move of moves.filter(item => item.source === source)) {
          const saved = check.prepare("SELECT payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?")
            .get(move.kind, move.physicalId, move.version) as Move["row"] | undefined;
          if (!saved || JSON.stringify(saved) !== JSON.stringify(move.row)) throw new Error("Legacy partition source differs from backup");
        }
      } finally { check.close(); }
      backupManifest.push({ source, backup: destination });
    }
    const manifestPath = join(backupDirectory, "manifest.json");
    const centralRecords = moves.map(move => ({ kind: move.kind, id: move.id, version: move.version,
      payload_json: move.header, created_at: move.centralCreatedAt, updated_at: move.centralUpdatedAt }));
    writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify({ schema: "craft.storage-migration-backup.v1",
      central_database: this.paths.databaseFile, central_records: centralRecords, files: backupManifest })}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${manifestPath}.tmp`, manifestPath);
    let migrated = 0;
    for (const move of moves) {
      const sourceRow = this.memoryDatabaseForRead(move.scope, move.domain, move.source).database.prepare(
        "SELECT payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?",
      ).get(move.kind, move.physicalId, move.version) as Move["row"] | undefined;
      if (!sourceRow || JSON.stringify(sourceRow) !== JSON.stringify(move.row)) {
        throw new Error("Legacy partition source changed concurrently");
      }
      const payload = JSON.parse(move.row.payload_json) as JsonObject;
      const contentRef = payload.content_ref as ContentRef | undefined;
      if (contentRef) {
        const scope = `${move.scope.kind}:${move.scope.id}`;
        payload.content_ref = this.contentStore.relocateSync(contentRef, scope);
      }
      const target = this.memoryDatabase(move.scope, move.domain).database;
      const encoded = JSON.stringify(payload);
      this.transactionOn(target, () => {
        const current = target.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?")
          .get(move.kind, move.physicalId, move.version) as { payload_json: string } | undefined;
        if (current && current.payload_json !== encoded) throw new Error("Legacy partition migration target conflicts");
        if (!current) {
          target.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
            .run(move.kind, move.physicalId, move.version, encoded, move.row.created_at, move.row.updated_at);
          this.updateMemoryContentIndex(target, move.kind, move.physicalId, move.version, payload, move.row.updated_at, move.domain);
        }
      });
      const header = JSON.parse(move.header) as JsonObject;
      const pointer = header[`_${move.domain}_partition`] as JsonObject;
      pointer.file = move.target;
      if (payload.content_ref) header.content_ref = payload.content_ref;
      const result = this.database.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=? AND payload_json=?")
        .run(JSON.stringify(header), move.kind, move.id, move.version, move.header);
      if (Number(result.changes) !== 1) {
        const currentRow = this.database.prepare("SELECT payload_json FROM records WHERE kind=? AND id=? AND version=?")
          .get(move.kind, move.id, move.version) as { payload_json: string } | undefined;
        if (!currentRow || currentRow.payload_json !== JSON.stringify(header)) {
          throw new Error("Legacy partition pointer changed concurrently");
        }
        alreadyCurrent++;
      } else migrated++;
    }
    return { migrated, already_current: alreadyCurrent, backup_directory: backupDirectory };
  }

  closeMemoryScope(scope: { kind: string; id: string }): void {
    const file = this.memoryDatabaseFile(scope as MemoryScope, false);
    const files = scope.kind === "session" ? [file,
      ...(isLegacySafeSessionId(scope.id) ? [join("/tmp", ".craft_data", "memory", scope.id, "memory.db"),
        join("/tmp", ".craft_data", "memory", createHash("sha256").update(scope.id).digest("hex").slice(0, 32), "memory.db")] : [])]
      : [file];
    const canonicalFiles = new Set(files.map(canonicalCandidatePath));
    for (const databases of [this.#memoryDatabases, this.#memoryReadDatabases]) {
      for (const [path, database] of databases) {
        if (!canonicalFiles.has(canonicalCandidatePath(path))) continue;
        database.close();
        databases.delete(path);
      }
    }
  }

  closeContextScope(scope: { kind: string; id: string }): void {
    const file = canonicalCandidatePath(this.partitionDatabaseFile("context", scope as MemoryScope, false));
    for (const databases of [this.#memoryDatabases, this.#memoryReadDatabases]) {
      for (const [path, database] of databases) {
        if (canonicalCandidatePath(path) !== file) continue;
        database.close();
        databases.delete(path);
      }
    }
  }

  private eventProjection(stream: string, sequence: number, eventType: string, payload: JsonObject, createdAt: string): JsonObject {
    return this.#recordFiles?.write(`event:${eventType}`, stream, sequence, payload, createdAt, createdAt, "jsonl") ?? payload;
  }

  private eventPayload(row: Record<string, unknown>): JsonObject {
    const indexed = JSON.parse(String(row.payload_json)) as JsonObject;
    return this.#recordFiles?.payload(`event:${row.event_type}`, String(row.stream), Number(row.sequence), indexed) ?? indexed;
  }

  appendEvent(stream: string, eventType: string, payload: JsonObject): JsonObject {
    this.assertOwnerWritable();
    if (stream.startsWith("trace:")) return this.withTraceProjectFence(stream.slice(6), () => this.appendEventFenced(stream, eventType, payload));
    return this.appendEventFenced(stream, eventType, payload);
  }

  private appendEventFenced(stream: string, eventType: string, payload: JsonObject): JsonObject {
    if (stream.startsWith("trace:") && !this.legacyTrace(stream.slice(6)))
      return this.traceStore(stream.slice(6)).appendEvent(stream.slice(6), eventType, payload);
    if (stream.startsWith("evolution:")) {
      const cycleId = stream.slice("evolution:".length), pointer = this.partitionPointer("evolution_cycle", cycleId);
      if (this.#ownerRecords ? !this.find("evolution_cycle", cycleId) : pointer?.domain !== "evolution") throw new Error("Evolution Cycle project partition is unavailable");
      const database = this.#ownerRecords ? this.database : this.memoryDatabase(pointer!.scope, "evolution").database;
      return this.transactionOn(database, () => {
        const nextSequence = Number((database.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM events WHERE stream=?")
          .get(stream) as { sequence: number }).sequence);
        const requestedSequence = Number(payload.sequence);
        const sequence = Number.isSafeInteger(requestedSequence) && requestedSequence > 0 ? requestedSequence : nextSequence;
        if (sequence < nextSequence) {
          const existing = database.prepare("SELECT * FROM events WHERE stream=? AND sequence=?").get(stream, sequence) as Record<string, unknown> | undefined;
          if (existing && existing.event_type === eventType && JSON.stringify(this.eventPayload(existing)) === JSON.stringify(payload))
            return { stream, sequence, event_type: eventType, payload, created_at: existing.created_at };
          throw new Error("Evolution Cycle event sequence conflicts with an existing event");
        }
        if (sequence !== nextSequence) throw new Error("Evolution Cycle event sequence is stale");
        const created_at = new Date().toISOString();
        database.prepare("INSERT INTO events(stream,sequence,event_type,payload_json,created_at) VALUES(?,?,?,?,?)")
          .run(stream, sequence, eventType, JSON.stringify(this.eventProjection(stream, sequence, eventType, payload, created_at)), created_at);
        return { stream, sequence, event_type: eventType, payload, created_at };
      });
    }
    return this.transaction((database) => {
      const sequence = Number((database.prepare(
        "SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM events WHERE stream=?",
      ).get(stream) as { sequence: number }).sequence);
      const created_at = new Date().toISOString();
      database.prepare(`INSERT INTO events(
        stream,sequence,event_type,payload_json,created_at) VALUES(?,?,?,?,?)`)
        .run(stream, sequence, eventType, JSON.stringify(this.eventProjection(stream, sequence, eventType, payload, created_at)), created_at);
      return { stream, sequence, event_type: eventType, payload, created_at };
    });
  }

  events(stream: string, limit?: number): JsonObject[] {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Event limit must be a positive safe integer");
    if (stream.startsWith("trace:") && !this.legacyTrace(stream.slice(6))) return this.traceStore(stream.slice(6)).events(stream.slice(6), limit);
    const cycleId = stream.startsWith("evolution:") ? stream.slice("evolution:".length) : "";
    const pointer = cycleId ? this.partitionPointer("evolution_cycle", cycleId) : null;
    if (cycleId && !this.#ownerRecords && pointer?.domain !== "evolution") throw new Error("Evolution Cycle project partition is unavailable");
    const source = pointer?.domain === "evolution" ? this.memoryDatabaseForRead(pointer.scope, "evolution", pointer.file).database : this.database;
    return source.prepare(
      "SELECT * FROM events WHERE stream=? ORDER BY sequence LIMIT ?",
    ).all(stream, limit ?? -1).map((row) => {
      const item = row as Record<string, unknown>;
      return { stream: item.stream, sequence: item.sequence, event_type: item.event_type,
        payload: this.eventPayload(item), created_at: item.created_at };
    });
  }

  /** Atomically remove a trace and its versioned records after archival. */
  removeTraceRecords(traceId: string, eventIds: readonly string[], feedbackIds: readonly string[], telemetryIds: readonly string[] = []): number {
    this.assertOwnerWritable();
    return this.withTraceProjectFence(traceId, () => this.removeTraceRecordsFenced(traceId, eventIds, feedbackIds, telemetryIds));
  }

  private removeTraceRecordsFenced(traceId: string, eventIds: readonly string[], feedbackIds: readonly string[], telemetryIds: readonly string[]): number {
    if (!this.legacyTrace(traceId)) return this.traceStore(traceId).remove(traceId, eventIds, feedbackIds, telemetryIds);
    return this.transaction((database) => {
      let changes = Number(database.prepare("DELETE FROM records WHERE kind='trace' AND id=?").run(traceId).changes);
      for (const id of eventIds) changes += Number(database.prepare("DELETE FROM records WHERE kind='trace_event' AND id=?").run(id).changes);
      for (const id of feedbackIds) changes += Number(database.prepare("DELETE FROM records WHERE kind='trace_feedback' AND id=?").run(id).changes);
      for (const id of telemetryIds) changes += Number(database.prepare("DELETE FROM records WHERE kind='telemetry_event' AND id=? AND json_extract(payload_json, '$.trace_id')=?").run(id, traceId).changes);
      changes += Number(database.prepare("DELETE FROM events WHERE stream=?").run(`trace:${traceId}`).changes);
      return changes;
    });
  }

  private recordPayload(row: Record<string, unknown>): JsonObject {
    const indexed = JSON.parse(String(row.payload_json)) as JsonObject;
    return this.#recordFiles?.payload(String(row.kind), String(row.id), Number(row.version), indexed) ?? indexed;
  }

  private record(row: Record<string, unknown>, hydrate = true): JsonObject {
    const { _craft_logical_record_id: _logicalId, ...payload } = this.recordPayload(row);
    const record: JsonObject = { ...payload, id: row.id, version: row.version, created_at: row.created_at, updated_at: row.updated_at };
    const metadata = record.metadata;
    if (row.kind === "evidence" && metadata && typeof metadata === "object" && !Array.isArray(metadata)
      && (metadata as JsonObject).provenance === "codex_session_program_verification"
      && (record.confidence === "confirmed" || record.confidence === "bounded")) {
      record.recorded_confidence = record.confidence;
      record.confidence = "unverified";
    }
    if (hydrate && record.content_ref && (row.kind === "knowledge_claim" || row.kind === "memory_ledger" || row.kind === "episodic_memory" || row.kind === "semantic_memory")) {
      try { record.content = this.contentStore.readCompatSync(record.content_ref as never, typeof record.scope === "string" ? record.scope : undefined).body; }
      catch { record.content_unavailable = true; }
    }
    return record;
  }

  close(): void {
    if (this.#transactionDepth > 0 || this.#projectFenceHeld.size > 0) throw new Error("Cannot close a store while its transaction or project fence is active");
    for (const shard of this.#projectTraceShards.values()) shard.close();
    this.#projectTraceShards.clear();
    this.traceShards.close();
    this.codebaseShards.close();
    for (const database of this.#memoryDatabases.values()) database.close();
    for (const database of this.#memoryReadDatabases.values()) database.close();
    this.#memoryDatabases.clear();
    this.#memoryReadDatabases.clear();
    this.#database?.close();
    this.#database = null;
    this.#ownerReadView = false;
    this.contentStore.setReadOnly(false); this.traceShards.setReadOnly(false); this.codebaseShards.setReadOnly(false);
  }
}
