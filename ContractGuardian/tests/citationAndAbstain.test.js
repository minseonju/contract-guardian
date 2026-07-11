import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { verifyCitation, enforceCitation, checkKbGovernance } from "../src/guardrails/guardrail.js";
import { shouldAbstain, getAbstainThreshold, ABSTAIN_THRESHOLDS, countTitleHits, computeBoostedScore } from "../src/search/scoring.js";
import { createHybridEngine } from "../src/search/embeddings.js";
import { buildLocalLawApiResult } from "../src/services/lawApi.js";
import { inheritSearchHints, buildLawArticleChunks, buildCaseChunk, buildExpcChunk, computeSupersededIds } from "../src/kb/buildChunks.js";

const groundingDocs = [
  {
    id: "kb-001",
    text: "당사 표준계약서는 손해배상 책임을 계약금액의 100%~150% 이내로 상한을 두도록 권고한다.",
  },
  { id: "kb-002", text: "목적물 수령일로부터 60일 이내 대금 지급 의무와 지연 시 지연이자 지급을 규정한다." },
];

describe("verifyCitation (인용 검증 가드레일)", () => {
  test("근거 원문에 실제 존재하는 인용문은 통과하고 출처 문서가 식별된다", () => {
    const v = verifyCitation(
      { quote: "손해배상 책임을 계약금액의 100%~150% 이내로 상한을 두도록 권고한다" },
      groundingDocs
    );
    assert.equal(v.verified, true);
    assert.equal(v.matchedDocId, "kb-001");
  });

  test("공백·따옴표 차이는 정규화되어 매칭된다", () => {
    const v = verifyCitation(
      { quote: '"손해배상  책임을 계약금액의 100%~150% 이내로   상한을 두도록 권고한다"' },
      groundingDocs
    );
    assert.equal(v.verified, true);
  });

  test("원문에 존재하지 않는 인용문(환각)은 실패한다", () => {
    const v = verifyCitation(
      { quote: "손해배상 책임은 대법원 판례에 따라 무조건 무효이다" },
      groundingDocs
    );
    assert.equal(v.verified, false);
  });

  test("quote 미제공도 실패로 처리한다", () => {
    const v = verifyCitation({ reason: "위험함" }, groundingDocs);
    assert.equal(v.verified, false);
  });

  test("대조군(expectQuote=false)에는 검증을 적용하지 않는다", () => {
    const v = verifyCitation({ reason: "위험함" }, groundingDocs, { expectQuote: false });
    assert.equal(v.applicable, false);
    assert.equal(v.verified, null);
  });
});

describe("enforceCitation (검증 실패 시 판정 강등)", () => {
  test("검증 통과 시 판정을 유지하고 citationVerified=true", () => {
    const parsed = enforceCitation(
      { risk: "위험", reason: "상한 초과" },
      { applicable: true, verified: true, matchedDocId: "kb-001" }
    );
    assert.equal(parsed.risk, "위험");
    assert.equal(parsed.citationVerified, true);
  });

  test("검증 실패 시 '위험' 판정은 유지되고 미검증 플래그가 부착된다 (검토 강도를 낮추지 않음)", () => {
    const parsed = enforceCitation(
      { risk: "위험", reason: "상한 초과" },
      { applicable: true, verified: false, reason: "인용문이 근거에 없음" }
    );
    assert.equal(parsed.risk, "위험"); // 강등하면 오히려 검토 단계가 내려가는 방향 오류
    assert.equal(parsed.citationUnverifiedHighRisk, true);
    assert.equal(parsed.citationVerified, false);
    assert.ok(parsed.reason.includes("인용 검증 실패"));
  });

  test("검증 실패 시 '안전' 판정은 '주의'로 상향된다 (미검증 안전의 무사통과 차단)", () => {
    const parsed = enforceCitation(
      { risk: "안전", reason: "문제 없음" },
      { applicable: true, verified: false, reason: "quote 미제공" }
    );
    assert.equal(parsed.risk, "주의");
    assert.equal(parsed.citationDowngraded, true);
    assert.equal(parsed.originalRisk, "안전");
  });

  test("'주의' 판정은 강등 없이 경고만 부착된다", () => {
    const parsed = enforceCitation(
      { risk: "주의", reason: "확인 필요" },
      { applicable: true, verified: false, reason: "quote 미제공" }
    );
    assert.equal(parsed.risk, "주의");
    assert.equal(parsed.citationDowngraded, undefined);
    assert.ok(parsed.reason.includes("인용 검증 실패"));
  });

  test("검증 비적용(대조군)이면 판정을 그대로 통과시킨다", () => {
    const parsed = enforceCitation({ risk: "위험", reason: "r" }, { applicable: false, verified: null });
    assert.equal(parsed.risk, "위험");
    assert.equal(parsed.citationVerified, null);
  });
});

