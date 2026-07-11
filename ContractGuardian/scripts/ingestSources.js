// 외부 공식 원문 일괄 인덱싱 스크립트 (법령 조문 + 판례 판시사항·판결요지).
//
// 지식베이스(knowledge_base.json)의 '법령'/'판례' 출처 항목들이 참조하는 원문을
// 국가법령정보센터 Open API에서 받아 청크로 변환하여 external_sources.json에 저장한다.
// - 법령: 전체 조문을 조문 단위 청크로 (법령명·조문번호·시행일자·링크 메타 포함)
// - 판례: 판시사항·판결요지·참조조문을 하나의 청크로 (법원이 작성한 공식 텍스트이므로
//   직접 작성한 요약과 달리 "원문" 지위를 가진다. 판결 전문은 수십 쪽이라 비효율적)
//
// 서버는 기동 시 이 파일이 존재하면 검색 코퍼스에 병합하고, 원문이 확보된 법령/판례의
// 자작 요약 항목은 검색에서 제외한다(요약 대체 — server.js 참고).
//
// 실행 (LAW_API_KEY가 .env에 설정되어 있어야 함):
//   npm run ingest
//
// 결과 파일(external_sources.json)은 공공데이터이므로 저장소에 커밋해 함께 배포하면
// 다른 사용자는 이 명령을 실행할 필요가 없다. 법령 개정·판례 갱신 대응을 위해
// 배포자가 주기적(예: 월 1회) 재실행하는 것을 권장한다.

