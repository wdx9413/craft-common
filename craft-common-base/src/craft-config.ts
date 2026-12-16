import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface CraftVerifyConfig {
  readonly build?: string;
  readonly lint?: string;
  readonly typecheck?: string;
  readonly test?: string;
  readonly all?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxLogLines?: number;
  readonly antiGaming?: boolean;
  readonly circuitBreakerLimit?: number;
}

export interface CraftLspServerConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly idleTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
}

export interface CraftCodebaseConfig {
  readonly exclude?: readonly string[];
  readonly maxImpactItems?: number;
  readonly lsp?: Readonly<Record<string, CraftLspServerConfig>>;
}

export interface CraftContextConfig {
  readonly maxItems?: number;
  readonly maxChars?: number;
  readonly globalDir?: string;
  readonly staleFailThreshold?: number;
}

export interface CraftReviewConfig {
  readonly provider?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
  readonly protocol?: "openai-compatible" | "anthropic";
  readonly maxDiffBytes?: number;
}

export interface CraftConfig {
  readonly sourcePath: string | null;
  readonly verify: CraftVerifyConfig;
  readonly codebase: CraftCodebaseConfig;
  readonly context: CraftContextConfig;
  readonly review: CraftReviewConfig;
}

type YamlValue = string | number | boolean | null | YamlValue[] | YamlObject;
type YamlObject = { [key: string]: YamlValue };

function stripInlineComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < raw.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/u.test(raw[i - 1]!))) return raw.slice(0, i).trimEnd();
  }
  return raw.trimEnd();
}

function parseScalar(raw: string): YamlValue {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith("\"") ? inner.replace(/\\(["\\])/gu, "$1") : inner;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const body = trimmed.slice(1, -1).trim();
    if (!body) return [];
    const parts: string[] = [];
    let current = "";
    let quote: string | null = null;
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (quote) {
        current += ch;
        if (ch === quote && body[i - 1] !== "\\") quote = null;
        continue;
      }
      if (ch === "\"" || ch === "'") { quote = ch; current += ch; continue; }
      if (ch === ",") { parts.push(current); current = ""; continue; }
      current += ch;
    }
    parts.push(current);
    return parts.map(parseScalar);
  }
  return trimmed;
}

/** Parse a clean subset of YAML (nested maps, block/inline lists, scalars, comments) without external dependencies. */
export function parseSimpleYaml(text: string): YamlObject {
  const lines = text.replace(/\r\n/gu, "\n").split("\n")
    .map(stripInlineComment)
    .filter(line => line.trim().length > 0 && !line.trim().startsWith("#"));
  const root: YamlObject = {};
  const stack: Array<{ indent: number; container: YamlObject | YamlValue[]; parentObj?: YamlObject; key?: string }> = [
    { indent: -1, container: root },
  ];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const top = stack[stack.length - 1]!;

    if (trimmed.startsWith("- ")) {
      if (!Array.isArray(top.container)) throw new Error(`unexpected YAML list item at line ${idx + 1}`);
      top.container.push(parseScalar(trimmed.slice(2)));
      continue;
    }

    const colon = trimmed.indexOf(":");
    if (colon <= 0) throw new Error(`invalid YAML entry at line ${idx + 1}: ${trimmed}`);
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1).trim();
    if (Array.isArray(top.container)) throw new Error(`unexpected YAML mapping inside list at line ${idx + 1}`);

    if (rest.length > 0) {
      top.container[key] = parseScalar(rest);
    } else {
      const next = lines[idx + 1];
      const nextTrimmed = next ? next.trim() : "";
      const nextIndent = next ? next.length - next.trimStart().length : -1;
      if (next && nextIndent > indent && nextTrimmed.startsWith("- ")) {
        const arr: YamlValue[] = [];
        top.container[key] = arr;
        stack.push({ indent, container: arr, parentObj: top.container, key });
      } else {
        const child: YamlObject = {};
        top.container[key] = child;
        stack.push({ indent, container: child, parentObj: top.container, key });
      }
    }
  }
  return root;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim());
  return items.length > 0 ? items : undefined;
}

