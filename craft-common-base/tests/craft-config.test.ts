import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadCraftConfig, parseSimpleYaml } from "../src/craft-config.ts";

test("parseSimpleYaml handles nested objects, lists, scalars, comments and quotes", () => {
  const parsed = parseSimpleYaml(`
# top comment
verify:
  build: "mvn test-compile" # inline comment
  test: 'pnpm test -- "unit"'
  timeoutMs: 60000
  antiGaming: true
  dryRun: false
  emptyVal: null
  emptyInline: []
  inlineArr: ["a,b", 'c', 42]
  all:
    - pnpm lint
    - pnpm test
codebase:
  exclude:
    - dist
    - node_modules
  lsp:
    java:
      command: jdtls
      args: ["-data", "/tmp/jdtls"]
      idle_timeout_ms: 600000
      query_timeout_ms: 3000
    invalid:
      args: ["--noop"]
`);
  assert.equal((parsed.verify as Record<string, unknown>).build, "mvn test-compile");
  assert.equal((parsed.verify as Record<string, unknown>).timeoutMs, 60000);
  assert.equal((parsed.verify as Record<string, unknown>).antiGaming, true);
  assert.equal((parsed.verify as Record<string, unknown>).dryRun, false);
  assert.equal((parsed.verify as Record<string, unknown>).emptyVal, null);
  assert.deepEqual((parsed.verify as Record<string, unknown>).emptyInline, []);
  assert.deepEqual((parsed.verify as Record<string, unknown>).inlineArr, ["a,b", "c", 42]);
  assert.deepEqual((parsed.verify as Record<string, unknown>).all, ["pnpm lint", "pnpm test"]);
});

test("parseSimpleYaml rejects malformed lines, top-level list and mapping inside list", () => {
  assert.throws(() => parseSimpleYaml("- orphan"), /unexpected YAML list item/);
  assert.throws(() => parseSimpleYaml("badline"), /invalid YAML entry/);
  assert.throws(() => parseSimpleYaml("list:\n  - a\n  key: b"), /unexpected YAML mapping inside list/);
  // Also cover converting an empty section object into an array when list item indents deeper
  const converted = parseSimpleYaml("items:\n  - one\n  - two\n");
  assert.deepEqual(converted.items, ["one", "two"]);
  // Escaped quote inside double quotes
  const escaped = parseSimpleYaml('msg: "say \\"hi\\""\n');
  assert.equal(escaped.msg, 'say "hi"');
});

test("loadCraftConfig reads .craft/config.yaml, .json and returns defaults when missing", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-cfg-"));
  try {
    const empty = loadCraftConfig(root);
    assert.equal(empty.sourcePath, null);
    assert.deepEqual(empty.verify, {});

    mkdirSync(join(root, ".craft"), { recursive: true });
    writeFileSync(join(root, ".craft", "config.yaml"), `
verify:
  build: mvn compile
  lint: mvn checkstyle:check
  typecheck: tsc --noEmit
  test: mvn test
  all:
    - mvn compile
    - mvn test
  timeout_ms: 90000
  max_log_lines: 35
  anti_gaming: false
  circuit_breaker_limit: 3
codebase:
  exclude: [target, build]
  max_impact_items: 18
  lsp:
    java:
      command: jdtls
      args: ["--stdio"]
      idleTimeoutMs: 600000
      queryTimeoutMs: 3000
    go:
      command: gopls
    broken:
      args: ["--missing-cmd"]
context:
  max_items: 3
  max_chars: 900
  global_dir: ~/.craft-context
  stale_fail_threshold: 2
review:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  api_key_env: DEEPSEEK_API_KEY
  protocol: openai-compatible
  max_diff_bytes: 32000
`, "utf8");
    const cfg = loadCraftConfig(root);
    assert.equal(cfg.sourcePath, join(root, ".craft", "config.yaml"));
    assert.equal(cfg.verify.build, "mvn compile");
    assert.equal(cfg.verify.lint, "mvn checkstyle:check");
    assert.equal(cfg.verify.typecheck, "tsc --noEmit");
    assert.equal(cfg.verify.test, "mvn test");
    assert.deepEqual(cfg.verify.all, ["mvn compile", "mvn test"]);
    assert.equal(cfg.verify.timeoutMs, 90000);
    assert.equal(cfg.verify.maxLogLines, 35);
    assert.equal(cfg.verify.antiGaming, false);
    assert.equal(cfg.verify.circuitBreakerLimit, 3);
    assert.deepEqual(cfg.codebase.exclude, ["target", "build"]);
    assert.equal(cfg.codebase.maxImpactItems, 18);
    assert.equal(cfg.codebase.lsp?.java?.command, "jdtls");
    assert.equal(cfg.codebase.lsp?.go?.command, "gopls");
    assert.equal(cfg.codebase.lsp?.broken, undefined);
    assert.equal(cfg.context.maxItems, 3);
    assert.equal(cfg.context.maxChars, 900);
    assert.equal(cfg.context.globalDir, "~/.craft-context");
    assert.equal(cfg.context.staleFailThreshold, 2);
    assert.equal(cfg.review.provider, "deepseek");
    assert.equal(cfg.review.protocol, "openai-compatible");
    assert.equal(cfg.review.maxDiffBytes, 32000);

    // Test JSON fallback when yaml is removed
    rmSync(join(root, ".craft", "config.yaml"));
    writeFileSync(join(root, ".craft", "config.json"), JSON.stringify({
      review: { protocol: "anthropic", model: "claude-sonnet", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", maxDiffBytes: 16000 },
      verify: { timeoutMs: -5, maxLogLines: 30, antiGaming: true, circuitBreakerLimit: 3, all: ["", "   "] },
      codebase: { maxImpactItems: 15, lsp: { empty: {} } },
      context: { maxItems: 2, maxChars: 600, globalDir: "/tmp/ctx", staleFailThreshold: 2 },
    }), "utf8");
    const jsonCfg = loadCraftConfig(root);
    assert.equal(jsonCfg.sourcePath, join(root, ".craft", "config.json"));
    assert.equal(jsonCfg.review.protocol, "anthropic");
    assert.equal(jsonCfg.verify.timeoutMs, undefined);
    assert.equal(jsonCfg.verify.maxLogLines, 30);
    assert.equal(jsonCfg.verify.antiGaming, true);
    assert.equal(jsonCfg.verify.circuitBreakerLimit, 3);
    assert.equal(jsonCfg.verify.all, undefined);
    assert.equal(jsonCfg.codebase.maxImpactItems, 15);
    assert.equal(jsonCfg.codebase.lsp, undefined);
    assert.equal(jsonCfg.context.maxItems, 2);
    assert.equal(jsonCfg.context.maxChars, 600);
    assert.equal(jsonCfg.context.globalDir, "/tmp/ctx");
    assert.equal(jsonCfg.context.staleFailThreshold, 2);
    // Cover trailing empty section at EOF & empty scalar
    const trailing = parseSimpleYaml("emptyKey:\n");
    assert.deepEqual(trailing.emptyKey, {});
    const tilde = parseSimpleYaml("a: ~\nb: 'x#y' # comment\nc: [1, ]\n");
    assert.equal(tilde.a, null);
    assert.equal(tilde.b, "x#y");
    assert.deepEqual(tilde.c, [1, null]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
