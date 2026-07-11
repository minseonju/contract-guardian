// 가드레일: 법령/판례 실시간 조회 후보가 Claude의 판단 이유(reason+basis) 텍스트에서
// 실제로 언급되는지 검증한다. server.js에서 분리하여 단위 테스트가 가능하도록 한다.

export function isMentionedInReasoning(doc, reasoningText) {
  if (!reasoningText) return false;
  if (reasoningText.includes(doc.name)) return true;
  return doc.keywords.some((kw) => reasoningText.includes(kw));
}

// 출력 가드레일: risk 값이 허용된 3개 값("위험"/"주의"/"안전") 중 하나인지 서버 측에서 강제한다.
// 프롬프트로 JSON 스키마를 지시하더라도 모델이 "매우 위험", "danger" 같은 미정의 값을
// 반환할 수 있으므로, 프론트엔드 기본값 처리에만 의존하지 않고 서버에서 화이트리스트 검증한다.
// 미정의 값은 가장 보수적이지 않으면서 사람 검토를 유도하는 "주의"로 보정하고,
// 보정 사실을 reason과 riskNormalized 플래그에 남겨 투명하게 드러낸다.
export const ALLOWED_RISK_LEVELS = ["위험", "주의", "안전"];

export function normalizeRisk(parsed) {
  if (parsed && ALLOWED_RISK_LEVELS.includes(parsed.risk)) {
    return { ...parsed, riskNormalized: false };
  }
  const originalValue = parsed?.risk === undefined ? "(없음)" : String(parsed?.risk);
  return {
    ...parsed,
    risk: "주의",
    riskNormalized: true,
    reason: `[출력 형식 이탈 감지: 모델이 미정의 위험도 '${originalValue}'를 반환하여 '주의'로 보정됨. 사람 검토 필요] ${parsed?.reason || ""}`.trim(),
  };
}

// ---- 인용 검증 (Citation Verification) 가드레일 ----
// "존재하지 않는 근거 인용"이라는 법률 도메인 최악의 환각을 구조적으로 차단한다.
// 프롬프트가 모델에게 "근거 원문에서 그대로 복사한 인용문(quote)"을 요구하고,
// 서버가 그 인용문이 실제로 검색된 근거 텍스트 안에 존재하는지 문자열 대조로 검증한다.
// 검증은 순수 문자열 연산이므로 추가 API 비용이 없다.

