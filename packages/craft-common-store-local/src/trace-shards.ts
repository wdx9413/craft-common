import { RecordFileStore, recordMetadata } from "./record-files.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteTraceBusyTimeoutMs } from "./sqlite-busy-timeout.ts";
import type { JsonObject } from "./store.ts";

export const TRACE_KINDS = new Set(["trace", "trace_event", "trace_feedback", "telemetry_event", "trace_archive"]);
/** High-volume turn journals share Trace shard locking without Trace retention semantics. */
export const TRACE_SHARDED_KINDS = new Set([...TRACE_KINDS, "codex_hook_turn", "codex_hook_signal", "context_hook_session"]);
export type TraceRecordRow = { kind: string; id: string; version: number; payload_json: string; created_at: string; updated_at: string };
export type TraceEventRow = { stream: string; sequence: number; event_type: string; payload_json: string; created_at: string };
const SHARD_COUNT = 16;
const RESERVED = new Set(["id", "version", "created_at", "updated_at"]);

function payloadOnly(value: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !RESERVED.has(key)));
}

function record(row: Record<string, unknown>, payload: JsonObject): JsonObject {
  return { ...payload, id: String(row.id), version: Number(row.version),
    created_at: String(row.created_at), updated_at: String(row.updated_at) };
}

/** One Trace and all of its children use one WAL file and one write transaction. */
export class TraceShardStore {
  #readOnly = false;
  setReadOnly(value: boolean): void { this.#readOnly = value; }
  private assertWritable(): void { if (this.#readOnly) throw new Error("Read-only shard store"); }
  directory: string;
  #recordFiles: RecordFileStore | null = null;
  configureRecordFiles(files: RecordFileStore, ownerRecords = false): void {
    this.close(); this.#recordFiles = files;
    if (ownerRecords) this.directory = join(dirname(join(files.root, files.directory)), "trace", "v1");
  }

  private payload(row: Record<string, unknown>): JsonObject {
    const payload = JSON.parse(String(row.payload_json)) as JsonObject;
    return this.#recordFiles?.payload(String(row.kind), String(row.id), Number(row.version), payload) ?? payload;
  }

  private logicalRow(row: Record<string, unknown>): Record<string, unknown> {
    return { kind: row.kind, id: row.id, version: row.version, payload_json: this.#recordFiles ? JSON.stringify(this.payload(row)) : row.payload_json, created_at: row.created_at, updated_at: row.updated_at };
  }

  private eventRow(row: Record<string, unknown>): Record<string, unknown> {
    return { stream: row.stream, sequence: row.sequence, event_type: row.event_type, payload_json: this.#recordFiles ? JSON.stringify(this.#recordFiles.payload(`event:${row.event_type}`, String(row.stream), Number(row.sequence), JSON.parse(String(row.payload_json)) as JsonObject)) : row.payload_json, created_at: row.created_at };
  }

  private storedEvent(row: TraceEventRow): string {
    if (!this.#recordFiles) return row.payload_json;
    const indexed = JSON.parse(row.payload_json) as JsonObject;
    if (indexed._record_file !== undefined) { this.eventRow(row); return row.payload_json; }
    return JSON.stringify(this.#recordFiles.write(`event:${row.event_type}`, row.stream, row.sequence, indexed, row.created_at, row.created_at, "jsonl"));
  }

  private stored(row: Record<string, unknown>): string {
    if (!this.#recordFiles) return String(row.payload_json);
    const indexed = JSON.parse(String(row.payload_json)) as JsonObject;
    if (indexed._record_file !== undefined) { this.payload(row); return String(row.payload_json); }
    return JSON.stringify(this.#recordFiles.write(String(row.kind), String(row.id), Number(row.version), JSON.parse(String(row.payload_json)) as JsonObject, String(row.created_at), String(row.updated_at)));
  }
  #databases = new Map<number, DatabaseSync>();
  #readDatabases = new Map<number, DatabaseSync>();
  #depth = new Map<number, number>();

  constructor(dataRoot: string) { this.directory = join(dataRoot, "trace", "v1"); }

  private shard(traceId: string): number {
    if (!traceId) throw new Error("Trace id must not be empty");
    return createHash("sha256").update(traceId).digest()[0]! % SHARD_COUNT;
  }

  private file(shard: number): string { return join(this.directory, `${shard.toString(16).padStart(2, "0")}.db`); }

  private database(shard: number, create: boolean): DatabaseSync | null {
    const current = create || (this.#depth.get(shard) ?? 0) > 0 ? this.#databases.get(shard) : this.#readDatabases.get(shard);
    if (current) return current;
    const file = this.file(shard);
    if (!create && !existsSync(file)) return null;
    for (const directory of [join(this.directory, "..", ".."), join(this.directory, ".."), this.directory]) {
      if (create) {
        try { mkdirSync(directory, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Trace database path must use regular directories");
    }
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Trace database must be a regular file");
    }
    const snapshots = this.#readOnly ? ["-wal", "-shm"].map(suffix => {
      const auxiliary = lstatSync(`${file}${suffix}`);
      if (auxiliary.isSymbolicLink() || !auxiliary.isFile()) throw new Error("Read-only shard requires existing regular WAL files");
      return { suffix, dev: auxiliary.dev, ino: auxiliary.ino };
    }) : [];
    const database = new DatabaseSync(file, { readOnly: !create });
    try {
      for (const snapshot of snapshots) {
        const auxiliary = lstatSync(`${file}${snapshot.suffix}`);
        if (auxiliary.isSymbolicLink() || !auxiliary.isFile() || auxiliary.dev !== snapshot.dev || auxiliary.ino !== snapshot.ino) throw new Error("Read-only shard WAL files changed");
      }
      database.exec(`PRAGMA busy_timeout=${sqliteTraceBusyTimeoutMs()}; PRAGMA foreign_keys=ON;`);
      if (create && String((database.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase() !== "wal")
        database.exec("PRAGMA journal_mode=WAL;");
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get()) {
        if (!create) {
          // A competing writer can create the file before its schema commits.
          // No committed tables means no committed records yet. Do not cache
          // this connection: the next read must see the completed schema.
          const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
          if (!table) { database.close(); return null; }
          throw new Error("Trace shard records are unavailable");
        }
        database.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS records(
      kind TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,
      payload_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      PRIMARY KEY(kind,id,version));
      CREATE INDEX IF NOT EXISTS records_latest ON records(kind,id,version DESC);
      CREATE INDEX IF NOT EXISTS records_trace_id ON records(kind,json_extract(payload_json,'$.trace_id'),id,version DESC);
      CREATE TABLE IF NOT EXISTS events(stream TEXT NOT NULL,sequence INTEGER NOT NULL,event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(stream,sequence));
      COMMIT;`);
      }
      if (create) {
        const lookupExisted = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hook_signal_lookup'").get() !== undefined;
        database.exec(`CREATE TABLE IF NOT EXISTS hook_signal_lookup(
          id TEXT PRIMARY KEY,version INTEGER NOT NULL,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,
          session_id TEXT NOT NULL,turn_id TEXT NOT NULL,observed_at_ms REAL);
          CREATE INDEX IF NOT EXISTS hook_signal_lookup_turn
            ON hook_signal_lookup(scope_kind,scope_id,session_id,turn_id,observed_at_ms,id);`);
        if (!lookupExisted) database.exec(`INSERT OR REPLACE INTO hook_signal_lookup
          SELECT r.id,r.version,json_extract(r.payload_json,'$.scope.kind'),json_extract(r.payload_json,'$.scope.id'),
            json_extract(r.payload_json,'$.session_id'),json_extract(r.payload_json,'$.turn_id'),json_extract(r.payload_json,'$.observed_at_ms')
          FROM records r WHERE r.kind='codex_hook_signal'
            AND r.version=(SELECT MAX(latest.version) FROM records latest WHERE latest.kind=r.kind AND latest.id=r.id)
            AND json_extract(r.payload_json,'$.scope.kind') IS NOT NULL AND json_extract(r.payload_json,'$.scope.id') IS NOT NULL
            AND json_extract(r.payload_json,'$.session_id') IS NOT NULL AND json_extract(r.payload_json,'$.turn_id') IS NOT NULL`);
      }
      const fileMode = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_file_mode'").get();
      if (fileMode && !this.#recordFiles) throw new Error("File-backed shard requires its owner record file store");
      if (create && this.#recordFiles && !fileMode) database.exec("CREATE TABLE IF NOT EXISTS record_file_mode(version TEXT NOT NULL CHECK(version='v1')); INSERT OR IGNORE INTO record_file_mode VALUES('v1')");
    } catch (error) { database.close(); throw error; }
    (create ? this.#databases : this.#readDatabases).set(shard, database);
    return database;
  }

  private existing(): Array<[number, DatabaseSync]> {
    const result: Array<[number, DatabaseSync]> = [];
    for (let shard = 0; shard < SHARD_COUNT; shard++) {
      const database = this.database(shard, false);
      if (database) result.push([shard, database]);
    }
    return result;
  }

  transaction<T>(traceId: string, operation: () => T): T {
    this.assertWritable();
    const shard = this.shard(traceId), database = this.database(shard, true)!;
    const depth = this.#depth.get(shard) ?? 0, savepoint = `trace_nested_${depth}`;
    database.exec(depth ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    this.#depth.set(shard, depth + 1);
    try {
      const result = operation();
      database.exec(depth ? `RELEASE ${savepoint}` : "COMMIT");
      this.#depth.set(shard, depth);
      return result;
    } catch (error) {
      try { database.exec(depth ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK"); }
      catch (rollbackError) { this.#depth.set(shard, depth); throw rollbackError; }
      this.#depth.set(shard, depth);
      throw error;
    }
  }

  private target(kind: string, id: string, payload: JsonObject): { traceId: string; database: DatabaseSync } {
    const traceId = kind === "trace" || kind === "trace_archive" ? id : payload.trace_id;
    if (typeof traceId !== "string" || !traceId) throw new Error(`${kind} requires trace_id`);
    return { traceId, database: this.database(this.shard(traceId), true)! };
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    this.assertWritable();
    const { traceId, database } = this.target(kind, id, payload);
    return this.transaction(traceId, () => {
      if (database.prepare("SELECT 1 FROM records WHERE kind=? AND id=? LIMIT 1").get(kind, id)) throw new Error(`${kind} already exists: ${id}`);
      return this.insert(database, kind, id, payload, 1);
    });
  }

  save(kind: string, id: string, payload: JsonObject, version?: number): JsonObject {
    this.assertWritable();
    const { traceId, database } = this.target(kind, id, payload);
    return this.transaction(traceId, () => this.insert(database, kind, id, payload, version));
  }

  private insert(database: DatabaseSync, kind: string, id: string, value: JsonObject, version?: number): JsonObject {
    const payload = payloadOnly(value), now = new Date().toISOString();
    const next = version ?? Number((database.prepare("SELECT COALESCE(MAX(version),0)+1 version FROM records WHERE kind=? AND id=?")
      .get(kind, id) as { version: number }).version);
    database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run(kind, id, next, this.stored({ kind, id, version: next, payload_json: JSON.stringify(payload), created_at: now, updated_at: now }), now, now);
    if (kind === "codex_hook_signal" && payload.scope && typeof payload.scope === "object" && !Array.isArray(payload.scope)
      && typeof (payload.scope as JsonObject).kind === "string" && typeof (payload.scope as JsonObject).id === "string"
      && typeof payload.session_id === "string" && typeof payload.turn_id === "string") {
      const scope = payload.scope as JsonObject;
      database.prepare(`INSERT OR REPLACE INTO hook_signal_lookup(id,version,scope_kind,scope_id,session_id,turn_id,observed_at_ms)
        VALUES(?,?,?,?,?,?,?)`).run(id, next, scope.kind as string, scope.id as string,
        payload.session_id, payload.turn_id, typeof payload.observed_at_ms === "number" ? payload.observed_at_ms : null);
    }
    return { ...payload, id, version: next, created_at: now, updated_at: now };
  }

  findMetadata(kind: string, id: string, version?: number): JsonObject | null {
    const databases = kind === "trace" || kind === "trace_archive"
      ? [this.database(this.shard(id), false)].filter((value): value is DatabaseSync => value !== null)
      : this.existing().map(([, database]) => database);
    for (const database of databases) {
      const row = version === undefined
        ? database.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id)
        : database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version);
      if (row) return record(row, recordMetadata(kind, JSON.parse(String(row.payload_json))));
    }
    return null;
  }

  find(kind: string, id: string, version?: number, traceId?: string): JsonObject | null {
    const databases = traceId || kind === "trace" || kind === "trace_archive"
      ? [this.database(this.shard(traceId ?? id), false)].filter((value): value is DatabaseSync => value !== null)
      : this.existing().map(([, database]) => database);
    for (const database of databases) {
      const row = (version === undefined
        ? database.prepare("SELECT * FROM records WHERE kind=? AND id=? ORDER BY version DESC LIMIT 1").get(kind, id)
        : database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version=?").get(kind, id, version)) as Record<string, unknown> | undefined;
      if (row) return record(row, this.payload(row));
    }
    return null;
  }

  historyMetadata(kind: string, id: string, before: number, limit: number): JsonObject[] {
    const databases = kind === "trace" || kind === "trace_archive"
      ? [this.database(this.shard(id), false)].filter((value): value is DatabaseSync => value !== null)
      : this.existing().map(([, database]) => database);
    return databases.flatMap(database => database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version<? ORDER BY version DESC LIMIT ?")
      .all(kind, id, before, limit).map(row => record(row, recordMetadata(kind, JSON.parse(String(row.payload_json))))))
      .sort((left, right) => Number(right.version) - Number(left.version)).slice(0, limit);
  }

  history(kind: string, id: string, before: number, limit: number): JsonObject[] {
    const databases = kind === "trace" || kind === "trace_archive"
      ? [this.database(this.shard(id), false)].filter((value): value is DatabaseSync => value !== null)
      : this.existing().map(([, database]) => database);
    return databases.flatMap(database => database.prepare("SELECT * FROM records WHERE kind=? AND id=? AND version<? ORDER BY version DESC LIMIT ?")
      .all(kind, id, before, limit).map(row => record(row, this.payload(row))))
      .sort((left, right) => Number(right.version) - Number(left.version)).slice(0, limit);
  }

  list(kind: string, limit: number, predicate?: (value: JsonObject) => boolean): JsonObject[] {
    const records: JsonObject[] = [];
    for (const [, database] of this.existing()) {
      const rows = database.prepare(`SELECT r.* FROM records r JOIN
        (SELECT id,MAX(version) version FROM records WHERE kind=? GROUP BY id) latest
        ON latest.id=r.id AND latest.version=r.version WHERE r.kind=? ORDER BY r.updated_at DESC,r.rowid DESC ${predicate ? "" : "LIMIT ?"}`)
        .all(kind, kind, ...(predicate ? [] : [limit])) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const value = record(row, this.payload(row));
        if (!predicate || predicate(value)) records.push(value);
      }
    }
    return records.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(b.id).localeCompare(String(a.id))).slice(0, limit);
  }

  /** Read only the signals for one Host turn; avoid decoding every Hook signal in every shard. */
  hookSignalsForTurn(scopeKind: string, scopeId: string, sessionId: string, turnId: string, limit: number, host?: string): JsonObject[] {
    if (!scopeKind || !scopeId || !sessionId || !turnId || !Number.isSafeInteger(limit) || limit <= 0) return [];
    const records: JsonObject[] = [];
    for (const [, database] of this.existing()) {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hook_signal_lookup'").get()) continue;
      const rows = database.prepare(`SELECT r.* FROM hook_signal_lookup l JOIN records r
        ON r.kind='codex_hook_signal' AND r.id=l.id AND r.version=l.version
        WHERE l.scope_kind=? AND l.scope_id=? AND l.session_id=? AND l.turn_id=? AND (? IS NULL OR json_extract(r.payload_json, '$.session_host')=?) LIMIT ?`)
        .all(scopeKind, scopeId, sessionId, turnId, host ?? null, host ?? null, limit) as Array<Record<string, unknown>>;
      records.push(...rows.map(row => record(row, this.payload(row))));
    }
    return records.sort((a, b) => Number(a.observed_at_ms ?? Date.parse(String(a.created_at)))
      - Number(b.observed_at_ms ?? Date.parse(String(b.created_at))) || String(a.id).localeCompare(String(b.id))).slice(0, limit);
  }

  count(kind: string): number {
    return this.existing().reduce((total, [, database]) => total + Number((database.prepare(
      "SELECT COUNT(*) n FROM (SELECT id FROM records WHERE kind=? GROUP BY id)").get(kind) as { n: number }).n), 0);
  }

  children(kind: string, traceId: string): JsonObject[] {
    const database = this.database(this.shard(traceId), false);
    if (!database) return [];
    const rows = database.prepare(`SELECT r.* FROM records r JOIN
      (SELECT id,MAX(version) version FROM records WHERE kind=? AND json_extract(payload_json,'$.trace_id')=? GROUP BY id) latest
      ON latest.id=r.id AND latest.version=r.version WHERE r.kind=? ORDER BY r.id`).all(kind, traceId, kind) as Array<Record<string, unknown>>;
    return rows.map(row => record(row, this.payload(row)));
  }

  retentionCandidates(cutoff: string, limit: number): JsonObject[] {
    const candidates: JsonObject[] = [];
    for (const [, database] of this.existing()) {
      const rows = database.prepare(`SELECT r.* FROM records r JOIN
        (SELECT id,MAX(version) version FROM records WHERE kind='trace' GROUP BY id) latest
        ON latest.id=r.id AND latest.version=r.version WHERE r.kind='trace'
        AND json_extract(r.payload_json,'$.status') IN ('completed','failed','cancelled','blocked')
        AND COALESCE(json_extract(r.payload_json,'$.last_event_at'),r.updated_at,json_extract(r.payload_json,'$.started_at')) < ?
        ORDER BY COALESCE(json_extract(r.payload_json,'$.last_event_at'),r.updated_at,json_extract(r.payload_json,'$.started_at')) ASC LIMIT ?`)
        .all(cutoff, limit) as Array<Record<string, unknown>>;
      candidates.push(...rows.map(row => record(row, this.payload(row))));
    }
    return candidates.sort((a, b) => String(a.last_event_at ?? a.updated_at).localeCompare(String(b.last_event_at ?? b.updated_at))).slice(0, limit);
  }

  remove(traceId: string, eventIds: readonly string[], feedbackIds: readonly string[], telemetryIds: readonly string[]): number {
    this.assertWritable();
    if (!this.database(this.shard(traceId), false)) return 0;
    return this.transaction(traceId, () => {
      const database = this.database(this.shard(traceId), true)!;
      let changes = Number(database.prepare("DELETE FROM records WHERE kind='trace' AND id=?").run(traceId).changes);
      for (const [kind, ids] of [["trace_event", eventIds], ["trace_feedback", feedbackIds], ["telemetry_event", telemetryIds]] as const)
        for (const id of ids) changes += Number(database.prepare("DELETE FROM records WHERE kind=? AND id=? AND json_extract(payload_json,'$.trace_id')=?").run(kind, id, traceId).changes);
      changes += Number(database.prepare("DELETE FROM events WHERE stream=?").run(`trace:${traceId}`).changes);
      return changes;
    });
  }

  appendEvent(traceId: string, eventType: string, payload: JsonObject): JsonObject {
    this.assertWritable();
    const database = this.database(this.shard(traceId), true)!;
    return this.transaction(traceId, () => {
      const stream = `trace:${traceId}`;
      const sequence = Number((database.prepare("SELECT COALESCE(MAX(sequence),0)+1 sequence FROM events WHERE stream=?")
        .get(stream) as { sequence: number }).sequence);
      const created_at = new Date().toISOString();
      database.prepare("INSERT INTO events(stream,sequence,event_type,payload_json,created_at) VALUES(?,?,?,?,?)")
        .run(stream, sequence, eventType, JSON.stringify(this.#recordFiles?.write(`event:${eventType}`, stream, sequence, payload, created_at, created_at, "jsonl") ?? payload), created_at);
      return { stream, sequence, event_type: eventType, payload, created_at };
    });
  }

  hasEvent(traceId: string, sequence: number): boolean {
    const database = this.database(this.shard(traceId), false);
    return Boolean(database?.prepare("SELECT 1 FROM events WHERE stream=? AND sequence=?").get(`trace:${traceId}`, sequence));
  }

  events(traceId: string, limit?: number): JsonObject[] {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Event limit must be a positive safe integer");
    const database = this.database(this.shard(traceId), false);
    if (!database) return [];
    return (database.prepare("SELECT * FROM events WHERE stream=? ORDER BY sequence LIMIT ?").all(`trace:${traceId}`, limit ?? -1) as Array<Record<string, unknown>>)
      .map(row => ({ stream: row.stream, sequence: row.sequence, event_type: row.event_type,
        payload: this.#recordFiles?.payload(`event:${row.event_type}`, String(row.stream), Number(row.sequence), JSON.parse(String(row.payload_json)) as JsonObject) ?? JSON.parse(String(row.payload_json)), created_at: row.created_at }));
  }

  /** Capture old cold-file references before removing the indexed rows. */
  traceColdReferences(traceId: string): Array<{ path: string; digest?: string }> {
    const database = this.database(this.shard(traceId), false);
    if (!database || !this.#recordFiles) return [];
    const rows = database.prepare(`SELECT * FROM records WHERE (kind='trace' AND id=?) OR
      (kind IN ('trace_event','trace_feedback','telemetry_event') AND json_extract(payload_json,'$.trace_id')=?)`).all(traceId, traceId);
    const events = database.prepare("SELECT * FROM events WHERE stream=?").all(`trace:${traceId}`);
    const refs = rows.flatMap(row => this.#recordFiles!.referencedFiles(String(row.kind), String(row.id), Number(row.version), JSON.parse(String(row.payload_json)) as JsonObject));
    for (const row of events) refs.push(...this.#recordFiles.referencedFiles(`event:${String(row.event_type)}`, String(row.stream), Number(row.sequence), JSON.parse(String(row.payload_json)) as JsonObject));
    return [...new Map(refs.map(ref => [`${ref.path}\0${ref.digest ?? ""}`, ref])).values()]
      .sort((a, b) => a.path.localeCompare(b.path) || String(a.digest ?? "").localeCompare(String(b.digest ?? "")));
  }

  /** Read every version and event of one live Trace under the caller's writer lock. */
  exportTrace(traceId: string): { records: TraceRecordRow[]; events: TraceEventRow[] } {
    const database = this.database(this.shard(traceId), false);
    if (!database) return { records: [], events: [] };
    const records = database.prepare(`SELECT * FROM records WHERE (kind='trace' AND id=?) OR
      (kind IN ('trace_event','trace_feedback','telemetry_event') AND json_extract(payload_json,'$.trace_id')=?)
      ORDER BY kind,id,version`).all(traceId, traceId).map(row => this.logicalRow(row) as TraceRecordRow);
    const events = database.prepare("SELECT * FROM events WHERE stream=? ORDER BY sequence").all(`trace:${traceId}`)
      .map(row => this.eventRow(row) as TraceEventRow);
    return { records, events };
  }

  /** Idempotent copy for offline migration. Exact raw row comparison preserves every historical version. */
  importLegacy(traceId: string, records: readonly TraceRecordRow[], events: readonly TraceEventRow[]): void {
    this.assertWritable();
    this.transaction(traceId, () => {
      const database = this.database(this.shard(traceId), true)!;
      const readRecord = database.prepare("SELECT kind,id,version,payload_json,created_at,updated_at FROM records WHERE kind=? AND id=? AND version=?");
      const insertRecord = database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)");
      for (const row of records) {
        const owner = row.kind === "trace" || row.kind === "trace_archive" ? row.id : this.payload(row).trace_id;
        if (!TRACE_KINDS.has(row.kind) || owner !== traceId) throw new Error("Trace migration record has a different owner");
        const current = readRecord.get(row.kind, row.id, row.version);
        if (current) { if (JSON.stringify(this.logicalRow(current)) !== JSON.stringify(this.logicalRow(row))) throw new Error("Trace migration record conflicts with shard"); }
        else insertRecord.run(row.kind, row.id, row.version, this.stored(row), row.created_at, row.updated_at);
      }
      const readEvent = database.prepare("SELECT stream,sequence,event_type,payload_json,created_at FROM events WHERE stream=? AND sequence=?");
      const insertEvent = database.prepare("INSERT INTO events(stream,sequence,event_type,payload_json,created_at) VALUES(?,?,?,?,?)");
      for (const row of events) {
        if (row.stream !== `trace:${traceId}`) throw new Error("Trace migration stream has a different owner");
        const current = readEvent.get(row.stream, row.sequence);
        if (current) { if (JSON.stringify(this.eventRow(current)) !== JSON.stringify(this.eventRow(row))) throw new Error("Trace migration event conflicts with shard"); }
        else insertEvent.run(row.stream, row.sequence, row.event_type, this.storedEvent(row), row.created_at);
      }
    });
  }

  close(): void { for (const database of [...this.#databases.values(), ...this.#readDatabases.values()]) database.close(); this.#databases.clear(); this.#readDatabases.clear(); this.#depth.clear(); }
}
