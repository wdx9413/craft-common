import assert from "node:assert/strict";
import test from "node:test";
import { capOutputLines, formatBoundedList, formatFullLogPointer, formatPipeLine, formatVerifyPass } from "../src/compact-output.ts";

test("formatPipeLine normalizes whitespace into compact pipe record", () => {
  assert.equal(
    formatPipeLine(" src/Order.java:42-88 ", " method ", "public  Resp\n create(Req req)"),
    "src/Order.java:42-88 | method | public Resp create(Req req)",
  );
});

test("formatBoundedList preserves small lists and aggregates directories when truncated", () => {
  const small = formatBoundedList([
    { path: "root.ts", line: "root.ts:1 | fn | a()" },
    { path: "order/a.ts", line: "order/a.ts:2 | fn | b()" },
  ]);
  assert.equal(small.truncated, false);
  assert.equal(small.summary, null);
  assert.equal(small.lines.length, 2);

  const items = [
    ...Array.from({ length: 12 }, (_, i) => ({ path: `order/f${i}.java`, line: `order/f${i}.java:${i} | call | x` })),
    ...Array.from({ length: 6 }, (_, i) => ({ path: `pay/p${i}.java`, line: `pay/p${i}.java:${i} | call | x` })),
    { path: "root.java", line: "root.java:1 | call | x" },
    { path: "alpha/z.java", line: "alpha/z.java:1 | call | x" },
    { path: "beta/z.java", line: "beta/z.java:1 | call | x" },
  ];
  const res = formatBoundedList(items, { maxItems: 15, dirDepth: 1 });
  assert.equal(res.truncated, true);
  assert.equal(res.total, 21);
  assert.equal(res.lines.length, 16);
  assert.equal(res.summary, "共 21 处：order/ (12), pay/ (6), ./ (1), alpha/ (1), beta/ (1)");
});

test("formatVerifyPass, formatFullLogPointer, and capOutputLines enforce concise bounds", () => {
  assert.equal(formatVerifyPass("12 passed", 850), "PASS | 12 passed (0.85s)");
  assert.equal(formatVerifyPass("40 passed", 12_340), "PASS | 40 passed (12.3s)");
  assert.equal(formatFullLogPointer(".craft/tmp/verify.log", 482), "full_log: .craft/tmp/verify.log (482 lines)");
  assert.deepEqual(capOutputLines(["a", "b"], 5), ["a", "b"]);
  assert.deepEqual(capOutputLines(["a", "b", "c", "d"], 3), ["a", "b", "... truncated 2 lines (limit 3)"]);
});
