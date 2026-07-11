// =====================================================================================
// Contract Guardian — Express 서버 · 판정 파이프라인 조립부
//
// 이 파일은 개별 모듈(src/)을 하나의 판정 파이프라인으로 조립하고 API로 노출한다.
// 파이프라인의 단계 순서(최종보고서 5.7절 그림 3의 상태 그래프와 동일):
//
//   [캐시 확인] → [하이브리드 검색 retrieve()]
//     → [① 판정불가(abstain) 게이트]   근거 점수가 임계값 미달이면 LLM을 호출하지 않고 보류
//     → [② 기밀 전처리]                PII 비가역 마스킹 + 사업기밀 가역 가명화 (로컬)
//     → [③ LLM 판정]                   temperature 0, 프롬프트 A (src/llm/promptVariants.js)
//     → [④ 출력 검증]                  판정값 화이트리스트 + 인용문 원문 대조 (인용 검증)
//     → [⑤ 실패 시 1회 재시도]          "글자 그대로 복사" 지시 강화 후 재호출
//     → [⑥ 방향 비대칭 조정]            미검증 '안전'→'주의' 상향, 미검증 '위험'은 유지+태그
//     → [⑦ HITL]                       승인/반려 + 위험 등급은 팀장 2단계 승인 (historyStore)
//
// 설계 원칙: 프롬프트 지시(부탁)가 아니라 파이프라인 구조와 서버 측 검증(강제)으로
// 신뢰성·기밀성을 보장한다. 각 단계의 상세 근거는 최종보고서 5.7절·심화설계서 2장,
// 코드와 보고서 개념의 대응표는 docs/CODE_MAP.md 참조.
// =====================================================================================
import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import pdfParse from "pdf-parse";
import mammoth from "mammoth";
import { getSearchEngine } from "./src/search/embeddings.js";
import { splitIntoClauses, buildSurroundingContext } from "./src/services/clauseSplitter.js";
import { assessPdfExtraction, PDF_EXTRACTION_FAILURE_MESSAGE } from "./src/services/pdfTextQuality.js";
import { getHistoryStore } from "./src/services/historyStore.js";
import { rankScored, shouldAbstain, getAbstainThreshold, countTitleHits } from "./src/search/scoring.js";
import { isMentionedInReasoning, normalizeRisk, verifyCitation, enforceCitation, checkKbGovernance } from "./src/guardrails/guardrail.js";
import { createPseudonymizer } from "./src/guardrails/pseudonymizer.js";
import { computeSupersededIds } from "./src/kb/buildChunks.js";
import { extractCaseQuery, extractLawQuery, searchByReference, buildLocalLawApiResult } from "./src/services/lawApi.js";
import { getCached, setCached, getCacheStats } from "./src/services/analysisCache.js";
import { getPrompt, PROMPT_REACT } from "./src/llm/promptVariants.js";
import { runReActLoop, buildTools } from "./src/llm/reactAgent.js";
import { generateBatchReportDocx } from "./src/services/reportGenerator.js";
import { buildConflictCheckPrompt, parseConflictResponse, sanitizeCachedConflicts } from "./src/guardrails/conflictChecker.js";
import { scanPII, maskPII } from "./src/guardrails/piiScanner.js";
import { callLLM } from "./src/llm/llmProvider.js";
import { GUARDRAIL_ARCHITECTURE } from "./src/guardrails/guardrailArchitecture.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

const knowledgeBase = JSON.parse(
  fs.readFileSync(path.join(__dirname, "data", "knowledge_base.json"), "utf-8")
);

// 외부 공식 원문 청크(external_sources.json — 법령 조문 + 판례 판시사항·판결요지)가 있으면
// 검색 코퍼스에 병합한다. (배포자가 ingest 스크립트를 LAW_API_KEY로 1회 실행하면 생성됨.
// 결과 파일은 공공데이터이므로 저장소에 포함해 배포 가능 — 사용자는 실행 불필요. README 참고)
//
// 요약 대체(superseding): 원문이 확보된 법령/판례에 대해서는 직접 작성한 요약 항목을
// 검색 코퍼스에서 제외한다. 같은 출처에 공식 원문이 있는데 자작 요약이 근거로 채택되면
// 요약 오류가 인용 검증까지 통과할 수 있기 때문이다("출처 있는 환각"의 잔여 경로 차단).
// 요약의 keywords/applicableTypes는 ingest 시 원문 청크에 상속되어 검색 힌트로 유지된다.
const EXTERNAL_SOURCES_PATH = path.join(__dirname, "data", "external_sources.json");
let externalChunkCount = 0;
let supersededCount = 0;
if (fs.existsSync(EXTERNAL_SOURCES_PATH)) {
  try {
    const externalChunks = JSON.parse(fs.readFileSync(EXTERNAL_SOURCES_PATH, "utf-8"));
    const supersededIds = computeSupersededIds(knowledgeBase, externalChunks, {
      extractLawQueryFn: extractLawQuery,
      extractCaseQueryFn: extractCaseQuery,
    });
    for (let i = knowledgeBase.length - 1; i >= 0; i--) {
      if (supersededIds.has(knowledgeBase[i].id)) knowledgeBase.splice(i, 1);
    }
    knowledgeBase.push(...externalChunks);
    externalChunkCount = externalChunks.length;
    supersededCount = supersededIds.size;
    console.log(
      `외부 공식 원문 청크 ${externalChunkCount}건 병합, 원문으로 대체된 자작 요약 ${supersededCount}건은 검색에서 제외했습니다.`
    );
  } catch (err) {
    console.warn("external_sources.json 로드 실패 (무시하고 계속):", err.message);
  }
}

