// PDF 텍스트 추출 품질 판정.
// 텍스트 레이어가 손상되었거나 스캔본인 PDF는 pdf-parse가 예외 없이 "성공"하면서도
// 본문이 빠진 파편만 반환한다 (실측: 28쪽 문서에서 1,092자, 조항 표제 0건).
// 이런 텍스트를 그대로 분석하면 서식 파편에 대한 무의미한 판정이 나오므로,
// 판정불가 게이트와 같은 원리로 분석 전에 차단하고 사유를 알린다.

// 쪽당 비공백 문자 수가 이 값에 못 미치면 본문 추출 실패로 판정한다.
// 정상 계약서는 쪽당 수백 자 이상이며, 실측 손상 사례는 25자 수준이었다.
const MIN_CHARS_PER_PAGE = 80;

export function assessPdfExtraction(text, numPages) {
  const nonWhitespaceChars = (text || "").replace(/\s+/g, "").length;
  const pages = Math.max(1, numPages || 1);
  const charsPerPage = nonWhitespaceChars / pages;

  // 1쪽짜리 문서는 밀도 판정이 불안정하므로 2쪽 이상만 게이트를 적용한다.
  const ok = pages < 2 || charsPerPage >= MIN_CHARS_PER_PAGE;
  return { ok, charsPerPage: Math.round(charsPerPage), pages };
}

export const PDF_EXTRACTION_FAILURE_MESSAGE =
  "PDF에서 본문 텍스트를 추출하지 못했습니다. 텍스트 레이어가 손상되었거나 스캔 문서로 보입니다. " +
  "원본을 DOCX 또는 TXT로 변환해 다시 업로드해주세요.";