function normalizeForMatch(s) {
  return (s || "").replace(/\s+/g, "").replace(/["'“”‘’「」『』]/g, "");
}

// parsed.quote가 groundingDocs 중 어느 하나의 원문(text)에 실제로 포함되는지 검증.
// expectQuote=false(예: 대조군 프롬프트 B)면 검증을 적용하지 않는다.
export function verifyCitation(parsed, groundingDocs, { expectQuote = true } = {}) {
  if (!expectQuote) return { applicable: false, verified: null };

  const quote = (parsed?.quote || "").trim();
  if (!quote) {
    return { applicable: true, verified: false, reason: "모델이 인용문(quote)을 제공하지 않음" };
  }
  // 생략부호(…, ..., ⋯) 처리: 모델이 긴 조문을 인용할 때 "수령일...부터 60일"처럼
  // 중간을 생략하는 정당한 직인용이 실측으로 확인됐다(2026-07-08). 생략부호로 분할한
  // 각 조각이 "같은" 근거 원문에 "순서대로" 존재하면 통과시킨다 — 조각 각각은 여전히
  // 원문에 글자 그대로 실존해야 하므로 창작 인용 차단력은 유지된다.
  const segments = quote
    .split(/\.{2,}|…|⋯|‥/)
    .map((s) => normalizeForMatch(s))
    .filter((s) => s.length >= 6);
  if (segments.length === 0) {
    return { applicable: true, verified: false, reason: "인용문이 검증 불가능할 만큼 짧음" };
  }
  for (const doc of groundingDocs) {
    const text = normalizeForMatch(doc.text);
    let cursor = 0;
    let allFound = true;
    for (const seg of segments) {
      const idx = text.indexOf(seg, cursor);
      if (idx < 0) {
        allFound = false;
        break;
      }
      cursor = idx + seg.length;
    }
    if (allFound) {
      return { applicable: true, verified: true, matchedDocId: doc.id };
    }
  }
  // 실패한 인용문을 노출해 원인(의역인지 창작인지)을 사람이 판단할 수 있게 한다
  const snippet = quote.length > 60 ? quote.slice(0, 60) + "…" : quote;
  return {
    applicable: true,
    verified: false,
    reason: `인용문이 검색된 어떤 근거 원문에도 존재하지 않음 — 의역 또는 창작 의심 (제출된 인용문: "${snippet}")`,
  };
}

// 검증 결과를 판정에 반영한다.
//
// 정책 원칙: 검증 실패 시의 조정은 "검토 강도를 높이는 방향"으로만 이루어진다.
// 판정 등급은 실체적 위험도이고 인용 검증은 판정 신뢰도라는 별개의 축인데,
// 초기 구현은 "위험+검증실패"를 "주의"로 강등해 두 축을 섞었다 — 그 결과 검증에
// 실패한(더 봐야 할) 판정이 오히려 낮은 검토 단계(주의: 간단 확인 후 승인 가능)로
// 내려가는 방향 오류가 있었다 (설계 리뷰에서 발견, 2026-07-08).
// - 안전 + 검증실패 → "주의"로 상향: 미검증 안전이 무사통과하는 것을 차단 (감시 증가 방향, 유지)
// - 위험 + 검증실패 → "위험" 유지 + 미검증 플래그: 이미 최고 검토 단계이므로 내리지 않고,
//   검토자에게 인용 근거가 원문 대조에 실패했음을 명시한다
// - 주의 + 검증실패 → 경고만 부착 (이미 사람 검토 전제)
export function enforceCitation(parsed, verification) {
  if (!verification.applicable) return { ...parsed, citationVerified: null };
  if (verification.verified) {
    return { ...parsed, citationVerified: true, citationMatchedDocId: verification.matchedDocId };
  }
  const warning = `[인용 검증 실패: ${verification.reason}]`;
  if (parsed.risk === "안전") {
    return {
      ...parsed,
      risk: "주의",
      citationVerified: false,
      citationDowngraded: true,
      originalRisk: "안전",
      reason: `${warning} 검증되지 않은 '안전' 판정은 통과시키지 않습니다 — '주의'로 상향, 사람 검토 필요. — ${parsed.reason || ""}`.trim(),
    };
  }
  if (parsed.risk === "위험") {
    return {
      ...parsed,
      citationVerified: false,
      citationUnverifiedHighRisk: true,
      reason: `${warning} '위험' 판정은 유지하되, 제시된 인용 근거가 원문 대조에 실패했으므로 검토 시 근거의 실재 여부를 반드시 확인하세요. — ${parsed.reason || ""}`.trim(),
    };
  }
  return { ...parsed, citationVerified: false, reason: `${warning} ${parsed.reason || ""}`.trim() };
}

// ---- 지식베이스 거버넌스 가드레일 (사내기준 전용) ----
// 법령·판례와 달리 사내기준의 "원문"은 회사 내부 문서이므로, 외부 API로 오류를 검증할 수 없다.
// 남는 위험은 "기준 자체가 틀렸거나 낡은 경우"이며, 이는 기술이 아니라 프로세스로 통제한다:
// 각 항목에 출처 문서·검토 상태·검토일·버전을 기록하고, 미검수·낡은 기준이 판단 근거로
// 채택되면 결과에 경고를 부착해 사람 검토자가 근거의 신뢰 수준을 알 수 있게 한다.
const GOVERNANCE_STALE_DAYS = 365;

export function checkKbGovernance(doc, now = new Date()) {
  if (!doc || doc.source !== "사내기준") return null;
  const g = doc.governance;
  const warnings = [];

  if (!g) {
    warnings.push("거버넌스 정보 없음 (출처·검토 이력 미기록)");
    return { status: "미기록", warnings };
  }
  if (g.status !== "검수완료") {
    warnings.push(`법무 검수 미완료 상태(${g.status || "미지정"})의 기준입니다`);
  }
  if (g.reviewedAt) {
    const reviewed = new Date(g.reviewedAt);
    const ageDays = Math.floor((now - reviewed) / (1000 * 60 * 60 * 24));
    if (Number.isFinite(ageDays) && ageDays > GOVERNANCE_STALE_DAYS) {
      warnings.push(`마지막 검토 후 ${ageDays}일 경과 — 최신성 재확인 필요`);
    }
  } else {
    warnings.push("검토일 미기록");
  }

  return {
    status: g.status || "미지정",
    reviewedAt: g.reviewedAt || null,
    version: g.version || null,
    sourceDocument: g.sourceDocument || null,
    warnings,
  };
}
