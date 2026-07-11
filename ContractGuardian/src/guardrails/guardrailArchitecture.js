// 가드레일 아키텍처 명시적 정리.
// 이 프로젝트에는 개발 과정에서 필요에 따라 추가된 여러 보호장치가 있는데,
// 이들을 업계 표준 5단계 가드레일 구조(입력 → 계획/추론 → 툴 실행 → 출력 → 모니터링/피드백)에
// 명시적으로 매핑해 문서화한다. 실제 로직은 각 원본 모듈(piiScanner.js, guardrail.js 등)에
// 그대로 있고, 이 파일은 "어떤 코드가 어느 단계에 해당하는지"를 한눈에 보여주는 지도 역할을 한다.

export const GUARDRAIL_ARCHITECTURE = {
  "1_입력": {
    label: "입력 Guardrail",
    purpose: "사용자 입력에서 민감정보를 사전 탐지·차단",
    implementedBy: [
      "piiScanner.js: scanPII(), maskPII() — 개인정보 비가역 마스킹",
      "pseudonymizer.js: createPseudonymizer() — 사업 기밀(회사명·금액·사업자번호·계좌) 가역 가명화. 원본은 외부로 나가지 않고 응답 수신 후 로컬 복원",
    ],
    appliedAt: [
      "analyzeClause() 진입 시 — /api/analyze, /api/upload-analyze (server.js)",
      "/api/analyze-react — 외부 전송용 조항 텍스트 마스킹",
      "/api/followup — 조항·기존판단·질문·대화이력 전체 마스킹",
      "/api/conflict-check — 조항 배열 마스킹",
      "/api/history 저장 시 — 디스크에 원문 미보존",
    ],
  },
  "2_계획추론": {
    label: "계획/추론 Guardrail",
    purpose: "LLM이 근거 없이 확신하거나, 무관한 근거를 채택하지 않도록 검증",
    implementedBy: [
      "scoring.js: shouldAbstain() — 검색 최고 점수가 엔진별 임계값 미만이면 LLM을 호출하지 않고 '판정불가' 반환 (근거 없는 판정 자체를 사전 차단)",
      "guardrail.js: isMentionedInReasoning() — 채택 근거가 실제 판단 이유에 언급되는지 검증",
      "server.js: primaryBasisId가 실제 참고자료 목록에 존재하는지 검증 (LLM 자기지목 검증)",
      "server.js: 키워드 실제 일치 여부 기반 폴백 선정 (근거 없는 법령/판례 채택 방지)",
    ],
  },
  "3_툴실행": {
    label: "툴 실행 Guardrail",
    purpose: "ReAct 모드에서 호출 가능한 도구를 사전에 정의된 허용 목록으로만 제한",
    implementedBy: [
      "reactAgent.js: buildTools()로 정의된 2개 도구만 호출 허용 (search_knowledge_base, get_law_article_detail)",
      "reactAgent.js: MAX_REACT_STEPS로 최대 반복 횟수 제한 (무한 루프·과다 비용 방지)",
      "reactAgent.js: executeTool()에서 정의되지 않은 도구명은 안전하게 에러 문자열 반환 (예외 throw 없음)",
    ],
  },
  "4_출력": {
    label: "출력 Guardrail",
    purpose: "LLM 응답이 정해진 형식·값 범위를 벗어나지 않도록 강제",
    implementedBy: [
      "promptVariants.js: 시스템 프롬프트에 JSON 스키마 강제 명시",
      "server.js: JSON.parse 실패 시 502 오류로 명시적 처리 (형식 이탈 시 그냥 넘기지 않음)",
      "guardrail.js: normalizeRisk() — 서버 측에서 risk 값을 '위험'/'주의'/'안전' 화이트리스트로 강제 검증. 미정의 값은 '주의'로 보정하고 riskNormalized 플래그와 reason에 보정 사실을 기록 (/api/analyze와 /api/analyze-react 양쪽 적용)",
      "guardrail.js: checkKbGovernance() — 판단 근거로 채택된 사내기준의 검수 상태·최신성을 점검, 미검수·1년 초과 기준이면 결과에 거버넌스 경고 부착 (기준 자체의 품질은 기술이 아닌 프로세스로 통제)",
      "guardrail.js: verifyCitation() + enforceCitation() — 모델이 제시한 근거 인용문(quote)이 검색된 근거 원문에 실제 존재하는지 문자열 대조 검증. 실패 시 '위험'/'안전' 판정을 '주의'로 강등 ('존재하지 않는 근거 인용' 환각을 구조적으로 차단)",
    ],
  },
  "5_모니터링": {
    label: "모니터링/피드백 Guardrail",
    purpose: "실제 운영 데이터를 축적해 사후 검증·개선에 활용",
    implementedBy: [
      "historyStore.js: 모든 승인/반려 이력 기록 (2단계 승인 워크플로우 포함)",
      "eval/evaluate.js: 정량 평가로 정확도·오탐률·위험누락률 측정",
      "analysisCache.js: 캐시 통계로 재사용률 파악",
    ],
  },
};

// 현재 아키텍처 요약을 텍스트로 출력한다 (문서화/보고서 참고용).
export function printGuardrailSummary() {
  const lines = [];
  for (const stage of Object.values(GUARDRAIL_ARCHITECTURE)) {
    lines.push(`[${stage.label}] ${stage.purpose}`);
    for (const impl of stage.implementedBy) lines.push(`  - ${impl}`);
  }
  return lines.join("\n");
}
