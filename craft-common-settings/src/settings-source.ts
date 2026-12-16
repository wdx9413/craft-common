/**
 * Where settings come from.
 *
 * Today every Craft runtime reads one local JSON file. The interface exists so
 * a future remote or managed source can be added without changing callers:
 * they ask a `SettingsSource`, never a path.
 */
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { atomicPrivateJson } from "craft-common-store-local";

export type SettingsDocument = Record<string, unknown>;

export interface SettingsSource {
  /** Read the current settings document; never returns a secret. */
  load(): Promise<SettingsDocument>;
  /** Replace the settings document atomically. */
  save(value: SettingsDocument): Promise<void>;
  /** Synchronous read for processes that cannot await during startup. */
  loadSync(): SettingsDocument;
}

/**
 * The local settings.json source.
 *
 * The file path is supplied by the caller (Craft passes
 * `craftPaths().settingsFile`), so this package does not need to know the data
 * layout and a remote source can implement the same interface later.
 */
export class LocalJsonSettingsSource implements SettingsSource {
  readonly file: string;
  constructor(file: string) { this.file = file; }
  async load(): Promise<SettingsDocument> {
    if (!existsSync(this.file)) return {};
    return JSON.parse((await readFile(this.file, "utf8")).replace(/^﻿/u, "")) as SettingsDocument;
  }
  async save(value: SettingsDocument): Promise<void> {
    await atomicPrivateJson(this.file, value);
  }
  loadSync(): SettingsDocument {
    if (!existsSync(this.file)) return {};
    try { return JSON.parse(readFileSync(this.file, "utf8").replace(/^﻿/u, "")) as SettingsDocument; }
    catch { return {}; }
  }
}
