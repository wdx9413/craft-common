import assert from "node:assert/strict";
import test from "node:test";
import type { ProductDescriptor } from "../src/product-descriptor.ts";

test("a ProductDescriptor names one product and the delivery facts a release table derives from it", () => {
  const descriptor: ProductDescriptor = {
    name: "craft-context",
    surface: "component-context-agent",
    hookMember: "context",
    category: "Developer Tools",
    external_marketplace: true,
  };
  assert.equal(descriptor.name, "craft-context");
  assert.equal(descriptor.surface, "component-context-agent");
  assert.equal(descriptor.hookMember, "context");
  assert.equal(descriptor.category, "Developer Tools");
  assert.equal(descriptor.external_marketplace, true);
  // The optional fields describe a product that is not an external bundle and
  // not a hook-bearing member; they stay absent rather than defaulting.
  assert.equal(descriptor.source_only, undefined);
  assert.equal(descriptor.version, undefined);
});

test("a source-only product declares itself as one", () => {
  const descriptor: ProductDescriptor = {
    name: "craft-super-code",
    surface: "skill-pack",
    category: "Developer Tools",
    external_marketplace: true,
    source_only: true,
  };
  assert.equal(descriptor.source_only, true);
});