app.use(express.json({ limit: "5mb" })); // 실계약서 전체 조항의 모순 검토 요청이 기본 한도(100KB)를 초과할 수 있음 (실측)
app.use(express.static(path.join(__dirname, "public")));

const MAX_UPLOAD_MB = 25; // 실측: 공공기관 서식 기반 계약 PDF가 13.7MB에 달해 10MB 한도에 걸렸음
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

// multer 오류(한도 초과 등)는 기본적으로 Express의 HTML 오류 페이지로 나가
// 프런트의 JSON 파싱이 실패하고 "네트워크 오류"로 오인된다 (실측).
// 업로드 오류를 JSON으로 변환해 사유가 화면에 그대로 표시되게 한다.
function uploadSingleFile(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (err) {
      const tooLarge = err.code === "LIMIT_FILE_SIZE";
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge
          ? `파일이 업로드 한도(${MAX_UPLOAD_MB}MB)를 초과했습니다.`
          : `파일 업로드에 실패했습니다: ${err.message}`,
      });
    }
    next();
  });
}

const MAX_CLAUSES_PER_UPLOAD = 20; // 업로드당 분석할 최대 조항 수 (비용/시간 제어)

let engineInfo = null; // { engine, type }
let kbVectors = null;

// =====================================================================================
// 검색 계층: 엔진 초기화와 하이브리드 검색
// 신경망 임베딩 로드 실패 시 TF-IDF로 자동 폴백한다 (embeddings.js). 임계값은 엔진별로 분리 (scoring.js).
// =====================================================================================
async function initSearchEngine() {
  engineInfo = await getSearchEngine();
  const corpusTexts = knowledgeBase.map((d) => `${d.name}. ${d.summary}`);
  await engineInfo.engine.prepare(corpusTexts);
  kbVectors = [];
  for (const text of corpusTexts) {
    kbVectors.push(await engineInfo.engine.embed(text));
  }
  console.log(`검색엔진 준비 완료 (${engineInfo.type}) — 지식베이스 ${knowledgeBase.length}건 벡터화`);
}

// 하이브리드 검색: 임베딩 의미 유사도(dense) + 핵심 키워드 일치(sparse)를 결합한다.
// 범용 임베딩 모델은 법률 도메인 전문용어의 미묘한 차이를 놓칠 수 있어,
// 지식베이스에 정의된 키워드가 조항에 실제로 등장하면 추가 가점을 부여해 보완한다.
// 점수 계산 자체는 scoring.js로 분리되어 있어 (server 기동 없이) 단위 테스트가 가능하다.
async function retrieve(clauseText, contractType) {
  const queryVector = await engineInfo.engine.embed(clauseText);

  const scored = knowledgeBase.map((doc, i) => {
    const semanticScore = engineInfo.engine.similarity(queryVector, kbVectors[i]);
    const keywordHits = doc.keywords.filter((kw) => clauseText.includes(kw)).length;
    const typeMatch = doc.applicableTypes.includes(contractType);
    // 제목 일치 가점: 같은 법령의 조문들은 상속 키워드가 동일해 구분되지 않으므로,
    // 조문 제목("하도급대금의 지급 등")과 조항 토큰의 일치를 추가 신호로 사용 (scoring.js 참고)
    const titleHits = countTitleHits(clauseText, doc.name);
    return { doc, rawScore: semanticScore, keywordHits, typeMatch, titleHits };
  });

  return rankScored(scored);
}

// SYSTEM_PROMPT는 promptVariants.js로 이전되어 A/B 실험이 가능하다 (getPrompt(variant) 사용).

