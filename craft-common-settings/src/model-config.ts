/**
 * The model entry every Craft runtime stores in settings.json.
 *
 * It is one shape, not one copy per runtime: Craft, the learning worker and
 * craft-eval all read the same file, so a model added once must parse the same
 * way everywhere. Credentials are never part of it - only the name of the
 * environment variable that holds the key.
 */
import { isLoopbackBaseUrl, normalizeModelPricing, type ModelProtocol, type ModelPricing } from "craft-common-base/model-compat";

export type { ModelPricing };
export { normalizeModelPricing };

export interface CraftModelConfig {
  id: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  supportsTools: boolean;
  pricing?: ModelPricing;
  /** Literal credential from a local settings file, loopback providers only. */
  apiKey?: string;
}

function text(value: unknown, name: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function httpUrl(value: unknown, name: string, fallback: string): string {
  if (value === undefined) return fallback;
  const raw = text(value, name, fallback);
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error(`${name} must be a valid HTTP(S) URL`); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${name} must be http or https`);
  return raw.replace(/\/+$/u, "");
}

/** Parse the `models` array of settings.json. Unknown fields are dropped. */
export function normalizeModelConfigs(value: unknown): CraftModelConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("models must be an array");
  const seen = new Set<string>();
  return value.map(function (item, index) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`models[${index}] must be an object`);
    const entry = item as Record<string, unknown>;
    const id = text(entry.id, `models[${index}].id`, `model-${index}`);
    if (seen.has(id)) throw new Error(`Duplicate model id: ${id}`);
    seen.add(id);
    const protocol = text(entry.protocol, `models[${index}].protocol`, "openai-compatible");
    if (protocol !== "openai-compatible" && protocol !== "anthropic") throw new Error(`models[${index}].protocol must be openai-compatible or anthropic`);
    const supportsTools = entry.supportsTools === undefined ? true : Boolean(entry.supportsTools);
    const baseUrl = httpUrl(entry.baseUrl, `models[${index}].baseUrl`, "https://api.openai.com/v1");
    const apiKey = entry.apiKey === undefined ? undefined : text(entry.apiKey, `models[${index}].apiKey`, "");
    // A literal key may be persisted only for a loopback gateway. Anything
    // reachable over the network must keep its credential in the environment.
    if (apiKey !== undefined && !isLoopbackBaseUrl(baseUrl)) throw new Error(`models[${index}].apiKey is only allowed for a loopback baseUrl; use apiKeyEnv instead`);
    return {
      id,
      name: text(entry.name, `models[${index}].name`, id),
      protocol: protocol as ModelProtocol,
      baseUrl,
      model: text(entry.model, `models[${index}].model`, "gpt-4o-mini"),
      apiKeyEnv: text(entry.apiKeyEnv, `models[${index}].apiKeyEnv`, "CRAFT_API_KEY"),
      supportsTools,
      ...(entry.pricing === undefined ? {} : { pricing: normalizeModelPricing(entry.pricing) }),
      ...(apiKey === undefined ? {} : { apiKey }),
    };
  });
}
