#!/usr/bin/env node
/**
 * Runs every workspace package's own `test` script and reports one result per
 * package.
 *
 * Why a runner instead of `pnpm -r run test`: pnpm is not on PATH here, and
 * `corepack pnpm` refuses to run any script without first doing a dependency
 * install that the offline registry cannot satisfy. Reading `scripts.test` from
 * each package manifest also keeps each package's own gate intact (for example
 * craft-common-ontology's 100% line/function/branch thresholds) instead of
 * flattening four packages into one command.
 *
 * A package with no `test` script, a package whose run reports zero tests, and
 * a failing test all exit non-zero. Silently skipping a package is exactly the
 * "unfalsifiable dead file" this gate exists to prevent.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** Reads the `packages:` list from pnpm-workspace.yaml without a YAML dependency. */
function workspacePackages() {
  const manifestPath = join(root, "pnpm-workspace.yaml");
  if (!existsSync(manifestPath)) throw new Error(`missing ${manifestPath}`);
  const lines = readFileSync(manifestPath, "utf8").split(/\r?\n/u);
  const start = lines.findIndex((line) => /^packages:\s*$/u.test(line));
  if (start < 0) throw new Error("pnpm-workspace.yaml has no top-level packages: list");
  const packages = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s+-\s+(\S+)\s*$/u.exec(line);
    if (!match) break;
    packages.push(match[1]);
  }
  if (packages.length === 0) throw new Error("pnpm-workspace.yaml packages: list is empty");
  return packages;
}

/** Node's test reporter prints `ℹ tests 94` (or `# tests 94` under TAP). */
function parseCount(output, label) {
  const match = new RegExp(`^[\\u2139#] ${label} (\\d+)$`, "mu").exec(output);
  return match ? Number(match[1]) : null;
}

const packages = workspacePackages();
const results = [];
let failed = 0;
const record = (entry) => {
  results.push(entry);
  if (!entry.ok) failed += 1;
};

for (const name of packages) {
  const directory = join(root, name);
  const manifestPath = join(directory, "package.json");
  if (!existsSync(manifestPath)) {
    console.error(`FAIL ${name}: package directory or manifest is missing`);
    record({ name, ok: false, reason: "package directory or manifest is missing", status: 1, tests: null, pass: null, fail: null, skipped: null });
    continue;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const script = manifest.scripts?.test;
  if (typeof script !== "string" || script.trim() === "") {
    console.error(`FAIL ${name}: package.json has no test script; the suite would never run`);
    record({ name, ok: false, reason: "no test script", status: 1, tests: null, pass: null, fail: null, skipped: null });
    continue;
  }

  console.log(`\n=== ${name}: ${script}`);
  // Prefer the node that is running this script so a machine without node on
  // PATH still runs the package's own command.
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const env = { ...process.env, [pathKey]: `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${process.env[pathKey] ?? ""}` };
  const run = spawnSync(script, { cwd: directory, shell: true, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw run.error;
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  process.stdout.write(output);

  const tests = parseCount(output, "tests");
  const status = run.status ?? 1;
  // A run that reports no tests proves nothing: the glob may have stopped
  // matching, which is the failure mode this gate was added to catch.
  const reason = status !== 0 ? `exit ${status}` : tests === null ? "no test summary" : tests === 0 ? "zero tests" : null;
  if (reason) console.error(`FAIL ${name}: ${reason}`);
  record({
    name,
    ok: reason === null,
    reason,
    status,
    tests,
    pass: parseCount(output, "pass"),
    fail: parseCount(output, "fail"),
    skipped: parseCount(output, "skipped"),
  });
}

console.log("\n--- package test summary ---");
for (const result of results) {
  const counts = result.tests === null ? "no summary" : `tests=${result.tests} pass=${result.pass} fail=${result.fail} skipped=${result.skipped}`;
  console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name}: ${counts}${result.reason ? ` (${result.reason})` : ""}`);
}
if (failed > 0) {
  console.error(`\n${failed}/${results.length} package test suite(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`\n${results.length}/${results.length} package test suites passed`);
}