describe("shouldAbstain (판정 불가 가드레일)", () => {
  test("최고 점수가 엔진별 임계값 이상이면 판정을 진행한다", () => {
    assert.equal(shouldAbstain([{ boostedScore: ABSTAIN_THRESHOLDS.tfidf + 0.01 }], "tfidf"), false);
  });

  test("최고 점수가 임계값 미만이면 판정을 보류한다", () => {
    assert.equal(shouldAbstain([{ boostedScore: ABSTAIN_THRESHOLDS.tfidf - 0.01 }, { boostedScore: 0.01 }], "tfidf"), true);
  });

  test("엔진별로 다른 임계값이 적용된다 (실제 엔진 타입 문자열 형식)", () => {
    const score = [{ boostedScore: 0.35 }];
    assert.equal(shouldAbstain(score, "tfidf-fallback"), false); // 0.35 >= 0.30
    assert.equal(shouldAbstain(score, "hybrid (neural 0.5 + tfidf 0.5)"), true); // 0.35 < 0.40
    assert.equal(shouldAbstain(score, "neural-embedding (Xenova/paraphrase-multilingual-MiniLM-L12-v2)"), true); // 0.35 < 0.50 (실측 재캘리브레이션)
  });

  test("검색 결과가 없으면 보류한다", () => {
    assert.equal(shouldAbstain([], "tfidf"), true);
  });

  test("알 수 없는 엔진 타입은 tfidf 임계값으로 폴백한다", () => {
    assert.equal(shouldAbstain([{ boostedScore: 0.25 }], "unknown"), true);
  });
});

describe("buildLawArticleChunks (법령 원문 청크 빌더)", () => {
  const meta = {
    lawName: "하도급거래 공정화에 관한 법률",
    lawId: "001234",
    effectiveDate: "20250101",
    detailLink: "http://www.law.go.kr/...",
  };
  const articles = [
    { number: "13", title: "하도급대금의 지급 등", text: "원사업자는 목적물등의 수령일부터 60일 이내의 가능한 짧은 기한으로 정한 지급기일까지 하도급대금을 지급하여야 한다." },
    { number: "14", title: "", text: "" }, // 빈 조문은 제외되어야 함
  ];
  const kb = [
    { source: "법령", name: "하도급법 대금지급 규정", applicableTypes: ["용역계약", "구매계약"], keywords: ["대금", "지연이자", "하도급"] },
  ];

  test("조문이 지식베이스와 동일 스키마의 청크로 변환되고 메타데이터가 보존된다", () => {
    const hints = inheritSearchHints(kb, "하도급거래 공정화에 관한 법률", () => "하도급거래 공정화에 관한 법률");
    const chunks = buildLawArticleChunks({ meta, articles, hints });
    assert.equal(chunks.length, 1); // 빈 조문 제외
    const c = chunks[0];
    assert.equal(c.source, "법령원문");
    assert.ok(c.name.includes("제13조"));
    assert.equal(c.effectiveDate, "20250101");
    assert.deepEqual(c.applicableTypes, ["용역계약", "구매계약"]);
    assert.ok(c.keywords.includes("하도급"));
    assert.ok(c.summary.includes("60일 이내"));
  });

  test("지나치게 긴 조문은 상한에서 잘리고 표시가 남는다", () => {
    const longArticle = [{ number: "1", title: "", text: "가".repeat(3000) }];
    const chunks = buildLawArticleChunks({ meta, articles: longArticle, hints: { applicableTypes: [], keywords: [] }, maxArticleLength: 100 });
    assert.ok(chunks[0].summary.length < 200);
    assert.ok(chunks[0].summary.endsWith("…(중략)"));
  });
});

