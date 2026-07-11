import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isMentionedInReasoning, normalizeRisk, ALLOWED_RISK_LEVELS } from "../src/guardrails/guardrail.js";

describe("isMentionedInReasoning", () => {
  const doc = {
    name: "개인정보 처리위탁 필수 기재사항",
    keywords: ["개인정보", "위탁", "처리방침"],
  };

  test("판단 이유에 관련 키워드가 없으면 false (가드레일 차단 대상)", () => {
    const reasoning = "손해배상 상한을 초과하여 위험합니다.";
    assert.equal(isMentionedInReasoning(doc, reasoning), false);
  });

  test("판단 이유에 키워드가 실제로 등장하면 true (가드레일 통과)", () => {
    const reasoning = "개인정보 위탁 처리방침 미기재로 위험합니다.";
    assert.equal(isMentionedInReasoning(doc, reasoning), true);
  });

  test("문서 이름 자체가 언급되어도 true", () => {
    const reasoning = "개인정보 처리위탁 필수 기재사항에 따라 판단함";
    assert.equal(isMentionedInReasoning(doc, reasoning), true);
  });

  test("reasoningText가 비어있으면 false", () => {
    assert.equal(isMentionedInReasoning(doc, ""), false);
    assert.equal(isMentionedInReasoning(doc, null), false);
  });
});

describe("normalizeRisk (출력 가드레일: risk 값 화이트리스트 검증)", () => {
  test("허용된 값('위험'/'주의'/'안전')은 그대로 통과하고 riskNormalized=false", () => {
    for (const level of ALLOWED_RISK_LEVELS) {
      const result = normalizeRisk({ risk: level, reason: "테스트" });
      assert.equal(result.risk, level);
      assert.equal(result.riskNormalized, false);
      assert.equal(result.reason, "테스트"); // reason 변형 없음
    }
  });

  test("미정의 값('매우 위험')은 '주의'로 보정되고 보정 사실이 기록된다", () => {
    const result = normalizeRisk({ risk: "매우 위험", reason: "무제한 배상 조항" });
    assert.equal(result.risk, "주의");
    assert.equal(result.riskNormalized, true);
    assert.ok(result.reason.includes("매우 위험")); // 원래 값이 보존되어 추적 가능
    assert.ok(result.reason.includes("무제한 배상 조항")); // 원래 이유도 보존
  });

  test("영문 값('danger')도 화이트리스트에 없으므로 보정된다", () => {
    const result = normalizeRisk({ risk: "danger", reason: "" });
    assert.equal(result.risk, "주의");
    assert.equal(result.riskNormalized, true);
  });

  test("risk 필드 누락 시에도 안전하게 '주의'로 보정된다", () => {
    const result = normalizeRisk({ reason: "필드 누락 케이스" });
    assert.equal(result.risk, "주의");
    assert.equal(result.riskNormalized, true);
    assert.ok(result.reason.includes("(없음)"));
  });

  test("null/undefined 입력에도 예외 없이 '주의' 객체를 반환한다", () => {
    const result = normalizeRisk(null);
    assert.equal(result.risk, "주의");
    assert.equal(result.riskNormalized, true);
  });
});
