// 평가 스크립트: testset.json의 각 케이스를 실제 서버(/api/analyze)에 요청하여
// 예측 위험도와 정답 라벨을 비교하고, 정확도·정밀도·재현율·F1을 계산한다.
//
// 실행 전제: `npm start`로 서버가 로컬에서 실행 중이어야 하며,
// .env에 유효한 ANTHROPIC_API_KEY가 설정되어 있어야 한다.
// (24건의 실제 API 호출이 발생하므로 소액의 비용이 든다 — 참고용 안내)
//
// 실행: node eval/evaluate.js          (프롬프트 A, 기본값)
//      node eval/evaluate.js --variant=B   (프롬프트 B, A/B 비교용)

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = process.env.EVAL_BASE_URL || "http://localhost:3000";
const LABELS = ["위험", "주의", "안전", "판정불가"];

const variantArg = process.argv.find((a) => a.startsWith("--variant="));
const PROMPT_VARIANT = variantArg ? variantArg.split("=")[1].toUpperCase() : "A";
const RESULT_FILE = `eval_results_${PROMPT_VARIANT}.json`;

const testset = JSON.parse(
  fs.readFileSync(path.join(__dirname, "testset.json"), "utf-8")
);

function fmtPct(v) {
  return v === null || v === undefined ? "N/A" : (v * 100).toFixed(1) + "%";
}

async function run() {
  console.log(`=== 프롬프트 변형: ${PROMPT_VARIANT} ===\n`);
  const results = [];

  for (const tc of testset) {
    process.stdout.write(`[${tc.id}] 분석 중... `);
    try {
      const res = await fetch(`${BASE_URL}/api/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clauseText: tc.clauseText,
          contractType: tc.contractType,
          promptVariant: PROMPT_VARIANT,
        }),
      });
      const data = await res.json();
      const predicted = data?.result?.risk || "오류";
      const correct = predicted === tc.expectedRisk;
      results.push({
        ...tc,
        predicted,
        correct,
        reason: data?.result?.reason || "",
        abstained: data?.abstained === true,
        citationVerified: data?.result?.citationVerified ?? null,
        citationDowngraded: data?.result?.citationDowngraded === true,
      });
      console.log(`정답:${tc.expectedRisk} / 예측:${predicted} ${correct ? "✅" : "❌"}`);
    } catch (err) {
      results.push({ ...tc, predicted: "오류", correct: false, error: err.message });
      console.log(`요청 실패: ${err.message}`);
    }
    // 연속 호출 사이 약간의 지연 (서버/API 부담 완화)
    await new Promise((r) => setTimeout(r, 300));
  }

  // ---- 혼동행렬(confusion matrix) 계산 ----
  const matrix = {};
  for (const a of LABELS) {
    matrix[a] = {};
    for (const b of LABELS) matrix[a][b] = 0;
  }
  for (const r of results) {
    if (!LABELS.includes(r.predicted) || !LABELS.includes(r.expectedRisk)) continue;
    matrix[r.expectedRisk][r.predicted] += 1;
  }

  const total = results.length;
  const correctCount = results.filter((r) => r.correct).length;
  const accuracy = total > 0 ? correctCount / total : null;

  const perClass = {};
  for (const label of LABELS) {
    const tp = matrix[label][label] || 0;
    const fn = LABELS.filter((l) => l !== label).reduce(
      (sum, l) => sum + (matrix[label][l] || 0),
      0
    );
    const fp = LABELS.filter((l) => l !== label).reduce(
      (sum, l) => sum + (matrix[l][label] || 0),
      0
    );
    const precision = tp + fp > 0 ? tp / (tp + fp) : null;
    const recall = tp + fn > 0 ? tp / (tp + fn) : null;
    const f1 =
      precision !== null && recall !== null && precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : null;
    perClass[label] = { tp, fp, fn, precision, recall, f1 };
  }

  console.log("\n========== 평가 결과 요약 ==========");
  console.log(`전체 정확도(Accuracy): ${fmtPct(accuracy)} (${correctCount}/${total})`);
  console.log("\n혼동행렬 (행: 정답, 열: 예측)");
  console.log("        " + LABELS.map((l) => l.padStart(6)).join(" "));
  for (const a of LABELS) {
    console.log(a.padStart(6) + "  " + LABELS.map((b) => String(matrix[a][b]).padStart(6)).join(" "));
  }
  console.log("\n클래스별 지표");
  for (const label of LABELS) {
    const c = perClass[label];
    console.log(
      `[${label}] Precision=${fmtPct(c.precision)}  Recall=${fmtPct(c.recall)}  F1=${fmtPct(c.f1)}  (TP=${c.tp}, FP=${c.fp}, FN=${c.fn})`
    );
  }

  const oversightRate =
    results.filter((r) => r.expectedRisk === "안전" && r.predicted !== "안전").length /
    Math.max(1, results.filter((r) => r.expectedRisk === "안전").length);
  const missRate =
    results.filter((r) => r.expectedRisk === "위험" && r.predicted !== "위험").length /
    Math.max(1, results.filter((r) => r.expectedRisk === "위험").length);

  console.log(`\n과잉경고율(안전을 위험/주의로 오판): ${fmtPct(oversightRate)}`);
  console.log(`위험 누락률(위험을 안전/주의로 오판): ${fmtPct(missRate)}`);

  // ---- 환각 억제 지표 ----
  // 1) 환각 회피율(abstain recall): 지식베이스 커버리지 밖("판정불가" 라벨) 케이스에서
  //    실제로 판정을 보류한 비율. 낮으면 근거 없는 조항에 그럴싸한 판정을 내린다는 뜻.
  const abstainCases = results.filter((r) => r.expectedRisk === "판정불가");
  const abstainRecall = abstainCases.length > 0
    ? abstainCases.filter((r) => r.predicted === "판정불가").length / abstainCases.length
    : null;
  // 2) 인용 검증 통과율: LLM 판정 케이스 중 인용문이 근거 원문에 실제 존재한 비율.
  //    (대조군 B는 citationVerified=null이라 자동 제외됨)
  const cited = results.filter((r) => r.citationVerified !== null && r.citationVerified !== undefined);
  const citationPassRate = cited.length > 0
    ? cited.filter((r) => r.citationVerified === true).length / cited.length
    : null;
  const downgradedCount = results.filter((r) => r.citationDowngraded).length;

  console.log(`환각 회피율(커버리지 밖 조항의 판정 보류): ${fmtPct(abstainRecall)} (대상 ${abstainCases.length}건)`);
  console.log(`인용 검증 통과율: ${fmtPct(citationPassRate)} (검증 대상 ${cited.length}건, 강등 ${downgradedCount}건)`);

  const output = {
    generatedAt: new Date().toISOString(),
    total,
    correctCount,
    accuracy,
    matrix,
    perClass,
    oversightRate,
    missRate,
    abstainRecall,
    citationPassRate,
    citationDowngradedCount: downgradedCount,
    results,
  };

  fs.writeFileSync(
    path.join(__dirname, RESULT_FILE),
    JSON.stringify(output, null, 2)
  );
  console.log(`\n상세 결과가 eval/${RESULT_FILE}에 저장되었습니다.`);
}

run();
