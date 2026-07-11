import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTfidfEngine } from "../src/search/tfidf.js";
import { rankScored } from "../src/search/scoring.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("하이브리드 검색 통합 테스트 (지식베이스 24건, TF-IDF 엔진)", () => {
  let knowledgeBase;
  let engine;
  let kbVectors;

  before(async () => {
    knowledgeBase = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../data/knowledge_base.json"), "utf-8")
    );
    engine = createTfidfEngine();
    const corpusTexts = knowledgeBase.map((d) => `${d.name}. ${d.summary}`);
    await engine.prepare(corpusTexts);
    kbVectors = [];
    for (const text of corpusTexts) kbVectors.push(await engine.embed(text));
  });

  async function retrieve(clauseText, contractType) {
    const queryVector = await engine.embed(clauseText);
    const scored = knowledgeBase.map((doc, i) => {
      const semanticScore = engine.similarity(queryVector, kbVectors[i]);
      const keywordHits = doc.keywords.filter((kw) => clauseText.includes(kw)).length;
      const typeMatch = doc.applicableTypes.includes(contractType);
      return { doc, rawScore: semanticScore, keywordHits, typeMatch };
    });
    return rankScored(scored);
  }

  test("무제한 손해배상 조항은 kb-001(손해배상 상한 기준)이 1위로 검색된다", async () => {
    const ranked = await retrieve(
      "을은 본 계약과 관련하여 발생하는 모든 손해에 대해 그 발생 경위를 불문하고 무제한의 책임을 진다.",
      "용역계약"
    );
    assert.equal(ranked[0].doc.id, "kb-001");
  });

  test("위약금 20% 조항은 계약유형에 따라 다른 근거가 1위로 검색된다 (NDA vs 구매계약)", async () => {
    const clause = "을은 본 조항 위반 시 위약금으로 계약금액의 20%를 지급한다.";

    const ndaRanked = await retrieve(clause, "비밀유지계약(NDA)");
    assert.equal(ndaRanked[0].doc.id, "kb-007", "NDA에서는 NDA 위약금 상한 기준이 1위여야 함");

    const purchaseRanked = await retrieve(clause, "구매계약");
    assert.equal(purchaseRanked[0].doc.id, "kb-008", "구매계약에서는 지체상금 산정 기준이 1위여야 함");
  });

  test("즉시 해지 조항은 kb-006(계약 해지 통지기간 기준)이 1위로 검색된다", async () => {
    const ranked = await retrieve("본 계약은 어느 일방의 사전 서면 통지 없이 즉시 해지될 수 있다.", "용역계약");
    assert.equal(ranked[0].doc.id, "kb-006");
  });

  test("전속관할 조항은 kb-005(관할법원 합의 규정)가 상위로 검색된다", async () => {
    const ranked = await retrieve("본 계약과 관련한 분쟁은 서울중앙지방법원을 전속관할로 한다.", "용역계약");
    const topIds = ranked.map((r) => r.doc.id);
    assert.ok(topIds.includes("kb-005"), `kb-005가 상위 후보에 포함되어야 함 (실제: ${topIds})`);
  });

  test("즉시 해고 조항은 kb-026(해고 예고 의무 기준)이 1위로 검색된다 (고용계약)", async () => {
    const ranked = await retrieve(
      "회사는 근로자에게 사전 예고 없이 즉시 해고할 수 있으며 해고예고수당을 지급하지 않는다.",
      "고용계약"
    );
    assert.equal(ranked[0].doc.id, "kb-026");
  });

  test("재실시권 무단 부여 조항은 kb-032(재실시권 제한 기준)가 1위로 검색된다 (라이선스계약)", async () => {
    const ranked = await retrieve(
      "실시권자는 라이선스 제공자의 동의 없이 제3자에게 재실시권을 부여하거나 라이선스를 양도할 수 있다.",
      "라이선스계약"
    );
    assert.equal(ranked[0].doc.id, "kb-032");
  });

  test("보증금 반환 지연 조항은 kb-033(임대차 보증금 반환 기준)이 1위로 검색된다 (임대차계약)", async () => {
    const ranked = await retrieve(
      "임대인은 보증금 반환 사유나 기한에 대한 제한 없이 임의로 보증금 반환을 지연할 수 있다.",
      "임대차계약"
    );
    assert.equal(ranked[0].doc.id, "kb-033");
  });
});
