// 국가법령정보센터 Open API 연동 모듈 (무료, JSON 응답 사용)
// 발급: https://open.law.go.kr 에서 이용신청 후 OC 값(신청 시 지정한 인증키) 발급
// 비용: 전액 무료. 발급받은 키를 .env의 LAW_API_KEY에 넣어야 동작하며,
//       키가 없으면 이 기능만 자동으로 건너뛰고 나머지는 정상 동작한다.

const LAW_SEARCH_URL = "http://www.law.go.kr/DRF/lawSearch.do";
const LAW_SERVICE_URL = "http://www.law.go.kr/DRF/lawService.do";

export function extractLawQuery(refName) {
  if (refName.includes("하도급")) return "하도급거래 공정화에 관한 법률";
  if (refName.includes("개인정보")) return "개인정보 보호법";
  if (refName.includes("관할")) return "민사소송법";
  if (refName.includes("수습") || refName.includes("최저임금")) return "최저임금법";
  if (refName.includes("해고")) return "근로기준법";
  return null;
}

export function extractCaseQuery(refName) {
  const map = {
    "지식재산권 귀속 분쟁 사례": "지식재산권",
    "경업금지 조항 유효성 사례": "경업금지",
    "라이선스 지식재산권 침해 책임 사례": "특허권 침해 손해배상",
  };
  return map[refName] || null;
}

async function httpGetJson(url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return { skipped: true, reason: `API 응답 오류 (status ${res.status})` };
    const text = await res.text();
    try {
      return { skipped: false, json: JSON.parse(text) };
    } catch {
      // 국가법령정보센터는 미신청 서비스·오류 시 HTML 안내 페이지를 반환한다.
      // "Unexpected token" 대신 안내 문구 자체를 보여줘야 원인(미신청/점검/파라미터)을 알 수 있다.
      const snippet = text
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
      return {
        skipped: true,
        reason: `JSON이 아닌 응답 수신 (미신청 서비스·점검·파라미터 오류 가능): "${snippet}"`,
      };
    }
  } catch (err) {
    return { skipped: true, reason: `호출 실패: ${err.message}` };
  }
}

// 중첩된 조문/항/호/목 구조에서 "~내용"으로 끝나는 텍스트만 재귀적으로 모은다.
// 조문번호/조문키/시행일자 등 스칼라 메타데이터는 텍스트가 아니므로 절대 포함하지 않는다.
function collectText(node, acc) {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, acc);
    return;
  }
  if (typeof node === "object") {
    for (const key in node) {
      const val = node[key];
      if (key.endsWith("내용") && typeof val === "string") {
        acc.push(val);
      } else if (val !== null && typeof val === "object") {
        // 항/호/목처럼 더 깊이 중첩된 구조만 재귀 탐색한다.
        collectText(val, acc);
      }
      // 그 외(조문번호, 조문키, 조문시행일자, 조문변경여부 등 스칼라 메타데이터)는 건너뛴다.
    }
  }
}

// 법령 본문(전체 조문)을 조회한다. mst는 검색 결과의 '법령일련번호'.
export async function fetchLawBody(mst) {
  const ocKey = process.env.LAW_API_KEY;
  if (!ocKey) return { skipped: true, reason: "LAW_API_KEY가 설정되지 않음" };
  if (!mst) return { skipped: true, reason: "법령일련번호(MST) 없음" };

  const url = `${LAW_SERVICE_URL}?OC=${encodeURIComponent(ocKey)}&target=law&MST=${encodeURIComponent(mst)}&type=JSON`;
  const result = await httpGetJson(url);
  if (result.skipped) return result;

  const units = result.json?.["법령"]?.["조문"]?.["조문단위"];
  if (!units) return { skipped: true, reason: "조문 데이터 없음" };

  const articles = units
    .filter((u) => u["조문여부"] === "조문") // 장/절 제목 등은 제외하고 실제 조문만
    .map((u) => {
      const acc = [];
      collectText(u, acc);
      // 가지번호("제13조의2"의 "2")를 반영해야 조문 번호가 고유해진다.
      // 무시하면 제13조와 제13조의2가 같은 번호("13")·같은 청크 id로 충돌한다 (실측 발견, 2026-07-08).
      const branch = u["조문가지번호"];
      const number =
        branch && String(branch) !== "0"
          ? `${u["조문번호"]}의${branch}`
          : String(u["조문번호"]);
      return {
        number,
        title: u["조문제목"] || "",
        text: acc.join(" ").replace(/\s+/g, " ").trim(),
      };
    });

  return { skipped: false, articles };
}

