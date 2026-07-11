import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { extractLawQuery, extractCaseQuery, searchByReference } from "../src/services/lawApi.js";

describe("extractLawQuery", () => {
  test("하도급 관련 근거명은 하도급법으로 매핑된다", () => {
    assert.equal(extractLawQuery("하도급법 대금지급 규정"), "하도급거래 공정화에 관한 법률");
  });

  test("개인정보 관련 근거명은 개인정보 보호법으로 매핑된다", () => {
    assert.equal(extractLawQuery("개인정보 처리위탁 필수 기재사항"), "개인정보 보호법");
  });

  test("관할 관련 근거명은 민사소송법으로 매핑된다", () => {
    assert.equal(extractLawQuery("관할법원 합의 규정"), "민사소송법");
  });

  test("수습·최저임금 관련 근거명은 최저임금법으로 매핑된다", () => {
    assert.equal(extractLawQuery("근로계약 수습기간 및 최저임금 기준"), "최저임금법");
  });

  test("해고 관련 근거명은 근로기준법으로 매핑된다", () => {
    assert.equal(extractLawQuery("해고 예고 의무 기준"), "근로기준법");
  });

  test("매핑되는 법령이 없으면 null을 반환한다", () => {
    assert.equal(extractLawQuery("겸업금지 조항 유효성 사례"), null);
  });
});

describe("extractCaseQuery", () => {
  test("등록된 판례 근거명은 매핑된 검색어를 반환한다", () => {
    assert.equal(extractCaseQuery("지식재산권 귀속 분쟁 사례"), "지식재산권");
    assert.equal(extractCaseQuery("경업금지 조항 유효성 사례"), "경업금지");
    assert.equal(extractCaseQuery("라이선스 지식재산권 침해 책임 사례"), "특허권 침해 손해배상");
  });

  test("등록되지 않은 근거명은 null을 반환한다", () => {
    assert.equal(extractCaseQuery("존재하지 않는 판례"), null);
  });
});

describe("searchByReference (LAW_API_KEY 미설정 시 안전한 폴백)", () => {
  let savedKey;
  before(() => {
    // 테스트 결정성 보장: 실행 환경에 실제 키가 있어도 이 테스트 동안은 없는 것으로 취급한다.
    savedKey = process.env.LAW_API_KEY;
    delete process.env.LAW_API_KEY;
  });
  after(() => {
    if (savedKey !== undefined) process.env.LAW_API_KEY = savedKey;
  });

  test("법령 출처는 키가 없으면 skipped: true를 반환한다", async () => {
    const result = await searchByReference({ source: "법령", name: "하도급법 대금지급 규정", keywords: [] });
    assert.equal(result.skipped, true);
  });

  test("판례 출처는 키가 없으면 skipped: true를 반환한다", async () => {
    const result = await searchByReference({ source: "판례", name: "지식재산권 귀속 분쟁 사례", keywords: [] });
    assert.equal(result.skipped, true);
  });

  test("법령/판례가 아닌 출처는 즉시 skipped: true를 반환한다", async () => {
    const result = await searchByReference({ source: "사내기준", name: "손해배상 상한 기준", keywords: [] });
    assert.equal(result.skipped, true);
    assert.match(result.reason, /법령\/판례 출처가 아님/);
  });
});