describe("buildCaseChunk (판례 원문 청크 빌더)", () => {
  const meta = {
    caseId: "228541",
    caseName: "손해배상(기)",
    caseNumber: "2020다12345",
    courtName: "대법원",
    decisionDate: "20210415",
    detailLink: "http://www.law.go.kr/...",
  };
  const body = {
    headnote: "경업금지약정의 유효성 판단 기준",
    summary: "경업금지약정은 직업선택의 자유를 과도하게 제한하지 않는 범위에서 유효하다.",
    referencedStatutes: "민법 제103조",
  };

  test("판시사항·판결요지·참조조문이 하나의 청크로 결합되고 메타데이터가 보존된다", () => {
    const chunk = buildCaseChunk({ meta, body, hints: { applicableTypes: ["고용계약"], keywords: ["경업금지"] }, sourceQuery: "경업금지" });
    assert.equal(chunk.source, "판례원문");
    assert.equal(chunk.id, "case-228541");
    assert.ok(chunk.name.includes("대법원"));
    assert.ok(chunk.name.includes("2020다12345"));
    assert.ok(chunk.summary.includes("[판시사항]"));
    assert.ok(chunk.summary.includes("[판결요지]"));
    assert.equal(chunk.sourceQuery, "경업금지");
  });

  test("본문이 전혀 없으면 null을 반환한다", () => {
    const chunk = buildCaseChunk({ meta, body: { headnote: "", summary: "", referencedStatutes: "" }, hints: { applicableTypes: [], keywords: [] }, sourceQuery: "q" });
    assert.equal(chunk, null);
  });
});

describe("computeSupersededIds (요약 대체 판정)", () => {
  const kb = [
    { id: "kb-010", source: "법령", name: "하도급법 대금지급 규정" },
    { id: "kb-011", source: "법령", name: "개인정보 처리위탁 필수 기재사항" },
    { id: "kb-020", source: "판례", name: "경업금지 조항 유효성 사례" },
    { id: "kb-030", source: "사내기준", name: "손해배상 상한 기준" },
  ];
  const lawQ = (name) => (name.includes("하도급") ? "하도급거래 공정화에 관한 법률" : name.includes("개인정보") ? "개인정보 보호법" : null);
  const caseQ = (name) => (name.includes("경업금지") ? "경업금지" : null);

  test("원문이 확보된 법령·판례의 요약만 대체 대상이 된다", () => {
    const chunks = [
      { source: "법령원문", sourceQuery: "하도급거래 공정화에 관한 법률" },
      { source: "판례원문", sourceQuery: "경업금지" },
    ];
    const s = computeSupersededIds(kb, chunks, { extractLawQueryFn: lawQ, extractCaseQueryFn: caseQ });
    assert.ok(s.has("kb-010")); // 하도급법 요약 → 원문 확보됨 → 대체
    assert.ok(!s.has("kb-011")); // 개인정보 보호법 → 원문 미확보 → 유지
    assert.ok(s.has("kb-020")); // 경업금지 판례 요약 → 원문 확보됨 → 대체
    assert.ok(!s.has("kb-030")); // 사내기준은 절대 대체되지 않음
  });

  test("원문 청크가 없으면 아무것도 대체되지 않는다", () => {
    const s = computeSupersededIds(kb, [], { extractLawQueryFn: lawQ, extractCaseQueryFn: caseQ });
    assert.equal(s.size, 0);
  });
});

describe("buildLocalLawApiResult (원문 청크 → UI 카드 로컬 조립)", () => {
  test("법령원문 청크가 API 호출 없이 법령 카드 형태로 조립된다", () => {
    const card = buildLocalLawApiResult({
      source: "법령원문",
      name: "하도급거래 공정화에 관한 법률 제13조(하도급대금의 지급 등)",
      lawName: "하도급거래 공정화에 관한 법률",
      articleNo: "13",
      effectiveDate: "20250101",
      detailLink: "http://www.law.go.kr/x",
      summary: "원사업자는 60일 이내에 하도급대금을 지급하여야 한다.",
    });
    assert.equal(card.skipped, false);
    assert.equal(card.type, "법령");
    assert.equal(card.fromLocalIndex, true);
    assert.equal(card.relevantArticles.length, 1);
    assert.equal(card.relevantArticles[0].number, "13");
    assert.equal(card.relevantArticles[0].title, "하도급대금의 지급 등");
    assert.ok(card.relevantArticles[0].text.includes("60일"));
    assert.equal(card.effectiveDate, "20250101");
  });

  test("판례원문 청크가 판례 카드 형태로 조립된다 (판시사항·참조조문 보존)", () => {
    const card = buildLocalLawApiResult({
      source: "판례원문",
      name: "손해배상(기) (대법원 20210415 선고 2020다12345)",
      headnote: "경업금지약정의 유효성 판단 기준",
      caseSummary: "직업선택의 자유를 과도하게 제한하지 않는 범위에서 유효하다.",
      referencedStatutes: "민법 제103조",
      courtName: "대법원",
      decisionDate: "20210415",
      detailLink: "http://www.law.go.kr/y",
    });
    assert.equal(card.type, "판례");
    assert.equal(card.fromLocalIndex, true);
    assert.ok(card.caseBody.headnote.includes("경업금지"));
    assert.equal(card.caseBody.referencedStatutes, "민법 제103조");
    assert.equal(card.caseBody.courtName, "대법원");
  });

  test("법령/판례 계열이 아닌 출처는 null을 반환한다 (실시간 API 경로로 위임)", () => {
    assert.equal(buildLocalLawApiResult({ source: "사내기준", name: "x" }), null);
    assert.equal(buildLocalLawApiResult({ source: "법령", name: "x" }), null);
  });
});