// =====================================================================================
// 판정 파이프라인의 본체: analyzeClause()
// 파일 상단 헤더의 단계 ①~⑥이 이 함수 안에서 순서대로 실행된다. 각 단계에 인라인 주석 표기.
// =====================================================================================
async function analyzeClause(clauseText, contractType, promptVariant = "A", surroundingContext = null) {
  const cached = getCached(clauseText, contractType, promptVariant);
  if (cached) {
    return { ...cached, fromCache: true };
  }

  const matched = await retrieve(clauseText, contractType);

  // ---- [단계 ①] 판정 불가(abstain) 가드레일 ----
  // 검색된 최고 점수가 임계값 미만이면 지식베이스에 유의미한 근거가 없는 것이므로
  // LLM을 호출하지 않고 명시적으로 판정을 보류한다. 약한 근거를 쥐여주면 모델이
  // 그럴싸한 판정을 만들어내는 것(환각의 주요 경로)을 호출 전 단계에서 차단한다.
  if (shouldAbstain(matched, engineInfo.type)) {
    const bestScore = matched[0]?.boostedScore ?? 0;
    return {
      result: {
        risk: "판정불가",
        reason: `지식베이스에서 이 조항과 충분히 유사한 근거를 찾지 못했습니다 (최고 유사도 ${bestScore.toFixed(3)} < 임계값 ${getAbstainThreshold(engineInfo.type)}). 근거 없는 추측성 판정을 방지하기 위해 AI 판정을 보류하며, 법무 담당자의 직접 검토가 필요합니다.`,
        basis: "",
        alternative: "",
        primaryBasisId: "",
      },
      abstained: true,
      references: matched.map((m) => ({
        id: m.doc.id,
        source: m.doc.source,
        name: m.doc.name,
        score: Number(m.rawScore.toFixed(3)),
        finalScore: Number(m.boostedScore.toFixed(3)),
        keywordHits: m.keywordHits,
        titleHits: m.titleHits || 0,
        typeMatch: m.typeMatch,
      })),
      lawApiResult: { skipped: true, reason: "판정 보류로 조회 생략" },
      lawSelectionMethod: "abstained",
      searchEngine: engineInfo.type,
      piiWarning: null,
      llmProvider: null,
    };
  }

  // ---- [단계 ②] 기밀 전처리: PII 마스킹(비가역) + 기밀정보 가명화(가역) ----
  // 1) 개인정보(주민번호/전화번호/이메일)는 마스킹 — 복원할 필요가 없으므로 비가역.
  // 2) 사업 기밀(회사명/금액/사업자·법인번호/계좌)은 플레이스홀더로 가명화 — 응답 수신 후
  //    로컬에서 복원. 원본 기밀정보는 외부 LLM으로 나가지 않는다.
  // 로컬 검색(retrieve)에는 원문을 사용해 의미 검색 정확도를 유지한다.
  const piiScan = scanPII(clauseText);
  let safeClauseText = piiScan.found ? maskPII(clauseText) : clauseText;
  const pseudo = createPseudonymizer();
  safeClauseText = pseudo.apply(safeClauseText);

  const context = matched
    .map(
      (m) =>
        `[id:${m.doc.id} | ${m.doc.source}: ${m.doc.name}] (유사도 ${m.rawScore.toFixed(2)}, 키워드 일치 ${m.keywordHits}건, 계약유형 ${m.typeMatch ? "적용대상" : "적용대상 아님(유추적용 시 명시 필요)"}) ${m.doc.summary}`
    )
    .join("\n");

  const surroundingHtml = surroundingContext
    ? `\n[인접 조항 맥락 (참고용, 판단 근거로 직접 인용하지는 말 것)]\n${surroundingContext}`
    : "";

  const userMessage = `[계약 유형] ${contractType || "미지정"}\n[검토 대상 조항]\n${safeClauseText}${surroundingHtml}\n\n[참고자료]\n${context}`;

  // API 키 확인은 LLM 호출 직전에 수행한다 — 판정불가(abstain) 경로는 LLM이 필요 없으므로
  // 키가 없어도 정상 동작해야 하기 때문이다.
  if (!ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY 또는 OPENAI_API_KEY 중 하나 이상이 설정되어야 합니다. .env 파일을 확인하세요.");
  }

  // ---- [단계 ③~⑥] LLM 판정 + 출력·인용 검증 + 재시도 + 방향 비대칭 조정 ----
  // 실측(2026-07-08): 판정 논리는 옳은데 모델이 인용문을 의역해 검증에 실패하고 강등되는
  // false downgrade가 확인됐다. 검증 실패 시에만 "글자 그대로 복사" 지시를 강화해 1회
  // 재시도한다 — 정상 케이스에는 추가 비용이 없고, 재시도 후에도 실패하면 그때 강등한다.
  const groundingDocs = matched.map((m) => ({ id: m.doc.id, text: m.doc.summary }));
  const expectQuote = promptVariant !== "B"; // 대조군 B는 인용 요구·검증 미적용 (A/B 실험 유지)
  const MAX_CITATION_ATTEMPTS = 2;

  let parsed;
  let llmResult;
  let citation;
  let citationRetried = false;

  for (let attempt = 1; attempt <= MAX_CITATION_ATTEMPTS; attempt++) {
    const retryNudge =
      attempt > 1
        ? `\n\n[재시도 지시] 직전 응답의 quote가 참고자료 원문과 글자 단위 대조에 실패했다. 요약·의역하지 말고, 위 참고자료 본문에서 한 문장을 복사-붙여넣기 하듯 그대로 옮겨 적어라.`
        : "";

    llmResult = await callLLM({
      systemPrompt: getPrompt(promptVariant),
      messages: [{ role: "user", content: userMessage + retryNudge }],
      maxTokens: 1000,
      jsonMode: true,
    });

    const raw = llmResult.text;
    const clean = raw.replace(/```json|```/g, "").trim();
    try {
      parsed = JSON.parse(clean);
    } catch {
      throw new Error(`모델 응답 파싱 실패: ${raw}`);
    }

    // 가명화 복원: LLM 응답 속 플레이스홀더([회사-1] 등)를 원문으로 복원한다 (로컬 처리).
    if (pseudo.found) {
      parsed = pseudo.restoreFields(parsed, ["reason", "basis", "alternative", "quote"]);
    }

    // 출력 가드레일 1: risk 화이트리스트 검증 ("위험"/"주의"/"안전" 외 값은 "주의"로 보정)
    parsed = normalizeRisk(parsed);

    // 출력 가드레일 2: 인용 검증 — 통과하거나 검증 비적용이면 종료, 실패면 1회 재시도
    citation = verifyCitation(parsed, groundingDocs, { expectQuote });
    if (!citation.applicable || citation.verified) break;
    if (attempt < MAX_CITATION_ATTEMPTS) citationRetried = true;
  }

  parsed = enforceCitation(parsed, citation);
  if (citationRetried) parsed.citationRetried = true;

  // ---- 법령/판례 실시간 조회 대상 결정 ----
  // 1순위: Claude가 스스로 지목한 primaryBasisId가 실제 참고자료 목록에 있고, 그 출처가 법령/판례이면 그것을 조회
  // 2순위(폴백): Claude가 지목을 안 했거나 잘못된 id를 준 경우, 키워드가 실제로 겹치는 법령/판례 근거 중 최다 일치 항목을 조회
  // 가드레일: 위 두 경로로 선정된 후보라도, Claude의 판단 이유(reason+basis) 텍스트에서
  //           실제로 이름이나 키워드가 언급되지 않으면 최종적으로 조회를 차단한다.
  //           (추가 API 호출 없이, 이미 받은 응답 텍스트만 재검사하므로 비용이 들지 않는다)
  let lawApiResult = null;
  let lawSelectionMethod = "skipped";

  const reasoningText = `${parsed.reason || ""} ${parsed.basis || ""}`;

  // 법령/판례 계열 출처 판별. 요약("법령"/"판례")과 사전 인덱싱 원문("법령원문"/"판례원문")
  // 모두 포함해야 한다 — 요약 대체(superseding) 적용 후에는 원문 청크가 근거가 되기 때문.
  const isLegalSource = (doc) =>
    doc.source === "법령" ||
    doc.source === "판례" ||
    doc.source === "법령원문" ||
    doc.source === "판례원문" ||
    doc.source === "해석례원문";

  const claimed = matched.find((m) => m.doc.id === parsed.primaryBasisId);
  let candidateDoc = null;
  if (claimed && isLegalSource(claimed.doc)) {
    candidateDoc = claimed.doc;
    lawSelectionMethod = "llm-selected";
  } else {
    const candidates = matched
      .filter((m) => isLegalSource(m.doc) && m.keywordHits > 0)
      .sort((a, b) => b.keywordHits - a.keywordHits || b.rawScore - a.rawScore);
    if (candidates.length > 0) {
      candidateDoc = candidates[0].doc;
      lawSelectionMethod = "keyword-fallback";
    }
  }

  if (candidateDoc && isMentionedInReasoning(candidateDoc, reasoningText)) {
    // 사전 인덱싱 원문 청크는 이미 공식 텍스트·메타데이터를 갖고 있으므로 API 재호출 없이
    // 로컬에서 카드를 조립한다. 요약 항목("법령"/"판례")만 실시간 API 조회를 수행한다.
    const local = buildLocalLawApiResult(candidateDoc);
    lawApiResult = local || (await searchByReference(candidateDoc));
  } else if (candidateDoc) {
    lawApiResult = {
      skipped: true,
      reason: "가드레일 차단: 후보 근거가 판단 이유 텍스트에서 실제로 언급되지 않음",
    };
    lawSelectionMethod = "guardrail-blocked";
  } else {
    lawApiResult = {
      skipped: true,
      reason: "LLM이 지목한 근거 및 키워드 일치 근거 모두 법령/판례 출처가 아님",
    };
  }

  // 거버넌스 가드레일: 채택된 근거가 사내기준이면 검수 상태·최신성을 점검해 경고를 부착한다.
  // (법령·판례 원문과 달리 사내기준의 품질은 프로세스로 통제되므로, 그 상태를 투명하게 노출)
  const primaryDoc = matched.find((m) => m.doc.id === parsed.primaryBasisId)?.doc;
  const governanceCheck = checkKbGovernance(primaryDoc);
  const governanceWarnings = governanceCheck && governanceCheck.warnings.length > 0 ? governanceCheck.warnings : null;

  const output = {
    result: parsed,
    governanceWarnings,
    references: matched.map((m) => ({
      id: m.doc.id,
      source: m.doc.source,
      governance: m.doc.source === "사내기준" ? checkKbGovernance(m.doc) : null,
      name: m.doc.name,
      score: Number(m.rawScore.toFixed(3)),
      finalScore: Number(m.boostedScore.toFixed(3)),
      keywordHits: m.keywordHits,
      titleHits: m.titleHits || 0,
      typeMatch: m.typeMatch,
    })),
    lawApiResult,
    lawSelectionMethod,
    searchEngine: engineInfo.type,
    piiWarning: piiScan.found ? piiScan.matches : null,
    pseudonymized: pseudo.found ? pseudo.summary() : null,
    llmProvider: llmResult.provider,
  };

  setCached(clauseText, contractType, promptVariant, output);
  return output;
}

