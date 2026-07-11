// 법령 원문 조문 → 지식베이스 청크 변환 (순수 함수).
// 네트워크 호출 없이 동작하므로 단위 테스트가 가능하다. (ingestLaws.js가 API 호출을 담당)
//
// 설계 의도: 기존 knowledge_base.json은 직접 작성한 "요약"이라 요약 자체의 오류가
// 곧 "출처 있는 환각"이 될 수 있다. 법제처 원문 조문을 조문 단위 청크로 인덱싱하면
// LLM이 참조하는 근거가 공식 원문이 되어 이 위험이 구조적으로 제거된다.
// 조문은 자연스러운 의미 단위이므로 별도의 청킹 전략(고정 길이 분할 등)이 필요 없다.

// 지식베이스에서 특정 법령을 참조하는 항목들의 applicableTypes / keywords 를 합집합으로 상속한다.
// (검색 시 계약유형 가점과 키워드 가점이 원문 청크에도 동일하게 작동하도록)
export function inheritSearchHints(kbDocs, lawQuery, extractLawQueryFn) {
  const referencing = kbDocs.filter(
    (d) => d.source === "법령" && extractLawQueryFn(d.name) === lawQuery
  );
  const types = new Set();
  const keywords = new Set();
  for (const d of referencing) {
    for (const t of d.applicableTypes || []) types.add(t);
    for (const k of d.keywords || []) keywords.add(k);
  }
  return { applicableTypes: [...types], keywords: [...keywords] };
}

// fetchLawBody()가 반환한 조문 배열과 fetchLawMeta() 메타데이터를 청크 레코드로 변환한다.
// 반환 형식은 knowledge_base.json 항목과 동일한 스키마(+원문 메타데이터)라서
// server.js가 두 소스를 구분 없이 하나의 검색 코퍼스로 합칠 수 있다.
export function buildLawArticleChunks({ meta, articles, hints, sourceQuery = null, maxArticleLength = 2000 }) {
  if (!articles || articles.length === 0) return [];

  return articles
    .filter((a) => a.text && a.text.trim().length > 0)
    .map((a) => ({
      id: `law-${meta.lawId || meta.lawName}-${a.number}`,
      source: "법령원문",
      sourceQuery, // 요약 대체(superseding) 매칭용
      name: `${meta.lawName} 제${a.number}조${a.title ? `(${a.title})` : ""}`,
      lawName: meta.lawName,
      articleNo: a.number,
      effectiveDate: meta.effectiveDate, // YYYYMMDD — 근거의 최신성(시행일) 추적용
      detailLink: meta.detailLink,
      applicableTypes: hints.applicableTypes,
      keywords: hints.keywords,
      // summary 필드에 원문을 담아 기존 검색·프롬프트 파이프라인과 스키마를 통일한다.
      // 지나치게 긴 조문은 임베딩 품질과 프롬프트 길이를 위해 상한을 둔다.
      summary: a.text.length > maxArticleLength ? a.text.slice(0, maxArticleLength) + " …(중략)" : a.text,
    }));
}

// ---- 판례 원문 청크 ----
// 판시사항·판결요지는 직접 작성한 요약과 달리 법원이 작성한 공식 텍스트이므로,
// 이를 인덱싱하면 판례 근거도 "자작 요약"에서 "공식 원문"으로 격상된다.
// (판결 전문은 수십 쪽에 달해 검색·프롬프트 효율이 낮으므로 판시사항·판결요지 단위가 적절)
export function inheritCaseHints(kbDocs, caseQuery, extractCaseQueryFn) {
  const referencing = kbDocs.filter(
    (d) => d.source === "판례" && extractCaseQueryFn(d.name) === caseQuery
  );
  const types = new Set();
  const keywords = new Set();
  for (const d of referencing) {
    for (const t of d.applicableTypes || []) types.add(t);
    for (const k of d.keywords || []) keywords.add(k);
  }
  return { applicableTypes: [...types], keywords: [...keywords] };
}