// 조문 목록 중, 지식베이스 항목의 키워드와 실제로 일치하는 조문만 상위 N개 추출한다.
export function findRelevantArticles(articles, keywords, limit = 2) {
  if (!keywords || keywords.length === 0) return [];
  const scored = articles.map((a) => ({
    ...a,
    hits: keywords.filter((kw) => a.text.includes(kw)).length,
  }));
  scored.sort((a, b) => b.hits - a.hits);
  return scored.filter((a) => a.hits > 0).slice(0, limit);
}

// 법령명 검색 → 메타데이터(법령ID, 법령일련번호 MST, 시행일자, 링크) 조회.
// searchLawByReference와 ingest 파이프라인(ingest/ingestLaws.js)에서 공용으로 사용한다.
export async function fetchLawMeta(query) {
  const ocKey = process.env.LAW_API_KEY;
  if (!ocKey) return { skipped: true, reason: "LAW_API_KEY가 설정되지 않음" };

  const searchUrl = `${LAW_SEARCH_URL}?OC=${encodeURIComponent(ocKey)}&type=JSON&target=law&query=${encodeURIComponent(query)}&display=1`;
  const searchResult = await httpGetJson(searchUrl);
  if (searchResult.skipped) return searchResult;

  const node = searchResult.json?.LawSearch?.law;
  if (!node) return { skipped: true, reason: "검색 결과 없음" };

  const first = Array.isArray(node) ? node[0] : node;
  const rawLink = first["법령상세링크"];
  return {
    skipped: false,
    lawName: first["법령명한글"] || first["법령명"] || query,
    lawId: first["법령ID"] || null,
    mst: first["법령일련번호"] || null,
    effectiveDate: first["시행일자"] || null, // YYYYMMDD 형식
    detailLink: rawLink ? `http://www.law.go.kr${rawLink.replace("type=HTML", "type=JSON")}` : null,
  };
}

export async function searchLawByReference(doc) {
  const query = extractLawQuery(doc.name);
  if (!query) return { skipped: true, reason: "매칭되는 법령명 없음" };

  const meta = await fetchLawMeta(query);
  if (meta.skipped) return meta;

  const lawName = meta.lawName;
  const lawId = meta.lawId;
  const mst = meta.mst;
  const effectiveDate = meta.effectiveDate;
  const detailLink = meta.detailLink;

  let relevantArticles = [];
  if (mst) {
    const body = await fetchLawBody(mst);
    if (!body.skipped) {
      relevantArticles = findRelevantArticles(body.articles, doc.keywords, 2);
    }
  }

  return {
    skipped: false,
    type: "법령",
    query,
    name: lawName,
    id: lawId,
    effectiveDate,
    detailLink,
    relevantArticles,
  };
}

// HTML <br/> 태그를 공백으로 치환하고 공백을 정리한다.
function cleanCaseText(raw) {
  if (!raw) return "";
  return raw.replace(/<br\s*\/?>/g, " ").replace(/\s+/g, " ").trim();
}

// 판례 본문(판시사항/판결요지/참조조문)을 조회한다. caseId는 검색 결과의 '판례일련번호'.
export async function fetchCaseBody(caseId) {
  const ocKey = process.env.LAW_API_KEY;
  if (!ocKey) return { skipped: true, reason: "LAW_API_KEY가 설정되지 않음" };
  if (!caseId) return { skipped: true, reason: "판례일련번호(ID) 없음" };

  const url = `${LAW_SERVICE_URL}?OC=${encodeURIComponent(ocKey)}&target=prec&ID=${encodeURIComponent(caseId)}&type=JSON`;
  const result = await httpGetJson(url);
  if (result.skipped) return result;

  const service = result.json?.["PrecService"];
  if (!service) return { skipped: true, reason: "판례 본문 데이터 없음" };

  return {
    skipped: false,
    headnote: cleanCaseText(service["판시사항"]),
    summary: cleanCaseText(service["판결요지"]),
    referencedStatutes: cleanCaseText(service["참조조문"]),
    courtName: service["법원명"] || "",
    date: service["선고일자"] || "",
  };
}

