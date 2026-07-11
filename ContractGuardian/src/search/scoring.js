// 하이브리드 검색 점수 계산 로직 (임베딩 유사도 + 키워드 가점 + 계약유형 가점).
// server.js의 retrieve()에서 사용하던 로직을 순수 함수로 분리하여
// 서버를 띄우지 않고도(신경망 임베딩 로드 없이도) 단위 테스트가 가능하도록 한다.

export const TOP_K = 3;
export const SIM_THRESHOLD = 0.12;
export const TYPE_MATCH_BOOST = 0.08;
export const KEYWORD_BONUS_PER_HIT = 0.12;
export const TITLE_BONUS_PER_HIT = 0.06;
export const TITLE_HITS_CAP = 3;

// ---- 제목 일치 가점 ----
// 도입 배경 (2026-07-08 실측): "대금은 검수 완료 후 90일 이내 지급한다" 조항에서
// 정답(제13조 하도급대금의 지급)이 아닌 제15조(관세 등 환급액의 지급)가 채택되는
// 근거 오귀속이 발견됐다. 같은 법령의 조문들은 상속 키워드가 동일해 서로 구분되지 않으므로,
// 조문 "제목"과 조항 토큰의 일치를 추가 신호로 사용한다 — 정답 제목("하도급대금의 지급")은
// 조항과 2개 토큰(대금·지급)이 겹치지만 경쟁 조문들은 1개뿐이라는 점을 활용한 것.
const TITLE_STOPWORDS = new Set(["경우", "기준", "관련", "규정", "조항", "이내", "이상", "이하", "대한", "따른"]);

export function countTitleHits(clauseText, docName) {
  if (!clauseText || !docName) return 0;
  const tokens = clauseText.match(/[가-힣A-Za-z0-9]{2,}/g) || [];
  const matched = new Set();
  for (const token of tokens) {
    // 조사·어미가 붙은 토큰("대금은", "지급한다")도 잡히도록 축약형까지 시도
    const candidates = [token, token.slice(0, -1), token.slice(0, -2)].filter(
      (c) => c.length >= 2 && !TITLE_STOPWORDS.has(c)
    );
    const hit = candidates.find((c) => docName.includes(c));
    if (hit) matched.add(hit);
  }
  return Math.min(matched.size, TITLE_HITS_CAP);
}

export function computeBoostedScore({ semanticScore, keywordHits, typeMatch, titleHits = 0 }) {
  const keywordBonus = keywordHits * KEYWORD_BONUS_PER_HIT;
  const typeBonus = typeMatch ? TYPE_MATCH_BOOST : 0;
  const titleBonus = titleHits * TITLE_BONUS_PER_HIT;
  return semanticScore + keywordBonus + typeBonus + titleBonus;
}

// scored: [{ doc, rawScore, keywordHits, typeMatch, titleHits? }, ...] (boostedScore는 아직 없어도 됨)
// 반환: boostedScore가 채워지고 내림차순 정렬된 배열, 상위 TOP_K(임계값 이상) 또는 최소 2개
export function rankScored(scored) {
  const withBoost = scored.map((s) => ({
    ...s,
    boostedScore: computeBoostedScore({
      semanticScore: s.rawScore,
      keywordHits: s.keywordHits,
      typeMatch: s.typeMatch,
      titleHits: s.titleHits || 0,
    }),
  }));

  withBoost.sort((a, b) => b.boostedScore - a.boostedScore);

  const top = withBoost.filter((s) => s.boostedScore >= SIM_THRESHOLD).slice(0, TOP_K);
  return top.length > 0 ? top : withBoost.slice(0, 2);
}

// ---- 판정 불가(abstain) 임계값 ----
// 검색된 최고 점수가 임계값 미만이면 지식베이스에 유의미한 근거가 없다는 뜻이므로,
// LLM을 호출하지 않고 "판정불가"를 반환한다 (근거 없는 그럴싸한 판정 = 환각의 주요 경로 차단).
// rankScored()가 SIM_THRESHOLD 미달 시에도 상위 2건을 폴백으로 반환하는데, 그 폴백 경로가
// 정확히 환각이 발생하는 지점이므로 그보다 앞단에서 차단한다.
//
// 임계값은 검색 엔진별로 점수 분포가 다르므로 엔진별로 캘리브레이션한다.
// - tfidf: 실측 캘리브레이션 결과(2026-07, 테스트셋 24건 vs 도메인 외 조항 6건)
//   도메인 내 최고점수 최솟값 0.339 / 도메인 외 대부분 0.28 이하 → 0.30으로 설정.
//   단, 어휘가 우연히 겹치는 도메인 외 조항(예: "존속기간·연장" 포함)은 통과할 수 있는
//   어휘 기반 검색의 구조적 한계가 있다 (신경망 임베딩 + 재캘리브레이션으로 개선 대상).
// - neural: 보수적 초기값. 실제 신경망 임베딩 환경에서 동일한 방법으로 재캘리브레이션 필요.
export const ABSTAIN_THRESHOLDS = {
  // tfidf: 실측 캘리브레이션 (테스트셋 24건 vs 도메인 외 6건) — 도메인 내 최솟값 0.339 / 외 대부분 ≤0.28
  tfidf: 0.3,
  // neural: 2026-07-08 실측 재캘리브레이션 — 도메인 내 최고점수 0.62~0.69 vs 외 0.43~0.47.
  // 초기 보수값 0.2는 이 분포에서 사실상 무효(모든 조항 통과)였음. 표본이 작으므로(각 2건)
  // 평가셋 전체로 재검증 권장.
  neural: 0.5,
  // hybrid = 0.5*neural + 0.5*tfidf 이므로 두 분포의 중간: 도메인 내 ≳0.48 / 외 ≲0.38 추정 → 0.40
  hybrid: 0.4,
};

// engineInfo.type("tfidf-fallback", "hybrid (...)", "neural-embedding (...)")에서 임계값을 판별한다.
// 판정(shouldAbstain)과 사용자 안내 메시지가 반드시 같은 값을 쓰도록 헬퍼로 분리
// (분리 전에는 메시지가 구식 조회로 tfidf 값을 찍어 "0.359 < 0.3" 같은 거짓 산식이 표시됐음 — 실측 발견).
export function getAbstainThreshold(engineType = "tfidf") {
  const t = String(engineType);
  const key = t.startsWith("hybrid") ? "hybrid" : t.startsWith("neural") ? "neural" : "tfidf";
  return ABSTAIN_THRESHOLDS[key];
}

export function shouldAbstain(ranked, engineType = "tfidf") {
  if (!ranked || ranked.length === 0) return true;
  const threshold = getAbstainThreshold(engineType);
  const best = Math.max(...ranked.map((r) => r.boostedScore ?? 0));
  return best < threshold;
}
