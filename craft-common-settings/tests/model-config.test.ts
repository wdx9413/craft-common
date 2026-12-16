import assert from "node:assert/strict";
import test from "node:test";
import { normalizeModelConfigs, normalizeModelPricing } from "../src/model-config.ts";

test("model entries keep only the declared schema and never a credential value", () => {
  const models = normalizeModelConfigs([{ id: "magpie", name: "Magpie", protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:3425/v1/", model: "group/free", apiKeyEnv: "MAGPIE_API_KEY", supportsTools: true,
    credential: "must-not-survive" }]);
  assert.deepEqual(models, [{ id: "magpie", name: "Magpie", protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:3425/v1", model: "group/free", apiKeyEnv: "MAGPIE_API_KEY", supportsTools: true }]);
});

test("model entries fail closed on duplicates and malformed fields", () => {
  assert.deepEqual(normalizeModelConfigs(undefined), []);
  assert.throws(() => normalizeModelConfigs("nope"), /models must be an array/u);
  assert.throws(() => normalizeModelConfigs([{ id: "a" }, { id: "a" }]), /Duplicate model id/u);
  assert.throws(() => normalizeModelConfigs([{ protocol: "grpc" }]), /protocol must be/u);
  assert.throws(() => normalizeModelConfigs([{ baseUrl: "not a url" }]), /valid HTTP/u);
  assert.throws(() => normalizeModelConfigs([{ baseUrl: "ftp://example.test" }]), /http or https/u);
});

test("a literal key is accepted only for a loopback gateway", () => {
  const local = normalizeModelConfigs([{ id: "magpie", baseUrl: "http://127.0.0.1:3425/v1", apiKey: "magpie" }])[0]!;
  assert.equal(local.apiKey, "magpie");
  assert.equal(normalizeModelConfigs([{ id: "loop", baseUrl: "http://localhost:1234/v1", apiKey: "x" }])[0]!.apiKey, "x");
  assert.throws(() => normalizeModelConfigs([{ id: "remote", baseUrl: "https://api.example.com/v1", apiKey: "sk-real" }]),
    /loopback baseUrl/u);
  assert.equal(normalizeModelConfigs([{ id: "env-only", baseUrl: "https://api.example.com/v1", apiKeyEnv: "REMOTE_KEY" }])[0]!.apiKey, undefined);
});

test("pricing is optional but a declared price must be complete", () => {
  assert.equal(normalizeModelPricing(undefined), undefined);
  assert.deepEqual(normalizeModelPricing({ version: "v1", input_usd_per_million: 1, output_usd_per_million: 2 }),
    { version: "v1", input_usd_per_million: 1, output_usd_per_million: 2 });
  assert.throws(() => normalizeModelPricing({ input_usd_per_million: 1, output_usd_per_million: 2 }), /version is required/u);
  assert.throws(() => normalizeModelPricing({ version: "v1", input_usd_per_million: -1, output_usd_per_million: 2 }), /non-negative/u);
});