describe("checkKbGovernance (사내기준 거버넌스 가드레일)", () => {
  const now = new Date("2026-07-08");

  test("검수완료 + 최근 검토된 기준은 경고가 없다", () => {
    const g = checkKbGovernance(
      { source: "사내기준", governance: { status: "검수완료", reviewedAt: "2026-05-10", version: "3.0" } },
      now
    );
    assert.equal(g.warnings.length, 0);
    assert.equal(g.status, "검수완료");
  });

  test("검수대기 상태의 기준은 경고가 부착된다", () => {
    const g = checkKbGovernance(
      { source: "사내기준", governance: { status: "검수대기", reviewedAt: null, version: "3.1-draft" } },
      now
    );
    assert.ok(g.warnings.some((w) => w.includes("검수 미완료")));
    assert.ok(g.warnings.some((w) => w.includes("검토일 미기록")));
  });

  test("검토 후 1년 초과 경과한 기준은 최신성 경고가 부착된다", () => {
    const g = checkKbGovernance(
      { source: "사내기준", governance: { status: "검수완료", reviewedAt: "2024-01-01" } },
      now
    );
    assert.ok(g.warnings.some((w) => w.includes("최신성 재확인")));
  });

  test("거버넌스 정보가 아예 없으면 미기록 경고를 반환한다", () => {
    const g = checkKbGovernance({ source: "사내기준", name: "x" }, now);
    assert.equal(g.status, "미기록");
    assert.equal(g.warnings.length, 1);
  });

  test("사내기준이 아닌 출처(법령·판례)는 검사 대상이 아니다", () => {
    assert.equal(checkKbGovernance({ source: "법령원문" }, now), null);
    assert.equal(checkKbGovernance({ source: "판례" }, now), null);
  });
});

describe("buildExpcChunk / buildLocalLawApiResult (법령해석례)", () => {
  const item = {
    expcId: "334455",
    title: "하도급대금 지급기일의 기산점에 관한 질의",
    caseNumber: "법제처 25-0123",
    replyOrg: "법제처",
    replyDate: "20250310",
    detailLink: "http://www.law.go.kr/z",
  };
  const body = {
    question: "목적물 수령일과 검사 완료일이 다를 경우 지급기일의 기산점은?",
    answer: "지급기일은 검사 완료 여부와 관계없이 목적물등의 수령일부터 기산한다.",
    reasoning: "하도급법 제13조의 문언과 입법 취지에 비추어 보면…",
  };

  test("질의요지·회답·이유가 하나의 청크로 결합되고 개별 필드가 보존된다", () => {
    const chunk = buildExpcChunk({ item, body, hints: { applicableTypes: ["용역계약"], keywords: ["대금", "지급"] }, sourceQuery: "하도급대금" });
    assert.equal(chunk.source, "해석례원문");
    assert.equal(chunk.id, "expc-334455");
    assert.ok(chunk.summary.includes("[질의요지]"));
    assert.ok(chunk.summary.includes("[회답]"));
    assert.equal(chunk.answer, body.answer);
    assert.equal(chunk.replyOrg, "법제처");
    assert.equal(chunk.sourceQuery, "하도급대금");
  });

  test("본문이 없으면 null을 반환한다", () => {
    assert.equal(buildExpcChunk({ item, body: { question: "", answer: "", reasoning: "" }, hints: { applicableTypes: [], keywords: [] }, sourceQuery: "q" }), null);
  });

  test("해석례원문 청크가 API 호출 없이 해석례 카드로 조립된다", () => {
    const chunk = buildExpcChunk({ item, body, hints: { applicableTypes: [], keywords: [] }, sourceQuery: "하도급대금" });
    const card = buildLocalLawApiResult(chunk);
    assert.equal(card.type, "해석례");
    assert.equal(card.fromLocalIndex, true);
    assert.ok(card.expcBody.question.includes("기산점"));
    assert.ok(card.expcBody.answer.includes("수령일"));
    assert.equal(card.expcBody.replyOrg, "법제처");
  });
});