// 판례 검색 → 상위 count건의 메타데이터 목록 조회.
// 검색 1위 판례에 본문(판시사항)이 없는 경우가 있으므로(하급심 등 본문 미제공 판례),
// ingest에서는 본문이 있는 판례가 나올 때까지 목록을 순차 시도한다.
export async function fetchCaseMetaList(query, count = 3) {
  const ocKey = process.env.LAW_API_KEY;
  if (!ocKey) return { skipped: true, reason: "LAW_API_KEY가 설정되지 않음" };

  const searchUrl = `${LAW_SEARCH_URL}?OC=${encodeURIComponent(ocKey)}&type=JSON&target=prec&query=${encodeURIComponent(query)}&display=${count}`;
  const searchResult = await httpGetJson(searchUrl);
  if (searchResult.skipped) return searchResult;

  const node = searchResult.json?.PrecSearch?.prec;
  if (!node) return { skipped: true, reason: "검색 결과 없음" };
  const items = Array.isArray(node) ? node : [node];

  return {
    skipped: false,
    items: items.map((it) => {
      const rawLink = it["판례상세링크"];
      return {
        skipped: false,
        caseName: it["사건명"] || it["판례명"] || query,
        caseId: it["판례일련번호"] || null,
        caseNumber: it["사건번호"] || null,
        courtName: it["법원명"] || null,
        decisionDate: it["선고일자"] || null, // YYYYMMDD 또는 YYYY.MM.DD 형식
        detailLink: rawLink ? `http://www.law.go.kr${rawLink.replace("type=HTML", "type=JSON")}` : null,
      };
    }),
  };
}

// 판례 검색 → 최상위 1건 메타데이터 (런타임 사후조회 경로에서 사용)
export async function fetchCaseMeta(query) {
  const list = await fetchCaseMetaList(query, 1);
  if (list.skipped) return list;
  return list.items[0] || { skipped: true, reason: "검색 결과 없음" };
}

export async function searchCaseByReference(doc) {
  const query = extractCaseQuery(doc.name);
  if (!query) return { skipped: true, reason: "매칭되는 판례 검색어 없음" };

  const meta = await fetchCaseMeta(query);
  if (meta.skipped) return meta;

  const caseName = meta.caseName;
  const caseId = meta.caseId;
  const detailLink = meta.detailLink;

  let caseBody = null;
  if (caseId) {
    const body = await fetchCaseBody(caseId);
    if (!body.skipped) caseBody = body;
  }

  return {
    skipped: false,
    type: "판례",
    query,
    name: caseName,
    id: caseId,
    detailLink,
    caseBody, // { headnote, summary, referencedStatutes, courtName, date } 또는 null
    relevantArticles: [], // 법령과 통일된 인터페이스 유지를 위한 빈 배열 (조문 개념 없음)
  };
}

export async function searchByReference(doc) {
  if (doc.source === "법령") return searchLawByReference(doc);
  if (doc.source === "판례") return searchCaseByReference(doc);
  return { skipped: true, reason: "법령/판례 출처가 아님" };
}

// ---- 로컬 원문 청크 → UI 카드(lawApiResult) 조립 ----
// 사전 인덱싱된 원문 청크("법령원문"/"판례원문")가 근거로 채택된 경우,
// 청크가 이미 공식 텍스트와 메타데이터(조문번호·시행일자·사건번호·링크)를 갖고 있으므로
// 국가법령정보센터 API를 재호출하지 않고 로컬에서 즉시 카드 데이터를 만든다.
// (네트워크 지연·장애 없음, LAW_API_KEY 없는 환경에서도 원문 카드 표시 가능)
export function buildLocalLawApiResult(doc) {
  if (doc.source === "법령원문") {
    const titleMatch = (doc.name || "").match(/\(([^)]*)\)\s*$/);
    return {
      skipped: false,
      type: "법령",
      fromLocalIndex: true,
      name: doc.lawName || doc.name,
      id: null,
      effectiveDate: doc.effectiveDate || null,
      detailLink: doc.detailLink || null,
      relevantArticles: [
        { number: doc.articleNo, title: titleMatch ? titleMatch[1] : "", text: doc.summary },
      ],
    };
  }
  if (doc.source === "해석례원문") {
    return {
      skipped: false,
      type: "해석례",
      fromLocalIndex: true,
      name: doc.name,
      id: null,
      detailLink: doc.detailLink || null,
      expcBody: {
        question: doc.question || "",
        answer: doc.answer || "",
        replyOrg: doc.replyOrg || null,
        replyDate: doc.replyDate || null,
      },
      relevantArticles: [],
    };
  }
  if (doc.source === "판례원문") {
    return {
      skipped: false,
      type: "판례",
      fromLocalIndex: true,
      name: doc.name,
      id: null,
      detailLink: doc.detailLink || null,
      caseBody: {
        headnote: doc.headnote || "",
        summary: doc.caseSummary || "",
        referencedStatutes: doc.referencedStatutes || "",
        courtName: doc.courtName || null,
        date: doc.decisionDate || null,
      },
      relevantArticles: [],
    };
  }
  return null;
}

