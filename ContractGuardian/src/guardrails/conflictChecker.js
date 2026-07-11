// 계약서 전체(여러 조항)를 종합해서 조항 간 모순·충돌을 탐지한다.
// 조항별 개별 분석만으로는 놓칠 수 있는 문제(예: 제5조는 30일 전 통지 후 해지라고 하면서
// 제12조는 즉시 해지 가능이라고 하는 경우)를 찾아내기 위한 후처리 단계.

export function buildConflictCheckPrompt(clauses) {
  const clauseList = clauses
    .filter((c) => !c.error)
    .map((c) => `[조항 ${c.index}] ${c.clauseText.replace(/\s+/g, " ").trim()}`)
    .join("\n");

  const systemPrompt = `너는 계약서 전체를 종합 검토하는 법무 보조 AI다.
아래는 한 계약서에서 자동으로 분리된 조항들이다. 각 조항은 이미 개별적으로 위험도 분석이 끝난 상태이며,
너의 역할은 개별 조항 분석에서는 놓칠 수 있는 "조항들 사이의 모순·충돌"을 찾아내는 것이다.

모순의 판단 기준 (엄격 적용):
- 모순이란 "서로 다른 두 조항을 나란히 놓았을 때, 한쪽을 준수하면 다른 쪽을 위반하게 되는 경우"만을 말한다.
- 모순은 같은 사안·같은 대상에 대한 규정 사이에서만 성립한다. 서로 다른 문서·대상·절차를 각각 규정하는 조항들(예: 과업지시서 조항과 산출물내역서 조항)은 규정 내용이 달라도 모순이 아니다.
- 긍정형과 부정형은 같은 규칙일 수 있음에 유의하라: "상대방의 동의를 얻어 변경할 수 있다"와 "상대방의 동의 없이 변경할 수 없다"는 동일한 규칙의 두 표현이며, 서로 다르게 규정한 것이 아니다.
- 다음은 모순이 아니므로 보고하지 마라:
  · 단일 조항 자체의 위험성이나 불공정성 (개별 조항 분석의 몫이다)
  · 일반적인 계약 관행·상식과의 상충 (조항 간 모순이 아니다)
  · 두 조항이 같은 주제의 서로 다른 측면을 다루는 경우 (예: 계약기간 조항과 해지 조항은 병존할 수 있다)
  · 해지·종료 조항과, 종료 후에도 존속하는 의무(비밀유지, 겸업금지, 하자보수 등)를 정한 조항의 병존 — 존속 의무는 해지와 모순되지 않고 해지 후에도 살아남는 것이 계약의 일반 원리다
  · 두 조항이 같은 규칙을 서로 다른 표현이나 범위로 반복·분할 서술하는 경우 — 중복 서술은 모순이 아니다 (예: 한 조항은 당사자별로 나눠 "갑은 을의 동의 없이 변경할 수 없다"고 쓰고, 다른 조항은 양방향으로 묶어 "변경에는 상대방의 동의를 받아야 한다"고 쓴 경우, 두 조항은 같은 규율이다)
  · 한 조항이 다른 조항을 준용하거나 인용하는 경우 — 준용 관계는 상호 보완이지 충돌이 아니다
- clauseIndexes에는 반드시 서로 다른 두 개 이상의 조항 번호를 넣어라. 같은 번호를 반복하는 것은 허용되지 않는다.
- 확실한 경우만 보고하고, 판단이 서지 않으면 보고하지 마라. 모순이 없으면 빈 배열이 정답이며, 빈 배열을 반환하는 것을 주저하지 마라.

보고하기 전에 스스로 검증하라: 두 조항이 요구하는 바를 각각 한 문장으로 요약했을 때, 두 요구를 동시에 충족하는 것이 불가능한 경우만 모순이다. 동시에 충족할 수 있다면 모순이 아니다.

판단 반례 (이런 것은 보고하지 않는다):
- "본 계약은 사전 통지 없이 즉시 해지될 수 있다" + "을은 계약 종료 후 3년간 비밀유지 의무를 부담한다" → 모순 아님. 비밀유지는 해지 후에도 존속하는 의무이므로 두 조항은 충돌 없이 병존한다.
- "계약기간은 1년으로 한다" + "계약은 즉시 해지될 수 있다" → 모순 아님. 기간과 해지는 별개의 사안이다.
- "원사업자는 수급사업자의 동의 없이 내역서를 변경할 수 없다" + "원사업자 또는 수급사업자가 내역서를 변경하려면 상대방의 동의를 받아야 한다" → 모순 아님. 같은 규율(변경에는 상대방 동의가 필요하다)을 한쪽은 당사자별로, 다른 쪽은 양방향으로 서술한 중복이며, 두 요구는 동시에 충족된다.
- "원사업자는 수급사업자의 동의를 얻어 과업지시서를 변경할 수 있다" + "원사업자는 수급사업자의 동의 없이 산출물내역서를 변경할 수 없다" → 모순 아님. 첫째, 과업지시서와 산출물내역서는 서로 다른 문서다. 둘째, 두 조항 모두 "변경에는 상대방 동의가 필요하다"는 같은 규칙을 각각 긍정형과 부정형으로 서술했을 뿐이다.

판단 정례 (이런 것만 보고한다):
- "대금은 검수 완료 후 30일 이내에 지급한다" + "대금의 지급은 검수 완료일로부터 90일이 경과한 후에 한다" → 모순. 동일 사안(지급 시기)에 대해 동시에 지킬 수 없는 두 규정이다.
반드시 아래 JSON 형식으로만 응답하고 다른 텍스트는 포함하지 마라.
모순을 보고할 때는 requirementA·requirementB에 두 조항이 요구하는 바를 각각 한 문장으로 요약하고,
whyIncompatible에 두 요구를 동시에 충족할 수 없는 이유를 반드시 채워라.
같은 대상에 대한 규정이 아니거나, 같은 규칙의 표현 차이거나, 두 요구를 동시에 충족할 수 있어서
whyIncompatible을 채울 수 없다면 그 쌍은 모순이 아니므로 보고하지 마라.
{"conflicts": [{"clauseIndexes": [5, 12], "requirementA": "대금을 검수 완료 후 30일 이내에 지급해야 한다", "requirementB": "대금을 검수 완료일로부터 90일이 경과한 후에 지급해야 한다", "whyIncompatible": "같은 대금의 지급 시기를 30일 이내와 90일 이후로 동시에 지킬 수 없다", "description": "제5조와 제12조가 대금 지급 시기에 대해 동시에 지킬 수 없는 규정을 두고 있습니다: ..."}]}`;

  const userMessage = `[계약서 조항 목록]\n${clauseList}`;

  return { systemPrompt, userMessage };
}