describe("createHybridEngine (신경망+TF-IDF 결합)", () => {
  const stubDense = {
    prepared: false,
    async prepare() { this.prepared = true; },
    async embed(t) { return `d:${t}`; },
    similarity: () => 0.8,
  };
  const stubSparse = {
    prepared: false,
    async prepare() { this.prepared = true; },
    async embed(t) { return `s:${t}`; },
    similarity: () => 0.2,
  };

  test("두 엔진 점수가 가중 평균으로 결합된다 (5:5 → 0.5)", async () => {
    const h = createHybridEngine(stubDense, stubSparse, 0.5);
    await h.prepare([]);
    const a = await h.embed("조항");
    assert.equal(h.similarity(a, a), 0.5); // 0.5*0.8 + 0.5*0.2
    assert.equal(stubDense.prepared, true);
    assert.equal(stubSparse.prepared, true);
  });

  test("가중치가 반영된다 (dense 0.7 → 0.62)", async () => {
    const h = createHybridEngine(stubDense, stubSparse, 0.7);
    const a = await h.embed("x");
    assert.ok(Math.abs(h.similarity(a, a) - 0.62) < 1e-9);
  });
});

describe("countTitleHits (조문 제목 일치 가점)", () => {
  test("조사·어미가 붙은 토큰도 제목과 매칭된다 (대금은→대금, 지급한다→지급)", () => {
    const hits = countTitleHits(
      "대금은 검수 완료 후 90일 이내 지급한다",
      "하도급거래 공정화에 관한 법률 제13조(하도급대금의 지급 등)"
    );
    assert.equal(hits, 2); // 대금, 지급
  });

  test("근거 오귀속 실측 케이스: 정답 조문이 경쟁 조문보다 높은 가점을 받는다", () => {
    const clause = "대금은 검수 완료 후 90일 이내 지급한다";
    const correct = countTitleHits(clause, "하도급거래 공정화에 관한 법률 제13조(하도급대금의 지급 등)");
    const wrong = countTitleHits(clause, "하도급거래 공정화에 관한 법률 제15조(관세 등 환급액의 지급)");
    assert.ok(correct > wrong, `정답 ${correct} > 오답 ${wrong} 이어야 함`);
  });

  test("불용어(기준·규정 등)는 가점에서 제외된다", () => {
    assert.equal(countTitleHits("이 기준에 따른 규정", "손해배상 상한 기준 규정"), 0);
  });

  test("가점은 상한(3건)에서 잘린다", () => {
    const hits = countTitleHits("하도급 대금 지급 기일 원사업자 수급사업자", "하도급대금 지급 기일 원사업자 수급사업자 조문");
    assert.equal(hits, 3);
  });
});

describe("computeBoostedScore + shouldAbstain (하이브리드 반영)", () => {
  test("titleHits가 최종 점수에 6%p/건으로 반영된다", () => {
    const base = computeBoostedScore({ semanticScore: 0.5, keywordHits: 0, typeMatch: false });
    const withTitle = computeBoostedScore({ semanticScore: 0.5, keywordHits: 0, typeMatch: false, titleHits: 2 });
    assert.ok(Math.abs(withTitle - base - 0.12) < 1e-9);
  });

  test("hybrid 엔진 타입은 전용 임계값(0.40)을 사용한다", () => {
    const score = [{ boostedScore: 0.42 }];
    assert.equal(shouldAbstain(score, "hybrid (neural 0.5 + tfidf 0.5)"), false); // 0.42 >= 0.40
    assert.equal(shouldAbstain([{ boostedScore: 0.38 }], "hybrid (neural 0.5 + tfidf 0.5)"), true);
  });

  test("neural 임계값이 실측 기반 0.5로 재캘리브레이션되었다", () => {
    assert.equal(shouldAbstain([{ boostedScore: 0.47 }], "neural-embedding (x)"), true); // 도메인 외 최고 0.468 < 0.5
    assert.equal(shouldAbstain([{ boostedScore: 0.62 }], "neural-embedding (x)"), false); // 도메인 내 최저 0.622
  });
});