// =====================================================================================
// API 엔드포인트
// analyze(단일 조항) · analyze-react(자율 조사, 실험) · upload-analyze(전체 업로드) · followup(후속 질문) · conflict-check(모순 검토) · history(HITL 이력)
// =====================================================================================
app.post("/api/analyze", async (req, res) => {
  const { clauseText, contractType, promptVariant } = req.body;

  if (!clauseText || !clauseText.trim()) {
    return res.status(400).json({ error: "clauseText가 필요합니다." });
  }

  try {
    const output = await analyzeClause(clauseText, contractType, promptVariant || "A");
    return res.json(output);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "서버 오류가 발생했습니다.", detail: err.message });
  }
});

// ---- ReAct(도구 호출) 모드 분석 ----
// 기존 /api/analyze(단일 RAG 호출)와 별개로 유지되는 실험적 엔드포인트.
// LLM이 스스로 추가 조사가 필요하다고 판단하면 도구를 호출하는 방식이다.
// llmProvider.js의 멀티 프로바이더(Claude/OpenAI) 폴백을 그대로 사용한다.
app.post("/api/analyze-react", async (req, res) => {
  const { clauseText, contractType } = req.body;

  if (!clauseText || !clauseText.trim()) {
    return res.status(400).json({ error: "clauseText가 필요합니다." });
  }
  if (!ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "ANTHROPIC_API_KEY 또는 OPENAI_API_KEY 중 하나 이상이 필요합니다." });
  }

  try {
    // 입력 가드레일: /api/analyze와 동일하게 PII 마스킹 + 기밀정보 가명화를 거친다.
    // 로컬 검색(retrieve)에는 원문을 사용해 의미 검색 정확도를 유지한다.
    // (참고: ReAct 모드는 도구로 추가 조사가 가능하므로 abstain을 적용하지 않는다)
    const piiScan = scanPII(clauseText);
    let safeClauseText = piiScan.found ? maskPII(clauseText) : clauseText;
    const pseudo = createPseudonymizer();
    safeClauseText = pseudo.apply(safeClauseText);

    const matched = await retrieve(clauseText, contractType);
    const context = matched
      .map(
        (m) =>
          `[id:${m.doc.id} | ${m.doc.source}: ${m.doc.name}] (유사도 ${m.rawScore.toFixed(2)}) ${m.doc.summary}`
      )
      .join("\n");

    const userMessage = `[계약 유형] ${contractType || "미지정"}\n[검토 대상 조항]\n${safeClauseText}\n\n[1차 참고자료 (하이브리드 검색 결과)]\n${context}`;
    const tools = buildTools(knowledgeBase);

    const { finalText, trace, steps } = await runReActLoop({
      systemPrompt: PROMPT_REACT,
      initialUserMessage: userMessage,
      tools,
      knowledgeBase,
      retrieveFn: retrieve,
    });

    // ReAct 최종 응답 파싱 견고화: 모델이 JSON 앞뒤에 설명 텍스트를 붙이는 경우가 있어
    // (실측: "ReAct 최종 응답 파싱 실패" 발생) 통짜 파싱 실패 시 첫 '{'~마지막 '}' 구간을
    // 추출해 한 번 더 시도한다.
    const clean = finalText.replace(/```json|```/g, "").trim();
    let parsed;
    try {
      parsed = JSON.parse(clean);
    } catch {
      const start = clean.indexOf("{");
      const end = clean.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try {
          parsed = JSON.parse(clean.slice(start, end + 1));
        } catch {
          return res.status(502).json({ error: "ReAct 최종 응답 파싱 실패", raw: finalText, trace });
        }
      } else {
        return res.status(502).json({ error: "ReAct 최종 응답 파싱 실패", raw: finalText, trace });
      }
    }

    // 가명화 복원 → risk 화이트리스트 검증 → 인용 검증 (analyzeClause와 동일한 3단 출력 가드레일)
    if (pseudo.found) parsed = pseudo.restoreFields(parsed, ["reason", "basis", "alternative", "quote"]);
    parsed = normalizeRisk(parsed);
    // ReAct의 인용 대조 대상에는 최초 검색 top-3뿐 아니라 "도구 관찰로 모델이 실제 읽은 문서"도
    // 포함해야 한다. 미포함 시 도구로 조회한 문서의 정당한 직인용이 검증에 실패하는
    // false downgrade가 발생한다 (실측 발견, 2026-07-08).
    const toolGrounding = trace
      .filter((t) => t.type === "observation" && typeof t.result === "string")
      .map((t, i) => ({ id: `tool-obs-${i + 1}`, text: t.result }));
    const groundingDocs = [
      ...matched.map((m) => ({ id: m.doc.id, text: m.doc.summary })),
      ...toolGrounding,
    ];
    parsed = enforceCitation(parsed, verifyCitation(parsed, groundingDocs, { expectQuote: true }));

    return res.json({
      result: parsed,
      trace,
      steps,
      piiWarning: piiScan.found ? piiScan.matches : null,
      pseudonymized: pseudo.found ? pseudo.summary() : null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "ReAct 분석 중 오류가 발생했습니다.", detail: err.message });
  }
});