function parseLspConfig(raw: unknown): Record<string, CraftLspServerConfig> | undefined {
  const obj = asObject(raw);
  const out: Record<string, CraftLspServerConfig> = {};
  for (const [lang, entry] of Object.entries(obj)) {
    const rec = asObject(entry);
    const command = asString(rec.command);
    if (!command) continue;
    const args = asStringArray(rec.args);
    const idleTimeoutMs = asPositiveInt(rec.idleTimeoutMs ?? rec.idle_timeout_ms);
    const queryTimeoutMs = asPositiveInt(rec.queryTimeoutMs ?? rec.query_timeout_ms);
    out[lang.toLowerCase()] = {
      command,
      ...(args ? { args } : {}),
      ...(idleTimeoutMs ? { idleTimeoutMs } : {}),
      ...(queryTimeoutMs ? { queryTimeoutMs } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeConfig(raw: Record<string, unknown>, sourcePath: string | null): CraftConfig {
  const v = asObject(raw.verify);
  const cb = asObject(raw.codebase);
  const ctx = asObject(raw.context);
  const rev = asObject(raw.review);
  const protocolRaw = asString(rev.protocol);
  const protocol = protocolRaw === "anthropic" || protocolRaw === "openai-compatible" ? protocolRaw : undefined;
  return {
    sourcePath,
    verify: {
      ...(asString(v.build) ? { build: asString(v.build) } : {}),
      ...(asString(v.lint) ? { lint: asString(v.lint) } : {}),
      ...(asString(v.typecheck) ? { typecheck: asString(v.typecheck) } : {}),
      ...(asString(v.test) ? { test: asString(v.test) } : {}),
      ...(asStringArray(v.all) ? { all: asStringArray(v.all) } : {}),
      ...(asPositiveInt(v.timeoutMs ?? v.timeout_ms) ? { timeoutMs: asPositiveInt(v.timeoutMs ?? v.timeout_ms) } : {}),
      ...(asPositiveInt(v.maxLogLines ?? v.max_log_lines) ? { maxLogLines: asPositiveInt(v.maxLogLines ?? v.max_log_lines) } : {}),
      ...(asBoolean(v.antiGaming ?? v.anti_gaming) !== undefined ? { antiGaming: asBoolean(v.antiGaming ?? v.anti_gaming) } : {}),
      ...(asPositiveInt(v.circuitBreakerLimit ?? v.circuit_breaker_limit) ? { circuitBreakerLimit: asPositiveInt(v.circuitBreakerLimit ?? v.circuit_breaker_limit) } : {}),
    },
    codebase: {
      ...(asStringArray(cb.exclude) ? { exclude: asStringArray(cb.exclude) } : {}),
      ...(asPositiveInt(cb.maxImpactItems ?? cb.max_impact_items) ? { maxImpactItems: asPositiveInt(cb.maxImpactItems ?? cb.max_impact_items) } : {}),
      ...(parseLspConfig(cb.lsp) ? { lsp: parseLspConfig(cb.lsp) } : {}),
    },
    context: {
      ...(asPositiveInt(ctx.maxItems ?? ctx.max_items) ? { maxItems: asPositiveInt(ctx.maxItems ?? ctx.max_items) } : {}),
      ...(asPositiveInt(ctx.maxChars ?? ctx.max_chars) ? { maxChars: asPositiveInt(ctx.maxChars ?? ctx.max_chars) } : {}),
      ...(asString(ctx.globalDir ?? ctx.global_dir) ? { globalDir: asString(ctx.globalDir ?? ctx.global_dir) } : {}),
      ...(asPositiveInt(ctx.staleFailThreshold ?? ctx.stale_fail_threshold) ? { staleFailThreshold: asPositiveInt(ctx.staleFailThreshold ?? ctx.stale_fail_threshold) } : {}),
    },
    review: {
      ...(asString(rev.provider) ? { provider: asString(rev.provider) } : {}),
      ...(asString(rev.model) ? { model: asString(rev.model) } : {}),
      ...(asString(rev.baseUrl ?? rev.base_url) ? { baseUrl: asString(rev.baseUrl ?? rev.base_url) } : {}),
      ...(asString(rev.apiKeyEnv ?? rev.api_key_env) ? { apiKeyEnv: asString(rev.apiKeyEnv ?? rev.api_key_env) } : {}),
      ...(protocol ? { protocol } : {}),
      ...(asPositiveInt(rev.maxDiffBytes ?? rev.max_diff_bytes) ? { maxDiffBytes: asPositiveInt(rev.maxDiffBytes ?? rev.max_diff_bytes) } : {}),
    },
  };
}

const CONFIG_CANDIDATES = [".craft/config.yaml", ".craft/config.yml", ".craft/config.json"] as const;

/** Load `.craft/config.yaml` (or `.yml`/`.json`) from `repoRoot`. Returns empty defaults if absent. */
export function loadCraftConfig(repoRoot: string): CraftConfig {
  for (const rel of CONFIG_CANDIDATES) {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) continue;
    const rawText = readFileSync(full, "utf8");
    const parsed = rel.endsWith(".json") ? JSON.parse(rawText) as Record<string, unknown> : parseSimpleYaml(rawText);
    return normalizeConfig(asObject(parsed), full);
  }
  return normalizeConfig({}, null);
}
