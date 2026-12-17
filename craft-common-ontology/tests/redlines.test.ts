import assert from "node:assert/strict";
import test from "node:test";
import { checkWriteRedlines, isStaticCodeFact, isTransientFlake, isUnverifiedSpeculation, validateThreeSectionNote } from "../src/redlines.ts";

test("redline detectors reject static facts, transient flakes, unverified guesses, and secrets", () => {
  assert.equal(isStaticCodeFact(""), false);
  assert.equal(isStaticCodeFact("表 orders 包含 id、user_id 字段"), true);
  assert.equal(isStaticCodeFact("class OrderServiceImpl implements OrderService"), true);
  assert.equal(isStaticCodeFact("接口路径是 POST /api/v1/orders"), true);
  assert.equal(isStaticCodeFact("本项目采用 Spring Boot 和 MySQL"), true);
  // Real quirk/constraint about Spring is allowed
  assert.equal(isStaticCodeFact("本项目采用 Spring 事务时必须避免同类内部自调用导致 @Transactional 失效"), false);

  assert.equal(isTransientFlake("调用上游报 ETIMEDOUT 偶发超时"), true);
  assert.equal(isTransientFlake("503 Service Unavailable during deploy"), true);
  assert.equal(isTransientFlake("mvn test 在 JDK21 需加 --add-opens"), false);

  assert.equal(isUnverifiedSpeculation("可能是线程池满了导致报错", false), true);
  assert.equal(isUnverifiedSpeculation("maybe cache ttl expired", false), true);
  assert.equal(isUnverifiedSpeculation("可能是线程池满了导致报错", true), false);
});

test("validateThreeSectionNote and checkWriteRedlines enforce all four redlines", () => {
  const valid = checkWriteRedlines({
    text: "",
    verified: true,
    sections: {
      conclusion: "在 macOS ARM64 跑旧版容器测试需设置 DOCKER_DEFAULT_PLATFORM=linux/amd64",
      boundary: "仅 Apple Silicon 本机运行集成测试时",
      verification: "craft-verify 集成测试 12/12 PASS",
    },
  });
  assert.equal(valid.allowed, true);
  assert.match(valid.formattedBody, /^做法结论：/);

  // Missing section
  const missingSec = checkWriteRedlines({
    text: "",
    verified: true,
    sections: { conclusion: "x", boundary: "", verification: "y" },
  });
  assert.equal(missingSec.allowed, false);
  assert.equal(missingSec.violations[0]?.code, "missing_three_sections");

  // Missing sections when required
  const reqSec = checkWriteRedlines({ text: "有效做法结论", verified: true, requireThreeSections: true });
  assert.equal(reqSec.allowed, false);
  assert.equal(reqSec.violations[0]?.code, "missing_three_sections");

  // Exceeds 300 chars in sections
  const longSec = checkWriteRedlines({
    text: "",
    verified: true,
    sections: { conclusion: "甲".repeat(280), boundary: "乙".repeat(20), verification: "丙".repeat(20) },
  });
  assert.equal(longSec.allowed, false);
  assert.equal(longSec.violations[0]?.code, "length_exceeded");

  // Unreadable filler in sections
  const fillerSec = checkWriteRedlines({
    text: "",
    verified: true,
    sections: { conclusion: "待补充", boundary: "本地", verification: "通过" },
  });
  assert.equal(fillerSec.allowed, false);
  assert.equal(fillerSec.violations[0]?.code, "unreadable_text");

  // Plain text path: unreadable + >300 chars + secret + static + flake + speculation
  const plainBad = checkWriteRedlines({
    text: " ",
    verified: false,
  });
  assert.equal(plainBad.violations.some(v => v.code === "unreadable_text"), true);

  const longPlain = checkWriteRedlines({
    text: "测试".repeat(160),
    verified: true,
  });
  assert.equal(longPlain.violations.some(v => v.code === "length_exceeded"), true);

  const multiBad = checkWriteRedlines({
    text: "可能 api_key=secret123456 导致 ETIMEDOUT 且 表 user 包含 name 字段",
    verified: false,
  });
  assert.equal(multiBad.violations.some(v => v.code === "secret_detected"), true);
  assert.equal(multiBad.violations.some(v => v.code === "transient_flake"), true);
  assert.equal(multiBad.violations.some(v => v.code === "unverified_speculation"), true);

  const staticOnly = checkWriteRedlines({ text: "表 orders 字段为 id", verified: true });
  assert.equal(staticOnly.violations.some(v => v.code === "static_code_fact"), true);

  // Three-section static tech-stack note must not bypass redline via "做法结论：" prefix or boundary wording
  const threeSecStatic = checkWriteRedlines({
    text: "本项目使用 React",
    verified: true,
    sections: { conclusion: "本项目使用 React", boundary: "前端报错排查范围", verification: "查看 package.json" },
  });
  assert.equal(threeSecStatic.allowed, false);
  assert.equal(threeSecStatic.violations.some(v => v.code === "static_code_fact"), true);
  assert.equal(isStaticCodeFact("做法结论：本项目使用 React\n触发边界：前端\n验证方式：查看 package.json"), true);

  // Static summary with non-static conclusion is still caught via input.text
  const staticSummary = checkWriteRedlines({
    text: "本项目采用 FastAPI",
    verified: true,
    sections: { conclusion: "保持统一服务入口", boundary: "API 层", verification: "smoke test PASS" },
  });
  assert.equal(staticSummary.allowed, false);
  assert.equal(staticSummary.violations.some(v => v.code === "static_code_fact"), true);

  assert.throws(() => validateThreeSectionNote({ conclusion: "", boundary: "b", verification: "c" }), /3 non-empty sections/);
});
