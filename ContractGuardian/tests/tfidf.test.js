import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { createTfidfEngine } from "../src/search/tfidf.js";

describe("TF-IDF 엔진", () => {
  let engine;
  const corpus = [
    "손해배상 상한 기준. 계약금액의 100%~150% 이내로 상한을 둔다.",
    "구매계약 지체상금 산정 기준. 지연 1일당 0.1%~0.5% 범위로 산정한다.",
    "겸업금지 조항 유효성 사례. 계약 종료 후 1년, 관련 업종으로 한정한다.",
  ];

  before(async () => {
    engine = createTfidfEngine();
    await engine.prepare(corpus);
  });

  test("동일한 문서는 유사도 1에 가깝다", async () => {
    const vecA = await engine.embed(corpus[0]);
    const vecB = await engine.embed(corpus[0]);
    const sim = engine.similarity(vecA, vecB);
    assert.ok(sim > 0.99, `자기 자신과의 유사도는 1에 가까워야 함 (실제: ${sim})`);
  });

  test("관련 없는 문서보다 관련 있는 문서의 유사도가 더 높다", async () => {
    const query = await engine.embed("손해배상 무제한 책임 조항");
    const relevantVec = await engine.embed(corpus[0]); // 손해배상
    const irrelevantVec = await engine.embed(corpus[2]); // 겸업금지

    const simRelevant = engine.similarity(query, relevantVec);
    const simIrrelevant = engine.similarity(query, irrelevantVec);

    assert.ok(
      simRelevant > simIrrelevant,
      `손해배상 문서 유사도(${simRelevant})가 겸업금지 문서 유사도(${simIrrelevant})보다 높아야 함`
    );
  });

  test("prepare 없이 embed를 호출하면 에러를 던진다", async () => {
    const freshEngine = createTfidfEngine();
    await assert.rejects(() => freshEngine.embed("테스트"));
  });
});