// ---- 계약서 파일 전체 업로드 → 텍스트 추출 → 조항 자동분리 → 일괄 분석 ----
async function extractTextFromFile(file, fileName) {
  const ext = path.extname(fileName).toLowerCase();

  if (ext === ".pdf") {
    const data = await pdfParse(file.buffer);
    const quality = assessPdfExtraction(data.text, data.numpages);
    if (!quality.ok) {
      const err = new Error(PDF_EXTRACTION_FAILURE_MESSAGE);
      err.statusCode = 422;
      throw err;
    }
    return data.text;
  }
  if (ext === ".docx") {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    return result.value;
  }
  if (ext === ".txt") {
    return file.buffer.toString("utf-8");
  }
  throw new Error(`지원하지 않는 파일 형식입니다: ${ext} (pdf, docx, txt만 지원)`);
}

app.post("/api/upload-analyze", uploadSingleFile, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "업로드된 파일이 없습니다." });
  }
  const { contractType } = req.body;
  // multer는 멀티파트 파일명을 기본적으로 latin1로 해석하므로, 한글 등 비ASCII 파일명은 utf8로 재해석해야 한다.
  const decodedFileName = Buffer.from(req.file.originalname, "latin1").toString("utf8");

  try {
    const fullText = await extractTextFromFile(req.file, decodedFileName);
    if (!fullText || !fullText.trim()) {
      return res.status(400).json({ error: "파일에서 텍스트를 추출하지 못했습니다." });
    }

    const split = splitIntoClauses(fullText, MAX_CLAUSES_PER_UPLOAD);
    const documentPiiScan = scanPII(fullText);

    const clauseResults = [];
    for (let i = 0; i < split.clauses.length; i++) {
      const clauseText = split.clauses[i];
      const surroundingContext = buildSurroundingContext(split.clauses, i);

      try {
        const analysis = await analyzeClause(clauseText, contractType, "A", surroundingContext);
        clauseResults.push({ index: i + 1, clauseText, ...analysis });
      } catch (err) {
        clauseResults.push({
          index: i + 1,
          clauseText,
          error: err.message,
        });
      }
    }

    return res.json({
      fileName: decodedFileName,
      splitMethod: split.method,
      totalClausesFound: split.totalFound,
      truncated: split.truncated,
      maxClauses: MAX_CLAUSES_PER_UPLOAD,
      analyzedCount: clauseResults.length,
      clauses: clauseResults,
      piiWarning: documentPiiScan.found ? documentPiiScan.matches : null,
    });
  } catch (err) {
    console.error(err);
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    return res.status(500).json({ error: "파일 처리 중 오류가 발생했습니다.", detail: err.message });
  }
});