describe("가지번호 조문 처리 (제13조의2 등)", () => {
  test("가지번호가 있는 조문은 고유한 번호·id를 갖는다 (id 충돌 방지)", () => {
    const meta = { lawName: "하도급거래 공정화에 관한 법률", lawId: "001234", effectiveDate: "20251217", detailLink: null };
    const hints = { applicableTypes: [], keywords: [] };
    const chunks = buildLawArticleChunks({
      meta,
      articles: [
        { number: "13", title: "하도급대금의 지급 등", text: "60일 이내 지급하여야 한다." },
        { number: "13의2", title: "건설하도급 계약이행 및 대금지급 보증", text: "보증서를 교부하여야 한다." },
      ],
      hints,
    });
    assert.equal(chunks.length, 2);
    assert.notEqual(chunks[0].id, chunks[1].id); // law-001234-13 vs law-001234-13의2
    assert.ok(chunks[1].name.includes("제13의2조") || chunks[1].name.includes("13의2"));
  });
});

describe("인용 검증 실패 사유의 투명성", () => {
  test("실패 사유에 제출된 인용문이 포함된다 (의역/창작 판별용)", () => {
    const v = verifyCitation(
      { quote: "수행 마친 날부터 60일 이내에 지급해야 한다" },
      [{ id: "x", text: "수행을 마친 날부터 60일 이내의 가능한 짧은 기한으로 정한 지급기일까지 지급하여야 한다" }]
    );
    assert.equal(v.verified, false);
    assert.ok(v.reason.includes("수행 마친 날부터"));
  });
});

describe("생략부호가 포함된 직인용 검증 (실측 케이스, 2026-07-08)", () => {
  const doc = {
    id: "law-x-13",
    text: "① 원사업자가 수급사업자에게 제조등의 위탁을 하는 경우에는 목적물등의 수령일(건설위탁의 경우에는 인수일을, 용역위탁의 경우에는 수급사업자가 위탁받은 용역의 수행을 마친 날을 말한다. 이하 같다)부터 60일 이내의 가능한 짧은 기한으로 정한 지급기일까지 하도급대금을 지급하여야 한다.",
  };

  test("중간을 생략부호로 건너뛴 직인용은 조각별 순서 검증으로 통과한다", () => {
    const v = verifyCitation(
      { quote: "원사업자가 수급사업자에게 제조등의 위탁을 하는 경우에는 목적물등의 수령일...부터 60일 이내의 가능한 짧은 기한으로" },
      [doc]
    );
    assert.equal(v.verified, true);
    assert.equal(v.matchedDocId, "law-x-13");
  });

  test("유니코드 말줄임표(…)도 동일하게 처리된다", () => {
    const v = verifyCitation({ quote: "목적물등의 수령일…60일 이내의 가능한" }, [doc]);
    assert.equal(v.verified, true);
  });

  test("조각 중 하나라도 원문에 없으면(창작 삽입) 실패한다", () => {
    const v = verifyCitation(
      { quote: "목적물등의 수령일...대법원 판례에 따라 무효이다" },
      [doc]
    );
    assert.equal(v.verified, false);
  });

  test("조각의 순서가 원문과 다르면 실패한다 (재조합 인용 차단)", () => {
    const v = verifyCitation(
      { quote: "60일 이내의 가능한 짧은 기한...목적물등의 수령일" },
      [doc]
    );
    assert.equal(v.verified, false);
  });

  test("조각들이 서로 다른 문서에 흩어져 있으면 실패한다 (혼합 인용 차단)", () => {
    const other = { id: "kb-1", text: "손해배상 책임은 계약금액의 150%를 한도로 권고한다." };
    const v = verifyCitation(
      { quote: "목적물등의 수령일...계약금액의 150%를 한도로" },
      [doc, other]
    );
    assert.equal(v.verified, false);
  });
});

describe("getAbstainThreshold (판정·메시지 일관성)", () => {
  test("엔진 타입 문자열에서 올바른 임계값을 반환한다", () => {
    assert.equal(getAbstainThreshold("hybrid (neural 0.5 + tfidf 0.5)"), ABSTAIN_THRESHOLDS.hybrid);
    assert.equal(getAbstainThreshold("neural-embedding (x)"), ABSTAIN_THRESHOLDS.neural);
    assert.equal(getAbstainThreshold("tfidf-fallback"), ABSTAIN_THRESHOLDS.tfidf);
  });
});
