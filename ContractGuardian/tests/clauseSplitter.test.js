import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { splitIntoClauses, buildSurroundingContext } from "../src/services/clauseSplitter.js";

describe("splitIntoClauses", () => {
  test("제N조 패턴이 2개 이상이면 해당 방식으로 분리한다", () => {
    const text = `
제1조(목적) 첫 번째 조항입니다.
제2조(정의) 두 번째 조항입니다.
제3조(효력) 세 번째 조항입니다.
`;
    const result = splitIntoClauses(text);
    assert.equal(result.method, "제N조 패턴");
    assert.equal(result.clauses.length, 3);
    assert.match(result.clauses[0], /^제1조/);
    assert.match(result.clauses[2], /^제3조/);
  });

  test("제N조 패턴이 거의 없으면 번호 목록 방식으로 폴백한다", () => {
    const text = `
1. 첫 번째 항목입니다.
2. 두 번째 항목입니다.
3. 세 번째 항목입니다.
`;
    const result = splitIntoClauses(text);
    assert.equal(result.method, "번호 목록 패턴");
    assert.equal(result.clauses.length, 3);
  });

  test("번호 패턴도 없으면 빈 줄 기준으로 폴백한다", () => {
    const text = `첫 번째 문단입니다. 충분히 길게 작성합니다.

두 번째 문단입니다. 역시 충분히 길게 작성합니다.

세 번째 문단입니다. 마찬가지로 충분히 길게 작성합니다.`;
    const result = splitIntoClauses(text);
    assert.equal(result.method, "빈 줄 구분");
    assert.equal(result.clauses.length, 3);
  });

  test("아무 패턴도 없으면 전체를 단일 조항으로 처리한다", () => {
    const text = "짧은텍스트";
    const result = splitIntoClauses(text);
    assert.equal(result.clauses.length, 1);
  });

  test("maxClauses를 초과하면 잘라내고 truncated 플래그를 세운다", () => {
    const articles = Array.from({ length: 10 }, (_, i) => `제${i + 1}조(항목) 내용 ${i + 1}`).join("\n\n");
    const result = splitIntoClauses(articles, 5);
    assert.equal(result.totalFound, 10);
    assert.equal(result.clauses.length, 5);
    assert.equal(result.truncated, true);
  });
});

describe("buildSurroundingContext", () => {
  const clauses = ["제1조 목적 조항입니다.", "제2조 손해배상 조항입니다.", "제3조 관할법원 조항입니다."];

  test("중간 조항은 이전/다음 조항 맥락을 모두 포함한다", () => {
    const ctx = buildSurroundingContext(clauses, 1);
    assert.match(ctx, /이전 조항/);
    assert.match(ctx, /다음 조항/);
    assert.match(ctx, /제1조/);
    assert.match(ctx, /제3조/);
  });

  test("첫 조항은 이전 조항 맥락이 없다", () => {
    const ctx = buildSurroundingContext(clauses, 0);
    assert.doesNotMatch(ctx, /이전 조항/);
    assert.match(ctx, /다음 조항/);
  });

  test("마지막 조항은 다음 조항 맥락이 없다", () => {
    const ctx = buildSurroundingContext(clauses, 2);
    assert.match(ctx, /이전 조항/);
    assert.doesNotMatch(ctx, /다음 조항/);
  });

  test("조항이 1개뿐이면 null을 반환한다", () => {
    const ctx = buildSurroundingContext(["제1조 단독 조항"], 0);
    assert.equal(ctx, null);
  });

  test("snippetLength로 길이를 제한할 수 있다", () => {
    const longClause = "제1조 " + "가".repeat(200);
    const ctx = buildSurroundingContext([longClause, "제2조 짧은 조항"], 0, 50);
    // "(다음 조항) " 프리픽스 + 최대 50자 + "..."
    const nextLine = ctx.split("\n").find((l) => l.includes("다음 조항"));
    assert.ok(nextLine.length < 70);
  });
});

// --- 실계약 견고성: 본문 속 상호참조는 분리 지점이 아니다 (KIND 용역계약일반조건 실측) ---
test("본문 속 조문 상호참조('제3조에 따른')에서는 분리되지 않는다", () => {
  const text = "제1조(총칙) 갑과 을은 제3조에 따른 계약문서에서 정하는 바에 따라 이행한다.\n제2조(정의) 제1항의 용어는 제16조에 따른 검사를 포함한다.\n제3조(계약문서) 계약문서는 상호보완의 효력을 가진다.";
  const r = splitIntoClauses(text);
  assert.equal(r.clauses.length, 3);
  assert.ok(r.clauses[0].includes("제3조에 따른"));
});

test("줄바꿈 없이 이어진 텍스트는 기존 전역 매칭으로 폴백해 분리한다", () => {
  const text = "제1조(목적) 본 계약의 목적을 정한다. 제2조(기간) 기간은 1년으로 한다. 제3조(대금) 대금은 협의한다.";
  const r = splitIntoClauses(text);
  assert.ok(r.clauses.length >= 3);
});

test("PDF식 텍스트: 문장 중간의 표제('...한다. 제2조(정의)')를 별도 조항으로 분리한다", () => {
  const text = "제1조(목적) 이 계약의 목적을 정한다. 제2조(정의) 용어를 정의한다. 제6조 제5항을 준용한다.\n제3조(대금) 대금은 30일 이내 지급한다.";
  const r = splitIntoClauses(text);
  assert.equal(r.clauses.length, 3);
  assert.ok(r.clauses[1].includes("제6조 제5항을 준용한다"), "준용 참조는 제2조 본문에 남아야 함");
});

test("표지의 상호참조('제13조의2에 따라')는 조항으로 오인하지 않는다", () => {
  const text = "표지: 제13조의2에 따라 계약금액을 정함\n제1조(목적) 목적을 정한다.\n제2조(기간) 기간은 1년이다.";
  const r = splitIntoClauses(text);
  assert.equal(r.clauses.length, 2);
  assert.ok(r.clauses[0].startsWith("제1조"));
});

test("줄 시작에 놓인 상호참조('제31조에서 정한')도 제목 괄호가 없으면 표제로 보지 않는다", () => {
  const text = "제9조(원부자재등의 양도) ① 원사업자는 품질유지를 위해 양도할 수 있다. 대금 공제는\n제31조에서 정한 하도급대금의 지급시기 이후로 한다.\n제10조(지식재산권) ① 수급사업자는 동의를 받아야 한다.";
  const r = splitIntoClauses(text);
  assert.equal(r.clauses.length, 2);
  assert.ok(r.clauses[0].includes("제31조에서 정한"), "참조 문장은 제9조 본문에 남아야 함");
  assert.ok(r.clauses[1].startsWith("제10조"));
});

test("제목 괄호 없는 표제 관행 문서는 2차 계층(줄 시작 제N조)으로 분리된다", () => {
  const text = "제1조 이 계약은 갑과 을의 용역을 정한다.\n제2조 계약기간은 1년으로 한다.\n제3조 대금은 30일 이내 지급한다.";
  const r = splitIntoClauses(text);
  assert.equal(r.clauses.length, 3);
});
