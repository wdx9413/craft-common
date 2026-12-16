import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultBinDir, installCliCommands } from "../src/cli-install.ts";

test("installCliCommands creates POSIX symlinks idempotently and Windows cmd shims", () => {
  assert.match(defaultBinDir(), /\.local[\\/]+bin$/);
  const root = mkdtempSync(join(tmpdir(), "craft-cli-install-"));
  try {
    const script = join(root, "tool.mjs");
    writeFileSync(script, "#!/usr/bin/env node\nconsole.log('ok');\n", "utf8");
    const posixBin = join(root, "posix-bin");

    // Default platform branch + explicit binDir
    const first = installCliCommands({ binDir: posixBin, entries: [{ name: "craft-cb", targetPath: script }] });
    assert.equal(first.installed.length, 1);
    assert.equal(first.installed[0]!.mode, "symlink");
    assert.equal(lstatSync(join(posixBin, "craft-cb")).isSymbolicLink(), true);
    assert.match(first.pathHint, /export PATH=/);

    // Default binDir error path (no filesystem write outside tmp because invalid name throws after resolve)
    assert.throws(() => installCliCommands({ entries: [{ name: "../bad", targetPath: script }] }), /invalid CLI command name/);

    // Re-install overwrites existing symlink cleanly
    const second = installCliCommands({ binDir: posixBin, entries: [{ name: "craft-cb", targetPath: script }], platform: "linux" });
    assert.equal(second.installed[0]!.linkPath, join(posixBin, "craft-cb"));

    // Windows shim
    const winBin = join(root, "win-bin");
    const win = installCliCommands({ binDir: winBin, entries: [{ name: "craft-verify", targetPath: script }], platform: "win32" });
    assert.equal(win.installed[0]!.mode, "cmd_shim");
    assert.equal(existsSync(join(winBin, "craft-verify.cmd")), true);
    assert.match(readFileSync(join(winBin, "craft-verify.cmd"), "utf8"), /node "/);
    assert.match(win.pathHint, /user PATH/);

    // Invalid name & missing target rejected
    assert.throws(() => installCliCommands({ binDir: posixBin, entries: [{ name: "../bad", targetPath: script }] }), /invalid CLI command name/);
    assert.throws(() => installCliCommands({ binDir: posixBin, entries: [{ name: "craft-x", targetPath: join(root, "missing.mjs") }] }), /does not exist/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
