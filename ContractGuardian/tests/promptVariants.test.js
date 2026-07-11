import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PROMPT_A, PROMPT_B, PROMPT_C, getPrompt } from "../src/llm/promptVariants.js";

describe("promptVariants", () => {
  test("PROMPT_A와 PROMPT_B는 서로 다른 내용이다", () => {
    assert.notEqual(PROMPT_A, PROMPT_B);
  });

  test("PROMPT_C는 PROMPT_A에 Few-shot 예시가 추가된 상위 확장이다", () => {
    assert.ok(PROMPT_C.includes(PROMPT_A));
    assert.match(PROMPT_C, /실제 판단 예시/);
    assert.ok(PROMPT_C.length > PROMPT_A.length);
  });

  test("getPrompt('C')는 PROMPT_C를 반환한다", () => {
    assert.equal(getPrompt("C"), PROMPT_C);
  });

  test("PROMPT_A에는 안전조건 판단 지침이 포함되어 있다", () => {
    assert.match(PROMPT_A, /안전.*조건/);
  });

  test("PROMPT_B에는 안전조건 판단 지침이 제거되어 있다 (대조군)", () => {
    assert.doesNotMatch(PROMPT_B, /과잉 판단하지 마라/);
  });

  test("getPrompt('B')는 PROMPT_B를 반환한다", () => {
    assert.equal(getPrompt("B"), PROMPT_B);
  });

  test("getPrompt('A') 또는 미지정 값은 PROMPT_A를 반환한다 (기본값)", () => {
    assert.equal(getPrompt("A"), PROMPT_A);
    assert.equal(getPrompt(undefined), PROMPT_A);
    assert.equal(getPrompt("존재하지않는변형"), PROMPT_A);
  });

  test("두 프롬프트 모두 동일한 JSON 응답 스키마를 요구한다", () => {
    for (const prompt of [PROMPT_A, PROMPT_B]) {
      assert.match(prompt, /"risk"/);
      assert.match(prompt, /"primaryBasisId"/);
    }
  });
});