import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  extractLawQuery,
  extractCaseQuery,
  fetchLawMeta,
  fetchLawBody,
  fetchCaseMetaList,
  fetchCaseBody,
  fetchExpcList,
  fetchExpcBody,
  EXPC_QUERY_MAP,
} from "../src/services/lawApi.js";
import {
  inheritSearchHints,
  inheritCaseHints,
  buildLawArticleChunks,
  buildCaseChunk,
  buildExpcChunk,
} from "../src/kb/buildChunks.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KB_PATH = path.join(__dirname, "..", "data", "knowledge_base.json");
const OUT_PATH = path.join(__dirname, "..", "data", "external_sources.json");

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!process.env.LAW_API_KEY) {
    console.error("LAW_API_KEY가 설정되지 않았습니다. .env를 확인하세요.");
    process.exit(1);
  }

  const kb = JSON.parse(fs.readFileSync(KB_PATH, "utf-8"));
  const allChunks = [];
  const failures = []; // 완전성 추적: 실패한 소스는 마지막에 경고로 모아 보여준다

  // ---- 1) 법령: 전체 조문 인덱싱 ----
  const lawQueries = new Set();
  for (const doc of kb) {
    if (doc.source !== "법령") continue;
    const q = extractLawQuery(doc.name);
    if (q) lawQueries.add(q);
  }
  console.log(`[법령] 인덱싱 대상 ${lawQueries.size}건: ${[...lawQueries].join(", ")}`);

  for (const query of lawQueries) {
    process.stdout.write(`- ${query} ... `);
    const meta = await fetchLawMeta(query);
    if (meta.skipped) {
      console.log(`건너뜀 (${meta.reason})`);
      failures.push(`법령: ${query} (${meta.reason})`);
      continue;
    }
    const body = await fetchLawBody(meta.mst);
    if (body.skipped) {
      console.log(`본문 조회 실패 (${body.reason})`);
      failures.push(`법령: ${query} (${body.reason})`);
      continue;
    }
    const hints = inheritSearchHints(kb, query, extractLawQuery);
    const chunks = buildLawArticleChunks({ meta, articles: body.articles, hints, sourceQuery: query });
    allChunks.push(...chunks);
    console.log(`${chunks.length}개 조문 (시행 ${meta.effectiveDate})`);
    await delay(500); // API 부담 완화
  }

  // ---- 2) 판례: 판시사항·판결요지 인덱싱 ----
  const caseQueries = new Set();
  for (const doc of kb) {
    if (doc.source !== "판례") continue;
    const q = extractCaseQuery(doc.name);
    if (q) caseQueries.add(q);
  }
  console.log(`\n[판례] 인덱싱 대상 ${caseQueries.size}건: ${[...caseQueries].join(", ")}`);

  for (const query of caseQueries) {
    process.stdout.write(`- ${query} ... `);
    const list = await fetchCaseMetaList(query, 5);
    if (list.skipped) {
      console.log(`건너뜀 (${list.reason})`);
      failures.push(`판례: ${query} (${list.reason})`);
      continue;
    }
    // 검색 상위 판례에 본문이 없을 수 있으므로, 본문이 있는 판례가 나올 때까지 순차 시도
    let added = false;
    for (const meta of list.items) {
      if (!meta.caseId) continue;
      const body = await fetchCaseBody(meta.caseId);
      await delay(500);
      if (body.skipped) continue;
      const hints = inheritCaseHints(kb, query, extractCaseQuery);
      const chunk = buildCaseChunk({ meta, body, hints, sourceQuery: query });
      if (chunk) {
        allChunks.push(chunk);
        console.log(`1건 (${meta.courtName || "법원"} ${meta.caseNumber || ""})`);
        added = true;
        break;
      }
    }
    if (!added) {
      console.log("본문 있는 판례를 상위 5건에서 찾지 못함 (extractCaseQuery의 검색어 변경 고려)");
      failures.push(`판례: ${query} (본문 있는 판례 없음)`);
    }
  }

  // ---- 3) 법령해석례: 각 법령의 핵심 쟁점 키워드로 관련 유권해석 인덱싱 ----
  // (조문-판례 사이의 "적용 여부" 간극을 메우는 법제처 유권해석 계층)
  const expcTargets = [...lawQueries].filter((q) => EXPC_QUERY_MAP[q]);
  console.log(`\n[해석례] 인덱싱 대상 법령 ${expcTargets.length}건 (법령당 최대 2건)`);

  for (const lawQuery of expcTargets) {
    const { query: expcQuery, mustInclude } = EXPC_QUERY_MAP[lawQuery];
    process.stdout.write(`- ${lawQuery} → "${expcQuery}" ... `);
    // 넉넉히 검색한 뒤(5건) 안건명에 법령명이 실제 포함된 건만 걸러 상위 2건 채택.
    // 쟁점 키워드가 우연히 겹치는 무관한 법률의 해석례를 배제하기 위함 (실측으로 확인된 문제).
    const list = await fetchExpcList(expcQuery, 5);
    if (list.skipped) {
      console.log(`건너뜀 (${list.reason})`);
      failures.push(`해석례: ${lawQuery} (${list.reason})`);
      continue;
    }
    const relevant = list.items.filter((it) => it.expcId && (it.title || "").includes(mustInclude));
    const filteredOut = list.items.length - relevant.length;
    const hints = inheritSearchHints(kb, lawQuery, extractLawQuery);
    let added = 0;
    for (const item of relevant) {
      if (added >= 2) break;
      const body = await fetchExpcBody(item.expcId);
      await delay(500);
      if (body.skipped) continue;
      const chunk = buildExpcChunk({ item, body, hints, sourceQuery: expcQuery });
      if (chunk) {
        allChunks.push(chunk);
        added += 1;
      }
    }
    console.log(`${added}건${filteredOut > 0 ? ` (법령명 불일치 ${filteredOut}건 배제)` : ""}`);
  }

  fs.writeFileSync(OUT_PATH, JSON.stringify(allChunks, null, 2), "utf-8");
  const lawCount = allChunks.filter((c) => c.source === "법령원문").length;
  const caseCount = allChunks.filter((c) => c.source === "판례원문").length;
  const expcCount = allChunks.filter((c) => c.source === "해석례원문").length;
  console.log(`\n총 ${allChunks.length}개 청크(법령 조문 ${lawCount} + 판례 ${caseCount} + 해석례 ${expcCount})를 ${OUT_PATH}에 저장했습니다.`);
  if (failures.length > 0) {
    // 실패 성격 구분: 네트워크성 오류(fetch failed, 응답 오류)는 재실행으로 해결되지만,
    // "본문 있는 판례 없음" 등 데이터 부재는 API 자체의 한계라 재실행해도 동일하다.
    const transient = failures.filter((f) => /fetch failed|응답 오류|JSON이 아닌/.test(f));
    const permanent = failures.filter((f) => !/fetch failed|응답 오류|JSON이 아닌/.test(f));
    console.log(`\n⚠ 수집되지 않은 항목 ${failures.length}건:`);
    for (const f of failures) console.log(`  - ${f}`);
    if (transient.length > 0) {
      console.log(`  → 일시적 오류 ${transient.length}건: 재실행하면 해결될 가능성이 높습니다. 커밋 전 재실행하세요.`);
    }
    if (permanent.length > 0 && transient.length === 0) {
      console.log("  → 데이터 부재(API 미제공)로 재실행해도 동일합니다. 해당 항목의 자작 요약이 검색에 유지되므로 이 파일을 커밋해도 됩니다.");
    }
  } else {
    console.log("모든 대상 소스가 수집되었습니다. 이 파일을 저장소에 커밋해 배포하세요.");
  }
  console.log("서버를 재시작하면 검색 코퍼스에 자동 병합되고, 해당 출처의 자작 요약은 검색에서 제외됩니다.");
}

main().catch((err) => {
  console.error("인덱싱 실패:", err);
  process.exit(1);
});
