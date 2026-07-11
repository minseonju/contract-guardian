// 계약서 전문 텍스트를 조항 단위로 분리한다.
// 한국어 계약서의 일반적인 표기 관행(제1조, 제2조 ...)을 우선 시도하고,
// 해당 패턴이 거의 없으면 숫자 목록이나 빈 줄 기준으로 대체 분리한다.

const ARTICLE_PATTERN = /제\s*\d+\s*조(?:의\s*\d+)?(?:\s*\([^)]{0,40}\))?/g;
// 조항 표제는 줄 시작에서만 인정한다. 본문 속 상호참조("제16조에 따른 검사")까지
// 분리 지점으로 오인하는 문제(실제 공공 계약문서로 실측)를 막기 위한 앵커.
const ARTICLE_HEADING_PATTERN = /(?:^|\n)[ \t]*(제\s*\d+\s*조(?:의\s*\d+)?(?:\s*\([^)]{0,40}\))?)/g;
// 제목 괄호까지 갖춘 표제("제9조(원부자재)")만 매칭 — 줄 시작에 놓인 상호참조
// ("제31조에서 정한...")까지 표제로 오인하는 문제(실제 표준하도급계약서 PDF로 실측)를 막는다.
const TITLED_HEADING_PATTERN = /(?:^|\n)[ \t]*(제\s*\d+\s*조(?:의\s*\d+)?\s*\([^)]{1,40}\))/g;

function splitByArticlePattern(text) {
  // 1차: 제목 괄호를 갖춘 줄 시작 표제 (가장 신뢰도 높음 — 상호참조가 이 형태를 갖는 일은 없다)
  let matches = [...text.matchAll(TITLED_HEADING_PATTERN)].map((m) => ({
    index: m.index + m[0].indexOf(m[1]),
  }));
  // 2차: 제목 없는 표제 관행("제5조 을은 ...")의 문서는 줄 시작 제N조로 완화
  if (matches.length < 2) {
    matches = [...text.matchAll(ARTICLE_HEADING_PATTERN)].map((m) => ({
      index: m.index + m[0].indexOf(m[1]),
    }));
  }
  // 3차: 표제형 매칭이 거의 없으면(한 줄로 이어진 텍스트 등) 기존 전역 매칭으로 폴백
  if (matches.length < 2) {
    matches = [...text.matchAll(ARTICLE_PATTERN)].map((m) => ({ index: m.index }));
  }
  if (matches.length < 2) return null; // 조항 표기가 거의 없으면 이 방식은 포기

  const clauses = [];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const chunk = text.slice(start, end).trim();
    if (chunk.length > 5) clauses.push(chunk);
  }
  return clauses;
}

function splitByNumberedList(text) {
  // "1. ", "2. " 처럼 줄 시작에 숫자+마침표가 오는 패턴으로 분리
  const lines = text.split(/\r?\n/);
  const clauses = [];
  let current = "";
  const numberedLineStart = /^\s*\d+[.)]\s+/;

  for (const line of lines) {
    if (numberedLineStart.test(line) && current.trim().length > 0) {
      clauses.push(current.trim());
      current = line;
    } else {
      current += "\n" + line;
    }
  }
  if (current.trim().length > 0) clauses.push(current.trim());
  return clauses.filter((c) => c.length > 5);
}

function splitByBlankLines(text) {
  return text
    .split(/\n\s*\n/)
    .map((c) => c.trim())
    .filter((c) => c.length > 15);
}

export function splitIntoClauses(rawText, maxClauses = 40) {
  let text = rawText.replace(/\r\n/g, "\n").trim();
  // PDF 추출 텍스트 정규화: 문장 중간에 붙어 나온 조항 표제("...가진다. 제4조(통지)")를
  // 줄 시작으로 끌어낸다. 표제형 '제N조(' 형태만 대상이므로 상호참조("제6조 제5항을 준용",
  // "제13조의2에 따라")는 건드리지 않는다. 실제 공공기관 계약 PDF로 실측하여 도입한 단계.
  text = text.replace(/([^\n])[ \t]+(제\s*\d+\s*조(?:의\s*\d+)?\s*\()/g, "$1\n$2");

  let clauses = splitByArticlePattern(text);
  let method = "제N조 패턴";

  if (!clauses || clauses.length < 2) {
    clauses = splitByNumberedList(text);
    method = "번호 목록 패턴";
  }
  if (!clauses || clauses.length < 2) {
    clauses = splitByBlankLines(text);
    method = "빈 줄 구분";
  }
  if (!clauses || clauses.length === 0) {
    clauses = [text];
    method = "분리 실패 (전체를 단일 조항으로 처리)";
  }

  const truncated = clauses.length > maxClauses;
  const finalClauses = clauses.slice(0, maxClauses);

  return {
    method,
    totalFound: clauses.length,
    truncated,
    clauses: finalClauses,
  };
}

// 컨텍스트 보완: 특정 인덱스 조항의 바로 앞/뒤 조항 앞부분을 짧게 요약해 맥락으로 제공한다.
// (판단 근거로 직접 인용하지 말라고 프롬프트에서 별도로 지시하며, 전체 흐름 파악 보조용으로만 쓴다)
export function buildSurroundingContext(clauses, index, snippetLength = 120) {
  const prev = index > 0 ? clauses[index - 1] : null;
  const next = index < clauses.length - 1 ? clauses[index + 1] : null;

  const parts = [];
  if (prev) parts.push(`(이전 조항) ${prev.replace(/\s+/g, " ").slice(0, snippetLength)}...`);
  if (next) parts.push(`(다음 조항) ${next.replace(/\s+/g, " ").slice(0, snippetLength)}...`);

  return parts.length > 0 ? parts.join("\n") : null;
}
