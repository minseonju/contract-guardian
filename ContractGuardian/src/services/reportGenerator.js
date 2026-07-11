// 계약서 일괄 분석 결과를 법무팀이 실제로 쓸 법한 "계약서 검토 보고서" Word 문서로 생성한다.

import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  WidthType,
  ShadingType,
} from "docx";

const FONT = "Malgun Gothic";
const ACCENT = "1F5C50";
const RISK_COLOR = { 위험: "8A2E1F", 주의: "7A5210", 안전: "1F5C3D" };
const RISK_BG = { 위험: "F6E1DE", 주의: "F7E9D2", 안전: "DEEBE1" };

function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 280, after: 140 },
    children: [new TextRun({ text, bold: true, size: 28, color: ACCENT })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 200, after: 100 },
    children: [new TextRun({ text, bold: true, size: 23 })],
  });
}
function p(text, opts = {}) {
  return new Paragraph({
    spacing: { after: 120 },
    children: [new TextRun({ text: text || "-", font: FONT, size: 20, bold: !!opts.bold })],
  });
}
function cell(text, opts = {}) {
  return new TableCell({
    width: { size: opts.width || 2000, type: WidthType.DXA },
    shading: opts.fill ? { type: ShadingType.CLEAR, fill: opts.fill } : undefined,
    margins: { top: 60, bottom: 60, left: 90, right: 90 },
    children: [
      new Paragraph({
        children: [new TextRun({ text: text || "-", font: FONT, size: 18, bold: !!opts.header, color: opts.color })],
      }),
    ],
  });
}
function table(headers, rows, widths) {
  return new Table({
    width: { size: 9350, type: WidthType.DXA },
    rows: [
      new TableRow({ children: headers.map((hh, i) => cell(hh, { header: true, width: widths[i], fill: "EAF3DE" })) }),
      ...rows.map((r) => new TableRow({ children: r.map((c, i) => cell(c.text, { width: widths[i], color: c.color })) })),
    ],
  });
}

export async function generateBatchReportDocx({ fileName, contractType, generatedAt, clauses }) {
  const summaryRows = clauses.map((c) => {
    const risk = c.error ? "오류" : c.result?.risk || "-";
    return [
      { text: String(c.index) },
      { text: (c.clauseText || "").replace(/\s+/g, " ").slice(0, 60) + ((c.clauseText || "").length > 60 ? "…" : "") },
      { text: risk, color: RISK_COLOR[risk] },
    ];
  });

  const riskCounts = { 위험: 0, 주의: 0, 안전: 0, 오류: 0 };
  for (const c of clauses) {
    const risk = c.error ? "오류" : c.result?.risk || "오류";
    riskCounts[risk] = (riskCounts[risk] || 0) + 1;
  }

  const detailSections = clauses.flatMap((c) => {
    if (c.error) {
      return [h2(`조항 ${c.index}`), p(`분석 실패: ${c.error}`)];
    }
    const risk = c.result?.risk || "-";
    const adopted = (c.references || []).find((r) => r.id === c.result?.primaryBasisId);
    return [
      h2(`조항 ${c.index} — [${risk}]`),
      p(c.clauseText, { bold: false }),
      new Paragraph({
        spacing: { before: 60, after: 60 },
        children: [new TextRun({ text: `위험도: ${risk}`, bold: true, font: FONT, size: 20, color: RISK_COLOR[risk] || "000000" })],
      }),
      p(`판단 이유: ${c.result?.reason || "-"}`),
      p(`채택 근거: ${adopted ? `[${adopted.source}] ${adopted.name}` : "명시되지 않음"}`),
      c.result?.alternative ? p(`대안 문구 제안: ${c.result.alternative}`) : p(""),
    ];
  });

  const doc = new Document({
    sections: [
      {
        properties: {
          page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 } },
        },
        children: [
          new Paragraph({
            spacing: { after: 80 },
            children: [new TextRun({ text: "계약서 검토 보고서", bold: true, size: 36, color: ACCENT })],
          }),
          p(`대상 파일: ${fileName}`),
          p(`계약 유형: ${contractType}`),
          p(`생성 일시: ${generatedAt}`),
          p(`총 ${clauses.length}개 조항 분석 — 위험 ${riskCounts["위험"]}건 · 주의 ${riskCounts["주의"]}건 · 안전 ${riskCounts["안전"]}건${riskCounts["오류"] ? ` · 오류 ${riskCounts["오류"]}건` : ""}`),

          h1("1. 조항별 요약"),
          table(["번호", "조항 내용(요약)", "위험도"], summaryRows, [900, 6900, 1550]),

          h1("2. 조항별 상세 검토"),
          ...detailSections,

          h1("3. 안내"),
          p("본 보고서는 AI Agent(Contract Guardian)가 사내 지식베이스 및 국가법령정보센터 실시간 조회를 근거로 자동 생성한 참고 자료입니다."),
          p("법적 자문이 아니며, 최종 계약 체결 여부는 반드시 법무 담당자의 직접 검토를 거쳐야 합니다."),
        ],
      },
    ],
  });

  return Packer.toBuffer(doc);
}