export function buildCaseChunk({ meta, body, hints, sourceQuery, maxLength = 2000 }) {
  const parts = [];
  if (body.headnote) parts.push(`[판시사항] ${body.headnote}`);
  if (body.summary) parts.push(`[판결요지] ${body.summary}`);
  if (body.referencedStatutes) parts.push(`[참조조문] ${body.referencedStatutes}`);
  const text = parts.join(" ");
  if (!text.trim()) return null;

  const label = [meta.courtName, meta.decisionDate ? `${meta.decisionDate} 선고` : null, meta.caseNumber]
    .filter(Boolean)
    .join(" ");
  return {
    id: `case-${meta.caseId}`,
    source: "판례원문",
    name: `${meta.caseName}${label ? ` (${label})` : ""}`,
    // 판시사항/판결요지/참조조문을 개별 필드로도 보존한다 —
    // 서버가 UI 카드(lawApiResult)를 로컬에서 조립할 때 사용 (API 재호출 불필요)
    headnote: body.headnote || "",
    caseSummary: body.summary || "",
    referencedStatutes: body.referencedStatutes || "",
    caseNumber: meta.caseNumber,
    courtName: meta.courtName,
    decisionDate: meta.decisionDate,
    detailLink: meta.detailLink,
    sourceQuery, // 요약 대체(superseding) 매칭용 — 이 청크가 어떤 검색어에서 왔는지
    applicableTypes: hints.applicableTypes,
    keywords: hints.keywords,
    summary: text.length > maxLength ? text.slice(0, maxLength) + " …(중략)" : text,
  };
}

// ---- 요약 대체(superseding) 판정 ----
// 원문이 인덱싱된 법령/판례에 대해서는 직접 작성한 요약 항목을 검색 코퍼스에서 제외한다.
// "같은 출처에 대해 공식 원문이 있는데 자작 요약이 근거로 채택될 이유가 없다"는 원칙으로,
// 요약 오류로 인한 환각(경로 1)을 해당 출처 범위에서 완전히 제거한다.
// (요약의 keywords/applicableTypes는 이미 원문 청크에 상속되어 검색 힌트로 살아있다)
export function computeSupersededIds(kbDocs, chunks, { extractLawQueryFn, extractCaseQueryFn }) {
  const lawQueries = new Set(chunks.filter((c) => c.source === "법령원문").map((c) => c.sourceQuery));
  const caseQueries = new Set(chunks.filter((c) => c.source === "판례원문").map((c) => c.sourceQuery));

  const superseded = new Set();
  for (const d of kbDocs) {
    if (d.source === "법령" && lawQueries.has(extractLawQueryFn(d.name))) superseded.add(d.id);
    if (d.source === "판례" && caseQueries.has(extractCaseQueryFn(d.name))) superseded.add(d.id);
  }
  return superseded;
}

// ---- 법령해석례 청크 ----
// 질의요지·회답·이유(요약)를 하나의 청크로 결합한다. 조문(추상적 규범)과 판례(구체적 분쟁)
// 사이에서 "이 조문이 이런 경우에 적용되는가"를 메우는 유권해석 계층이다.
export function buildExpcChunk({ item, body, hints, sourceQuery, maxLength = 2000 }) {
  const parts = [];
  if (body.question) parts.push(`[질의요지] ${body.question}`);
  if (body.answer) parts.push(`[회답] ${body.answer}`);
  if (body.reasoning) parts.push(`[이유] ${body.reasoning}`);
  const text = parts.join(" ");
  if (!text.trim()) return null;

  const label = [item.replyOrg, item.replyDate ? `${item.replyDate} 회신` : null, item.caseNumber]
    .filter(Boolean)
    .join(" ");
  return {
    id: `expc-${item.expcId}`,
    source: "해석례원문",
    name: `${item.title}${label ? ` (${label})` : ""}`,
    // UI 카드 로컬 조립용 개별 필드
    question: body.question || "",
    answer: body.answer || "",
    caseNumber: item.caseNumber,
    replyOrg: item.replyOrg,
    replyDate: item.replyDate,
    detailLink: item.detailLink,
    sourceQuery,
    applicableTypes: hints.applicableTypes,
    keywords: hints.keywords,
    summary: text.length > maxLength ? text.slice(0, maxLength) + " …(중략)" : text,
  };
}
