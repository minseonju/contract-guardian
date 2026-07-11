import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeBoostedScore, rankScored, TYPE_MATCH_BOOST, KEYWORD_BONUS_PER_HIT, SIM_THRESHOLD } from "../src/search/scoring.js";

describe("computeBoostedScore", () => {
  test("키워드/유형 일치가 없으면 순수 임베딩 점수만 반환한다", () => {
    const score = computeBoostedScore({ semanticScore: 0.5, keywordHits: 0, typeMatch: false });
    assert.equal(score, 0.5);
  });

  test("키워드 1건 일치 시 KEYWORD_BONUS_PER_HIT만큼 가점된다", () => {
    const score = computeBoostedScore({ semanticScore: 0.3, keywordHits: 1, typeMatch: false });
    assert.equal(score, 0.3 + KEYWORD_BONUS_PER_HIT);
  });

  test("계약유형 일치 시 TYPE_MATCH_BOOST만큼 가점된다", () => {
    const score = computeBoostedScore({ semanticScore: 0.3, keywordHits: 0, typeMatch: true });
    assert.equal(score, 0.3 + TYPE_MATCH_BOOST);
  });

  test("키워드와 유형 가점은 누적된다", () => {
    const score = computeBoostedScore({ semanticScore: 0.2, keywordHits: 3, typeMatch: true });
    const expected = 0.2 + 3 * KEYWORD_BONUS_PER_HIT + TYPE_MATCH_BOOST;
    assert.ok(Math.abs(score - expected) < 1e-9);
  });
});

describe("rankScored", () => {
  test("키워드 일치가 많은 문서가 임베딩 유사도보다 낮아도 상위로 역전될 수 있다", () => {
    // 실제 발견했던 버그 시나리오 재현: 개인정보 문서(임베딩 65%)가
    // 손해배상 문서(임베딩 45%, 키워드 3건 일치)보다 순위가 낮아야 한다.
    const scored = [
      { doc: { id: "kb-014", name: "개인정보 처리위탁" }, rawScore: 0.65, keywordHits: 0, typeMatch: true },
      { doc: { id: "kb-001", name: "손해배상 상한 기준" }, rawScore: 0.45, keywordHits: 3, typeMatch: true },
    ];
    const ranked = rankScored(scored);
    assert.equal(ranked[0].doc.id, "kb-001", "키워드 3건 일치한 손해배상 문서가 1위여야 함");
  });

  test("임계값 미만이어도 최소 2개는 반환한다", () => {
    const scored = [
      { doc: { id: "a" }, rawScore: 0.01, keywordHits: 0, typeMatch: false },
      { doc: { id: "b" }, rawScore: 0.01, keywordHits: 0, typeMatch: false },
    ];
    const ranked = rankScored(scored);
    assert.equal(ranked.length, 2);
  });

  test("임계값 이상인 항목이 TOP_K(3)개보다 많으면 3개만 반환한다", () => {
    const scored = Array.from({ length: 5 }, (_, i) => ({
      doc: { id: `doc-${i}` },
      rawScore: SIM_THRESHOLD + 0.1 + i * 0.01,
      keywordHits: 0,
      typeMatch: false,
    }));
    const ranked = rankScored(scored);
    assert.equal(ranked.length, 3);
  });
});
