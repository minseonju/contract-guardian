// 사업 기밀정보 가명화(pseudonymization) 모듈.
//
// piiScanner.js가 개인정보(주민번호·전화번호·이메일)를 "비가역 마스킹"하는 것과 달리,
// 이 모듈은 계약서의 실질적 기밀정보(회사명, 금액, 사업자·법인등록번호, 계좌번호)를
// 일관된 플레이스홀더([회사-1], [금액-1] 등)로 "가역 치환"한다.
//
// 설계 근거: 위험조항 판정은 대부분 조항의 구조와 문구(무제한 책임, 즉시 해지 등)의
// 문제이지 실체 정보(누가, 얼마)의 문제가 아니므로, 실체 정보를 외부 LLM에 보내지 않아도
// 판정 품질이 유지된다. 치환 매핑은 요청 처리 중 서버 메모리에만 존재하며,
// LLM 응답을 받은 뒤 로컬에서 원문으로 복원한다 (원본 기밀정보는 외부로 나가지 않음).
//
// 주의: 판정에 필요한 정보(비율 %, 기간 일수, 통지기간 등)는 치환하지 않는다.
// 예: "계약금액의 150%" → 그대로 유지 / "위약금 5,000만원" → "위약금 [금액-1]"

// 탐지 규칙. 순서 중요: 구체적인 패턴(사업자번호)을 일반 패턴(계좌번호)보다 먼저 적용한다.
// 이 모듈은 piiScanner의 maskPII 이후에 실행되는 것을 전제로 한다
// (주민등록번호는 이미 마스킹되어 법인등록번호 패턴과 충돌하지 않음).
const RULES = [
  {
    type: "사업자등록번호",
    label: "사업자번호",
    regex: /\d{3}-\d{2}-\d{5}/g,
  },
  {
    type: "법인등록번호",
    label: "법인번호",
    regex: /\d{6}-\d{7}/g,
  },
  {
    type: "계좌번호",
    label: "계좌",
    // 3그룹 하이픈 숫자열. 날짜(YYYY-MM-DD)는 마지막 그룹이 2자리라 매칭되지 않는다.
    regex: /\d{3,6}-\d{2,6}-\d{5,8}/g,
  },
  {
    type: "금액",
    label: "금액",
    // 억/만 단위가 붙은 금액은 항상 통화이므로 조건 없이 치환한다. (예: 5,000만원, 3억 원)
    regex: /\d[\d,]*(?:\.\d+)?\s*(?:억|만)\s*원/g,
  },
  {
    type: "금액",
    label: "금액",
    // 단위 없는 "N원"은 단어의 일부("제5원칙" 등)를 배제하기 위해,
    // 뒤에 조사·비한글·문장끝이 오는 경우만 치환한다. (예: "500원을 지급" → 치환)
    regex: /\d[\d,]*(?:\.\d+)?\s*원(?=$|[^가-힣]|[을를이가은는과와의도])/g,
  },
  {
    type: "회사명",
    label: "회사",
    // "주식회사 OO" / "OO 주식회사" / "㈜OO" / "(주)OO" 형태.
    // 한글 특성상 조사("~는", "~가")가 이름에 붙어 매칭되므로 후처리로 분리한다 (아래 stripParticle).
    regex: /(?:주식회사|㈜|\(주\))\s*[가-힣A-Za-z0-9·]{2,}|[가-힣A-Za-z0-9·]{2,}\s*주식회사/g,
    postprocess: stripParticle,
  },
];

// 매칭된 회사명 끝에 붙은 조사(은/는/이/가/을/를/과/와/의/도/로/에)를 분리한다.
// 반환: { core: 치환 대상, suffix: 원문에 그대로 남길 조사 }
// 한계: 조사와 동일한 글자로 끝나는 회사명(예: "주식회사 동은")은 마지막 글자가 잘릴 수 있다.
// 실제 도입 시에는 한국어 NER 모델로 대체해야 하는 규칙 기반 근사치이다.
const PARTICLES = "은는이가을를과와의도로에";
function stripParticle(match) {
  const last = match[match.length - 1];
  if (PARTICLES.includes(last) && match.length > 4) {
    return { core: match.slice(0, -1), suffix: last };
  }
  return { core: match, suffix: "" };
}

// 상태를 가진 가명화기 생성.
// 한 요청 안에서 여러 텍스트(조항, 질문, 대화 이력 등)에 걸쳐 동일 원문이
// 동일 플레이스홀더로 치환되도록 매핑을 공유한다.
// (예: 조항 간 모순 검토 시 같은 회사가 [회사-1]로 일관되게 나타나야 LLM이 관계를 추론 가능)
export function createPseudonymizer() {
  const mapping = []; // [{ placeholder, original, type }]
  const byOriginal = new Map(); // original → placeholder
  const counters = {}; // label → 다음 번호

  function apply(text) {
    if (!text) return text;
    let result = text;
    for (const rule of RULES) {
      result = result.replace(rule.regex, (match) => {
        const { core, suffix } = rule.postprocess ? rule.postprocess(match) : { core: match, suffix: "" };
        if (byOriginal.has(core)) return byOriginal.get(core) + suffix;
        counters[rule.label] = (counters[rule.label] || 0) + 1;
        const placeholder = `[${rule.label}-${counters[rule.label]}]`;
        byOriginal.set(core, placeholder);
        mapping.push({ placeholder, original: core, type: rule.type });
        return placeholder + suffix;
      });
    }
    return result;
  }

  // LLM 응답 텍스트 속 플레이스홀더를 원문으로 복원한다 (로컬 처리, 외부 전송 없음).
  function restore(text) {
    if (!text) return text;
    let result = text;
    for (const m of mapping) {
      result = result.split(m.placeholder).join(m.original);
    }
    return result;
  }

  // 객체의 지정된 문자열 필드들을 일괄 복원한다.
  function restoreFields(obj, fields) {
    if (!obj) return obj;
    const out = { ...obj };
    for (const f of fields) {
      if (typeof out[f] === "string") out[f] = restore(out[f]);
    }
    return out;
  }

  return {
    apply,
    restore,
    restoreFields,
    get mapping() {
      return mapping;
    },
    get found() {
      return mapping.length > 0;
    },
    // 응답에 노출할 요약 (원문은 포함하지 않음 — 유형과 건수만)
    summary() {
      const counts = {};
      for (const m of mapping) counts[m.type] = (counts[m.type] || 0) + 1;
      return Object.entries(counts).map(([type, count]) => ({ type, count }));
    },
  };
}

// 단일 텍스트용 편의 함수 (기존 maskPII와 유사한 호출 형태)
export function pseudonymize(text) {
  const p = createPseudonymizer();
  const result = p.apply(text);
  return { text: result, pseudonymizer: p, found: p.found };
}