// ---- 법령해석례 (법제처 유권해석, target=expc) ----
// 조문 원문은 추상적이라 "이 조항에 이 법이 적용되는가"가 애매한 경우가 있는데,
// 법령해석례는 법제처가 그 적용 여부를 유권해석한 것으로 조문-판례 사이의 간극을 메운다.
// 지식베이스가 참조하는 각 법령에 대해 관련 해석례를 키워드로 검색해 인덱싱한다.
//
// ※ 필드명 주의: 아래 응답 필드명(안건명/질의요지/회답/이유 등)은 국가법령정보센터
//    OPEN API 가이드 기준이며, 실제 응답과 다르면 이 부분만 수정하면 된다.
//    (법령·판례 연동과 동일하게, 첫 실행 시 실제 응답으로 검증 필요)

// 법령 → 해석례 검색 키워드. 법령 정식명칭은 해석례 안건명과 잘 매칭되지 않으므로
// 각 법령의 핵심 쟁점 키워드로 검색한다.
// 해석례 검색 전략 (실측 기반, 2026-07-08 수정):
// 쟁점 키워드 검색("관할", "하도급대금")은 무관한 법률의 해석례가 섞이는 문제가 실측으로
// 확인됐다(예: "관할" → 재난안전법·지방재정법 건). 해석례 안건명에는 근거 법령이
// 「법령명」 형태로 명시되므로, ① 법령 정식명칭으로 검색하고 ② 안건명에 법령명 토큰이
// 실제 포함된 건만 채택하는 2단 필터를 적용한다.
// mustInclude: 안건명 포함 필수 토큰 (법령명의 고유 접두어)
export const EXPC_QUERY_MAP = {
  "하도급거래 공정화에 관한 법률": { query: "하도급거래 공정화에 관한 법률", mustInclude: "하도급거래" },
  "개인정보 보호법": { query: "개인정보 보호법", mustInclude: "개인정보 보호법" },
  "민사소송법": { query: "민사소송법", mustInclude: "민사소송법" }, // "민사소송법 관할"은 0건 실측 → 법령명 단독 검색, 정밀도는 mustInclude가 담당
  "최저임금법": { query: "최저임금법", mustInclude: "최저임금법" },
  "근로기준법": { query: "근로기준법 해고", mustInclude: "근로기준법" },
};

// 해석례 검색: 키워드로 상위 count건의 메타데이터 목록 반환
export async function fetchExpcList(query, count = 2) {
  const ocKey = process.env.LAW_API_KEY;
  if (!ocKey) return { skipped: true, reason: "LAW_API_KEY가 설정되지 않음" };

  const url = `${LAW_SEARCH_URL}?OC=${encodeURIComponent(ocKey)}&type=JSON&target=expc&query=${encodeURIComponent(query)}&display=${count}`;
  const result = await httpGetJson(url);
  if (result.skipped) return result;

  const node = result.json?.Expc?.expc ?? result.json?.ExpcSearch?.expc;
  if (!node) return { skipped: true, reason: "검색 결과 없음" };
  const items = Array.isArray(node) ? node : [node];

  return {
    skipped: false,
    items: items.map((it) => ({
      expcId: it["법령해석례일련번호"] || it["일련번호"] || null,
      title: it["안건명"] || query,
      caseNumber: it["안건번호"] || null,
      replyDate: it["회신일자"] || null,
      replyOrg: it["회신기관명"] || it["해석기관명"] || null,
      detailLink: it["법령해석례상세링크"]
        ? `http://www.law.go.kr${it["법령해석례상세링크"].replace("type=HTML", "type=JSON")}`
        : null,
    })),
  };
}

// 해석례 본문: 질의요지·회답·이유 조회
export async function fetchExpcBody(expcId) {
  const ocKey = process.env.LAW_API_KEY;
  if (!ocKey) return { skipped: true, reason: "LAW_API_KEY가 설정되지 않음" };

  const url = `${LAW_SERVICE_URL}?OC=${encodeURIComponent(ocKey)}&target=expc&ID=${encodeURIComponent(expcId)}&type=JSON`;
  const result = await httpGetJson(url);
  if (result.skipped) return result;

  // 실제 응답의 최상위 키는 ExpcService (사용자 키로 실측 확인, 2026-07-08)
  const service = result.json?.ExpcService ?? result.json?.LawService ?? result.json?.Expc;
  if (!service) return { skipped: true, reason: "본문 없음 (응답 최상위 키 확인 필요)" };

  return {
    skipped: false,
    question: cleanCaseText(service["질의요지"]),
    answer: cleanCaseText(service["회답"]),
    reasoning: cleanCaseText(service["이유"]),
  };
}
