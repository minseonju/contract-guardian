import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createPseudonymizer, pseudonymize } from "../src/guardrails/pseudonymizer.js";

describe("pseudonymizer (기밀정보 가역 가명화)", () => {
  test("회사명·금액이 플레이스홀더로 치환된다", () => {
    const { text, found } = pseudonymize(
      "주식회사 한빛테크는 위약금으로 5,000만원을 지급한다."
    );
    assert.equal(found, true);
    assert.ok(!text.includes("한빛테크"));
    assert.ok(!text.includes("5,000만원"));
    assert.ok(text.includes("[회사-1]"));
    assert.ok(text.includes("[금액-1]"));
  });

  test("판정에 필요한 비율(%)과 기간은 치환되지 않는다", () => {
    const { text } = pseudonymize("을의 손해배상 책임은 계약금액의 150%를 한도로 하며, 30일 전 서면 통지한다.");
    assert.ok(text.includes("150%"));
    assert.ok(text.includes("30일"));
  });

  test("동일 원문은 텍스트 전체에서 동일 플레이스홀더로 일관 치환된다", () => {
    const p = createPseudonymizer();
    const a = p.apply("주식회사 한빛테크가 발주하고");
    const b = p.apply("주식회사 한빛테크가 수령한다");
    const placeA = a.match(/\[회사-\d+\]/)[0];
    const placeB = b.match(/\[회사-\d+\]/)[0];
    assert.equal(placeA, placeB); // 여러 apply 호출에 걸쳐 매핑 공유
  });

  test("restore로 원문이 정확히 복원된다 (round-trip)", () => {
    const p = createPseudonymizer();
    const masked = p.apply("(주)미래물산은 대금 3억 원을 계좌 110-2345-678901로 지급한다.");
    assert.ok(!masked.includes("미래물산"));
    const llmStyleAnswer = `해당 조항에서 ${masked.match(/\[회사-\d+\]/)[0]}의 지급 의무는 명확합니다.`;
    const restored = p.restore(llmStyleAnswer);
    assert.ok(restored.includes("(주)미래물산"));
  });

  test("사업자등록번호가 치환된다", () => {
    const { text } = pseudonymize("사업자등록번호 123-45-67890");
    assert.ok(!text.includes("123-45-67890"));
    assert.ok(text.includes("[사업자번호-1]"));
  });

  test("날짜(YYYY-MM-DD)는 계좌번호로 오탐되지 않는다", () => {
    const { text, found } = pseudonymize("본 계약은 2026-01-15부터 효력이 발생한다.");
    assert.ok(text.includes("2026-01-15"));
    assert.equal(found, false);
  });

  test("restoreFields는 지정 필드만 복원하고 나머지는 유지한다", () => {
    const p = createPseudonymizer();
    p.apply("주식회사 한빛테크");
    const placeholder = p.mapping[0].placeholder;
    const obj = { reason: `${placeholder}의 책임`, risk: "위험" };
    const out = p.restoreFields(obj, ["reason"]);
    assert.ok(out.reason.includes("한빛테크"));
    assert.equal(out.risk, "위험");
  });

  test("summary()는 원문을 노출하지 않고 유형·건수만 반환한다", () => {
    const p = createPseudonymizer();
    p.apply("주식회사 한빛테크에 1,000만원 지급");
    const s = p.summary();
    assert.ok(s.every((e) => !JSON.stringify(e).includes("한빛테크")));
    assert.ok(s.some((e) => e.type === "회사명" && e.count === 1));
  });
});
