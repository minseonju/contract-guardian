import test from "node:test";
import assert from "node:assert/strict";
import { assessPdfExtraction, PDF_EXTRACTION_FAILURE_MESSAGE } from "../src/services/pdfTextQuality.js";

// 실측 사례: 텍스트 레이어가 손상된 28쪽 PDF에서 1,092자(공백 포함)만 추출됨
test("손상된 텍스트 레이어(쪽당 밀도 미달)는 추출 실패로 판정한다", () => {
  const brokenText = "◇\n◇\n구분 지급비율\n".repeat(40); // 비공백 약 25자/쪽 수준
  const r = assessPdfExtraction(brokenText, 28);
  assert.equal(r.ok, false);
  assert.ok(r.charsPerPage < 80);
});

test("정상 밀도의 본문은 통과한다", () => {
  const normalText = "제1조(목적) 이 계약은 소프트웨어 개발 위탁에 관한 사항을 정한다. ".repeat(200);
  const r = assessPdfExtraction(normalText, 10);
  assert.equal(r.ok, true);
});

test("1쪽 문서는 밀도와 무관하게 게이트를 적용하지 않는다", () => {
  const r = assessPdfExtraction("짧은 메모", 1);
  assert.equal(r.ok, true);
});

test("빈 텍스트도 예외 없이 실패 판정을 반환한다", () => {
  const r = assessPdfExtraction("", 5);
  assert.equal(r.ok, false);
});

test("실패 안내 문구는 원인과 대안을 함께 제시한다", () => {
  assert.ok(PDF_EXTRACTION_FAILURE_MESSAGE.includes("DOCX"));
  assert.ok(PDF_EXTRACTION_FAILURE_MESSAGE.includes("스캔"));
});
