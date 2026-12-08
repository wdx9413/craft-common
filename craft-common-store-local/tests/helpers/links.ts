import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Windows distinguishes a directory junction (no privilege needed) from a
 * symlink (Developer Mode or elevation). Node's lstat and realpath report both
 * as links, so a test that only needs "a link a hostile writer could plant"
 * should use a junction and stay runnable everywhere.
 */
export function linkDirectory(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function probeFileLink(): boolean {
  const directory = mkdtempSync(join(tmpdir(), "craft-file-link-probe-"));
  try {
    const target = join(directory, "target");
    writeFileSync(target, "probe");
    symlinkSync(target, join(directory, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Whether this machine may create a *file* symlink. False on an unprivileged
 * Windows host; a test that must observe one skips with {@link FILE_LINK_SKIP}
 * rather than failing for the environment.
 */
export const FILE_LINKS = probeFileLink();

export const FILE_LINK_SKIP = "file symlinks require Developer Mode or elevation on Windows";
