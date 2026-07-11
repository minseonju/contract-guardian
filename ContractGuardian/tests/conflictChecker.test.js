// 조항 간 모순 탐지: 파서 검증 로직 테스트
// 실측 결함(자기 쌍 [8,8] 통과, 실행 간 중복 쌍)에 대한 회귀 방지.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConflictResponse, buildConflictCheckPrompt } from "../src/guardrails/conflictChecker.js";

const wrap = (conflicts) => JSON.stringify({ conflicts });

test("자기 자신과의 쌍([8,8])은 제거된다", () => {
  const raw = wrap([{ clauseIndexes: [8, 8], description: "제8조가 관행과 상충" }]);
  assert.equal(parseConflictResponse(raw).length, 0);
});

test("정상 쌍은 유지된다", () => {
  const raw = wrap([{ clauseIndexes: [5, 12], description: "해지 절차 상충" }]);
  const out = parseConflictResponse(raw);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].clauseIndexes, [5, 12]);
});

test("중복 인덱스가 섞인 쌍([3,3,7])은 고유 번호만 남긴다", () => {
  const raw = wrap([{ clauseIndexes: [3, 3, 7], description: "d" }]);
  const out = parseConflictResponse(raw);
  assert.deepEqual(out[0].clauseIndexes, [3, 7]);
});

test("같은 쌍의 순서 뒤집힌 중복 보고([5,12]와 [12,5])는 하나로 합쳐진다", () => {
  const raw = wrap([
    { clauseIndexes: [5, 12], description: "a" },
    { clauseIndexes: [12, 5], description: "b" },
  ]);
  assert.equal(parseConflictResponse(raw).length, 1);
});

test("존재하지 않는 조항 번호는 제거된다 (모델이 지어낸 번호 차단)", () => {
  const raw = wrap([{ clauseIndexes: [2, 99], description: "d" }]);
  const valid = new Set([1, 2, 3, 4, 5]);
  assert.equal(parseConflictResponse(raw, valid).length, 0);
});

test("유효 번호 집합 안의 쌍은 통과한다", () => {
  const raw = wrap([{ clauseIndexes: [2, 4], description: "d" }]);
  const valid = new Set([1, 2, 3, 4, 5]);
  assert.equal(parseConflictResponse(raw, valid).length, 1);
});

test("정수가 아닌 인덱스는 제거된다", () => {
  const raw = wrap([{ clauseIndexes: ["6", 6.5, 6], description: "d" }]);
  assert.equal(parseConflictResponse(raw).length, 0);
});

test("프롬프트에 '서로 다른 두 조항' 규칙과 병존 예외가 명시된다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([
    { index: 1, clauseText: "제1조" },
    { index: 2, clauseText: "제2조" },
  ]);
  assert.ok(systemPrompt.includes("서로 다른 두 개 이상의 조항 번호"));
  assert.ok(systemPrompt.includes("병존"));
  assert.ok(systemPrompt.includes("한쪽을 준수하면 다른 쪽을 위반"));
});

// --- 캐시 형태 검증 (실측 버그: 범용 캐시가 배열을 {0:..., cachedAt}으로 변형) ---
import { sanitizeCachedConflicts } from "../src/guardrails/conflictChecker.js";

test("정상 형태 {conflicts: [...]}는 배열을 반환한다", () => {
  const out = sanitizeCachedConflicts({ conflicts: [{ clauseIndexes: [1, 2], description: "d" }], cachedAt: "t" });
  assert.equal(out.length, 1);
});

test("변형된 형태({0:..., cachedAt})는 null(캐시 미스)로 처리된다", () => {
  assert.equal(sanitizeCachedConflicts({ 0: { clauseIndexes: [1, 2], description: "d" }, cachedAt: "t" }), null);
});

test("null·빈 객체도 캐시 미스로 처리된다", () => {
  assert.equal(sanitizeCachedConflicts(null), null);
  assert.equal(sanitizeCachedConflicts({}), null);
});

test("conflicts 안의 손상된 항목은 걸러진다", () => {
  const out = sanitizeCachedConflicts({ conflicts: [{ clauseIndexes: [1, 2], description: "d" }, { bad: true }] });
  assert.equal(out.length, 1);
});

test("프롬프트에 존속 의무 병존 예외가 명시된다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }, { index: 2, clauseText: "b" }]);
  assert.ok(systemPrompt.includes("존속"));
  assert.ok(systemPrompt.includes("판단 반례"));
  assert.ok(systemPrompt.includes("3년간 비밀유지"));
});

// --- 실측 오탐 회귀: 같은 규율의 중복 서술을 모순으로 판정 (표준하도급계약서 제6조·제11조) ---
test("프롬프트가 같은 규칙의 중복·분할 서술을 모순에서 배제한다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }, { index: 2, clauseText: "b" }]);
  assert.ok(systemPrompt.includes("중복 서술은 모순이 아니다"));
  assert.ok(systemPrompt.includes("준용"));
  assert.ok(systemPrompt.includes("상대방의 동의를 받아야 한다"), "제6조·제11조 사례 기반 반례 포함");
});

test("역할 정의가 '중복 규정'을 탐지 대상에 포함하지 않는다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }]);
  assert.ok(!systemPrompt.includes("중복 규정"), "역할 문장이 엄격 기준과 충돌하지 않아야 함");
});

test("프롬프트에 동시 충족 가능성 자기검증 지시가 포함된다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }]);
  assert.ok(systemPrompt.includes("동시에 충족"));
});

// --- 실측 오탐 2차 회귀: 서로 다른 문서(과업지시서·산출물내역서)에 대한 규정을 모순으로 판정 ---
test("프롬프트가 모순 성립 요건을 같은 사안·같은 대상으로 한정한다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }]);
  assert.ok(systemPrompt.includes("같은 사안·같은 대상"));
  assert.ok(systemPrompt.includes("과업지시서 조항과 산출물내역서 조항"));
});

test("프롬프트가 긍정형·부정형 동치를 명시한다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }]);
  assert.ok(systemPrompt.includes("동의를 얻어 변경할 수 있다"));
  assert.ok(systemPrompt.includes("동일한 규칙의 두 표현"));
});

test("프롬프트가 whyIncompatible 필수 필드로 보고 전 검증을 강제한다", () => {
  const { systemPrompt } = buildConflictCheckPrompt([{ index: 1, clauseText: "a" }]);
  assert.ok(systemPrompt.includes("whyIncompatible"));
  assert.ok(systemPrompt.includes("채울 수 없다면 그 쌍은 모순이 아니므로 보고하지 마라"));
});

test("파서는 추가 필드(requirementA 등)가 있어도 기존 형식과 호환된다", () => {
  const raw = JSON.stringify({
    conflicts: [{
      clauseIndexes: [4, 12],
      requirementA: "30일 이내 지급",
      requirementB: "90일 경과 후 지급",
      whyIncompatible: "동시에 지킬 수 없다",
      description: "지급 시기 충돌",
    }],
  });
  const out = parseConflictResponse(raw, new Set([4, 12]));
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].clauseIndexes, [4, 12]);
  assert.equal(out[0].description, "지급 시기 충돌");
});

test("파서는 추가 필드가 없는 기존 응답도 그대로 수용한다", () => {
  const raw = JSON.stringify({ conflicts: [{ clauseIndexes: [1, 2], description: "d" }] });
  const out = parseConflictResponse(raw, new Set([1, 2]));
  assert.equal(out.length, 1);
});