// ---- 분석 결과에 대한 후속 대화 (Human-in-the-loop 보조) ----
app.post("/api/followup", async (req, res) => {
  const { clauseText, contractType, previousResult, question, history } = req.body;

  if (!question || !question.trim()) {
    return res.status(400).json({ error: "question이 필요합니다." });
  }
  if (!ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "ANTHROPIC_API_KEY 또는 OPENAI_API_KEY가 필요합니다." });
  }

  // 입력 가드레일: 후속 질문 경로도 외부 LLM으로 나가는 모든 텍스트(조항 원문, 기존 판단,
  // 사용자 질문, 이전 대화 이력)에 PII 마스킹을 적용한다. 담당자가 질문에 실명·연락처 등을
  // 섞어 입력하는 경우까지 방어하기 위함이다.
  // 하나의 가명화기를 조항·기존판단·질문·이력 전체에 공유해 동일 실체가 동일 플레이스홀더로
  // 일관되게 치환되도록 한다. 답변 수신 후 로컬에서 복원한다.
  const pseudo = createPseudonymizer();
  const protect = (t) => pseudo.apply(maskPII(t || ""));

  const followupSystemPrompt = `너는 방금 계약서 조항을 검토한 AI Agent다.
아래는 네가 이미 내린 판단이다. 법무 담당자가 이 판단에 대해 추가 질문을 하면,
기존 판단과 일관되게, 그리고 근거 없이 새로운 사실을 지어내지 않고 답하라.
판단을 바꿀 만한 새로운 정보가 없다면 원래 판단을 유지하고, 답변은 3문장 이내로 간결하게 하라.
일반 텍스트로만 답하고 JSON 형식을 쓰지 마라.

[검토했던 조항] ${protect(clauseText)}
[계약 유형] ${contractType || "미지정"}
[기존 판단] 위험도: ${previousResult?.risk || "-"} / 이유: ${protect(previousResult?.reason || "-")} / 대안: ${protect(previousResult?.alternative || "-")}`;

  const messages = [
    ...(Array.isArray(history) ? history : []).map((h) => ({
      role: h.role === "assistant" ? "assistant" : "user",
      content: protect(h.content),
    })),
    { role: "user", content: protect(question) },
  ];

  try {
    const llmResult = await callLLM({
      systemPrompt: followupSystemPrompt,
      messages,
      maxTokens: 500,
    });

    const answer = pseudo.restore(llmResult.text.trim()) || "응답을 생성하지 못했습니다.";

    return res.json({ answer, provider: llmResult.provider });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "후속 질문 처리 중 오류가 발생했습니다.", detail: err.message });
  }
});

