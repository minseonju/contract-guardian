import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { GUARDRAIL_ARCHITECTURE, printGuardrailSummary } from "../src/guardrails/guardrailArchitecture.js";

describe("GUARDRAIL_ARCHITECTURE", () => {
  test("표준 5단계(입력/계획추론/툴실행/출력/모니터링)가 모두 정의되어 있다", () => {
    const keys = Object.keys(GUARDRAIL_ARCHITECTURE);
    assert.equal(keys.length, 5);
    assert.ok(keys.some((k) => k.includes("입력")));
    assert.ok(keys.some((k) => k.includes("계획추론")));
    assert.ok(keys.some((k) => k.includes("툴실행")));
    assert.ok(keys.some((k) => k.includes("출력")));
    assert.ok(keys.some((k) => k.includes("모니터링")));
  });

  test("각 단계는 label, purpose, implementedBy를 모두 가진다", () => {
    for (const stage of Object.values(GUARDRAIL_ARCHITECTURE)) {
      assert.ok(stage.label);
      assert.ok(stage.purpose);
      assert.ok(Array.isArray(stage.implementedBy) && stage.implementedBy.length > 0);
    }
  });
});

describe("printGuardrailSummary", () => {
  test("모든 단계의 label이 요약 텍스트에 포함된다", () => {
    const summary = printGuardrailSummary();
    for (const stage of Object.values(GUARDRAIL_ARCHITECTURE)) {
      assert.ok(summary.includes(stage.label));
    }
  });
});
