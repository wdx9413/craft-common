import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface CliCommandEntry {
  readonly name: string;
  readonly targetPath: string;
}

export interface InstallCliOptions {
  readonly binDir?: string;
  readonly entries: readonly CliCommandEntry[];
  readonly platform?: NodeJS.Platform;
}

export interface InstalledCliCommand {
  readonly name: string;
  readonly linkPath: string;
  readonly targetPath: string;
  readonly mode: "symlink" | "cmd_shim";
}

export interface InstallCliResult {
  readonly binDir: string;
  readonly installed: readonly InstalledCliCommand[];
  readonly pathHint: string;
}

export function defaultBinDir(): string {
  return join(homedir(), ".local", "bin");
}

/**
 * Link plugin CLI entrypoints (`craft-cb`, `craft-verify`, `craft-ctx`, etc.)
 * into `~/.local/bin` (POSIX symlink or Windows `.cmd` shim) so Codex, Claude
 * Code, and Antigravity invoke identical short commands without host env vars.
 */
export function installCliCommands(options: InstallCliOptions): InstallCliResult {
  const platform = options.platform ?? process.platform;
  const binDir = resolve(options.binDir ?? defaultBinDir());
  const resolvedEntries = options.entries.map((entry) => {
    if (!/^[a-z0-9][a-z0-9_-]*$/u.test(entry.name)) {
      throw new Error(`invalid CLI command name: ${entry.name}`);
    }
    const targetPath = resolve(entry.targetPath);
    if (!existsSync(targetPath)) {
      throw new Error(`CLI target does not exist: ${targetPath}`);
    }
    return { name: entry.name, targetPath };
  });
  mkdirSync(binDir, { recursive: true });
  const installed: InstalledCliCommand[] = [];

  for (const entry of resolvedEntries) {
    const { targetPath } = entry;
    if (platform === "win32") {
      const linkPath = join(binDir, `${entry.name}.cmd`);
      const shim = `@echo off\r\nnode "${targetPath}" %*\r\n`;
      writeFileSync(linkPath, shim, "utf8");
      installed.push({ name: entry.name, linkPath, targetPath, mode: "cmd_shim" });
    } else {
      chmodSync(targetPath, 0o755);
      const linkPath = join(binDir, entry.name);
      if (lstatSync(linkPath, { throwIfNoEntry: false })) unlinkSync(linkPath);
      symlinkSync(targetPath, linkPath);
      installed.push({ name: entry.name, linkPath, targetPath, mode: "symlink" });
    }
  }

  const pathHint = platform === "win32"
    ? `Add "${binDir}" to your user PATH.`
    : `Ensure export PATH="${binDir}:$PATH" is in your shell profile.`;
  return { binDir, installed, pathHint };
}