// ---- 계약서 전체 종합분석 (조항 간 모순·충돌 탐지) ----
app.post("/api/conflict-check", async (req, res) => {
  const { clauses } = req.body;

  if (!Array.isArray(clauses) || clauses.length < 2) {
    return res.status(400).json({ error: "2개 이상의 조항 배열이 필요합니다." });
  }
  if (!ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "ANTHROPIC_API_KEY 또는 OPENAI_API_KEY가 필요합니다." });
  }

  try {
    // 동일 문서의 재검토는 캐시로 응답한다 — 실행 간 결과가 흔들리지 않도록 (판정 일관성과 동일 원칙).
    // 캐시 키는 조항 텍스트 전체의 해시이며, 프롬프트 개정 시 무효화되도록 버전을 포함한다.
    const conflictCacheKey = clauses.map((c) => `${c.index}:${(c.clauseText || "").trim()}`).join("\n");
    const cachedEntry = getCached(conflictCacheKey, "__conflict__", "v6");
    const cachedConflicts = sanitizeCachedConflicts(cachedEntry);
    if (cachedConflicts) {
      return res.json({ conflicts: cachedConflicts, fromCache: true });
    }

    // 입력 가드레일: PII 마스킹 + 기밀정보 가명화. 가명화기를 전체 조항에 공유하여
    // 같은 회사·금액이 조항마다 동일 플레이스홀더로 나타나야 모순 탐지가 가능하다.
    const pseudo = createPseudonymizer();
    const safeClauses = clauses.map((c) => ({ ...c, clauseText: pseudo.apply(maskPII(c.clauseText || "")) }));
    const { systemPrompt, userMessage } = buildConflictCheckPrompt(safeClauses);

    const llmResult = await callLLM({
      systemPrompt,
      messages: [{ role: "user", content: userMessage }],
      maxTokens: 1200,
      jsonMode: true,
    });

    const raw = llmResult.text;

    let conflicts;
    try {
      const validIndexes = new Set(clauses.map((c) => c.index).filter((n) => Number.isInteger(n)));
      conflicts = parseConflictResponse(raw, validIndexes);
    } catch {
      return res.status(502).json({ error: "모델 응답 파싱 실패", raw });
    }

    // 모순 설명 속 플레이스홀더를 원문으로 복원한다 (로컬 처리)
    const restored = conflicts.map((c) => ({ ...c, description: pseudo.restore(c.description) }));
    setCached(conflictCacheKey, "__conflict__", "v6", { conflicts: restored });
    return res.json({ conflicts: restored });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "종합분석 중 오류가 발생했습니다.", detail: err.message });
  }
});