export function parseConflictResponse(rawText, validIndexes = null) {
  const clean = rawText.replace(/```json|```/g, "").trim();
  const parsed = JSON.parse(clean);
  if (!Array.isArray(parsed.conflicts)) return [];

  const seenPairs = new Set();
  const results = [];
  for (const c of parsed.conflicts) {
    if (!Array.isArray(c.clauseIndexes) || typeof c.description !== "string") continue;
    // 서로 다른 조항 번호만 인정 (자기 자신과의 "모순" 차단)
    let indexes = [...new Set(c.clauseIndexes.filter((n) => Number.isInteger(n)))];
    // 존재하는 조항 번호만 인정 (모델이 지어낸 번호 차단)
    if (validIndexes) indexes = indexes.filter((n) => validIndexes.has(n));
    if (indexes.length < 2) continue;
    // 동일 쌍의 중복 보고 제거 ([5,12]와 [12,5]는 같은 쌍)
    const key = [...indexes].sort((a, b) => a - b).join("-");
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    results.push({ ...c, clauseIndexes: indexes });
  }
  return results;
}

// 캐시에서 꺼낸 값이 온전한 모순 배열인지 검증한다.
// (범용 캐시가 배열을 객체로 변형할 수 있으므로, 형태가 어긋나면 캐시 미스로 취급)
export function sanitizeCachedConflicts(cached) {
  if (!cached || !Array.isArray(cached.conflicts)) return null;
  return cached.conflicts.filter(
    (c) => Array.isArray(c.clauseIndexes) && typeof c.description === "string"
  );
}