app.post("/api/generate-report", async (req, res) => {
  const { fileName, contractType, clauses } = req.body;

  if (!Array.isArray(clauses) || clauses.length === 0) {
    return res.status(400).json({ error: "clauses 배열이 필요합니다." });
  }

  try {
    const buffer = await generateBatchReportDocx({
      fileName: fileName || "계약서",
      contractType: contractType || "미지정",
      generatedAt: new Date().toLocaleString("ko-KR"),
      clauses,
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.setHeader("Content-Disposition", `attachment; filename="contract_review_report.docx"`);
    return res.send(buffer);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "보고서 생성 중 오류가 발생했습니다.", detail: err.message });
  }
});

app.get("/api/status", (req, res) => {
  res.json({
    searchEngine: engineInfo ? engineInfo.type : "초기화 중",
    knowledgeBaseSize: knowledgeBase.length,
    externalSourceChunks: externalChunkCount,
    supersededSummaries: supersededCount,
    lawApiConfigured: Boolean(process.env.LAW_API_KEY),
    maxClausesPerUpload: MAX_CLAUSES_PER_UPLOAD,
    cache: getCacheStats(),
    llmProviders: {
      claude: Boolean(process.env.ANTHROPIC_API_KEY),
      openai: Boolean(process.env.OPENAI_API_KEY),
    },
  });
});

app.get("/api/guardrail-architecture", (req, res) => {
  res.json(GUARDRAIL_ARCHITECTURE);
});

// ---- 승인/반려 이력 저장 및 조회 ----
app.post("/api/history", async (req, res) => {
  const { contractType, clauseText, risk, primaryBasisId, action, comment } = req.body;

  if (!action || !["approved", "rejected"].includes(action)) {
    return res.status(400).json({ error: "action은 approved 또는 rejected여야 합니다." });
  }

  // 위험 등급을 담당자가 승인한 경우, 즉시 확정하지 않고 팀장 승인 대기 상태로 저장한다.
  // (2단계 승인 워크플로우: 위험 조항은 담당자 승인만으로 최종 확정되지 않음)
  const status = action === "approved" && risk === "위험" ? "pending_supervisor" : action === "approved" ? "approved" : "rejected";

  try {
    const store = await getHistoryStore();
    store.addRecord({
      timestamp: new Date().toISOString(),
      contractType: contractType || "",
      clauseText: maskPII(clauseText || ""), // 이력 파일에 개인정보 원문이 남지 않도록 저장 전 마스킹
      risk: risk || "",
      primaryBasisId: primaryBasisId || "",
      action,
      comment: comment || "",
      status,
    });
    return res.json({ success: true, backend: store.type, status });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "이력 저장 중 오류가 발생했습니다.", detail: err.message });
  }
});

app.post("/api/history/:id/supervisor-approve", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { supervisorComment } = req.body;

  if (!id) return res.status(400).json({ error: "유효한 id가 필요합니다." });

  try {
    const store = await getHistoryStore();
    const updated = store.updateSupervisorApproval(id, { supervisorComment });
    if (!updated) return res.status(404).json({ error: "해당 id의 이력을 찾을 수 없습니다." });
    return res.json({ success: true, record: updated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "팀장 승인 처리 중 오류가 발생했습니다.", detail: err.message });
  }
});

app.get("/api/history", async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const offset = parseInt(req.query.offset) || 0;

  try {
    const store = await getHistoryStore();
    const records = store.listRecords({ limit, offset });
    const stats = store.getStats();
    return res.json({ backend: store.type, records, stats });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "이력 조회 중 오류가 발생했습니다.", detail: err.message });
  }
});

initSearchEngine()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Contract Guardian 서버가 http://localhost:${PORT} 에서 실행 중입니다.`);
    });
  })
  .catch((err) => {
    console.error("검색엔진 초기화 실패:", err);
    process.exit(1);
  });
